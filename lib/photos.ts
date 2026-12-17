// gallery-dl integration for public photo/carousel downloads.
// Enforces hard caps (item range, per-file size, process timeout, concurrency
// queue) and ephemeral storage (evicts both disk dirs and in-memory Map entries).

import { spawn, ChildProcess } from 'child_process'
import path from 'path'
import fs from 'fs'
import os from 'os'
import { isContainedRegularFile, isUuidV4, sanitizePublicError, validatePublicUrl } from './security'
import { ipConcurrency } from './rate-limit'
import { analytics } from './analytics'
import {
  extractInstagramShortcode,
  fetchInstagramEmbedPost,
  isTrustedInstagramCdnUrl,
  type ParsedInstagramMediaItem,
} from './instagram-fast'

export class PhotoQueueFullError extends Error {
  readonly statusCode = 503
  constructor(message = 'Photo server is busy. Please try again in a moment.') {
    super(message)
    this.name = 'PhotoQueueFullError'
  }
}

export interface PhotoFile {
  name: string
  size: number
  fullPath: string
  kind: 'photo' | 'video'
  codec?: string
  duration?: number
  thumbPath?: string
  posterPath?: string
}

export interface PhotoJob {
  id: string
  url: string
  status: 'downloading' | 'done' | 'error'
  files: PhotoFile[]
  error?: string
  createdAt: number
  finishedAt?: number
  cancelled?: boolean
  proc?: ChildProcess
  abort?: AbortController
  timeoutTimer?: ReturnType<typeof setTimeout>
  deleteTimer?: ReturnType<typeof setTimeout>
  servedIndexes?: Set<number>
  author?: string
  site?: string
  expected?: number
  prep?: Promise<void>
}

const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv'])
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.heic', '.heif', '.bmp'])
export const ALLOWED_PHOTO_JOB_EXTS = new Set([...IMAGE_EXT, ...VIDEO_EXT])

const PHOTO_MAX_AGE_MS = parseInt(process.env.PHOTO_MAX_AGE_MS || String(15 * 60 * 1000), 10)
const PHOTO_POST_DELIVERY_GRACE_MS = parseInt(process.env.POST_DELIVERY_GRACE_MS || String(2 * 60 * 1000), 10)
const PHOTO_TIMEOUT_MS = parseInt(process.env.PHOTO_TIMEOUT_MS || String(60 * 1000), 10)
const MAX_PHOTO_ITEMS = Math.max(1, parseInt(process.env.MAX_PHOTO_ITEMS || '20', 10))
const MAX_PHOTO_FILE_MB = Math.max(1, parseInt(process.env.MAX_PHOTO_FILE_MB || '50', 10))
const MAX_CONCURRENT_PHOTOS = Math.max(1, parseInt(process.env.MAX_CONCURRENT_PHOTOS || '2', 10))
const MAX_PHOTO_QUEUE = Math.max(1, parseInt(process.env.MAX_PHOTO_QUEUE || '10', 10))
const MIN_FREE_BYTES = parseInt(process.env.MIN_FREE_BYTES || String(200 * 1024 * 1024), 10)

const photoJobs = new Map<string, PhotoJob>()
export const PHOTOS_DIR = path.join(os.tmpdir(), 'grabber-photos')

const DISALLOWED_SIDECAR_EXT = new Set(['.json', '.part', '.tmp', '.ytdl'])

if (!fs.existsSync(PHOTOS_DIR)) fs.mkdirSync(PHOTOS_DIR, { recursive: true })

let runningPhotos = 0
const photoQueue: Array<{ id: string; start: () => void }> = []

function drainPhotoQueue() {
  while (runningPhotos < MAX_CONCURRENT_PHOTOS && photoQueue.length > 0) {
    const next = photoQueue.shift()!
    const job = photoJobs.get(next.id)
    if (!job || job.cancelled) continue
    runningPhotos++
    next.start()
  }
}

