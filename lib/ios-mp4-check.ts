// Conservative zero-dependency MP4 / H.264 inspector for iPhone Photos import.
//
// Returns `true` ONLY when a Blob is already an iOS-Photos-safe progressive MP4:
//   1. `ftyp` major brand is `isom` or `mp42` (rejects `iso5` GIF MP4s, `dash`, etc.)
//   2. Non-fragmented (`moov` present, zero `moof` or `mvex` boxes)
//   3. Single video track with `avc1` sample entry, even dimensions, non-empty `stsz`,
//      orthogonal 1:1 `tkhd` matrix (no container-level anamorphic stretch),
//      `pasp` (if present) == 1:1, `colr` (if present) == limited range SDR
//   4. `avcC` SPS is 8-bit 4:2:0 progressive H.264 (Baseline/Main/High, profile 66/77/100)
//      with VUI `SAR 1:1` and `video_full_range_flag == 0` (standard `yuv420p`, NOT `yuvj420p`)
//   5. Audio track (if present) is `mp4a` MPEG-4/MPEG-2 AAC (`0x40` / `0x67`)
//
// Reads only box headers + `moov` metadata slices (never copies `mdat` into memory)
// and fails closed (`false`) on any ambiguity so WebCodecs re-encodes anything unusual.

const ALLOWED_MAJOR_BRANDS = new Set(['isom', 'mp42'])
const ALLOWED_AVC_PROFILES = new Set([66, 77, 100]) // Baseline, Main, High (8-bit 4:2:0)
const MAX_MOOV_BYTES = 32 * 1024 * 1024

const AVC_SAR_IDC_TABLE: Record<number, [number, number]> = {
  1: [1, 1],
  2: [12, 11],
  3: [10, 11],
  4: [16, 11],
  5: [40, 33],
  6: [24, 11],
  7: [20, 11],
  8: [32, 11],
  9: [80, 33],
  10: [18, 11],
  11: [15, 11],
  12: [64, 33],
  13: [160, 99],
  14: [4, 3],
  15: [3, 2],
  16: [2, 1],
}

class BitReader {
  private bytePos = 0
  private bitPos = 0
  private readonly data: Uint8Array
  constructor(data: Uint8Array) {
    this.data = data
  }

  readBits(n: number): number {
    let val = 0
    for (let i = 0; i < n; i++) {
      if (this.bytePos >= this.data.length) throw new Error('SPS EOF')
      const bit = (this.data[this.bytePos] >>> (7 - this.bitPos)) & 1
      val = (val * 2) + bit
      this.bitPos++
      if (this.bitPos === 8) {
        this.bitPos = 0
        this.bytePos++
      }
    }
    return val
  }

  skipBits(n: number): void {
    const totalBits = this.bytePos * 8 + this.bitPos + n
    if (totalBits > this.data.length * 8) throw new Error('SPS EOF')
    this.bytePos = Math.floor(totalBits / 8)
    this.bitPos = totalBits % 8
  }

  readUe(): number {
    let leadingZeros = 0
    while (this.readBits(1) === 0) {
      leadingZeros++
      if (leadingZeros > 31) throw new Error('Bad Exp-Golomb')
    }
    if (leadingZeros === 0) return 0
    return ((1 << leadingZeros) - 1) + this.readBits(leadingZeros)
  }

  readSe(): number {
    const codeNum = this.readUe()
    const mag = Math.ceil(codeNum / 2)
    return (codeNum & 1) === 1 ? mag : -mag
  }
}

function unescapeRbsp(nal: Uint8Array): Uint8Array {
  const out: number[] = []
  for (let i = 0; i < nal.length; i++) {
    if (i + 2 < nal.length && nal[i] === 0 && nal[i + 1] === 0 && nal[i + 2] === 3) {
      out.push(0, 0)
      i += 2
    } else {
      out.push(nal[i])
    }
  }
  return new Uint8Array(out)
}

