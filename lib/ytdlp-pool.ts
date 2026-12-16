// Split pools of long-running Python workers with yt_dlp pre-imported:
//   - infoPool:     fast metadata extraction (/api/info), isolated so slow
//                   downloads can never head-of-line block URL previews (BUG-08)
//   - downloadPool: media downloads (/api/download), bounded queue with clean
//                   503 backpressure via QueueFullError
//
// Communication is JSON-per-line over stdin/stdout. Each worker handles one
// job at a time.

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import path from 'path'

const WORKER_SCRIPT = path.join(process.cwd(), 'workers', 'ytdlp_worker.py')

const INFO_POOL_SIZE = Math.max(1, parseInt(process.env.YTDLP_INFO_POOL_SIZE || process.env.YTDLP_POOL_SIZE || '3', 10))
const DOWNLOAD_POOL_SIZE = Math.max(1, parseInt(process.env.YTDLP_DOWNLOAD_POOL_SIZE || process.env.YTDLP_POOL_SIZE || '3', 10))
const INFO_MAX_QUEUE = Math.max(1, parseInt(process.env.YTDLP_INFO_MAX_QUEUE || '30', 10))
const DOWNLOAD_MAX_QUEUE = Math.max(1, parseInt(process.env.YTDLP_DOWNLOAD_MAX_QUEUE || '20', 10))

export class QueueFullError extends Error {
  readonly statusCode = 503
  constructor(poolName: string) {
    super(`Server is busy (${poolName} queue full). Please try again in a moment.`)
    this.name = 'QueueFullError'
  }
}

export interface DownloadCommand {
  job_id: string
  url: string
  format: string
  outtmpl: string
  proxy?: string
  playlist_items?: string | number
  no_playlist: boolean
  referer?: string
  user_agent?: string
  audio_only?: boolean
  max_filesize?: number
  max_duration?: number
}

export interface ProgressMsg {
  percent: number
  speed_bps: number
  eta: number
  total_bytes: number
  downloaded_bytes: number
}

export interface ExtractInfoCommand {
  job_id: string
  url: string
  proxy?: string
  no_playlist: boolean
  referer?: string
  user_agent?: string
}

export interface WorkerMsg {
  type: 'ready' | 'status' | 'progress' | 'done' | 'error' | 'pong' | 'info'
  job_id?: string | null
  message?: string
  filepath?: string
  traceback?: string
  percent?: number
  speed_bps?: number
  eta?: number
  total_bytes?: number
  downloaded_bytes?: number
  info?: any
}

export interface JobCallbacks {
  onStatus?: (message: string) => void
  onProgress?: (p: ProgressMsg) => void
  onInfo?: (info: any) => void
  onDone?: (filepath: string) => void
  onError: (message: string, traceback?: string) => void
}

export interface WorkerHandle {
  write: (line: string) => void
  kill: () => void
  onMessage: (fn: (msg: WorkerMsg) => void) => void
  onExit: (fn: (code: number | null, signal: string | null) => void) => void
}

interface PooledWorker {
  handle: WorkerHandle
  ready: boolean
  busy: boolean
  currentJobId: string | null
  currentCb: JobCallbacks | null
}

interface QueuedJob {
  jobId: string
  wire: string
  cb: JobCallbacks
}

function spawnPythonWorker(poolName: string): WorkerHandle {
  const proc: ChildProcessWithoutNullStreams = spawn('python3', ['-u', WORKER_SCRIPT], {
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  })
  let buffer = ''
  let msgHandler: ((msg: WorkerMsg) => void) | null = null
  let exitHandler: ((code: number | null, signal: string | null) => void) | null = null

  proc.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf-8')
    const lines = buffer.split('\n')
    buffer = lines.pop() || ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let msg: WorkerMsg
      try {
        msg = JSON.parse(trimmed)
      } catch {
        console.error(`[ytdlp-worker:${poolName}] bad line:`, trimmed.slice(0, 200))
        continue
      }
      msgHandler?.(msg)
    }
  })

  proc.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf-8').trim()
    if (text) console.error(`[ytdlp-worker:${poolName}:stderr]`, text)
  })

  proc.on('exit', (code, signal) => {
    exitHandler?.(code, signal)
  })

  return {
    write: (line: string) => { proc.stdin.write(line) },
    kill: () => { try { proc.kill('SIGKILL') } catch {} },
    onMessage: (fn) => { msgHandler = fn },
    onExit: (fn) => { exitHandler = fn },
  }
}

export class WorkerPool {
  readonly name: string
  private readonly poolSize: number
  private readonly maxQueue: number
  private readonly factory: () => WorkerHandle
  private readonly workers: PooledWorker[] = []
  private readonly queue: QueuedJob[] = []
  private initialized = false
  private closed = false

  constructor(opts: {
    name: string
    size: number
    maxQueue: number
    factory?: () => WorkerHandle
  }) {
    this.name = opts.name
    this.poolSize = Math.max(1, opts.size)
    this.maxQueue = Math.max(0, opts.maxQueue)
    this.factory = opts.factory || (() => spawnPythonWorker(this.name))
  }

  warm() {
    this.ensureInitialized()
  }

  private ensureInitialized() {
    if (this.initialized || this.closed) return
    this.initialized = true
    for (let i = 0; i < this.poolSize; i++) {
      this.workers.push(this.spawnOne())
    }
    console.log(`[ytdlp-pool:${this.name}] spawned ${this.poolSize} workers (maxQueue=${this.maxQueue})`)
  }