/**
 * Sweep expired in-memory photoJobs entries AND orphaned directories older than
 * PHOTO_MAX_AGE_MS (fixes BUG-04 unbounded Map memory leak).
 */
export function sweepExpiredPhotos(now = Date.now()): { removedJobs: number; removedDirs: number } {
  let removedJobs = 0
  let removedDirs = 0

  for (const [id, job] of photoJobs) {
    if (job.status === 'downloading') continue
    const refTime = job.finishedAt || job.createdAt
    if (now - refTime >= PHOTO_MAX_AGE_MS) {
      deletePhotoJob(id)
      removedJobs++
    }
  }

  if (fs.existsSync(PHOTOS_DIR)) {
    let entries: string[] = []
    try { entries = fs.readdirSync(PHOTOS_DIR) } catch {}
    for (const name of entries) {
      const existing = photoJobs.get(name)
      if (existing && existing.status === 'downloading') continue
      const full = path.join(PHOTOS_DIR, name)
      let stat: fs.Stats
      try { stat = fs.statSync(full) } catch { continue }
      if (now - stat.mtimeMs < PHOTO_MAX_AGE_MS) continue
      try {
        fs.rmSync(full, { recursive: true, force: true })
        photoJobs.delete(name)
        removedDirs++
      } catch {}
    }
  }

  return { removedJobs, removedDirs }
}

const photoSweepInterval = setInterval(() => {
  try { sweepExpiredPhotos() } catch {}
}, 60 * 1000)
photoSweepInterval.unref?.()

export function photosDirBytes(): number {
  let total = 0
  const walk = (dir: string) => {
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else { try { total += fs.statSync(full).size } catch {} }
    }
  }
  if (fs.existsSync(PHOTOS_DIR)) walk(PHOTOS_DIR)
  return total
}

export function reclaimPhotoSpace(): number {
  let freed = 0
  if (!fs.existsSync(PHOTOS_DIR)) return 0
  const activeIds = new Set<string>()
  for (const [jid, j] of photoJobs) {
    if (j.status === 'downloading') activeIds.add(jid)
  }
  let entries: string[]
  try { entries = fs.readdirSync(PHOTOS_DIR) } catch { return 0 }
  for (const name of entries) {
    if (activeIds.has(name)) continue
    const full = path.join(PHOTOS_DIR, name)
    try {
      const sizeOf = (p: string): number => {
        let s = 0
        let es: fs.Dirent[]
        try { es = fs.readdirSync(p, { withFileTypes: true }) } catch { try { return fs.statSync(p).size } catch { return 0 } }
        for (const e of es) {
          const fp = path.join(p, e.name)
          if (e.isDirectory()) s += sizeOf(fp)
          else { try { s += fs.statSync(fp).size } catch {} }
        }
        return s
      }
      freed += sizeOf(full)
      fs.rmSync(full, { recursive: true, force: true })
    } catch {}
  }
  for (const [jid, j] of photoJobs) {
    if (j.status !== 'downloading') photoJobs.delete(jid)
  }
  return freed
}

function proxyArgs(url?: string): string[] {
  const proxy = process.env.PROXY_URL
  if (!proxy) return []
  if (url) {
    try {
      const host = new URL(url).hostname.replace('www.', '')
      const bypass = ['twitter.com', 'x.com', 't.co', 'instagram.com',
        'youtube.com', 'youtu.be', 'm.youtube.com']
      if (bypass.some(h => host === h || host.endsWith('.' + h))) return []
    } catch {}
  }
  return ['--proxy', proxy]
}

export function getPhotoJob(id: string): PhotoJob | undefined {
  return photoJobs.get(id)
}

export function photoJobCount(): number {
  return photoJobs.size
}

export function activePhotoJobCount(): number {
  let active = 0
  for (const j of photoJobs.values()) {
    if (j.status === 'downloading') active++
  }
  return active
}