export interface AvcSpsCheck {
  profileIdc: number
  chromaFormatIdc: number
  bitDepthLuma: number
  bitDepthChroma: number
  frameMbsOnly: boolean
  sarNum: number
  sarDen: number
  fullRange: boolean
  transferCharacteristics: number
  matrixCoefficients: number
}

export function parseAvcSpsForIos(spsNal: Uint8Array): AvcSpsCheck | null {
  try {
    const rbsp = unescapeRbsp(spsNal)
    if (rbsp.length < 4) return null
    const br = new BitReader(rbsp)
    br.skipBits(3) // forbidden_zero_bit + nal_ref_idc
    const nalType = br.readBits(5)
    if (nalType !== 7) return null

    const profileIdc = br.readBits(8)
    br.skipBits(8) // constraint flags
    br.skipBits(8) // level_idc
    br.readUe() // seq_parameter_set_id

    let chromaFormatIdc = 1
    let separateColourPlaneFlag = 0
    let bitDepthLumaMinus8 = 0
    let bitDepthChromaMinus8 = 0

    if (
      profileIdc === 100 || profileIdc === 110 || profileIdc === 122 ||
      profileIdc === 244 || profileIdc === 44 || profileIdc === 83 ||
      profileIdc === 86 || profileIdc === 118 || profileIdc === 128 ||
      profileIdc === 138 || profileIdc === 139 || profileIdc === 134
    ) {
      chromaFormatIdc = br.readUe()
      if (chromaFormatIdc === 3) {
        separateColourPlaneFlag = br.readBits(1)
      }
      bitDepthLumaMinus8 = br.readUe()
      bitDepthChromaMinus8 = br.readUe()
      br.skipBits(1) // qpprime_y_zero_transform_bypass_flag
      const seqScalingMatrixPresent = br.readBits(1)
      if (seqScalingMatrixPresent) {
        const count = chromaFormatIdc !== 3 ? 8 : 12
        for (let i = 0; i < count; i++) {
          if (br.readBits(1)) {
            const listSize = i < 6 ? 16 : 64
            let lastScale = 8
            let nextScale = 8
            for (let j = 0; j < listSize; j++) {
              if (nextScale !== 0) {
                const delta = br.readSe()
                nextScale = (lastScale + delta + 256) % 256
              }
              lastScale = nextScale === 0 ? lastScale : nextScale
            }
          }
        }
      }
    }

    if (separateColourPlaneFlag !== 0) return null

    br.readUe() // log2_max_frame_num_minus4
    const picOrderCntType = br.readUe()
    if (picOrderCntType === 0) {
      br.readUe()
    } else if (picOrderCntType === 1) {
      br.skipBits(1)
      br.readSe()
      br.readSe()
      const n = br.readUe()
      for (let i = 0; i < n; i++) br.readSe()
    }
    br.readUe() // max_num_ref_frames
    br.skipBits(1) // gaps_in_frame_num_value_allowed_flag
    br.readUe() // pic_width_in_mbs_minus1
    br.readUe() // pic_height_in_map_units_minus1
    const frameMbsOnlyFlag = br.readBits(1)
    if (!frameMbsOnlyFlag) br.skipBits(1)
    br.skipBits(1) // direct_8x8_inference_flag
    if (br.readBits(1)) {
      // frame_cropping_flag
      br.readUe(); br.readUe(); br.readUe(); br.readUe()
    }

    let sarNum = 1
    let sarDen = 1
    let fullRange = false
    let transferCharacteristics = 2
    let matrixCoefficients = 2

    const vuiPresent = br.readBits(1)
    if (vuiPresent) {
      if (br.readBits(1)) {
        // aspect_ratio_info_present_flag
        const idc = br.readBits(8)
        if (idc === 255) {
          sarNum = br.readBits(16)
          sarDen = br.readBits(16)
        } else if (idc !== 0) {
          const entry = AVC_SAR_IDC_TABLE[idc]
          if (!entry) return null
          sarNum = entry[0]
          sarDen = entry[1]
        }
      }
      if (br.readBits(1)) {
        // overscan_info_present_flag
        br.skipBits(1)
      }
      if (br.readBits(1)) {
        // video_signal_type_present_flag
        br.skipBits(3) // video_format
        fullRange = br.readBits(1) === 1
        if (br.readBits(1)) {
          // colour_description_present_flag
          br.skipBits(8) // colour_primaries
          transferCharacteristics = br.readBits(8)
          matrixCoefficients = br.readBits(8)
        }
      }
    }

    return {
      profileIdc,
      chromaFormatIdc,
      bitDepthLuma: 8 + bitDepthLumaMinus8,
      bitDepthChroma: 8 + bitDepthChromaMinus8,
      frameMbsOnly: frameMbsOnlyFlag === 1,
      sarNum,
      sarDen,
      fullRange,
      transferCharacteristics,
      matrixCoefficients,
    }
  } catch {
    return null
  }
}

