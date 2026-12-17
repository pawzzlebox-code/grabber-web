// On-device MP4 → real animated GIF89a encoder (runs inside webcodecs-worker).
//
// X (Twitter) stores uploaded GIFs internally as silent `.mp4` videos. Re-uploading
// that `.mp4` posts it as a regular video, not a GIF. Converting X GIFs back into
// a real looping GIF89a (`image/gif`, <= 15 MB, <= 350 frames) lets users save
// directly into iPhone Photos (Animated album) and repost on X as a native GIF.

import { Input, BlobSource, MP4, QTFF, MATROSKA, WEBM, VideoSampleSink } from 'mediabunny'
import * as gifencNs from 'gifenc'

const gifenc = ((gifencNs as any).GIFEncoder ? gifencNs : (gifencNs as any).default) as typeof gifencNs
const { GIFEncoder, quantize, applyPalette } = gifenc

export const X_GIF_MAX_BYTES = 14.5 * 1024 * 1024 // safely under X's 15 MB GIF upload limit
export const X_GIF_MAX_FRAMES = 300 // safely under X's 350-frame GIF limit

export interface GifEncodePlan {
  outW: number
  outH: number
  targetFps: number
  delayMs: number
  maxFrames: number
}

export function computeGifPlan(
  srcW: number,
  srcH: number,
  durationSec: number,
  sourceFps: number,
  opts?: { maxDim?: number; maxFps?: number },
): GifEncodePlan {
  const safeW = Math.max(2, Math.round(srcW || 480))
  const safeH = Math.max(2, Math.round(srcH || 480))
  const dur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 4
  const fpsIn = Number.isFinite(sourceFps) && sourceFps > 0 ? sourceFps : 20

  const defaultMaxDim = dur > 10 ? 380 : 480
  const maxDim = Math.max(160, Math.min(opts?.maxDim ?? defaultMaxDim, 640))
  const maxFps = Math.max(6, Math.min(opts?.maxFps ?? 18, 25))

  let outW = safeW
  let outH = safeH
  const largest = Math.max(outW, outH)
  if (largest > maxDim) {
    const scale = maxDim / largest
    outW = Math.max(2, Math.round((outW * scale) / 2) * 2)
    outH = Math.max(2, Math.round((outH * scale) / 2) * 2)
  }

  let targetFps = Math.min(fpsIn, maxFps)
  if (dur * targetFps > X_GIF_MAX_FRAMES) {
    targetFps = Math.max(6, Math.floor(X_GIF_MAX_FRAMES / dur))
  }
  targetFps = Math.max(6, Math.round(targetFps))

  const delayMs = Math.max(20, Math.round(1000 / targetFps))
  return {
    outW,
    outH,
    targetFps,
    delayMs,
    maxFrames: X_GIF_MAX_FRAMES,
  }
}

async function renderGifPass(
  videoBlob: Blob,
  opts: { maxDim?: number; maxFps?: number } | undefined,
  onProgress: (pct: number, stage: string) => void,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; outW: number; outH: number; frameCount: number }> {
  const input = new Input({
    formats: [MP4, QTFF, MATROSKA, WEBM],
    source: new BlobSource(videoBlob),
  })

  try {
    const vTrack = await input.getPrimaryVideoTrack()
    if (!vTrack) throw new Error('No video track found for GIF conversion')

    const srcW = vTrack.displayWidth
    const srcH = vTrack.displayHeight
    let duration = 0
    try {
      duration = await vTrack.computeDuration()
    } catch {}
    let sourceFps = 20
    try {
      const stats = await vTrack.computePacketStats(40)
      if (stats.averagePacketRate > 0) sourceFps = stats.averagePacketRate
    } catch {}

    const plan = computeGifPlan(srcW, srcH, duration, sourceFps, opts)
    const canvas = new OffscreenCanvas(plan.outW, plan.outH)
    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true })
    if (!ctx) throw new Error('Failed to create 2D canvas for GIF conversion')

    const gif = GIFEncoder()
    const vSink = new VideoSampleSink(vTrack)
    const stepSec = 1 / plan.targetFps
    const estFrames = Math.max(1, Math.min(plan.maxFrames, Math.round((duration || 4) * plan.targetFps)))

    // Buffer 1 frame behind so each written frame gets the exact inter-frame
    // timestamp delta (preserves original speed even on variable-FPS X GIFs).
    let pendingRgba: Uint8ClampedArray | null = null
    let pendingTs = 0
    let nextSampleTs = 0
    let written = 0

    const flushFrame = (rgba: Uint8ClampedArray, delayMs: number) => {
      const palette = quantize(rgba, 256, { format: 'rgb565' })
      const index = applyPalette(rgba, palette, 'rgb565')
      gif.writeFrame(index, plan.outW, plan.outH, {
        palette,
        delay: Math.max(20, Math.min(1000, Math.round(delayMs))),
        repeat: written === 0 ? 0 : undefined,
      })
      written++
    }

    onProgress(5, 'Converting to GIF...')

    for await (const sample of vSink.samples()) {
      const ts =
        typeof sample.microsecondTimestamp === 'number' && Number.isFinite(sample.microsecondTimestamp)
          ? sample.microsecondTimestamp / 1e6
          : written * stepSec
      const keep = pendingRgba === null || ts + 0.002 >= nextSampleTs
      if (!keep) {
        sample.close()
        continue
      }

      if (written >= plan.maxFrames - 1) {
        sample.close()
        break
      }

      sample.draw(ctx, 0, 0, plan.outW, plan.outH)
      sample.close()
      const rgba = ctx.getImageData(0, 0, plan.outW, plan.outH).data

      if (pendingRgba !== null) {
        const deltaMs = (ts - pendingTs) * 1000
        const delayMs = Number.isFinite(deltaMs) && deltaMs >= 20 ? deltaMs : plan.delayMs
        flushFrame(pendingRgba, delayMs)
        if (written % 3 === 0) {
          const pct = Math.min(95, 5 + Math.round((written / estFrames) * 90))
          onProgress(pct, 'Converting to GIF...')
        }
      }

      pendingRgba = rgba
      pendingTs = ts
      nextSampleTs = ts + stepSec
    }

    if (pendingRgba !== null) {
      flushFrame(pendingRgba, plan.delayMs)
    }

    if (written === 0) {
      throw new Error('Could not decode any frames for GIF conversion')
    }

    gif.finish()
    return {
      bytes: gif.bytes(),
      outW: plan.outW,
      outH: plan.outH,
      frameCount: written,
    }
  } finally {
    input.dispose()
  }
}

export async function encodeMp4BlobToGif(
  videoBlob: Blob,
  onProgress: (pct: number, stage: string) => void,
): Promise<Blob> {
  const pass1 = await renderGifPass(videoBlob, undefined, onProgress)
  if (pass1.bytes.byteLength <= X_GIF_MAX_BYTES) {
    onProgress(100, 'GIF ready')
    return new Blob([pass1.bytes], { type: 'image/gif' })
  }

  // Rare long/noisy GIF exceeded X's 15 MB upload cap — re-encode cleanly smaller
  // so it still uploads to X as a native animated GIF.
  onProgress(10, 'Optimizing GIF size...')
  const smallerMaxDim = Math.max(200, Math.round(Math.max(pass1.outW, pass1.outH) * 0.72))
  const pass2 = await renderGifPass(videoBlob, { maxDim: smallerMaxDim, maxFps: 12 }, onProgress)
  onProgress(100, 'GIF ready')
  return new Blob([pass2.bytes], { type: 'image/gif' })
}