export function deletePhotoJob(id: string) {
  if (!isUuidV4(id)) return
  const job = photoJobs.get(id)
  if (job) {
    if (job.timeoutTimer) { clearTimeout(job.timeoutTimer); job.timeoutTimer = undefined }
    if (job.deleteTimer) { clearTimeout(job.deleteTimer); job.deleteTimer = undefined }
  }
  const dir = path.join(PHOTOS_DIR, id)
  if (fs.existsSync(dir)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  photoJobs.delete(id)
}

/**
 * Track served full-size files; once all files of a completed photo job have
 * been fetched by the client, schedule deletion after the short grace window.
 */
export function markPhotoFileServed(id: string, index: number, graceMs = PHOTO_POST_DELIVERY_GRACE_MS) {
  const job = photoJobs.get(id)
  if (!job || job.status !== 'done') return
  if (!job.servedIndexes) job.servedIndexes = new Set()
  job.servedIndexes.add(index)
  if (job.servedIndexes.size >= job.files.length && job.files.length > 0) {
    if (job.deleteTimer) clearTimeout(job.deleteTimer)
    job.deleteTimer = setTimeout(() => deletePhotoJob(id), graceMs)
    job.deleteTimer.unref?.()
  }
}

function freeDiskBytes(): number | null {
  try {
    const st = (fs as any).statfsSync?.(PHOTOS_DIR)
    if (st && typeof st.bavail === 'number' && typeof st.bsize === 'number') {
      return st.bavail * st.bsize
    }
  } catch {}
  return null
}

function run(cmd: string, args: string[]): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args)
    let stdout = ''
    proc.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
    proc.on('error', () => resolve({ code: -1, stdout }))
    proc.on('close', (code) => resolve({ code, stdout }))
  })
}

function readMetadata(job: PhotoJob, file: PhotoFile) {
  if (job.author && job.site && job.expected) return
  try {
    const meta = JSON.parse(fs.readFileSync(file.fullPath + '.json', 'utf-8'))
    const handle = meta.username || meta.author?.name || meta.user?.name || meta.owner?.username
    if (handle && !job.author) job.author = '@' + String(handle).replace(/^@/, '')
    if (meta.category && !job.site) job.site = String(meta.category)
    if (Number(meta.count) > 0 && !job.expected) job.expected = Math.min(MAX_PHOTO_ITEMS, Number(meta.count))
  } catch {}
}

function prepareFile(job: PhotoJob, file: PhotoFile) {
  job.prep = (job.prep || Promise.resolve()).then(async () => {
    if (job.cancelled) return
    readMetadata(job, file)
    if (file.kind === 'video') {
      const probe = await run('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name:format=duration', '-of', 'json', file.fullPath])
      try {
        const j = JSON.parse(probe.stdout)
        file.codec = j.streams?.[0]?.codec_name
        const d = parseFloat(j.format?.duration)
        if (isFinite(d)) file.duration = d
      } catch {}
      if (job.cancelled) return
      const poster = file.fullPath + '.poster.jpg'
      const p = await run('ffmpeg', ['-v', 'error', '-y', '-protocol_whitelist', 'file,pipe', '-ss', '0.1', '-i', file.fullPath,
        '-frames:v', '1', '-vf', 'scale=480:-2', poster])
      if (p.code === 0 && fs.existsSync(poster)) file.posterPath = poster
    }
    if (job.cancelled) return
    const thumb = file.fullPath + '.thumb.jpg'
    const t = await run('ffmpeg', ['-v', 'error', '-y', '-protocol_whitelist', 'file,pipe', '-i', file.posterPath || file.fullPath,
      '-frames:v', '1', '-vf', 'scale=32:32:force_original_aspect_ratio=increase,crop=32:32', thumb])
    if (t.code === 0 && fs.existsSync(thumb)) file.thumbPath = thumb
  }).catch(() => {})
}

const SAFE_MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
}