function ascii4(buf: Uint8Array, offset: number): string {
  return String.fromCharCode(buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3])
}

interface BoxView {
  type: string
  headerSize: number
  start: number
  end: number
  contentStart: number
  contentEnd: number
}

function iterBoxes(buf: Uint8Array, start: number, end: number): BoxView[] | null {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const out: BoxView[] = []
  let pos = start
  while (pos < end) {
    if (pos + 8 > end) return null
    const sz32 = view.getUint32(pos, false)
    const type = ascii4(buf, pos + 4)
    let headerSize = 8
    let boxSize = sz32
    if (sz32 === 1) {
      if (pos + 16 > end) return null
      const hi = view.getUint32(pos + 8, false)
      const lo = view.getUint32(pos + 12, false)
      boxSize = hi * 4294967296 + lo
      headerSize = 16
    } else if (sz32 === 0) {
      boxSize = end - pos
    }
    if (boxSize < headerSize || pos + boxSize > end) return null
    out.push({
      type,
      headerSize,
      start: pos,
      end: pos + boxSize,
      contentStart: pos + headerSize,
      contentEnd: pos + boxSize,
    })
    pos += boxSize
  }
  return out
}

function readDescriptorLen(buf: Uint8Array, posRef: { pos: number }, end: number): number | null {
  let val = 0
  for (let i = 0; i < 4; i++) {
    if (posRef.pos >= end) return null
    const b = buf[posRef.pos++]
    val = (val << 7) | (b & 0x7f)
    if ((b & 0x80) === 0) return val
  }
  return val
}

function checkEsdsIsAac(buf: Uint8Array, start: number, end: number): boolean {
  if (start + 5 > end) return false
  const posRef = { pos: start + 4 } // version + flags
  if (buf[posRef.pos++] !== 0x03) return false // ES_DescrTag
  if (readDescriptorLen(buf, posRef, end) === null) return false
  if (posRef.pos + 3 > end) return false
  posRef.pos += 2 // ES_ID
  const flags = buf[posRef.pos++]
  if (flags & 0x80) posRef.pos += 2
  if (flags & 0x40) {
    if (posRef.pos >= end) return false
    const urlLen = buf[posRef.pos++]
    posRef.pos += urlLen
  }
  if (flags & 0x20) posRef.pos += 2
  if (posRef.pos >= end || buf[posRef.pos++] !== 0x04) return false // DecoderConfigDescrTag
  if (readDescriptorLen(buf, posRef, end) === null) return false
  if (posRef.pos >= end) return false
  const oti = buf[posRef.pos]
  return oti === 0x40 || oti === 0x67
}

