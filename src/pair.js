// Pairing helper: restarts the ingest service and shows its QR (or pairing
// code, with PAIR_PHONE set) here until the device is linked. The service owns
// the connection the whole time, so the first history sync is never cut off.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import qrcode from 'qrcode-terminal'
import { DATA_DIR, getKv, openDb } from './db.js'

const SERVICE = process.env.INGEST_SERVICE || 'wa-ingest'
const db = openDb()
const qrFile = path.join(DATA_DIR, 'qr.txt')
const startedAt = Date.now()
fs.rmSync(qrFile, { force: true }) // never show a QR left over from an earlier run
execFileSync('sudo', ['systemctl', 'restart', SERVICE], { stdio: 'inherit' })
console.log(`Waiting for a ${process.env.PAIR_PHONE ? 'pairing code' : 'QR'} from ${SERVICE}...`)

const fresh = (row) => row && row.updated_at > startedAt
let shown = ''
const timer = setInterval(() => {
  const conn = getKv(db, 'connection')
  if (fresh(conn) && JSON.parse(conn.v).state === 'open') {
    console.log(`\nLinked: ${JSON.parse(conn.v).me}. History sync runs in the background; check it with the status tool.`)
    clearInterval(timer); process.exit(0)
  }
  const code = getKv(db, 'pairing_code')
  if (fresh(code) && code.v !== shown) {
    shown = code.v
    console.log(`\nPairing code: ${code.v}\nOn the phone: WhatsApp → Settings → Linked devices → Link a device → Link with phone number instead.`)
  }
  let qr = ''
  try { if (fs.statSync(qrFile).mtimeMs >= startedAt) qr = fs.readFileSync(qrFile, 'utf8') } catch {}
  if (qr && qr !== shown) {
    shown = qr
    console.clear()
    qrcode.generate(qr, { small: true })
    console.log('On the phone: WhatsApp → Settings → Linked devices → Link a device → scan. The QR refreshes every ~20s.')
  }
  if (Date.now() - startedAt > 5 * 60e3) { console.log('Timed out after 5 minutes; run it again.'); process.exit(1) }
}, 1000)
