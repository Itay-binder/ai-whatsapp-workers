// מדיה נכנסת לעובדים: הורדה, שמירה מקומית, ותמלול מקומי (transcribe.js: ffmpeg + whisper.cpp, בלי שירות בתשלום).
// כל העובדים רצים באותו תהליך, לכן הודעה אחת בקבוצה מורדת ומתומללת פעם אחת בלבד (מטמון לפי מזהה ההודעה).
//
// סוגים (kind): voice | audio | video | image | file
//   הקלטות וסרטונים נשמרים בתיקיית media המשותפת (שם נשמר גם התמלול).
//   תמונות ומסמכים נשמרים בתיקייה של העובד: workers/<id>/files/<תאריך>/<שם קריא>.
//   לקובץ (file) יש גם type: pdf | excel | csv | word | text | presentation | archive | other
import { downloadMediaMessage } from '@whiskeysockets/baileys'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { transcribeFile } from './transcribe.js'

const DIR = path.dirname(fileURLToPath(import.meta.url))
let MEDIA_DIR = path.join(DIR, '..', 'media')
let WHISPER = {}
// נקרא פעם אחת מ-index.js עם ההגדרות מ-workers.json
export function initMedia({ mediaDir, whisper } = {}) {
  if (mediaDir) MEDIA_DIR = mediaDir
  WHISPER = whisper || {}
}

const EXT = {
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/webm': 'webm',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/3gpp': '3gp',
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic',
  'text/plain': 'txt', 'text/csv': 'csv', 'text/markdown': 'md', 'application/json': 'json', 'application/rtf': 'rtf',
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx', 'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx', 'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx', 'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.oasis.opendocument.text': 'odt', 'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/zip': 'zip', 'application/x-zip-compressed': 'zip', 'application/x-rar-compressed': 'rar', 'application/x-7z-compressed': '7z',
}
// מסלול הפוך, לשליחת קבצים
export const MIME = Object.fromEntries(Object.entries(EXT).reverse().map(([m, e]) => [e, m]))
MIME.jpeg = 'image/jpeg'; MIME.mp3 = 'audio/mpeg'; MIME.ogg = 'audio/ogg; codecs=opus'; MIME.mp4 = 'video/mp4'; MIME.webm = 'video/webm'

const TYPES = [
  ['pdf', /\.pdf$/i, /pdf/],
  ['excel', /\.(xlsx|xlsm|xls|ods)$/i, /spreadsheet|ms-excel/],
  ['csv', /\.(csv|tsv)$/i, /csv|tab-separated/],
  ['word', /\.(docx|doc|odt|rtf)$/i, /wordprocessing|msword|opendocument\.text|rtf/],
  ['presentation', /\.(pptx|ppt|odp|key)$/i, /presentation|powerpoint/],
  ['text', /\.(txt|md|json|srt|vtt|xml|html?|log|yaml|yml)$/i, /^text\/|json|xml/],
  ['archive', /\.(zip|rar|7z|tar|gz)$/i, /zip|rar|7z|tar|gzip/],
]
export function fileTypeOf(fileName = '', mimetype = '') {
  for (const [t, ext, mt] of TYPES) if (ext.test(fileName) || mt.test(mimetype)) return t
  return 'other'
}

// מה יש בהודעה. null = אין מדיה שמטפלים בה (למשל סטיקר)
export function mediaOf(msg) {
  const m = msg?.message || {}
  const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m.viewOnceMessageV2?.message || m.documentWithCaptionMessage?.message || m
  const pick = (k, kind) => inner[k] && { kind, key: k, node: inner[k], mimetype: inner[k].mimetype || '', seconds: inner[k].seconds || 0, fileName: inner[k].fileName || '', caption: inner[k].caption || '' }
  const fwd = x => ({ ...x, forwarded: !!x.node.contextInfo?.isForwarded })
  const a = pick('audioMessage', inner.audioMessage?.ptt ? 'voice' : 'audio') || pick('videoMessage', 'video') || pick('ptvMessage', 'video')
  if (a) return fwd(a)
  const img = pick('imageMessage', 'image')
  if (img) return fwd(img)
  const d = inner.documentMessage
  if (d) {
    const mt = d.mimetype || '', fn = d.fileName || ''
    // כל מסמך נשמר כקובץ, כולל סוגים שלא מוכרים לנו. לא בולעים קבצים בשקט.
    const kind = mt.startsWith('audio/') ? 'audio' : mt.startsWith('video/') ? 'video' : mt.startsWith('image/') ? 'image' : 'file'
    return fwd({ kind, key: 'documentMessage', node: d, mimetype: mt, seconds: 0, fileName: fn, caption: d.caption || '', type: kind === 'file' ? fileTypeOf(fn, mt) : undefined })
  }
  return null
}

