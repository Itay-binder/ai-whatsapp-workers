#!/usr/bin/env node
// אנשי קשר לעובדים. שתי שכבות:
//   1. מה שווצאפ נותן (Baileys): שמות שמורים מספר הטלפונים של מספר העובד, pushName של מי שכותב, שמות עסקיים מאומתים.
//      השרת שומר את זה ב-contacts/whatsapp.json (ממוזג לכל העובדים).
//   2. ייצוא מספר הטלפונים של הבעלים: קובץ CSV מ-Google Contacts או vcf מהאייפון, ששמים בתיקיית contacts/
//      (הבעלים שולח את הקובץ לעובד בווצאפ, והעובד מעתיק אותו לשם). ראו skills/connect-system, "אנשי קשר".
// התיקייה contacts/ לא עולה לגיט.
//
// שימוש (שורת פקודה, גם מהמוח של העובד):
//   node contacts.mjs find <שם או מספר>     חיפוש בכל המקורות. מחזיר שם | מספר | מקור
//   node contacts.mjs stats                  כמה אנשי קשר יש בכל מקור
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const DIR = path.dirname(fileURLToPath(import.meta.url))
let CFG = {}
try { CFG = JSON.parse(fs.readFileSync(path.join(DIR, 'workers.json'), 'utf8').replace(/^﻿/, '')) } catch {}
let CONTACTS_DIR = path.resolve(DIR, CFG.contactsDir || '../contacts')
let COUNTRY = String(CFG.countryCode || '972')
const WA_FILE = () => path.join(CONTACTS_DIR, 'whatsapp.json')

export function initContacts({ contactsDir, countryCode } = {}) {
  if (contactsDir) CONTACTS_DIR = contactsDir
  if (countryCode) COUNTRY = String(countryCode)
}

const bare = j => String(j || '').split('@')[0].split(':')[0]
export function normPhone(p) {
  let d = String(p || '').replace(/\D/g, '')
  if (d.startsWith('00')) d = d.slice(2)
  if (d.startsWith('0')) d = COUNTRY + d.slice(1)
  return d
}

// ---------- שכבה 1: שמירה מווצאפ ----------
let book = null, dirty = false, timer = null
function load() {
  if (book) return book
  try { book = JSON.parse(fs.readFileSync(WA_FILE(), 'utf8')) } catch { book = {} }
  return book
}
function flushSoon() {
  dirty = true
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    if (!dirty) return
    dirty = false
    try { fs.mkdirSync(CONTACTS_DIR, { recursive: true }); fs.writeFileSync(WA_FILE(), JSON.stringify(book, null, 1)) }
    catch (e) { console.error('אנשי קשר: שמירה נכשלה:', e.message) }
  }, 5000)
  timer.unref?.()
}
// לא לאבד עדכונים כשהשרת נסגר
process.on('exit', () => {
  if (!dirty || !book) return
  try { fs.mkdirSync(CONTACTS_DIR, { recursive: true }); fs.writeFileSync(WA_FILE(), JSON.stringify(book, null, 1)) } catch {}
})

// c: { id, lid?, phoneNumber?, name?, notify?, verifiedName? } כמו שמגיע מ-Baileys, או { id, pushName } מהודעה
export function upsertContact(c, worker) {
  if (!c?.id) return
  const id = String(c.id)
  if (id.endsWith('@g.us') || id.endsWith('@broadcast') || id.endsWith('@newsletter')) return
  const isLid = id.endsWith('@lid')
  const phone = isLid ? (c.phoneNumber ? bare(c.phoneNumber) : '') : bare(id)
  const lid = isLid ? bare(id) : (c.lid ? bare(c.lid) : '')
  const key = phone || ('lid:' + lid)
  if (!phone && !lid) return
  const b = load()
  // אם יש רשומה לפי lid ועכשיו גילינו את המספר, מאחדים
  if (phone && lid && b['lid:' + lid]) { b[key] = { ...b['lid:' + lid], ...(b[key] || {}) }; delete b['lid:' + lid] }
  const e = b[key] || (b[key] = {})
  let changed = false
  const set = (k, v) => { if (v && e[k] !== v) { e[k] = v; changed = true } }
  set('phone', phone); set('lid', lid)
  set('name', c.name)                          // השם השמור בספר הטלפונים של מספר העובד
  set('pushName', c.notify || c.pushName)      // השם שהאדם בחר לעצמו בווצאפ
  set('verifiedName', c.verifiedName)          // שם עסק מאומת
  if (worker && !(e.seenBy || []).includes(worker)) { e.seenBy = [...(e.seenBy || []), worker]; changed = true }
  if (changed) { e.updated = new Date().toISOString(); flushSoon() }
}

// מחבר את אירועי Baileys של עובד אחד לספר
export function attachContactSync(sock, worker) {
  const many = list => { for (const c of list || []) upsertContact(c, worker) }
  sock.ev.on('contacts.upsert', many)
  sock.ev.on('contacts.update', many)
  sock.ev.on('messaging-history.set', ({ contacts }) => many(contacts))
}

