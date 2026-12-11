// Ingestor: a read-only WhatsApp linked device (Baileys) that writes every
// message it sees into SQLite. It never sends messages.
//
// Exit codes: 0/1 = systemd restarts us. 3 = logged out, needs a human to
// re-pair (`npm run pair`), so systemd must NOT restart (RestartPreventExitStatus=3).
//
// Everything that arrives from WhatsApp (ids, names, mime types, text) is
// chosen by whoever sent it, so none of it is trusted: ids never reach the
// filesystem unsanitized, and edits/deletes only apply when they come from
// the original sender (or, for deletes in groups, from an admin).
import makeWASocket, {
  Browsers, BufferJSON, DisconnectReason, WAMessageStubType, downloadMediaMessage, fetchLatestBaileysVersion,
  getContentType, isJidGroup, isLidUser, jidNormalizedUser, makeCacheableSignalKeyStore,
  normalizeMessageContent, useSqliteAuthState,
} from 'baileys'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pino from 'pino'
import qrcode from 'qrcode-terminal'
import { DATA_DIR, MEDIA_DIR, alert, mediaFile, openDb, setKv } from './db.js'

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' })
const MEDIA_HISTORY_DAYS = Number(process.env.MEDIA_HISTORY_DAYS || 30)
const MAX_MEDIA_MB = Number(process.env.MAX_MEDIA_MB || 25)
const MAX_MEDIA_ATTEMPTS = 5
const PAIR_PHONE = (process.env.PAIR_PHONE || '').replace(/\D/g, '')

const db = openDb()
let sock = null
let connectedAt = 0
let downSince = Date.now() // not connected yet
let alertedDown = false
let backoff = 1000

function safeKv(k, v) {
  try { setKv(db, k, v) } catch (e) { logger.error({ err: e?.message, k }, 'kv write failed') }
}

// ---------- jid helpers ----------
const getPnForLid = db.prepare('SELECT pn FROM lid_map WHERE lid = ?')
const putLid = db.prepare('INSERT INTO lid_map (lid, pn) VALUES (?, ?) ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn')

// When a @lid gets its phone number, move everything stored under the @lid
// to the phone-number jid so one contact never ends up as two chats.
const rekey = db.transaction((lid, pn) => {
  db.prepare('DELETE FROM messages WHERE chat_jid = ? AND id IN (SELECT id FROM messages WHERE chat_jid = ?)').run(lid, pn)
  db.prepare('UPDATE messages SET chat_jid = ? WHERE chat_jid = ?').run(pn, lid)
  db.prepare('UPDATE messages SET sender_jid = ? WHERE sender_jid = ?').run(pn, lid)
  const chat = db.prepare('SELECT * FROM chats WHERE jid = ?').get(lid)
  if (chat) {
    db.prepare(`INSERT INTO chats (jid, name, is_group, client, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (jid) DO UPDATE SET name = COALESCE(chats.name, excluded.name), client = COALESCE(chats.client, excluded.client),
      updated_at = MAX(COALESCE(chats.updated_at, 0), COALESCE(excluded.updated_at, 0))`)
      .run(pn, chat.name, chat.is_group, chat.client, chat.updated_at)
    db.prepare('DELETE FROM chats WHERE jid = ?').run(lid)
  }
  const contact = db.prepare('SELECT * FROM contacts WHERE jid = ?').get(lid)
  if (contact) {
    db.prepare(`INSERT INTO contacts (jid, name, notify, phone) VALUES (?, ?, ?, ?)
      ON CONFLICT (jid) DO UPDATE SET name = COALESCE(contacts.name, excluded.name), notify = COALESCE(contacts.notify, excluded.notify),
      phone = COALESCE(contacts.phone, excluded.phone)`)
      .run(pn, contact.name, contact.notify, contact.phone || pn.split('@')[0])
    db.prepare('DELETE FROM contacts WHERE jid = ?').run(lid)
  }
})

function saveLid(lid, pn) {
  if (!lid || !pn || !isLidUser(lid) || !pn.endsWith('@s.whatsapp.net')) return
  lid = jidNormalizedUser(lid); pn = jidNormalizedUser(pn)
  if (getPnForLid.get(lid)?.pn === pn) return
  putLid.run(lid, pn)
  rekey(lid, pn)
}

