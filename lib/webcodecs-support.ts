// Lightweight WebCodecs / WebGPU capability detection.
// Kept separate from `lib/webcodecs-processor.ts` so main-thread components
// (`GrabberApp`, `UploadPanel`) never pull `mediabunny` or subtitle fonts into
// the initial page JS bundle.

/** Feature-detect WebCodecs video encode + decode support. */
export async function isWebCodecsSupported(): Promise<boolean> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') {
    console.warn('[webcodecs] VideoEncoder/VideoDecoder not in window')
    return false
  }
  const codecs = ['avc1.640028', 'avc1.4d401e', 'avc1.42E01E', 'avc1.64001f']
  try {
    let encodeOk: string | null = null
    for (const codec of codecs) {
      try {
        const res = await VideoEncoder.isConfigSupported({
          codec, width: 720, height: 1280, framerate: 30, bitrate: 5_000_000,
        })
        if (res.supported) { encodeOk = codec; break }
      } catch {}
    }
    let decodeOk: string | null = null
    for (const codec of codecs) {
      try {
        const res = await VideoDecoder.isConfigSupported({ codec })
        if (res.supported) { decodeOk = codec; break }
      } catch {}
    }
    if (!encodeOk || !decodeOk) {
      console.warn(`[webcodecs] no H.264 profile worked — encode=${encodeOk} decode=${decodeOk}`)
      return false
    }
    console.log(`[webcodecs] ok: encode=${encodeOk} decode=${decodeOk}`)
    return true
  } catch (e: any) {
    console.warn('[webcodecs] detection threw:', e?.message || e)
    return false
  }
}

/** Feature-detect WebGPU with importExternalTexture support. */
export async function isWebGpuSupported(): Promise<boolean> {
  try {
    const nav = globalThis.navigator as Navigator & { gpu?: { requestAdapter: (opts?: unknown) => Promise<unknown> } }
    if (!nav?.gpu) {
      return false
    }
    const adapter = await nav.gpu.requestAdapter()
    return !!adapter
  } catch {
    return false
  }
}