async function downloadInstagramCdnItem(
  item: ParsedInstagramMediaItem,
  jobDir: string,
  baseName: string,
  signal: AbortSignal,
): Promise<PhotoFile | null> {
  if (!isTrustedInstagramCdnUrl(item.url)) return null
  const checked = await validatePublicUrl(item.url)
  if (!checked.ok) return null

  const maxBytes = MAX_PHOTO_FILE_MB * 1024 * 1024
  const res = await fetch(checked.url, {
    method: 'GET',
    redirect: 'manual',
    signal,
    headers: {
      'User-Agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    },
  })
  if (!res.ok) return null

  const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
  const ext = SAFE_MIME_EXT[ct]
  if (!ext || !ALLOWED_PHOTO_JOB_EXTS.has(ext)) {
    try { await res.body?.cancel() } catch {}
    return null
  }

  const clHeader = res.headers.get('content-length')
  if (clHeader) {
    const cl = parseInt(clHeader, 10)
    if (Number.isFinite(cl) && cl > maxBytes) {
      try { await res.body?.cancel() } catch {}
      return null
    }
  }

  const destPath = path.join(jobDir, `${baseName}${ext}`)
  const chunks: Buffer[] = []
  let total = 0
  if (res.body) {
    const reader = res.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > maxBytes) {
          try { await reader.cancel() } catch {}
          return null
        }
        chunks.push(Buffer.from(value))
      }
    } finally {
      reader.releaseLock()
    }
  } else {
    const ab = await res.arrayBuffer()
    if (ab.byteLength > maxBytes) return null
    total = ab.byteLength
    chunks.push(Buffer.from(ab))
  }

  if (total < 128) return null
  fs.writeFileSync(destPath, Buffer.concat(chunks, total))
  if (!isContainedRegularFile(destPath, jobDir)) {
    try { fs.unlinkSync(destPath) } catch {}
    return null
  }
  const realPath = fs.realpathSync(destPath)
  return {
    name: path.basename(realPath),
    size: total,
    fullPath: realPath,
    kind: VIDEO_EXT.has(ext) ? 'video' : 'photo',
  }
}

/** Build bounded, injection-safe gallery-dl CLI arguments (BUG-06 & SEC-02). */
export function buildGalleryDlArgs(jobDir: string, url: string): string[] {
  return [
    '-d', jobDir,
    '--no-mtime',
    '-D', jobDir,
    '--write-metadata',
    '--range', `1-${MAX_PHOTO_ITEMS}`,
    '-o', `filesize-max=${MAX_PHOTO_FILE_MB}M`,
    ...proxyArgs(url),
    '--',
    url,
  ]
}