// Prefer phone-number jids so a contact's chat is not split between its
// @lid and @s.whatsapp.net forms.
function canonical(jid, alt) {
  if (!jid) return jid
  const j = jidNormalizedUser(jid)
  if (!isLidUser(j)) return j
  if (alt && alt.endsWith('@s.whatsapp.net')) { saveLid(j, alt); return jidNormalizedUser(alt) }
  return getPnForLid.get(j)?.pn || j
}

const sameUser = (a, b) => !!a && !!b && canonical(a) === canonical(b)

const skipChat = (jid) => !jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')

// ---------- message parsing ----------
// Content types that are not messages a person would read.
const NOISE = new Set([
  'reactionMessage', 'encReactionMessage', 'pollUpdateMessage', 'keepInChatMessage', 'pinInChatMessage',
  'senderKeyDistributionMessage', 'messageContextInfo', 'eventResponseMessage', 'encEventResponseMessage',
  'secretEncryptedMessage', 'botInvokeMessage',
])

function parse(m) {
  const content = normalizeMessageContent(m.message)
  if (!content) return null
  const ctype = getContentType(content)
  if (!ctype || NOISE.has(ctype)) return null
  const c = content[ctype]
  const quoted = c?.contextInfo?.stanzaId || null
  const t = (type, text) => ({ type, text: text || null, quoted })
  switch (ctype) {
    case 'conversation': return t('text', content.conversation)
    case 'extendedTextMessage': return t('text', c.text)
    case 'imageMessage': return { ...t('image', c.caption), media: c }
    case 'videoMessage': return { ...t('video', c.caption), media: c }
    case 'ptvMessage': return { ...t('video', '(video note)'), media: c }
    case 'audioMessage': return { ...t(c.ptt ? 'voice' : 'audio'), media: c }
    case 'documentMessage': return { ...t('document', [c.fileName, c.caption].filter(Boolean).join(' — ')), media: c }
    case 'stickerMessage': return t('sticker')
    case 'locationMessage':
    case 'liveLocationMessage':
      return t('location', `📍 ${c.name || ''} ${c.address || ''} (${c.degreesLatitude}, ${c.degreesLongitude})`.trim())
    case 'contactMessage': return t('contact', `Contact: ${c.displayName}`)
    case 'contactsArrayMessage': return t('contact', `Contacts: ${(c.contacts || []).map((x) => x.displayName).join(', ')}`)
    case 'pollCreationMessage':
    case 'pollCreationMessageV2':
    case 'pollCreationMessageV3':
      return t('poll', `Poll: ${c.name} [${(c.options || []).map((o) => o.optionName).join(' | ')}]`)
    case 'eventMessage': return t('event', `Event: ${c.name || ''} ${c.description || ''}`.trim())
    case 'buttonsResponseMessage': return t('text', c.selectedDisplayText || c.selectedButtonId || '[button reply]')
    case 'templateButtonReplyMessage': return t('text', c.selectedDisplayText || c.selectedId || '[button reply]')
    case 'listResponseMessage': return t('text', c.title || c.singleSelectReply?.selectedRowId || '[list reply]')
    case 'interactiveResponseMessage': return t('text', c.body?.text || '[interactive reply]')
    case 'buttonsMessage': return t('text', c.contentText || c.text || '[buttons]')
    case 'listMessage': return t('text', [c.title, c.description].filter(Boolean).join(' — ') || '[list]')
    case 'interactiveMessage': return t('text', c.body?.text || '[interactive message]')
    case 'templateMessage': return t('text', c.hydratedTemplate?.hydratedContentText || '[template message]')
    case 'groupInviteMessage': return t('text', `Group invite: ${c.groupName || ''}`.trim())
    case 'orderMessage': return t('text', `Order: ${c.orderTitle || c.message || ''}`.trim())
    case 'productMessage': return t('text', `Product: ${c.product?.title || ''}`.trim())
    case 'protocolMessage': return { type: 'protocol', proto: c }
    default: return t('other', `[unsupported message: ${ctype}]`)
  }
}