// ---------- שכבה 2: קבצי ייצוא (CSV / vcf) ----------
function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++ }
      else if (ch === '"') q = false
      else cell += ch
    } else if (ch === '"' && cell === '') q = true   // מרכאות רק בתחילת תא. בע"מ באמצע תא נשאר טקסט
    else if (ch === ',') { row.push(cell); cell = '' }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = '' }
    else cell += ch
  }
  if (cell || row.length) { row.push(cell); rows.push(row) }
  return rows.filter(r => r.some(x => x.trim()))
}
function fromCsv(file) {
  const rows = parseCsv(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))
  if (rows.length < 2) return []
  const h = rows[0].map(x => x.trim().toLowerCase())
  const nameCols = h.map((x, i) => (/(^name$|first name|middle name|last name|given name|family name|^שם|full name|display name)/.test(x) ? i : -1)).filter(i => i >= 0)
  const phoneCols = h.map((x, i) => (/(phone|mobile|טלפון|נייד)/.test(x) && !/type|label|סוג/.test(x) ? i : -1)).filter(i => i >= 0)
  const orgCols = h.map((x, i) => (/(organization.*name|company|חברה)/.test(x) ? i : -1)).filter(i => i >= 0)
  const out = []
  for (const r of rows.slice(1)) {
    const name = nameCols.map(i => (r[i] || '').trim()).filter(Boolean).join(' ')
    const org = orgCols.map(i => (r[i] || '').trim()).filter(Boolean).join(' ')
    for (const i of phoneCols) for (const p of String(r[i] || '').split(/:::|;|\//)) {
      const phone = normPhone(p)
      if (phone.length >= 8) out.push({ name: name || org, org, phone, source: path.basename(file) })
    }
  }
  return out
}
function fromVcf(file) {
  const out = []
  const text = fs.readFileSync(file, 'utf8').replace(/\r?\n[ \t]/g, '')   // שורות מקופלות
  for (const card of text.split(/BEGIN:VCARD/i).slice(1)) {
    const fn = (card.match(/^FN[^:]*:(.*)$/im) || [])[1] || ''
    const org = (card.match(/^ORG[^:]*:(.*)$/im) || [])[1] || ''
    for (const m of card.matchAll(/^TEL[^:]*:(.*)$/gim)) {
      const phone = normPhone(m[1])
      if (phone.length >= 8) out.push({ name: fn.trim() || org.replace(/;/g, ' ').trim(), org: org.replace(/;/g, ' ').trim(), phone, source: path.basename(file) })
    }
  }
  return out
}

export function allContacts() {
  const out = []
  for (const e of Object.values(load())) {
    const name = e.name || e.verifiedName || e.pushName || ''
    out.push({ name, pushName: e.pushName || '', phone: e.phone || '', lid: e.lid || '', source: e.name ? 'whatsapp (שמור)' : 'whatsapp (שם בפרופיל)' })
  }
  if (fs.existsSync(CONTACTS_DIR)) for (const f of fs.readdirSync(CONTACTS_DIR)) {
    const p = path.join(CONTACTS_DIR, f)
    try {
      if (/\.csv$/i.test(f)) out.push(...fromCsv(p))
      else if (/\.vcf$/i.test(f)) out.push(...fromVcf(p))
    } catch (e) { console.error(`אנשי קשר: לא הצלחתי לקרוא ${f}: ${e.message}`) }
  }
  return out
}

// חיפוש לפי שם (חלק מהשם, בלי תלות באותיות גדולות) או לפי ספרות של מספר
export function findContacts(q) {
  const s = String(q || '').trim().toLowerCase()
  if (!s) return []
  const digits = s.replace(/\D/g, '')
  const byNum = digits.length >= 4 ? normPhone(digits) : ''
  const words = s.split(/\s+/).filter(Boolean)
  return allContacts().filter(c => {
    if (byNum && (c.phone.includes(byNum) || c.phone.includes(digits))) return true
    const hay = `${c.name} ${c.pushName || ''} ${c.org || ''}`.toLowerCase()
    return words.every(w => hay.includes(w))
  })
}

// ---------- שורת פקודה ----------
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === 'find' && rest.length) {
    const res = findContacts(rest.join(' '))
    if (!res.length) { console.log('לא נמצא. אפשר לבקש מהבעלים את המספר, או לחבר את אנשי הקשר שלו (skills/connect-system, אנשי קשר).'); process.exit(1) }
    const seen = new Set()
    for (const c of res) {
      const k = c.phone + '|' + c.name
      if (seen.has(k)) continue
      seen.add(k)
      console.log(`${c.name || '(בלי שם)'}${c.pushName && c.pushName !== c.name ? ` (בווצאפ: ${c.pushName})` : ''} | ${c.phone || 'lid:' + c.lid} | ${c.source}`)
      if (seen.size >= 30) { console.log('... יש עוד תוצאות, לחדד את החיפוש'); break }
    }
  } else if (cmd === 'stats') {
    const all = allContacts(), by = {}
    for (const c of all) by[c.source] = (by[c.source] || 0) + 1
    console.log(`תיקייה: ${CONTACTS_DIR}`)
    for (const [k, v] of Object.entries(by)) console.log(`${k}: ${v}`)
    if (!all.length) console.log('אין עדיין אנשי קשר. ווצאפ מסנכרן אחרי החיבור, וייצוא מגוגל או מהאייפון שמים כאן כקובץ csv או vcf.')
  } else {
    console.log('שימוש: node contacts.mjs find <שם או מספר>  |  node contacts.mjs stats')
  }
}
