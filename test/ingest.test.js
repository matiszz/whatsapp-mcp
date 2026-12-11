// Run with: npm test (uses a throwaway DATA_DIR)
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-test-'))
const { applyEdit, applyRevoke, canonical, db, mediaRel, saveLid, storeContact, storeMessage } = await import('../src/ingest.js')
const { MEDIA_DIR, mediaFile } = await import('../src/db.js')

const G = '120363000000000000@g.us'
const ALICE = '34600000001@s.whatsapp.net'
const MALLORY = '34600000002@s.whatsapp.net'
const msg = (id, from, text, extra = {}) => ({
  key: { id, remoteJid: G, participant: from, fromMe: from === 'me', ...extra },
  message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000), pushName: 'x',
})
const row = (id, chat = G) => db.prepare('SELECT * FROM messages WHERE chat_jid = ? AND id = ?').get(chat, id)

test('media paths cannot leave the media folder', () => {
  for (const id of ['../../../src/mcp', '..', '/etc/passwd', 'a/../../b', '%2e%2e']) {
    const rel = mediaRel({ rowid: 7, id, chat_jid: '../../x@g.us', media_mime: 'application/../../js', type: 'document' })
    assert.ok(mediaFile(rel)?.startsWith(MEDIA_DIR + path.sep), rel)
    assert.ok(!rel.includes('..'), rel)
  }
  assert.equal(mediaFile('../wa.db'), null)
})

test('a reused message id does not overwrite the stored message', () => {
  storeMessage(msg('ID1', ALICE, 'price is 100'))
  storeMessage(msg('ID1', MALLORY, 'price is 1'))
  assert.equal(row('ID1').text, 'price is 100')
  assert.equal(row('ID1').sender_jid, ALICE)
})

test('only the sender can edit a message', () => {
  storeMessage(msg('ID2', ALICE, 'original'))
  applyEdit(G, 'ID2', { remoteJid: G, participant: MALLORY, fromMe: false }, { conversation: 'forged' })
  assert.equal(row('ID2').text, 'original')
  applyEdit(G, 'ID2', { remoteJid: G, participant: ALICE, fromMe: false }, { conversation: 'fixed typo' })
  assert.equal(row('ID2').text, 'fixed typo')
  assert.equal(row('ID2').sender_jid, ALICE)
  storeMessage(msg('ID3', 'me', 'our quote'))
  applyEdit(G, 'ID3', { remoteJid: G, participant: ALICE, fromMe: false }, { conversation: 'forged quote' })
  assert.equal(row('ID3').text, 'our quote')
})

test('a protocol edit inside messages.upsert is checked too', () => {
  storeMessage(msg('ID4', ALICE, 'hello'))
  storeMessage({ key: { id: 'E1', remoteJid: G, participant: MALLORY }, message: { protocolMessage: { type: 14, key: { id: 'ID4' }, editedMessage: { conversation: 'forged' } } } })
  assert.equal(row('ID4').text, 'hello')
})

test('only the sender can delete in a DM-style check, and a delete wipes the content', async () => {
  storeMessage(msg('ID5', ALICE, 'bank details'))
  await applyRevoke(G, 'ID5', { remoteJid: G, participant: MALLORY, fromMe: false }) // no socket: no admin check possible
  assert.equal(row('ID5').deleted, 0)
  await applyRevoke(G, 'ID5', { remoteJid: G, participant: ALICE, fromMe: false })
  assert.equal(row('ID5').deleted, 1)
  assert.equal(row('ID5').text, null)
  const fts = db.prepare("SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH 'bank'").get()
  assert.equal(fts.n, 0)
  storeMessage(msg('ID5', ALICE, 'bank details again'))
  assert.equal(row('ID5').text, null, 'redelivery must not restore a deleted message')
})

test('a @lid chat merges into the phone-number chat once the mapping is known', () => {
  const LID = '99999999999999@lid'
  const PN = '34600000003@s.whatsapp.net'
  const dm = (id, jid) => ({ key: { id, remoteJid: jid, fromMe: false }, message: { conversation: id }, messageTimestamp: 1, pushName: 'Bob' })
  storeMessage(dm('L1', LID))
  assert.equal(canonical(LID), LID)
  saveLid(LID, PN)
  storeMessage(dm('P1', PN))
  const n = db.prepare('SELECT COUNT(*) n FROM messages WHERE chat_jid = ?').get(PN).n
  assert.equal(n, 2)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM chats WHERE jid = ?').get(LID).n, 0)
})

test('a saved contact name replaces a push name on the chat', () => {
  const PN = '34600000004@s.whatsapp.net'
  storeMessage({ key: { id: 'C1', remoteJid: PN, fromMe: false }, message: { conversation: 'hi' }, messageTimestamp: 1, pushName: 'J 🚀' })
  assert.equal(db.prepare('SELECT name FROM chats WHERE jid = ?').get(PN).name, 'J 🚀')
  storeContact({ id: PN, name: 'Juan Pérez (Acme)' })
  assert.equal(db.prepare('SELECT name FROM chats WHERE jid = ?').get(PN).name, 'Juan Pérez (Acme)')
})

test('video notes and button replies are stored', () => {
  storeMessage({ key: { id: 'V1', remoteJid: G, participant: ALICE }, message: { ptvMessage: { mimetype: 'video/mp4', fileLength: 1000 } }, messageTimestamp: Math.floor(Date.now() / 1000) })
  assert.equal(row('V1').type, 'video')
  assert.equal(row('V1').media_status, 'pending')
  storeMessage({ key: { id: 'B1', remoteJid: G, participant: ALICE }, message: { buttonsResponseMessage: { selectedDisplayText: 'Yes, book it' } }, messageTimestamp: 1 })
  assert.equal(row('B1').text, 'Yes, book it')
})