// ---------- writes ----------
// A message id is chosen by its sender, so a second message reusing an id
// must never overwrite what is stored: on conflict, only fill empty fields.
const upsertMsg = db.prepare(`
  INSERT INTO messages (id, chat_jid, sender_jid, sender_name, from_me, ts, type, text, quoted_id, media_mime, media_status, raw)
  VALUES (@id, @chat_jid, @sender_jid, @sender_name, @from_me, @ts, @type, @text, @quoted_id, @media_mime, @media_status, @raw)
  ON CONFLICT (chat_jid, id) DO UPDATE SET
    text = COALESCE(messages.text, excluded.text),
    sender_name = COALESCE(messages.sender_name, excluded.sender_name),
    sender_jid = COALESCE(messages.sender_jid, excluded.sender_jid)
  WHERE messages.deleted = 0
`)
const upsertChat = db.prepare(`
  INSERT INTO chats (jid, name, is_group, updated_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (jid) DO UPDATE SET
    name = COALESCE(excluded.name, chats.name),
    updated_at = MAX(COALESCE(chats.updated_at, 0), COALESCE(excluded.updated_at, 0))
`)
const upsertContact = db.prepare(`
  INSERT INTO contacts (jid, name, notify, phone) VALUES (?, ?, ?, ?)
  ON CONFLICT (jid) DO UPDATE SET
    name = COALESCE(excluded.name, contacts.name),
    notify = COALESCE(excluded.notify, contacts.notify),
    phone = COALESCE(excluded.phone, contacts.phone)
`)
const findMsg = db.prepare('SELECT rowid, from_me, sender_jid, deleted, media_path FROM messages WHERE chat_jid = ? AND id = ?')
const editMsg = db.prepare('UPDATE messages SET text = ? WHERE rowid = ?')
const wipeMsg = db.prepare(`UPDATE messages SET deleted = 1, text = NULL, enriched_text = NULL, raw = NULL, media_path = NULL,
  media_status = CASE WHEN media_status IS NULL THEN NULL ELSE 'deleted' END, enrich_status = NULL WHERE rowid = ?`)
const chatName = db.prepare('SELECT name FROM chats WHERE jid = ?')
const nameChatIfEmpty = db.prepare('UPDATE chats SET name = ? WHERE jid = ? AND name IS NULL AND is_group = 0')
const nameChat = db.prepare('UPDATE chats SET name = ? WHERE jid = ? AND is_group = 0')

function storeContact(c) {
  if (!c?.id) return
  const pn = c.phoneNumber || (c.id.endsWith('@s.whatsapp.net') ? c.id : null)
  if (c.lid && pn) saveLid(c.lid, pn)
  if (isLidUser(c.id) && pn) saveLid(c.id, pn)
  const jid = canonical(c.id, c.phoneNumber)
  upsertContact.run(jid, c.name || null, c.notify || c.verifiedName || null, pn ? pn.split('@')[0] : null)
  // Name an existing 1:1 chat after the contact (never create chats from the
  // address book). A saved address-book name wins over a self-chosen push name.
  if (isJidGroup(jid)) return
  if (c.name) nameChat.run(c.name, jid)
  else if (c.notify) nameChatIfEmpty.run(c.notify, jid)
}

// The jid of whoever sent this key (the editor/deleter for edits and deletes).
function senderOf(key, chat) {
  if (key.fromMe) return null
  return isJidGroup(chat) ? canonical(key.participant, key.participantAlt) : canonical(key.remoteJid, key.remoteJidAlt)
}

function isOriginalSender(row, key, chat) {
  if (!!key.fromMe !== !!row.from_me) return false
  return key.fromMe || sameUser(senderOf(key, chat), row.sender_jid)
}

function textOf(message) {
  const e = normalizeMessageContent(message)
  if (!e) return null
  const t = getContentType(e)
  return e.conversation || e[t]?.text || e[t]?.caption || null
}

function applyEdit(chat, targetId, key, newMessage) {
  const row = findMsg.get(chat, targetId)
  if (!row || row.deleted) return
  if (!isOriginalSender(row, key, chat)) { logger.warn({ chat, targetId }, 'ignored edit from someone other than the sender'); return }
  const text = textOf(newMessage)
  if (text != null) editMsg.run(text, row.rowid)
}

function wipe(row) {
  const file = mediaFile(row.media_path)
  if (file) fs.rmSync(file, { force: true })
  wipeMsg.run(row.rowid)
}

// Group admins can delete anyone's message; cache the admin list briefly.
const adminCache = new Map()
async function groupAdmins(chat) {
  const hit = adminCache.get(chat)
  if (hit && Date.now() - hit.at < 5 * 60e3) return hit.admins
  const meta = await sock.groupMetadata(chat)
  const admins = meta.participants.filter((p) => p.admin)
    .flatMap((p) => [p.id, p.lid, p.phoneNumber].filter(Boolean).map((j) => canonical(j)))
  adminCache.set(chat, { at: Date.now(), admins })
  return admins
}

