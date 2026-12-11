// Local mode: run the ingestor, enricher and MCP server together on your own
// machine (no VPS, no HTTPS). Settings come from .env (see .env.sample).
// Without MCP_TOKENS it makes a token, saves it in DATA_DIR and prints how to
// connect Claude Code.
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from './db.js'

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
const env = { ...process.env }
const port = env.MCP_PORT || '3333'
if (!env.MCP_TOKENS) {
  const file = path.join(DATA_DIR, 'local-token')
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(24).toString('hex'), { mode: 0o600 })
  env.MCP_TOKENS = `me:${fs.readFileSync(file, 'utf8').trim()}`
  console.log(`\nConnect Claude Code (run once, in another terminal):\n  claude mcp add -s user --transport http whatsapp http://127.0.0.1:${port}/mcp --header "Authorization: Bearer ${env.MCP_TOKENS.slice(3)}"\n`)
}

const children = ['ingest', 'enrich', 'mcp'].map((name) =>
  spawn(process.execPath, [path.join(import.meta.dirname, `${name}.js`)], { env, stdio: 'inherit' }))
const stop = (code = 0) => { for (const c of children) c.kill(); process.exit(code) }
for (const c of children) c.on('exit', (code) => { if (code) stop(code) })
process.on('SIGINT', () => stop())
process.on('SIGTERM', () => stop())