  private spawnOne(): PooledWorker {
    const handle = this.factory()
    const w: PooledWorker = {
      handle,
      ready: false,
      busy: false,
      currentJobId: null,
      currentCb: null,
    }

    handle.onMessage((msg) => this.handleMessage(w, msg))
    handle.onExit((code, signal) => {
      const idx = this.workers.indexOf(w)
      if (idx >= 0) this.workers.splice(idx, 1)
      if (w.currentCb) {
        const cb = w.currentCb
        w.currentCb = null
        w.currentJobId = null
        w.busy = false
        try {
          cb.onError(`worker exited code=${code} signal=${signal}`)
        } catch {}
      }
      if (!this.closed) {
        console.error(`[ytdlp-worker:${this.name}] died code=${code} signal=${signal}`)
        const t = setTimeout(() => {
          if (this.closed) return
          this.workers.push(this.spawnOne())
          this.drainQueue()
        }, 500)
        t.unref?.()
      }
    })

    return w
  }

  private handleMessage(w: PooledWorker, msg: WorkerMsg) {
    if (msg.type === 'ready') {
      w.ready = true
      this.drainQueue()
      return
    }
    const cb = w.currentCb
    if (!cb) return

    switch (msg.type) {
      case 'status':
        cb.onStatus?.(msg.message || '')
        break
      case 'progress':
        cb.onProgress?.({
          percent: msg.percent || 0,
          speed_bps: msg.speed_bps || 0,
          eta: msg.eta || 0,
          total_bytes: msg.total_bytes || 0,
          downloaded_bytes: msg.downloaded_bytes || 0,
        })
        break
      case 'info':
        this.finishJob(w)
        cb.onInfo?.(msg.info)
        break
      case 'done':
        this.finishJob(w)
        cb.onDone?.(msg.filepath || '')
        break
      case 'error':
        this.finishJob(w)
        cb.onError(msg.message || 'unknown error', msg.traceback)
        break
    }
  }

  private finishJob(w: PooledWorker) {
    w.busy = false
    w.currentJobId = null
    w.currentCb = null
    this.drainQueue()
  }

  private drainQueue() {
    while (this.queue.length > 0) {
      const free = this.workers.find(x => x.ready && !x.busy)
      if (!free) return
      const job = this.queue.shift()!
      this.dispatchTo(free, job.jobId, job.wire, job.cb)
    }
  }

  private dispatchTo(w: PooledWorker, jobId: string, wire: string, cb: JobCallbacks) {
    w.busy = true
    w.currentJobId = jobId
    w.currentCb = cb
    try {
      w.handle.write(wire)
    } catch (err: any) {
      this.finishJob(w)
      cb.onError(`worker stdin write failed: ${err?.message || err}`)
    }
  }

  /**
   * Enqueue or immediately dispatch a job. Throws QueueFullError when every
   * worker is busy and the bounded queue is already at capacity.
   */
  submit(jobId: string, wire: string, cb: JobCallbacks): () => void {
    this.ensureInitialized()
    const free = this.workers.find(w => w.ready && !w.busy)
    if (free) {
      this.dispatchTo(free, jobId, wire, cb)
      return () => {
        if (free.currentJobId === jobId) {
          free.handle.kill()
        }
      }
    }
    if (this.queue.length >= this.maxQueue) {
      throw new QueueFullError(this.name)
    }
    this.queue.push({ jobId, wire, cb })
    return () => {
      const idx = this.queue.findIndex(q => q.jobId === jobId)
      if (idx >= 0) {
        this.queue.splice(idx, 1)
      } else {
        const assigned = this.workers.find(w => w.currentJobId === jobId)
        if (assigned) assigned.handle.kill()
      }
    }
  }

  stats() {
    return {
      size: this.workers.length,
      ready: this.workers.filter(w => w.ready).length,
      busy: this.workers.filter(w => w.busy).length,
      queued: this.queue.length,
      maxQueue: this.maxQueue,
    }
  }

  shutdown() {
    this.closed = true
    this.queue.length = 0
    for (const w of this.workers) {
      w.handle.kill()
    }
    this.workers.length = 0
  }
}

const infoPool = new WorkerPool({
  name: 'info',
  size: INFO_POOL_SIZE,
  maxQueue: INFO_MAX_QUEUE,
})

const downloadPool = new WorkerPool({
  name: 'download',
  size: DOWNLOAD_POOL_SIZE,
  maxQueue: DOWNLOAD_MAX_QUEUE,
})

/** Dispatch a download to the dedicated download pool (throws QueueFullError when saturated). */
export function dispatchDownload(cmd: DownloadCommand, cb: JobCallbacks): () => void {
  return downloadPool.submit(cmd.job_id, JSON.stringify({ type: 'download', ...cmd }) + '\n', cb)
}

/** Dispatch a metadata lookup to the dedicated fast info pool (never blocked by slow downloads). */
export function dispatchExtractInfo(cmd: ExtractInfoCommand, cb: JobCallbacks): () => void {
  return infoPool.submit(cmd.job_id, JSON.stringify({ type: 'extract_info', ...cmd }) + '\n', cb)
}

export function warmInfoPool() {
  infoPool.warm()
}

export function warmDownloadPool() {
  downloadPool.warm()
}

export function warmPools() {
  infoPool.warm()
  downloadPool.warm()
}

export function poolStats() {
  return {
    info: infoPool.stats(),
    download: downloadPool.stats(),
  }
}