async function applyRevoke(chat, targetId, key) {
  const row = findMsg.get(chat, targetId)
  if (!row || row.deleted) return
  if (isOriginalSender(row, key, chat)) { wipe(row); return }
  if (!isJidGroup(chat) || !sock) return
  const who = key.fromMe ? [sock.user?.id, sock.user?.lid].filter(Boolean).map((j) => canonical(j)) : [senderOf(key, chat)]
  try {
    const admins = await groupAdmins(chat)
    if (who.some((j) => admins.includes(j))) wipe(findMsg.get(chat, targetId) || row)
    else logger.warn({ chat, targetId }, 'ignored delete from someone other than the sender or an admin')
  } catch (e) { logger.warn({ err: e?.message, chat }, 'could not check group admins for a delete') }
}

function storeMessage(m, { history = false } = {}) {
  const key = m.key || {}
  if (skipChat(key.remoteJid)) return
  const chat = canonical(key.remoteJid, key.remoteJidAlt)
  const p = parse(m)
  if (!p) return

  if (p.type === 'protocol') {
    const target = p.proto.key?.id
    if (!target) return
    if (p.proto.type === 14 && p.proto.editedMessage) applyEdit(chat, target, key, p.proto.editedMessage) // MESSAGE_EDIT
    else if (p.proto.type === 0) applyRevoke(chat, target, key).catch((e) => logger.warn({ err: e?.message }, 'revoke failed')) // REVOKE
    return
  }
  if (!key.id) return

  const ts = Number(m.messageTimestamp?.toNumber?.() ?? m.messageTimestamp ?? 0) * 1000 || Date.now()
  const group = isJidGroup(chat)
  const sender = key.fromMe ? 'me' : senderOf(key, chat)

  let media_status = null
  let raw = null
  if (p.media) {
    const sizeMb = Number(p.media.fileLength?.toNumber?.() ?? p.media.fileLength ?? 0) / 1e6
    const tooOld = history && Date.now() - ts > MEDIA_HISTORY_DAYS * 86400e3
    if (tooOld || sizeMb > MAX_MEDIA_MB) media_status = 'skipped'
    else { media_status = 'pending'; raw = JSON.stringify(m, BufferJSON.replacer) }
  }

  upsertMsg.run({
    id: key.id, chat_jid: chat, sender_jid: sender, sender_name: key.fromMe ? 'me' : (m.pushName || null),
    from_me: key.fromMe ? 1 : 0, ts, type: p.type, text: p.text, quoted_id: p.quoted,
    media_mime: p.media?.mimetype || null, media_status, raw,
  })
  upsertChat.run(chat, null, group ? 1 : 0, ts)
  if (!key.fromMe && !group && m.pushName && chatName.get(chat)?.name == null) upsertChat.run(chat, m.pushName, 0, ts)
  if (!key.fromMe && m.pushName && sender) upsertContact.run(sender, null, m.pushName, sender.endsWith('@s.whatsapp.net') ? sender.split('@')[0] : null)
}

const storeMany = db.transaction((msgs, opts) => { for (const m of msgs) { try { storeMessage(m, opts) } catch (e) { logger.error({ err: e, id: m.key?.id }, 'store failed') } } })

// ---------- media download queue (needs the live socket for re-upload requests) ----------
// A restart gives media that failed for good another round.
db.prepare("UPDATE messages SET media_status = 'pending', media_attempts = 0, media_retry_at = NULL WHERE media_status = 'failed' AND raw IS NOT NULL").run()

const pendingMedia = db.prepare(`SELECT rowid, id, chat_jid, type, media_mime, raw FROM messages
  WHERE media_status = 'pending' AND COALESCE(media_retry_at, 0) <= ? ORDER BY ts DESC LIMIT 20`)
const mediaDone = db.prepare("UPDATE messages SET media_status = 'saved', media_path = ?, raw = NULL, enrich_status = ? WHERE rowid = ? AND deleted = 0")
const mediaRetry = db.prepare(`UPDATE messages SET media_attempts = media_attempts + 1, media_retry_at = ?,
  media_status = CASE WHEN media_attempts + 1 >= ${MAX_MEDIA_ATTEMPTS} THEN 'failed' ELSE 'pending' END WHERE rowid = ?`)