function checkAvcCBox(buf: Uint8Array, start: number, end: number): boolean {
  if (end - start < 8) return false
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  if (buf[start] !== 1) return false // configurationVersion === 1
  const numSps = buf[start + 5] & 0x1f
  if (numSps < 1) return false
  let pos = start + 6
  let firstSps: Uint8Array | null = null
  for (let i = 0; i < numSps; i++) {
    if (pos + 2 > end) return false
    const len = view.getUint16(pos, false)
    pos += 2
    if (len < 4 || pos + len > end) return false
    if (i === 0) firstSps = buf.subarray(pos, pos + len)
    pos += len
  }
  if (pos >= end) return false
  const numPps = buf[pos++]
  if (numPps < 1) return false
  for (let i = 0; i < numPps; i++) {
    if (pos + 2 > end) return false
    const len = view.getUint16(pos, false)
    pos += 2
    if (len < 1 || pos + len > end) return false
    pos += len
  }
  if (!firstSps) return false
  const sps = parseAvcSpsForIos(firstSps)
  if (!sps) return false
  if (!ALLOWED_AVC_PROFILES.has(sps.profileIdc)) return false
  if (sps.chromaFormatIdc !== 1) return false
  if (sps.bitDepthLuma !== 8 || sps.bitDepthChroma !== 8) return false
  if (!sps.frameMbsOnly) return false
  if (sps.sarNum <= 0 || sps.sarNum !== sps.sarDen) return false
  if (sps.fullRange) return false // Reject yuvj420p full-range!
  if (sps.transferCharacteristics === 16 || sps.transferCharacteristics === 18) return false // Reject PQ/HLG HDR
  if (sps.matrixCoefficients === 0) return false // Reject GBR
  return true
}

