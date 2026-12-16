// Strict client + server content moderation for public bug reports & feature
// suggestions. Designed to prevent profanity, slurs, harassment, and abusive
// messages from ever reaching the /admin inbox while avoiding false positives
// on normal technical bug descriptions.

export interface ModerationResult {
  ok: boolean
  reason?: string
}

export const MODERATION_REJECTION_MESSAGE =
  'Please keep feedback respectful and constructive — rude or abusive messages are not accepted.'

const LEET_MAP: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '8': 'b',
  '@': 'a',
  '$': 's',
  '!': 'i',
  '+': 't',
}

function stripUrls(input: string): string {
  return input.replace(/https?:\/\/\S+/gi, ' ')
}

const URL_SYMBOL_LEET_MAP: Record<string, string> = {
  '@': 'a',
  '$': 's',
  '!': 'i',
  '+': 't',
}

/**
 * Extract alphabetic words from any embedded `http(s)://...` URLs so abusive
 * hostnames/paths/queries (e.g. `https://evil.example/fuck-you-kys`) are caught
 * without applying digit `LEET_MAP` (`0-9`) to random base64/numeric video IDs.
 */
function extractUrlModerationWords(input: string): string {
  const urls = input.match(/https?:\/\/\S+/gi)
  if (!urls || urls.length === 0) return ''

  const chunks: string[] = []
  for (const rawUrl of urls) {
    let decoded = rawUrl
    for (let pass = 0; pass < 2; pass++) {
      try {
        const next = decodeURIComponent(decoded)
        if (next === decoded) break
        decoded = next
      } catch {
        break
      }
    }
    const withoutScheme = decoded
      .replace(/^https?:\/\//i, '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f\u200b-\u200f\u2060\ufeff]/g, '')
      .toLowerCase()

    let mapped = ''
    for (const ch of withoutScheme) {
      mapped += URL_SYMBOL_LEET_MAP[ch] ?? ch
    }
    // Split on non-ASCII-letters (including digits) so base64/numeric IDs like
    // `?v=5p1c_99` never turn digits into false-positive words, while actual
    // alphabetic words separated by `/`, `-`, `_`, `.`, `?`, `=`, `&` stay intact.
    const words = mapped
      .replace(/([a-z])[*]+(?=[a-z])/g, '$1')
      .replace(/[^a-z]+/g, ' ')
      .replace(/([a-z])\1{2,}/g, '$1$1')
      .trim()
    if (words) chunks.push(words)
  }
  return chunks.join(' ')
}

function normalizeForModeration(input: string): string {
  const withoutUrls = stripUrls(input)
  const decomp = withoutUrls
    .normalize('NFKD')
    .replace(/[\u0300-\u036f\u200b-\u200f\u2060\ufeff]/g, '')
    .toLowerCase()

  let mapped = ''
  for (const ch of decomp) {
    mapped += LEET_MAP[ch] ?? ch
  }

  // Collapse intra-word censor symbols like f*ck, s.h.i.t, b_i_t_c_h
  const deMasked = mapped.replace(/([a-z])[*_.\-/\\]+(?=[a-z])/g, '$1')
  // Collapse 3+ repeated letters (fuuuuuck -> fuuck, stuuupid -> stuupid)
  return deMasked.replace(/([a-z])\1{2,}/g, '$1$1')
}

function collapseSpacedLetters(normalized: string): string {
  // Turns "f u c k you" or "k y s" into "fuck you" / "kys"
  return normalized.replace(/\b(?:[a-z]\s+){2,}[a-z]\b/g, (m) => m.replace(/\s+/g, ''))
}

function collapseDoubles(s: string): string {
  return s.replace(/([a-z])\1+/g, '$1')
}

// Word-boundary matched terms (exact / normalized words, never matching inside benign words)
const BLOCKED_WORDS: RegExp[] = [
  // Profanity & obscenities
  /\bf+u+c+k+(?:e+r+|i+n+g*|e+d+|s+|t+a+r+d+)?\b/i,
  /\bf+c+k+(?:i+n+g*|e+r+|s+)?\b/i,
  /\bm+o+t+h+e+r+f+u+c+k+\w*\b/i,
  /\bs+h+i+t+(?:t+y+|h+e+a+d+|h+o+l+e+|s+|t+i+n+g+)?\b/i,
  /\bb+i+t+c+h+(?:e+s+|y+|i+n+g+)?\b/i,
  /\ba+s+s+h+o+l+e+s?\b/i,
  /\bb+a+s+t+a+r+d+s?\b/i,
  /\bd+i+c+k+(?:h+e+a+d+|s+)?\b/i,
  /\bc+u+n+t+s?\b/i,
  /\bp+u+s+s+y+\b/i,
  /\bw+h+o+r+e+s?\b/i,
  /\bs+l+u+t+s?\b/i,
  /\bc+o+c+k+s+u+c+k+\w*\b/i,
  /\bd+o+u+c+h+e+(?:b+a+g+)?s?\b/i,
  /\bp+r+i+c+k+s?\b/i,
  /\bw+a+n+k+e+r+s?\b/i,
  /\bt+w+a+t+s?\b/i,
  /\bs+t+f+u+\b/i,
  /\bg+t+f+o+\b/i,
  /\bk+y+s+\b/i,

  // Slurs & hate speech
  /\bn+i+g+g+(?:e+r+|a+)s?\b/i,
  /\bf+a+g+(?:g+o+t+)?s?\b/i,
  /\br+e+t+a+r+d+(?:e+d+|s+)?\b/i,
  /\bk+i+k+e+s?\b/i,
  /\bs+p+i+c+s?\b/i,
  /\bc+h+i+n+k+s?\b/i,
  /\bt+r+a+n+n+(?:y+|i+e+s+)\b/i,
  /\bp+a+k+i+s?\b/i,
  /\bn+a+z+i+s?\b/i,

  // Personal insults & toxic harassment
  /\bi+d+i+o+t+(?:i+c+|s+)?\b/i,
  /\bm+o+r+o+n+(?:i+c+|s+)?\b/i,
  /\bi+m+b+e+c+i+l+e+s?\b/i,
  /\bl+o+s+e+r+s?\b/i,
  /\bp+a+t+h+e+t+i+c+\b/i,
  /\bd+u+m+b+a+s+s+\w*\b/i,
  /\bs+c+u+m+(?:b+a+g+)?s?\b/i,
  /\bs+t+u+p+i+d+\b/i,
  /\bg+a+r+b+a+g+e+\b/i,
  /\bt+r+a+s+h+\b/i,
  /\bw+o+r+t+h+l+e+s+s+\b/i,
  /\bu+s+e+l+e+s+s+\b/i,
  /\bs+c+a+m+(?:m+e+r+)?s?\b/i,
  /\bc+l+o+w+n+s?\b/i,

  // Common Roman-Urdu abusive terms
  /\bb+h+e+n+c+h+o+d+\b/i,
  /\bm+a+d+a+r+c+h+o+d+\b/i,
  /\bc+h+u+t+i+y+a+\b/i,
  /\bh+a+r+a+m+i+\b/i,
  /\bk+u+t+t+(?:a+|e+|y+)\b/i,
  /\bk+a+m+i+n+(?:a+|e+|y+)\b/i,
  /\bg+a+n+d+u+\b/i,
  /\bl+a+n+a+t+\b/i,
]

// Multi-word hostile / threatening phrases
const BLOCKED_PHRASES: RegExp[] = [
  /\bkill\s+(?:your\s*self|urself|u)\b/i,
  /\bgo\s+die\b/i,
  /\bhope\s+you\s+die\b/i,
  /\byou\s+(?:suck|are\s+awful|are\s+horrible|are\s+terrible|are\s+the\s+worst)\b/i,
  /\bthis\s+(?:site|app|tool)\s+(?:sucks|is\s+crap|is\s+awful|is\s+horrible|is\s+terrible|is\s+the\s+worst)\b/i,
  /\bpiece\s+of\s+(?:crap|junk|rubbish)\b/i,
  /\bwaste\s+of\s+(?:time|space)\b/i,
  /\bshut\s+up\b/i,
  /\bhate\s+(?:you|this|your)\b/i,
]

/**
 * Checks user-submitted text for profanity, slurs, harassment, threats, or
 * aggressive all-caps shouting. Safe to call in both browser and Node.js.
 */
export function checkFeedbackRespectful(raw: string): ModerationResult {
  const text = (raw || '').trim()
  if (!text) return { ok: true }

  // Check aggressive all-caps rage (ignore short technical strings like "4K MP4 HDR")
  const letters = stripUrls(text).replace(/[^a-zA-Z]/g, '')
  if (letters.length >= 28) {
    const upperCount = (letters.match(/[A-Z]/g) || []).length
    if (upperCount / letters.length >= 0.85) {
      return { ok: false, reason: MODERATION_REJECTION_MESSAGE }
    }
  }

  const normalized = normalizeForModeration(text)
  const urlWords = extractUrlModerationWords(text)
  const candidates = [
    normalized,
    collapseSpacedLetters(normalized),
    collapseDoubles(normalized),
    collapseDoubles(collapseSpacedLetters(normalized)),
    ...(urlWords ? [urlWords, collapseDoubles(urlWords)] : []),
  ]

  for (const candidate of candidates) {
    for (const re of BLOCKED_WORDS) {
      if (re.test(candidate)) {
        return { ok: false, reason: MODERATION_REJECTION_MESSAGE }
      }
    }
    for (const re of BLOCKED_PHRASES) {
      if (re.test(candidate)) {
        return { ok: false, reason: MODERATION_REJECTION_MESSAGE }
      }
    }
  }

  return { ok: true }
}
