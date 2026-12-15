import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BoundedCache, parseByteRange } from '../lib/cache.ts'
import { QueueFullError, WorkerPool, type WorkerHandle, type WorkerMsg } from '../lib/ytdlp-pool.ts'

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeMockWorker(): {
  handle: WorkerHandle
  written: string[]
  killed: boolean
  emit: (msg: WorkerMsg) => void
  exit: (code?: number | null) => void
} {
  let msgCb: ((msg: WorkerMsg) => void) | null = null
  let exitCb: ((code: number | null, signal: string | null) => void) | null = null
  const state = {
    written: [] as string[],
    killed: false,
    handle: {
      write: (line: string) => { state.written.push(line) },
      kill: () => { state.killed = true },
      onMessage: (fn: (msg: WorkerMsg) => void) => { msgCb = fn },
      onExit: (fn: (code: number | null, signal: string | null) => void) => { exitCb = fn },
    },
    emit: (msg: WorkerMsg) => { msgCb?.(msg) },
    exit: (code: number | null = 0) => { exitCb?.(code, null) },
  }
  return state
}

test('BUG-05: BoundedCache enforces maxEntries (LRU) and TTL expiration', () => {
  const cache = new BoundedCache<string>(2, 1000)
  cache.set('a', '1', 100)
  cache.set('b', '2', 100)
  // Touch 'a' so 'b' becomes least-recently used
  assert.equal(cache.get('a', 200), '1')
  cache.set('c', '3', 200)
  assert.equal(cache.size, 2)
  assert.equal(cache.get('b', 250), undefined)
  assert.equal(cache.get('a', 250), '1')
  assert.equal(cache.get('c', 250), '3')

  // TTL expiry + prune
  assert.equal(cache.get('a', 1200), undefined)
  assert.equal(cache.prune(1300), 1) // 'c' pruned
  assert.equal(cache.size, 0)
})

test('BUG-16: parseByteRange handles full, partial, open-ended, suffix, and invalid ranges', () => {
  assert.deepEqual(parseByteRange(null, 1000), { kind: 'none' })
  assert.deepEqual(parseByteRange('bytes=0-99', 1000), { kind: 'range', start: 0, end: 99 })
  assert.deepEqual(parseByteRange('bytes=500-', 1000), { kind: 'range', start: 500, end: 999 })
  assert.deepEqual(parseByteRange('bytes=900-5000', 1000), { kind: 'range', start: 900, end: 999 })
  assert.deepEqual(parseByteRange('bytes=-100', 1000), { kind: 'range', start: 900, end: 999 })
  assert.deepEqual(parseByteRange('bytes=-5000', 1000), { kind: 'range', start: 0, end: 999 })

  assert.deepEqual(parseByteRange('bytes=1000-1001', 1000), { kind: 'invalid' })
  assert.deepEqual(parseByteRange('bytes=500-400', 1000), { kind: 'invalid' })
  assert.deepEqual(parseByteRange('bytes=0-10, 20-30', 1000), { kind: 'invalid' })
  assert.deepEqual(parseByteRange('items=0-10', 1000), { kind: 'invalid' })
  assert.deepEqual(parseByteRange('bytes=-', 1000), { kind: 'invalid' })
})