// ---------- שמירה ----------
// שם קריא: השם המקורי (בלי תווים אסורים), או סוג + שעה. ליד מחשב ובווצאפ קל לזהות "דוח-מכירות.xlsx" ולא "3EB0A1F2.bin".
const safe = s => String(s).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80)
function extOf(media) {
  return ((media.fileName.match(/\.([a-z0-9]{1,5})$/i)?.[1]) || EXT[media.mimetype.split(';')[0].trim()] || 'bin').toLowerCase()
}
function uniquePath(dir, base, ext) {
  let p = path.join(dir, `${base}.${ext}`)
  for (let i = 2; fs.existsSync(p); i++) p = path.join(dir, `${base}-${i}.${ext}`)
  return p
}

const saved = new Map() // `${dir}|${msgId}` -> Promise<path>
// destDir: לאן לשמור (ברירת מחדל: media המשותפת). הקלטות נשמרות תמיד עם מזהה ההודעה בשם, כדי שהתמלול יימצא אחר כך.
export function saveMedia(msg, sock, media, destDir = null) {
  const id = msg.key.id
  const key = `${destDir || ''}|${id}`
  if (!saved.has(key)) saved.set(key, (async () => {
    const ext = extOf(media)
    let file
    if (!destDir) {
      fs.mkdirSync(MEDIA_DIR, { recursive: true })
      const day = new Date().toISOString().slice(0, 10)
      const base = media.fileName ? safe(media.fileName.replace(/\.[^.]+$/, '')).slice(0, 60) + '-' : ''
      file = path.join(MEDIA_DIR, `${day}-${base}${id}.${ext}`)
      if (fs.existsSync(file)) return file
    } else {
      const now = new Date()
      const dir = path.join(destDir, now.toISOString().slice(0, 10))
      fs.mkdirSync(dir, { recursive: true })
      const hhmm = now.toTimeString().slice(0, 5).replace(':', '')
      const label = { image: 'תמונה', file: 'קובץ', video: 'סרטון', audio: 'שמע', voice: 'הקלטה' }[media.kind] || 'קובץ'
      const base = media.fileName ? safe(media.fileName.replace(/\.[^.]+$/, '')) : `${label}-${hhmm}`
      file = uniquePath(dir, base || `${label}-${hhmm}`, ext)
    }
    const buf = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage })
    fs.writeFileSync(file, buf)
    return file
  })().catch(e => { saved.delete(key); throw e }))
  return saved.get(key)
}

// ---------- איך קוראים כל סוג (רמז למוח) ----------
// המוח הוא Claude Code: Read פותח תמונות, PDF, טקסט ו-CSV ישירות. לאקסל ו-Word צריך סקריפט קצר.
export function readHint(media, file) {
  const f = String(file).replace(/\\/g, '/')
  if (media.kind === 'image') return 'לפתוח את התמונה עם Read ולהסתכל עליה לפני שעונים.'
  if (media.kind === 'video') return `יש תמלול של הדיבור. אם צריך לראות מה בתמונה: ffmpeg -i "${f}" -vf fps=1/5 -frames:v 12 "${f}-%02d.jpg" ואז Read על התמונות.`
  switch (media.type) {
    case 'pdf': return 'PDF: לקרוא עם Read (תומך ב-PDF, בקובץ ארוך לפי עמודים עם pages). אם הטקסט לא יוצא (סריקה), לקרוא את העמודים כתמונות. חלופה: pdftotext או python עם pypdf.'
    case 'excel': return `אקסל: לקרוא עם python (ב-Mac python3), למשל: python -c "import openpyxl,sys; wb=openpyxl.load_workbook(sys.argv[1],data_only=True); [print(ws.title, ws.max_row, ws.max_column) for ws in wb]" "${f}" ואז לשלוף את השורות שצריך. קובץ xls ישן: pandas עם xlrd, או להמיר עם LibreOffice (soffice --headless --convert-to xlsx). לא להמציא מספרים, רק מה שבקובץ.`
    case 'csv': return 'CSV: לקרוא עם Read. קובץ גדול: לספור שורות ולסכם עם python (csv או pandas) במקום לקרוא הכל.'
    case 'word': return `Word: docx לקרוא עם python-docx (ב-Mac python3 במקום python: python -c "import docx,sys; print('\\n'.join(p.text for p in docx.Document(sys.argv[1]).paragraphs))" "${f}"), או לפתוח את הזיפ ולקרוא word/document.xml. doc ישן או rtf: soffice --headless --convert-to txt, וב-Mac גם textutil -convert txt.`
    case 'presentation': return 'מצגת: pptx הוא זיפ. לקרוא את הטקסט מ-ppt/slides/slide*.xml (python-pptx אם מותקן). ישן (ppt): soffice --headless --convert-to pdf ואז Read.'
    case 'text': return 'קובץ טקסט: לקרוא עם Read.'
    case 'archive': return 'קובץ מכווץ: קודם לראות מה בפנים (tar -tf או unzip -l), ולחלץ רק אם צריך, לתוך אותה תיקייה.'
    default: return 'סוג קובץ לא מוכר: לבדוק סוג (file / סיומת), ואם אפשר לקרוא כטקסט, לקרוא. לא להריץ קבצים שהתקבלו.'
  }
}