function checkMoovBuffer(moov: Uint8Array): boolean {
  const view = new DataView(moov.buffer, moov.byteOffset, moov.byteLength)
  const topBoxes = iterBoxes(moov, 0, moov.length)
  if (!topBoxes) return false
  // Fragmented MP4 indicator inside moov
  if (topBoxes.some((b) => b.type === 'mvex')) return false

  const traks = topBoxes.filter((b) => b.type === 'trak')
  if (traks.length === 0) return false

  let videoTracks = 0
  let audioTracks = 0

  for (const trak of traks) {
    const trakChildren = iterBoxes(moov, trak.contentStart, trak.contentEnd)
    if (!trakChildren) return false

    const tkhd = trakChildren.find((b) => b.type === 'tkhd')
    const mdia = trakChildren.find((b) => b.type === 'mdia')
    if (!tkhd || !mdia) return false

    // Parse tkhd (ISO/IEC 14496-12 §8.3.2.2):
    // v0: 4(ver/flags) + 4(ctime) + 4(mtime) + 4(id) + 4(res) + 4(dur) + 8(res) + 2(layer) + 2(alt) + 2(vol) + 2(res) = 40 -> matrix[36] -> width(4) + height(4) = 84
    // v1: 4(ver/flags) + 8(ctime) + 8(mtime) + 4(id) + 4(res) + 8(dur) + 8(res) + 2(layer) + 2(alt) + 2(vol) + 2(res) = 52 -> matrix[36] -> width(4) + height(4) = 96
    if (tkhd.contentEnd - tkhd.contentStart < 84) return false
    const tkhdVer = moov[tkhd.contentStart]
    const minTkhdLen = tkhdVer === 1 ? 96 : 84
    if (tkhd.contentEnd - tkhd.contentStart < minTkhdLen) return false
    const matrixOffset = tkhd.contentStart + (tkhdVer === 1 ? 52 : 40)
    const widthOffset = matrixOffset + 36
    if (widthOffset + 8 > tkhd.contentEnd) return false

    // Fixed-point 16.16 matrix [a, b, u, c, d, v, x, y, w] (u, v, w are 2.30)
    const mA = view.getInt32(matrixOffset, false) / 65536
    const mB = view.getInt32(matrixOffset + 4, false) / 65536
    const mU = view.getInt32(matrixOffset + 8, false)
    const mC = view.getInt32(matrixOffset + 12, false) / 65536
    const mD = view.getInt32(matrixOffset + 16, false) / 65536
    const mV = view.getInt32(matrixOffset + 20, false)
    const mW = view.getInt32(matrixOffset + 32, false)
    const tkhdWidth = view.getUint32(widthOffset, false) / 65536
    const tkhdHeight = view.getUint32(widthOffset + 4, false) / 65536

    const mdiaChildren = iterBoxes(moov, mdia.contentStart, mdia.contentEnd)
    if (!mdiaChildren) return false
    const hdlr = mdiaChildren.find((b) => b.type === 'hdlr')
    const minf = mdiaChildren.find((b) => b.type === 'minf')
    if (!hdlr || !minf || hdlr.contentStart + 12 > hdlr.contentEnd) return false

    const handlerType = ascii4(moov, hdlr.contentStart + 8)
    const minfChildren = iterBoxes(moov, minf.contentStart, minf.contentEnd)
    if (!minfChildren) return false
    const stbl = minfChildren.find((b) => b.type === 'stbl')
    if (!stbl) return false
    const stblChildren = iterBoxes(moov, stbl.contentStart, stbl.contentEnd)
    if (!stblChildren) return false
    const stsd = stblChildren.find((b) => b.type === 'stsd')
    if (!stsd || stsd.contentStart + 8 > stsd.contentEnd) return false
    const entryCount = view.getUint32(stsd.contentStart + 4, false)
    if (entryCount !== 1) return false
    const entries = iterBoxes(moov, stsd.contentStart + 8, stsd.contentEnd)
    if (!entries || entries.length < 1) return false
    const entry = entries[0]

    if (handlerType === 'vide') {
      videoTracks++
      if (videoTracks > 1) return false
      if (entry.type !== 'avc1') return false
      if (entry.contentStart + 78 > entry.contentEnd) return false

      // Verify orthogonal unit-scale rotation matrix (identity or 90/180/270 deg)
      if (mU !== 0 || mV !== 0 || mW !== 0x40000000) return false
      const col1 = Math.abs(mA) + Math.abs(mC)
      const col2 = Math.abs(mB) + Math.abs(mD)
      const ortho = Math.abs(mA * mB + mC * mD)
      if (Math.abs(col1 - 1) > 0.001 || Math.abs(col2 - 1) > 0.001 || ortho > 0.001) return false

      const codedW = view.getUint16(entry.contentStart + 24, false)
      const codedH = view.getUint16(entry.contentStart + 26, false)
      if (codedW < 16 || codedH < 16 || codedW % 2 !== 0 || codedH % 2 !== 0) return false

      // Reject container-level anamorphic tkhd width/height mismatch
      if (tkhdWidth > 0 && tkhdHeight > 0) {
        const directMatch = Math.abs(tkhdWidth - codedW) <= 1 && Math.abs(tkhdHeight - codedH) <= 1
        const rotatedMatch = Math.abs(mB) > 0.9 && Math.abs(tkhdWidth - codedH) <= 1 && Math.abs(tkhdHeight - codedW) <= 1
        if (!directMatch && !rotatedMatch) return false
      }

      // Check sample count > 0
      const stsz = stblChildren.find((b) => b.type === 'stsz' || b.type === 'stz2')
      if (!stsz || stsz.contentStart + 12 > stsz.contentEnd) return false
      const sampleCount = view.getUint32(stsz.contentStart + 8, false)
      if (sampleCount < 1) return false

      const avcChildren = iterBoxes(moov, entry.contentStart + 78, entry.contentEnd)
      if (!avcChildren) return false

      const avcC = avcChildren.find((b) => b.type === 'avcC')
      if (!avcC || !checkAvcCBox(moov, avcC.contentStart, avcC.contentEnd)) return false

      const pasp = avcChildren.find((b) => b.type === 'pasp')
      if (pasp) {
        if (pasp.contentStart + 8 > pasp.contentEnd) return false
        const hSpacing = view.getUint32(pasp.contentStart, false)
        const vSpacing = view.getUint32(pasp.contentStart + 4, false)
        if (hSpacing === 0 || hSpacing !== vSpacing) return false
      }

      const colr = avcChildren.find((b) => b.type === 'colr')
      if (colr) {
        if (colr.contentStart + 4 > colr.contentEnd) return false
        const colrType = ascii4(moov, colr.contentStart)
        if (colrType === 'nclx') {
          if (colr.contentStart + 11 > colr.contentEnd) return false
          const transfer = view.getUint16(colr.contentStart + 6, false)
          const matrix = view.getUint16(colr.contentStart + 8, false)
          const fullRange = (moov[colr.contentStart + 10] & 0x80) !== 0
          if (fullRange || transfer === 16 || transfer === 18 || matrix === 0) return false
        }
      }
    } else if (handlerType === 'soun') {
      audioTracks++
      if (audioTracks > 1) return false
      if (entry.type !== 'mp4a') return false
      if (entry.contentStart + 28 > entry.contentEnd) return false
      const version = view.getUint16(entry.contentStart + 8, false)
      const audioHeaderLen = version === 1 ? 44 : version === 2 ? 64 : 28
      if (entry.contentStart + audioHeaderLen > entry.contentEnd) return false
      const audioChildren = iterBoxes(moov, entry.contentStart + audioHeaderLen, entry.contentEnd)
      if (!audioChildren) return false
      let esds = audioChildren.find((b) => b.type === 'esds')
      if (!esds) {
        const wave = audioChildren.find((b) => b.type === 'wave')
        if (wave) {
          const waveChildren = iterBoxes(moov, wave.contentStart, wave.contentEnd)
          esds = waveChildren?.find((b) => b.type === 'esds')
        }
      }
      if (!esds || !checkEsdsIsAac(moov, esds.contentStart, esds.contentEnd)) return false
    }
  }

  return videoTracks === 1
}