export function startPhotoJob(id: string, url: string): PhotoJob {
  if (!isUuidV4(id)) {
    throw new Error('Invalid photo job ID.')
  }
  const free = freeDiskBytes()
  if (free !== null && free < MIN_FREE_BYTES) {
    reclaimPhotoSpace()
    const after = freeDiskBytes()
    if (after !== null && after < MIN_FREE_BYTES) {
      throw new PhotoQueueFullError('Server storage is temporarily busy. Please try again in a moment.')
    }
  }

  if (runningPhotos >= MAX_CONCURRENT_PHOTOS && photoQueue.length >= MAX_PHOTO_QUEUE) {
    throw new PhotoQueueFullError()
  }

  const jobDir = path.join(PHOTOS_DIR, id)
  if (!fs.existsSync(jobDir)) fs.mkdirSync(jobDir, { recursive: true })

  const job: PhotoJob = {
    id,
    url,
    status: 'downloading',
    files: [],
    createdAt: Date.now(),
  }
  photoJobs.set(id, job)

  const launch = () => {
    if (job.cancelled) {
      runningPhotos = Math.max(0, runningPhotos - 1)
      drainPhotoQueue()
      return
    }

    let slotReleased = false
    const releaseSlot = () => {
      if (slotReleased) return
      slotReleased = true
      if (job.timeoutTimer) { clearTimeout(job.timeoutTimer); job.timeoutTimer = undefined }
      runningPhotos = Math.max(0, runningPhotos - 1)
      ipConcurrency.release(id)
      drainPhotoQueue()
    }

    const spawnGalleryDl = () => {
      if (job.cancelled) {
        releaseSlot()
        return
      }

      const args = buildGalleryDlArgs(jobDir, url)
      console.log('[photos] Spawning gallery-dl for job', id)

      const proc = spawn('gallery-dl', args, {
        env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
      })
      job.proc = proc

      let stderr = ''
      let timedOut = false

      job.timeoutTimer = setTimeout(() => {
        timedOut = true
        try { proc.kill('SIGKILL') } catch {}
      }, PHOTO_TIMEOUT_MS)
      job.timeoutTimer.unref?.()

      proc.stdout?.on('data', (data: Buffer) => {
        if (job.cancelled) return
        const chunk = data.toString()
        for (const raw of chunk.split(/\r?\n/)) {
          const line = raw.trim()
          if (!line) continue
          const candidate = line.startsWith('#') ? line.replace(/^#\s*/, '') : line
          if (candidate.startsWith('[')) continue
          if (/^([A-Za-z]:[\\/]|\/)/.test(candidate)) {
            if (job.files.length >= MAX_PHOTO_ITEMS) continue
            const ext = path.extname(candidate).toLowerCase()
            if (DISALLOWED_SIDECAR_EXT.has(ext)) continue
            if (!isContainedRegularFile(candidate, jobDir)) continue
            if (!ALLOWED_PHOTO_JOB_EXTS.has(ext)) {
              // Never retain or serve active/executable files (.svg, .html, .exe, .xml, etc.)
              try { fs.unlinkSync(candidate) } catch {}
              continue
            }
            let size = 0
            try { size = fs.statSync(candidate).size } catch {}
            const realPath = fs.realpathSync(candidate)
            const file: PhotoFile = {
              name: path.basename(realPath),
              size,
              fullPath: realPath,
              kind: VIDEO_EXT.has(ext) ? 'video' : 'photo',
            }
            job.files.push(file)
            prepareFile(job, file)
          }
        }
      })

      proc.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString()
      })

      proc.on('error', (err) => {
        console.error('[photos] spawn error:', err.message)
        job.proc = undefined
        releaseSlot()
        if (job.cancelled) return
        job.status = 'error'
        job.finishedAt = Date.now()
        job.error = (err as any).code === 'ENOENT'
          ? 'Photo extractor is not available on this server.'
          : sanitizePublicError(err)
      })

      proc.on('close', (code) => {
        job.proc = undefined
        releaseSlot()
        if (job.cancelled) return
        const finish = () => {
          if (job.cancelled) return
          for (const f of job.files) readMetadata(job, f)
          job.finishedAt = Date.now()
          if (timedOut && job.files.length === 0) {
            job.status = 'error'
            job.error = 'Timed out fetching media. Try a single post link instead of a full profile.'
            analytics.recordEvent('error', { url, stage: 'photo', errorReason: job.error, ms: job.finishedAt - job.createdAt })
          } else if ((code === 0 || timedOut) && job.files.length > 0) {
            job.status = 'done'
            analytics.recordEvent('photo', { url, stage: 'photo', detail: `${job.files.length} item(s)`, ms: job.finishedAt - job.createdAt })
            console.log(`[photos] job ${id} done — ${job.files.length} files`)
          } else if (code === 0 && job.files.length === 0) {
            job.status = 'error'
            job.error = 'No downloadable media found — post may be private or unsupported.'
            analytics.recordEvent('error', { url, stage: 'photo', errorReason: job.error, ms: job.finishedAt - job.createdAt })
          } else {
            job.status = 'error'
            const errLine = stderr.split('\n').filter(l => l.toLowerCase().includes('error')).pop()
              || stderr.trim().split('\n').pop() || ''
            job.error = sanitizePublicError(errLine.trim() || `Photo download failed (code ${code})`)
            analytics.recordEvent('error', { url, stage: 'photo', errorReason: job.error, ms: job.finishedAt - job.createdAt })
          }
        }
        ;(job.prep || Promise.resolve()).then(finish, finish)
      })
    }

    const igShortcode = extractInstagramShortcode(url)
    if (igShortcode) {
      const ac = new AbortController()
      job.abort = ac
      job.timeoutTimer = setTimeout(() => ac.abort(), PHOTO_TIMEOUT_MS)
      job.timeoutTimer.unref?.()

      ;(async () => {
        try {
          const post = await fetchInstagramEmbedPost(url, 8000, ac.signal)
          if (job.cancelled || ac.signal.aborted) {
            releaseSlot()
            return
          }
          if (!post || post.items.length === 0) {
            if (job.timeoutTimer) { clearTimeout(job.timeoutTimer); job.timeoutTimer = undefined }
            job.abort = undefined
            spawnGalleryDl()
            return
          }

          const items = post.items.slice(0, MAX_PHOTO_ITEMS)
          if (post.author) job.author = post.author
          job.site = 'instagram'
          job.expected = items.length

          const safeCode = (post.shortcode || igShortcode.shortcode).replace(/[^A-Za-z0-9_-]/g, '') || 'ig'
          // Download in ordered batches of 3 so multi-slide carousels finish fast
          // while preserving exact slide order 1..N.
          const BATCH = 3
          for (let start = 0; start < items.length; start += BATCH) {
            if (job.cancelled || ac.signal.aborted) break
            const slice = items.slice(start, start + BATCH)
            const results = await Promise.all(
              slice.map((item, offset) => {
                const num = String(start + offset + 1).padStart(2, '0')
                return downloadInstagramCdnItem(item, jobDir, `instagram_${safeCode}_${num}`, ac.signal)
                  .catch(() => null)
              }),
            )
            if (job.cancelled) break
            for (const file of results) {
              if (!file || job.files.length >= MAX_PHOTO_ITEMS) continue
              job.files.push(file)
              prepareFile(job, file)
            }
          }

          job.abort = undefined
          if (job.cancelled) {
            releaseSlot()
            return
          }

          if (job.files.length > 0) {
            releaseSlot()
            const finishFast = () => {
              if (job.cancelled) return
              job.finishedAt = Date.now()
              job.status = 'done'
              analytics.recordEvent('photo', {
                url,
                stage: 'photo',
                detail: `${job.files.length} item(s) · ig-embed`,
                ms: job.finishedAt - job.createdAt,
              })
              console.log(`[photos] job ${id} done via ig-embed — ${job.files.length} files`)
            }
            ;(job.prep || Promise.resolve()).then(finishFast, finishFast)
            return
          }

          // Embed parsed metadata but CDN fetch failed — fall back cleanly to gallery-dl
          if (job.timeoutTimer) { clearTimeout(job.timeoutTimer); job.timeoutTimer = undefined }
          spawnGalleryDl()
        } catch {
          job.abort = undefined
          if (job.cancelled) {
            releaseSlot()
            return
          }
          if (job.timeoutTimer) { clearTimeout(job.timeoutTimer); job.timeoutTimer = undefined }
          spawnGalleryDl()
        }
      })()
      return
    }

    spawnGalleryDl()
  }

  if (runningPhotos < MAX_CONCURRENT_PHOTOS) {
    runningPhotos++
    launch()
  } else {
    photoQueue.push({ id, start: launch })
  }

  return job
}

export function cancelPhotoJob(id: string) {
  const job = photoJobs.get(id)
  if (!job) return
  job.cancelled = true
  const qIdx = photoQueue.findIndex(q => q.id === id)
  if (qIdx >= 0) photoQueue.splice(qIdx, 1)
  if (job.abort) {
    try { job.abort.abort() } catch {}
    job.abort = undefined
  }
  if (job.proc) {
    try { job.proc.kill('SIGKILL') } catch {}
    job.proc = undefined
  }
  ipConcurrency.release(id)
  deletePhotoJob(id)
}