// קישורים למסמכי גוגל בטקסט. מחזיר [{ kind, id, url, export }]
export function googleLinks(text) {
  const out = []
  const rx = /https?:\/\/docs\.google\.com\/(document|spreadsheets|presentation)\/d\/([A-Za-z0-9_-]{20,})[^\s]*/g
  for (const m of String(text || '').matchAll(rx)) {
    const fmt = { document: 'docx', spreadsheets: 'xlsx', presentation: 'pdf' }[m[1]]
    out.push({ kind: m[1], id: m[2], url: m[0], export: `https://docs.google.com/${m[1]}/d/${m[2]}/export?format=${fmt}` })
  }
  const drive = /https?:\/\/drive\.google\.com\/(?:file\/d\/|open\?id=)([A-Za-z0-9_-]{20,})/g
  for (const m of String(text || '').matchAll(drive)) out.push({ kind: 'drive', id: m[1], url: m[0], export: `https://drive.google.com/uc?export=download&id=${m[1]}` })
  return out
}

// ---------- תמלול: עבודה אחת בכל פעם (המעבד עמוס), תור לפי אורך (קצר קודם) ----------
const queue = []           // {file, seconds, resolve, reject}
let busy = false

function next() {
  if (busy || !queue.length) return
  queue.sort((a, b) => a.seconds - b.seconds)
  const job = queue.shift(); busy = true
  transcribeFile(WHISPER, job.file, job.seconds)
    .then(job.resolve, job.reject)
    .finally(() => { busy = false; next() })
}
function runTranscribe(file, seconds) {
  return new Promise((resolve, reject) => { queue.push({ file, seconds, resolve, reject }); next() })
}

// הורדה + תמלול, פעם אחת לכל הודעה. התמלול נשמר גם כקובץ txt ליד ההקלטה.
const transcripts = new Map() // msgId -> Promise<{text, lang, sec, file, txt}>
export function transcribeMsg(msg, sock, media) {
  const id = msg.key.id
  if (!transcripts.has(id)) transcripts.set(id, (async () => {
    const file = await saveMedia(msg, sock, media)
    const txt = file.replace(/\.[^.]+$/, '.txt')
    if (fs.existsSync(txt)) return { text: fs.readFileSync(txt, 'utf8'), file, txt }
    const t0 = Date.now()
    const r = await runTranscribe(file, media.seconds || 60)
    fs.writeFileSync(txt, r.text)
    console.log(`[תמלול] ${path.basename(file)}: ${r.sec} שניות, ${r.lang}, ${Math.round((Date.now() - t0) / 1000)} שניות עבודה`)
    return { ...r, file, txt }
  })().catch(e => { transcripts.delete(id); throw e }))
  return transcripts.get(id)
}

// תמלול קיים לפי מזהה הודעה (כשהבעלים מגיב להקלטה שכבר תומללה)
export function transcriptById(id) {
  if (transcripts.has(id)) return transcripts.get(id)
  if (!fs.existsSync(MEDIA_DIR)) return null
  const f = fs.readdirSync(MEDIA_DIR).find(n => n.endsWith(`${id}.txt`))
  return f ? Promise.resolve({ text: fs.readFileSync(path.join(MEDIA_DIR, f), 'utf8'), txt: path.join(MEDIA_DIR, f) }) : null
}