export async function isIosPhotosCompatibleMp4(blob: Blob): Promise<boolean> {
  try {
    const size = blob.size
    if (size < 64) return false

    let pos = 0
    let sawFtyp = false
    let moovOffset = -1
    let moovContentStart = -1
    let moovContentSize = -1

    while (pos < size) {
      if (pos + 8 > size) return false
      const hdrBuf = new Uint8Array(await blob.slice(pos, Math.min(size, pos + 16)).arrayBuffer())
      if (hdrBuf.length < 8) return false
      const view = new DataView(hdrBuf.buffer, hdrBuf.byteOffset, hdrBuf.byteLength)
      const sz32 = view.getUint32(0, false)
      const type = ascii4(hdrBuf, 4)
      let headerSize = 8
      let boxSize = sz32
      if (sz32 === 1) {
        if (hdrBuf.length < 16) return false
        boxSize = view.getUint32(8, false) * 4294967296 + view.getUint32(12, false)
        headerSize = 16
      } else if (sz32 === 0) {
        boxSize = size - pos
      }
      if (boxSize < headerSize || pos + boxSize > size) return false

      if (pos === 0) {
        if (type !== 'ftyp' || boxSize - headerSize < 8) return false
        const ftypPayload = new Uint8Array(await blob.slice(pos + headerSize, pos + headerSize + 8).arrayBuffer())
        const majorBrand = ascii4(ftypPayload, 0)
        if (!ALLOWED_MAJOR_BRANDS.has(majorBrand)) return false
        sawFtyp = true
      } else if (type === 'moof') {
        // Fragmented MP4 — never skip re-encode
        return false
      } else if (type === 'moov') {
        if (moovOffset !== -1) return false
        const contentSize = boxSize - headerSize
        if (contentSize <= 0 || contentSize > MAX_MOOV_BYTES) return false
        moovOffset = pos
        moovContentStart = pos + headerSize
        moovContentSize = contentSize
      }

      pos += boxSize
    }

    if (!sawFtyp || moovContentStart < 0 || moovContentSize <= 0) return false
    const moovBytes = new Uint8Array(
      await blob.slice(moovContentStart, moovContentStart + moovContentSize).arrayBuffer(),
    )
    return checkMoovBuffer(moovBytes)
  } catch {
    return false
  }
}
