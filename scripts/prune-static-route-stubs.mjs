// Removes unused Next.js App Router client chunk stubs for server-only routes
// (`.next/static/chunks/app/api/**` and `.next/static/chunks/app/admin/**`).
//
// Next.js emits identical 203-byte dummy files (`{4441:()=>{}}` with a deterministic
// content hash) for every `route.ts` and pure Server Component `page.tsx`, even though
// browsers never load them. Deleting them at build time prevents unauthenticated
// route-existence enumeration via `/_next/static/chunks/app/...`.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const appChunksDir = path.join(ROOT, '.next', 'static', 'chunks', 'app')

for (const sub of ['api', 'admin']) {
  const target = path.join(appChunksDir, sub)
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true })
  }
}