const mediaAttempts = db.prepare('SELECT media_attempts FROM messages WHERE rowid = ?')
let mediaBusy = false

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'video/mp4': 'mp4', 'application/pdf': 'pdf' }
function extFor(mime, type) {
  const base = (mime || '').split(';')[0].trim().toLowerCase()
  return EXT[base] || base.split('/')[1]?.replace(/[^a-z0-9]/g, '').slice(0, 8) || type
}

// <chat>/<rowid>-<id>.<ext>, every part reduced to a safe character set.
function mediaRel(r) {
  const dir = r.chat_jid.replace(/[^A-Za-z0-9@_-]/g, '_').slice(0, 80)
  const id = r.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)
  return path.join(dir, `${r.rowid}-${id}.${extFor(r.media_mime, r.type)}`)
}

async function drainMedia() {
  if (mediaBusy || !sock || !connectedAt) return
  mediaBusy = true
  try {
    for (;;) {
      const rows = pendingMedia.all(Date.now())
      if (!rows.length) break
      for (const r of rows) {
        try {
          const m = JSON.parse(r.raw, BufferJSON.reviver)
          const buf = await downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage })
          if (buf.length > MAX_MEDIA_MB * 1e6) throw new Error('media larger than MAX_MEDIA_MB')
          const rel = mediaRel(r)
          const file = mediaFile(rel)
          if (!file) throw new Error('unsafe media path')
          fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
          fs.writeFileSync(file, buf, { mode: 0o600 })
          const enrich = r.type === 'image' || r.type === 'voice' || r.type === 'audio' ? 'pending' : null
          if (!mediaDone.run(rel, enrich, r.rowid).changes) fs.rmSync(file, { force: true }) // deleted meanwhile
        } catch (e) {
          if (!connectedAt) return // the connection dropped: not this item's fault, retry it after reconnecting
          const attempts = (mediaAttempts.get(r.rowid)?.media_attempts || 0) + 1
          logger.warn({ err: e?.message, id: r.id, attempts }, 'media download failed')
          mediaRetry.run(Date.now() + 2 ** attempts * 60e3, r.rowid)
        }
        if (!connectedAt) return
      }
    }
  } finally { mediaBusy = false }
}

