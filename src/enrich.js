// Enricher: turns saved media into searchable text.
//   voice notes / audio -> transcript (OpenAI, Groq or ElevenLabs speech-to-text)
//   images              -> description + any visible text (Claude)
// Rows wait as enrich_status='pending' until the needed key is configured,
// so adding a key later backfills everything.
import Anthropic from '@anthropic-ai/sdk'
import fs from 'node:fs'
import path from 'node:path'
import { mediaFile, openDb, setKv } from './db.js'

const db = openDb()
const SINCE_DAYS = Number(process.env.ENRICH_SINCE_DAYS || 60)
const MAX_ATTEMPTS = 3

const TRANSCRIBE = (process.env.TRANSCRIBE_PROVIDER || '').toLowerCase() // openai | groq | elevenlabs
const IMAGE_MODEL = process.env.IMAGE_MODEL || 'claude-opus-5-5'
// Keys not scoped to one workspace must name it: ANTHROPIC_WORKSPACE_ID=wrkspc_...
const WORKSPACE = process.env.ANTHROPIC_WORKSPACE_ID
const anthropic = process.env.ANTHROPIC_API_KEY
  ? new Anthropic(WORKSPACE ? { defaultHeaders: { 'anthropic-workspace-id': WORKSPACE } } : {})
  : null

// A restart (usually after fixing config) gives failed items another round.
const retried = db.prepare("UPDATE messages SET enrich_status = 'pending', enrich_attempts = 0 WHERE enrich_status = 'failed'").run().changes
if (retried) console.log(`retrying ${retried} previously failed items`)

function pendingRows() {
  const types = []
  if (TRANSCRIBE) types.push('voice', 'audio')
  if (anthropic) types.push('image')
  if (!types.length) return []
  return db.prepare(`
    SELECT m.rowid, m.type, m.media_path, m.media_mime, m.text, c.name AS chat_name
    FROM messages m LEFT JOIN chats c ON c.jid = m.chat_jid
    WHERE m.enrich_status = 'pending' AND m.deleted = 0 AND m.ts > ? AND m.type IN (${types.map(() => '?').join(',')})
    ORDER BY m.ts DESC LIMIT 10
  `).all(Date.now() - SINCE_DAYS * 86400e3, ...types)
}

const done = db.prepare("UPDATE messages SET enriched_text = ?, enrich_status = 'done' WHERE rowid = ? AND deleted = 0")
const fail = db.prepare(`UPDATE messages SET enrich_attempts = enrich_attempts + 1,
  enrich_status = CASE WHEN enrich_attempts + 1 >= ${MAX_ATTEMPTS} THEN 'failed' ELSE 'pending' END WHERE rowid = ?`)

// ---------- speech to text ----------
async function transcribe(file, mime) {
  const bytes = fs.readFileSync(file)
  const blob = new Blob([bytes], { type: (mime || 'audio/ogg').split(';')[0] })
  const form = new FormData()
  let url, headers
  if (TRANSCRIBE === 'elevenlabs') {
    url = 'https://api.elevenlabs.io/v1/speech-to-text'
    headers = { 'xi-api-key': process.env.ELEVENLABS_API_KEY }
    form.append('model_id', process.env.TRANSCRIBE_MODEL || 'scribe_v1')
    form.append('file', blob, path.basename(file))
  } else {
    const groq = TRANSCRIBE === 'groq'
    url = groq ? 'https://api.groq.com/openai/v1/audio/transcriptions' : 'https://api.openai.com/v1/audio/transcriptions'
    headers = { authorization: `Bearer ${groq ? process.env.GROQ_API_KEY : process.env.OPENAI_API_KEY}` }
    form.append('model', process.env.TRANSCRIBE_MODEL || (groq ? 'whisper-large-v3-turbo' : 'gpt-4o-mini-transcribe'))
    // WhatsApp voice notes are .ogg/opus; name it so the API detects the format
    form.append('file', blob, path.basename(file).replace(/\.opus$/, '.ogg'))
  }
  const res = await fetch(url, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(120_000) })
  if (!res.ok) throw new Error(`transcribe ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const json = await res.json()
  return (json.text || '').trim()
}

// ---------- image description ----------
const IMAGE_PROMPT = `This image was shared in a WhatsApp chat. Write a short, factual note so someone searching the chat history later can find and understand it.
- First line: what the image is (screenshot of X, photo of Y, invoice, diagram, slide...).
- Then transcribe any meaningful visible text verbatim (numbers, names, dates, amounts, UI text that matters). Skip boilerplate.
- Then at most two sentences on what it shows that matters.
Write in the language of the visible text; if there is none, write in English. No preamble.`

async function describe(file, mime, caption, chatName) {
  const data = fs.readFileSync(file).toString('base64')
  let media_type = (mime || 'image/jpeg').split(';')[0]
  if (!['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(media_type)) media_type = 'image/jpeg'
  const context = [chatName && `Chat: ${chatName}`, caption && `Caption: ${caption}`].filter(Boolean).join('\n')
  const response = await anthropic.beta.messages.create({
    model: IMAGE_MODEL,
    max_tokens: 4000,
    output_config: { effort: 'low' },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type, data } },
        { type: 'text', text: context ? `${IMAGE_PROMPT}\n\n${context}` : IMAGE_PROMPT },
      ],
    }],
  })
  if (response.stop_reason === 'refusal') return '[image: description declined]'
  // After a server-side fallback, blocks before the last 'fallback' block are the
  // declining model's partial output: keep only what the fallback model wrote.
  const last = response.content.findLastIndex((b) => b.type === 'fallback')
  return response.content.slice(last + 1).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim()
}

// ---------- loop ----------
async function tick() {
  for (const r of pendingRows()) {
    const file = mediaFile(r.media_path)
    try {
      if (!file || !fs.existsSync(file)) throw new Error('media file missing')
      const text = r.type === 'image'
        ? await describe(file, r.media_mime, r.text, r.chat_name)
        : await transcribe(file, r.media_mime)
      done.run(text || '[empty]', r.rowid)
    } catch (e) {
      console.error(`enrich ${r.rowid} (${r.type}) failed: ${e.message}`)
      fail.run(r.rowid)
    }
  }
  setKv(db, 'enrich_heartbeat', String(Date.now()))
}

console.log(`enricher: transcription=${TRANSCRIBE || 'off'} images=${anthropic ? IMAGE_MODEL : 'off'}`)
let running = false
setInterval(async () => {
  if (running) return
  running = true
  try { await tick() } catch (e) { console.error(e) } finally { running = false }
}, 10_000)