test('BUG-08: WorkerPool enforces bounded queue (503 QueueFullError) and isolates pools', () => {
  const workers: ReturnType<typeof makeMockWorker>[] = []
  const pool = new WorkerPool({
    name: 'download',
    size: 1,
    maxQueue: 1,
    factory: () => {
      const w = makeMockWorker()
      workers.push(w)
      return w.handle
    },
  })

  const done: string[] = []
  const cancel1 = pool.submit('j1', '{"job_id":"j1"}\n', {
    onDone: (f) => done.push(f),
    onError: () => {},
  })
  // Worker starts ready -> j1 dispatched immediately
  workers[0].emit({ type: 'ready' })
  assert.equal(pool.stats().busy, 1)
  assert.equal(pool.stats().queued, 0)

  // Second job fills maxQueue=1
  const cancel2 = pool.submit('j2', '{"job_id":"j2"}\n', {
    onDone: (f) => done.push(f),
    onError: () => {},
  })
  assert.equal(pool.stats().queued, 1)

  // Third job exceeds maxQueue -> throws QueueFullError (statusCode 503)
  assert.throws(
    () => pool.submit('j3', '{"job_id":"j3"}\n', { onError: () => {} }),
    (err: any) => err instanceof QueueFullError && err.statusCode === 503,
  )

  // Cancelling queued job j2 removes it cleanly without killing active worker
  cancel2()
  assert.equal(pool.stats().queued, 0)
  assert.equal(workers[0].killed, false)

  // Finishing j1 frees the worker
  workers[0].emit({ type: 'done', filepath: '/tmp/ok.mp4' })
  assert.deepEqual(done, ['/tmp/ok.mp4'])
  assert.equal(pool.stats().busy, 0)

  // Cancelling idle j1 is a no-op
  cancel1()
  assert.equal(workers[0].killed, false)
  pool.shutdown()
})

test('BUG-01/02/04/06/07/10: static verification of Stage 2 guards across backend files', () => {
  const downloadsSrc = fs.readFileSync(path.join(WEB_ROOT, 'lib/downloads.ts'), 'utf-8')
  // BUG-01: stallTimer stored on job and cleared in cancelDownload
  assert.match(downloadsSrc, /job\.stallTimer = stallTimer/)
  assert.match(downloadsSrc, /clearInterval\(job\.stallTimer\)/)
  // BUG-02: post-await cancel check after acquireFfmpegSlot
  assert.match(downloadsSrc, /if \(job\.cancelled \|\| !fs\.existsSync\(inputPath\)\) \{ finish\(\); return \}/)
  // BUG-05: BoundedCache used for infoCache
  assert.match(downloadsSrc, /new BoundedCache<VideoInfo\[\]>\(/)
  // BUG-07: ephemeral TTL (15m) + disk watermark guard + post-delivery grace
  assert.match(downloadsSrc, /enforceDiskBudget\(\)/)
  assert.match(downloadsSrc, /markDownloadDelivered/)
  assert.match(downloadsSrc, /sweepInterval\.unref\?\.\(\)/)

  const photosSrc = fs.readFileSync(path.join(WEB_ROOT, 'lib/photos.ts'), 'utf-8')
  // BUG-04: photoJobs Map eviction in sweepExpiredPhotos
  assert.match(photosSrc, /export function sweepExpiredPhotos/)
  assert.match(photosSrc, /photoJobs\.delete\(name\)/)
  // BUG-06: gallery-dl item range, per-file cap, timeout, concurrency cap
  assert.match(photosSrc, /'--range',\s*`1-\$\{MAX_PHOTO_ITEMS\}`/)
  assert.match(photosSrc, /filesize-max=\$\{MAX_PHOTO_FILE_MB\}M/)
  assert.match(photosSrc, /PHOTO_TIMEOUT_MS/)
  assert.match(photosSrc, /MAX_CONCURRENT_PHOTOS/)

  const workerSrc = fs.readFileSync(path.join(WEB_ROOT, 'workers/ytdlp_worker.py'), 'utf-8')
  // BUG-10: max_filesize + match_filter rejecting live streams & excessive duration
  assert.match(workerSrc, /'max_filesize':/)
  assert.match(workerSrc, /'match_filter':\s*make_match_filter/)
  assert.match(workerSrc, /Live streams are not supported/)

  const streamProxySrc = fs.readFileSync(path.join(WEB_ROOT, 'lib/stream-proxy.ts'), 'utf-8')
  // Phase 2A: manual redirect validation + media content-type check + max bytes
  assert.match(streamProxySrc, /redirect:\s*'manual'/)
  assert.match(streamProxySrc, /isAllowedMediaContentType/)
  assert.match(streamProxySrc, /validatePublicUrl\(currentUrl/)
})