// ---------- connection ----------
let auth = null
async function connect() {
  auth ??= await useSqliteAuthState({ dbPath: path.join(DATA_DIR, 'auth.db') })
  const { state, saveCreds } = auth
  let version
  try { ({ version } = await fetchLatestBaileysVersion()) } catch { /* use the bundled default */ }

  let pairingRequested = false
  sock = makeWASocket({
    version,
    logger,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    browser: Browsers.windows('Desktop'), // desktop identity gets the full history sync (macOS/Desktop is rejected with 428)
    syncFullHistory: true,
    markOnlineOnConnect: false, // keep phone notifications working
    shouldSyncHistoryMessage: () => true,
    getMessage: async () => undefined,
  })

  // Event handlers must never throw: a throw here could leave the socket dead
  // with the process still alive.
  const on = (event, fn) => sock.ev.on(event, async (arg) => {
    try { await fn(arg) } catch (e) { logger.error({ err: e?.message, event }, 'event handler failed') }
  })

  on('creds.update', saveCreds)

  on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u
    if (connection === 'close') {
      connectedAt = 0
      downSince ||= Date.now()
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        safeKv('connection', { state: 'logged_out', code, at: Date.now() })
        const moved = path.join(DATA_DIR, `auth.db.loggedout-${Date.now()}`)
        try { auth.close(); fs.renameSync(path.join(DATA_DIR, 'auth.db'), moved) } catch {}
        await alert('WhatsApp LOGGED OUT this device. Re-pair it with `npm run pair`.')
        process.exit(3)
      }
      // schedule the reconnect before anything else can fail
      const wait = code === DisconnectReason.restartRequired ? 0 : backoff
      backoff = Math.min(backoff * 2, 60_000)
      setTimeout(() => connect().catch(fatal), wait)
      console.log(`connection closed (${code}), reconnecting in ${wait}ms`)
      safeKv('connection', { state: 'closed', code, at: Date.now() })
      return
    }
    if (qr && !state.creds.registered) {
      if (PAIR_PHONE) {
        if (!pairingRequested) {
          pairingRequested = true
          const code = await sock.requestPairingCode(PAIR_PHONE)
          console.log(`\nPAIRING CODE: ${code}\nWhatsApp → Linked devices → Link a device → Link with phone number instead\n`)
          safeKv('pairing_code', code)
        }
      } else {
        fs.writeFileSync(path.join(DATA_DIR, 'qr.txt'), qr, { mode: 0o600 })
        if (process.stdout.isTTY) {
          qrcode.generate(qr, { small: true })
          console.log('Scan with the phone: WhatsApp → Settings → Linked devices → Link a device. The QR refreshes every ~20s.')
        } else console.log('Waiting for pairing: run `npm run pair` to see the QR.')
      }
    }
    if (connection === 'open') {
      connectedAt = Date.now(); downSince = 0; backoff = 1000
      fs.rmSync(path.join(DATA_DIR, 'qr.txt'), { force: true })
      if (alertedDown) { alertedDown = false; alert('WhatsApp connection is back.') }
      safeKv('connection', { state: 'open', since: connectedAt, me: sock.user?.id })
      console.log(`connected as ${sock.user?.id}`)
      try {
        const groups = await sock.groupFetchAllParticipating()
        for (const g of Object.values(groups)) upsertChat.run(g.id, g.subject || null, 1, null)
      } catch (e) { logger.warn({ err: e?.message }, 'group fetch failed') }
      drainMedia()
    }
  })

  on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings, progress }) => {
    for (const mp of lidPnMappings || []) saveLid(mp.lid, mp.pn)
    for (const c of contacts || []) storeContact(c)
    for (const c of chats || []) {
      if (skipChat(c.id)) continue
      upsertChat.run(canonical(c.id, c.pnJid), c.name || null, isJidGroup(c.id) ? 1 : 0, null)
    }
    storeMany(messages || [], { history: true })
    safeKv('history_sync', { progress, at: Date.now() })
    console.log(`history: +${messages?.length || 0} msgs, progress ${progress ?? '?'}`)
    drainMedia()
  })

  on('messages.upsert', ({ messages }) => { storeMany(messages, {}); drainMedia() })
  // Baileys reports edits and deletes here with the editor's/deleter's key and the target's id.
  on('messages.update', async (updates) => {
    for (const { key, update } of updates) {
      if (!key?.id || skipChat(key.remoteJid)) continue
      const chat = canonical(key.remoteJid, key.remoteJidAlt)
      const edited = update?.message?.editedMessage?.message
      if (edited) applyEdit(chat, key.id, key, edited)
      else if (update?.messageStubType === WAMessageStubType.REVOKE) await applyRevoke(chat, key.id, key)
    }
  })
  on('contacts.upsert', (cs) => cs.forEach(storeContact))
  on('contacts.update', (cs) => cs.forEach(storeContact))
  on('chats.upsert', (cs) => cs.forEach((c) => !skipChat(c.id) && upsertChat.run(canonical(c.id), c.name || null, isJidGroup(c.id) ? 1 : 0, null)))
  on('groups.upsert', (gs) => gs.forEach((g) => upsertChat.run(g.id, g.subject || null, 1, null)))
  on('groups.update', (gs) => gs.forEach((g) => { adminCache.delete(g.id); if (g.subject) upsertChat.run(g.id, g.subject, 1, null) }))
  on('group-participants.update', ({ id }) => adminCache.delete(id))
  on('lid-mapping.update', (mp) => saveLid(mp.lid, mp.pn))
}

function fatal(e) { console.error(e); process.exit(1) }

// exported for tests; the service only starts when run directly
export { applyEdit, applyRevoke, canonical, db, mediaRel, parse, saveLid, storeContact, storeMessage }
if (process.argv[1] === fileURLToPath(import.meta.url)) main()

function main() {
// heartbeat + "down too long" alert + periodic media retry
setInterval(() => {
  safeKv('ingest_heartbeat', String(Date.now()))
  if (!connectedAt && downSince && !alertedDown && Date.now() - downSince > 10 * 60e3) {
    alertedDown = true
    alert('WhatsApp has been disconnected for 10+ minutes.')
  }
  drainMedia().catch((e) => logger.error({ err: e?.message }, 'media drain failed'))
}, 60_000)

process.on('unhandledRejection', (e) => logger.error({ err: e }, 'unhandled rejection'))
connect().catch(fatal)
}
