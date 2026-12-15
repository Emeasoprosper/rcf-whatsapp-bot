// Files people send Bro Paul for the library (past questions, notes…).
//  - In DM: everything sent together is one batch. He reacts 📥 to each file
//    as it lands, says thank you ONCE, and asks "any other one?". When they
//    say no, he sends the list of all they added and thanks them again. Files
//    he can't judge are asked about together, in one question.
//  - In a group (only groups with "Ask for materials" on): when they tag him,
//    reply to his message (e.g. his "who has…?" ask) or the caption/file name
//    is clearly a course material. One thank-you per batch, no questions.
// Photos sent together (an album of past-question pages) become one PDF.
// The backend (POST /api/bot/uploads) names it, files it and fulfils any
// open requests for that course.
import { downloadMediaMessage } from '@whiskeysockets/baileys'
import pino from 'pino'
import { config } from './config.js'
import { botUpload } from './backend.js'
import { groupSettings } from './groups.js'
import { logActivity } from './activity.js'
import { remember } from './chatMemory.js'

// Only clear signs of study material. Generic words ("lecture", "course",
// "semester", "test") also appear on event flyers ("ETF Lecture Hall"), so
// they don't count; the library AI also looks at every picture/PDF before
// anything is saved.
const ACADEMIC = /\b[A-Za-z]{3}\s?-?\d{3}\b|past\s*questions?|\bp\.?\s?q'?s\b|\bpq\b|lecture\s*notes?|course\s*(notes?|materials?|outline)|handouts?|textbooks?|syllabus|scheme of work/i
const COURSE_CODE = /\b[A-Za-z]{3}\s?-?\d{3}\b/
const DOC_TYPES = /pdf|msword|officedocument|powerpoint|presentation/i
const ALBUM_WAIT_MS = 20 * 1000 // photos sent together arrive one by one
const QUIET_MS = 12 * 1000 // no new file for this long = they've finished sending
const BATCH_MS = 30 * 60 * 1000 // how long he remembers what they were sending

const albums = new Map() // `${jid}|${sender}` -> { files, caption, timer }
const batches = new Map() // `${jid}|${sender}` -> one person's files, see openBatch

const first = (name) => (String(name || '').trim().split(/\s+/)[0] || 'friend')

function mediaOf(msg) {
  const doc = msg.documentMessage || msg.documentWithCaptionMessage?.message?.documentMessage
  if (doc) {
    return { kind: 'document', caption: doc.caption || '', fileName: doc.fileName || doc.title || 'document', mimetype: doc.mimetype || 'application/octet-stream' }
  }
  if (msg.imageMessage) return { kind: 'image', caption: msg.imageMessage.caption || '', fileName: 'photo.jpg', mimetype: msg.imageMessage.mimetype || 'image/jpeg' }
  return null
}

async function download(sock, m) {
  return downloadMediaMessage(m, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage })
}

// "1785157569864_0_MTH102_Derivative.pdf" -> "MTH102 Derivative.pdf". The
// library uses the file name as the title when its AI can't read the file, so
// download numbers are dropped, and a name that is only a code is no name.
export function cleanFileName(name) {
  const [, base, ext] = /^(.*?)(\.[a-z0-9]{2,5})?$/is.exec(String(name || '').trim())
  let title = base.replace(/[_\s]+/g, ' ').trim()
  title = title.replace(/^\d{10,}(\s+\d{1,2}(?=\s))?[\s-]*/, '').trim()
  if (/^[0-9a-f\s-]{16,}$/i.test(title) && /\d/.test(title)) title = ''
  return `${title || 'document'}${ext || ''}`
}

const plainName = (fileName) => fileName.replace(/\.[a-z0-9]{2,5}$/i, '')

function openBatch(sock, { jid, isGroup, senderId, senderName }) {
  const key = `${jid}|${senderId}`
  let b = batches.get(key)
  if (!b || (!b.busy && Date.now() - b.lastAt > BATCH_MS)) {
    for (const [k, old] of batches) if (!old.busy && Date.now() - old.lastAt > BATCH_MS) batches.delete(k)
    b = { key, jid, isGroup, senderId, busy: 0, queue: Promise.resolve(), fresh: [], all: [], held: [], failed: [], asked: false, finished: false }
    batches.set(key, b)
  }
  b.sock = sock
  b.senderName = senderName || b.senderName || ''
  b.lastAt = Date.now()
  return b
}

// busy counts files still downloading, uploading or being collected. The
// thank-you waits until it's 0 and nothing new has come for a short while.
function begin(b) {
  b.busy += 1
  clearTimeout(b.timer)
  b.timer = null
}

function finish(b) {
  b.busy -= 1
  b.lastAt = Date.now()
  if (b.busy > 0) return
  clearTimeout(b.timer)
  b.timer = setTimeout(() => {
    b.timer = null
    report(b).catch((err) => console.error('Upload thank-you failed:', err.message))
  }, QUIET_MS)
}

async function say(b, text, quoted) {
  await b.sock.sendMessage(b.jid, { text }, quoted ? { quoted } : undefined).catch((err) => console.error('Could not send:', err.message))
  remember(b.jid, { text, fromBot: true })
}

// Adds one item (a document, or an album of photos) to the library. One at a
// time per person, so ten files at once don't overload the server.
function addToLibrary(b, { files, caption, label, confirmed = false, message = null }) {
  begin(b)
  b.queue = b.queue
    .then(async () => {
      const send = (sure) =>
        botUpload({ caption, whatsappId: b.senderId, whatsappName: b.senderName, groupJid: b.isGroup ? b.jid : '', confirmed: sure ? 'true' : '' }, files)
      let result
      try {
        result = await send(confirmed)
        // The library's AI couldn't look at it, but the name says it all
        // ("MTH 102 …"): no need to ask about that one in a DM.
        if (result.status === 'unverified' && !b.isGroup && files[0].kind === 'document' && ACADEMIC.test(`${caption} ${label}`)) result = await send(true)
      } catch (err) {
        console.error('Library upload from WhatsApp failed:', err.message)
        b.failed.push(label)
        return
      }
      if (result.status === 'not_material' || result.status === 'unverified') {
        console.log(`Not saved (${result.status}): ${result.reason || ''}`)
        // In groups people share flyers and photos all the time: stay quiet.
        if (!b.isGroup) b.held.push({ files, caption, label })
        return
      }
      b.fresh.push(result)
      if (!b.all.some((r) => r.url === result.url)) b.all.push(result)
      b.quoted = message || b.quoted
      logActivity('upload', b.isGroup ? b.jid : null, `Added "${result.title}" to the library (sent by ${b.senderName || 'a member'})`)
      if (message) await b.sock.sendMessage(b.jid, { react: { text: '📥', key: message.key } }).catch(() => {})
    })
    .catch((err) => console.error('Adding to the library failed:', err.message))
    .finally(() => finish(b))
}

const pick = (list) => list[Math.floor(Math.random() * list.length)]
const thanksOpening = (name) => pick([`Thank you so much ${name} 🙏❤️`, `Ahh thank you ${name} 🙏❤️`, `${name}, thank you so much 🙏`])
const bulletList = (names) => names.map((n) => `• *${n}*`).join('\n')

function listItems(items) {
  return items.map((r, i) => `${items.length > 1 ? `${i + 1}. ` : ''}*${r.title}*${r.status === 'pending' ? ' (the library team will check it first)' : ''}\n${r.url}`).join('\n\n')
}

// What happened to the new files, in a sentence ('' when none were new).
function outcome(fresh) {
  const added = fresh.filter((r) => r.status === 'published')
  const waiting = fresh.filter((r) => r.status === 'pending')
  const name = (list) => (list.length === 1 ? `*${list[0].title}*` : list.length === 2 && list.length === fresh.length ? 'both' : list.length === fresh.length ? `all ${list.length}` : `${list.length} of them`)
  const parts = []
  if (added.length) parts.push(`added ${name(added)} to the library so everyone can use ${added.length === 1 ? 'it' : 'them'}`)
  if (waiting.length) parts.push(`passed ${name(waiting)} to the library team to check`)
  return parts.length ? `I've ${parts.join(', and ')}.` : ''
}

// Files we already had: said kindly, with no link. He keeps them in mind for
// a while and shows the link only if the person asks (showKnownMaterial).
const known = new Map() // `${jid}|${sender}` -> { items, at }

function alreadyHave(b, had) {
  const before = known.get(b.key)
  const items = [...(before && Date.now() - before.at < BATCH_MS ? before.items : []), ...had]
  known.set(b.key, { items: [...new Map(items.map((r) => [r.url, r])).values()], at: Date.now() })
  if (known.size > 500) known.delete(known.keys().next().value)
  return had.length === 1
    ? `Sorry o, we already have *${had[0].title}* in the library 😊 If you'd like to see it, just ask me.`
    : `Sorry o, we already have these ones in the library 😊\n${bulletList(had.map((r) => r.title))}\nIf you'd like to see any of them, just ask me.`
}

const SHOW = /\b(link|show|see|view|open|check|read|where|send\s+(it|them|me|the)|share\s+(it|them|the)|drop\s+(it|them|the))\b/i
const SHOW_WORDS = /\b(yes|yeah|yea|yep|ok|okay|please|pls|plz|abeg|can|could|i|you|u|me|us|the|a|it|them|that|this|one|ones|those|these|of|for|to|in|is|are|want|would|like|let|may|just|now|then|link|links|show|see|view|open|check|read|where|send|share|drop|give|get|library|book|books|file|files|material|bro|paul|sir|ma|thanks|thank|any|all|both|already|have|had|said)\b/gi

// "Let me see it", "send the link", "show me the MTH 102 one": the link to
// what he said we already have. Returns true if that's what they asked.
export async function showKnownMaterial(sock, jid, text, { senderId, quoted }) {
  const k = known.get(`${jid}|${senderId}`)
  if (!k || Date.now() - k.at > BATCH_MS) return false
  const t = text.replace(/@\S+/g, ' ').replace(/[’‘]/g, "'").trim()
  // "Let me send it", "I'll share them": they're sending, not asking.
  if (t.length > 120 || !SHOW.test(t) || /\b(let\s+me|i'?ll|i\s+(will|want\s+to|can|go))\s+(send|share|drop)\b/i.test(t)) return false
  const plain = (s) => s.toLowerCase().replace(/([a-z]{3})\s?(\d{3})/g, '$1 $2')
  const words = plain(t.replace(SHOW_WORDS, ' ')).match(/[\p{L}\p{N}]+/gu) || []
  // Words that name something else ("show me GST 101") are a new request.
  const items = k.items.filter((r) => words.every((w) => plain(r.title).includes(w)))
  if (!items.length) return false
  const reply = `Here you go 😊\n\n${items.map((r) => `*${r.title}*\n${r.url}`).join('\n\n')}`
  await sock.sendMessage(jid, { text: reply }, quoted ? { quoted } : undefined).catch((err) => console.error('Could not send:', err.message))
  remember(jid, { text: reply, fromBot: true })
  return true
}

// They've stopped sending: one message for everything since the last one.
async function report(b) {
  const { fresh, failed, held } = b
  if (!fresh.length && !failed.length && !(held.length && !b.heldAsked) && !(b.finished && b.all.length)) return
  b.fresh = []
  b.failed = []
  const name = first(b.senderName)
  const told = fresh.reduce((n, r) => n + (r.fulfilled || 0), 0)
  const added = fresh.filter((r) => r.status !== 'duplicate')
  const had = fresh.filter((r) => r.status === 'duplicate')
  const lines = []
  if (fresh.length) lines.push(`${thanksOpening(name)} ${outcome(added)}`.trim())
  if (had.length) lines.push(alreadyHave(b, had))
  if (told) lines.push(`${told === 1 ? 'Someone was' : `${told} people were`} waiting for this, and I've let them know 🎉`)
  if (failed.length) lines.push(`${fresh.length ? '' : `Thank you, ${name}! 🙏 `}${failed.length === 1 ? "This one didn't go through" : "These ones didn't go through"}, please send again in a little while:\n${bulletList(failed)}`)

  if (b.isGroup) {
    if (added.length) lines.push(listItems(added))
    if (lines.length) await say(b, lines.join('\n\n'), b.quoted)
    return
  }
  if (held.length) {
    const one = held.length === 1
    lines.push(
      `${lines.length ? '' : `Thank you, ${name}! 🙏 `}I'm not sure about ${one ? 'this one' : `these ${held.length}`}:\n${bulletList(held.map((h) => h.label))}\n\n` +
        `${one ? 'Is it' : 'Are they'} for the library? Say *yes* and I'll add ${one ? 'it' : 'them'}, or tell me the course (e.g. *MTH 211 past questions*).`
    )
    b.heldAsked = true
  } else if (b.finished && b.all.length) {
    return summary(b, failed, had)
  } else if (fresh.length) {
    lines.push(pick(['Is there any other one? 😊', 'Any other one? 😊', 'You get any other one? 😊']))
    b.asked = true
  }
  await say(b, lines.join('\n\n'))
}

// "No, that's all": everything they added, with links, and a last thank-you.
async function summary(b, failed = [], had = []) {
  batches.delete(b.key)
  clearTimeout(b.timer)
  // What we already had isn't listed: it isn't new, and the link is only
  // for someone who asks.
  const added = b.all.filter((r) => r.status !== 'duplicate')
  const n = added.length
  const name = first(b.senderName)
  let text = n ? `Alright ${name} 🙌 Here's ${n === 1 ? 'what you added' : `everything you added, ${n} in all`}:\n\n${listItems(added)}` : `Alright ${name} 🙌`
  if (had.length) text += `\n\n${alreadyHave(b, had)}`
  if (failed.length) text += `\n\nThese didn't go through, please try again later:\n${bulletList(failed)}`
  await say(b, `${text}\n\n${n ? 'Thank you once again, this will really help someone 🙏❤️' : 'Thank you for thinking of us, I really appreciate it 🙏❤️'}`)
}

// Call for every incoming message before any text handling.
// Returns true when the message was a library file and has been dealt with.
export async function handleIncomingMaterial(sock, m, msg, { jid, isGroup, senderId, senderName, mentionedBot = false, repliedToBot = false }) {
  if (!config.autoUploadMaterials || !config.botApiKey || m.key.fromMe) return false
  const media = mediaOf(msg)
  if (!media) return false
  if (media.kind === 'document' && !DOC_TYPES.test(media.mimetype)) return false
  if (media.kind === 'document') media.fileName = cleanFileName(media.fileName)

  if (isGroup) {
    if (!groupSettings(jid).askForMaterials) return false
    const academic = ACADEMIC.test(media.kind === 'document' ? `${media.caption} ${media.fileName}` : media.caption)
    // Photos and PDFs go to the library AI, which looks at them (one photo of
    // a past question is caught even with no caption; a flyer is ignored).
    // Word/PowerPoint can't be looked at, so they need a clear caption/name.
    const aiCanCheck = media.kind === 'image' || /pdf/i.test(media.mimetype)
    if (!(mentionedBot || repliedToBot || academic || aiCanCheck)) return false
  }

  const b = openBatch(sock, { jid, isGroup, senderId, senderName })
  begin(b)
  try {
    const buffer = await download(sock, m)
    const file = { buffer, mimetype: media.mimetype, fileName: media.fileName, kind: media.kind }
    const label = plainName(media.fileName)
    if (!isGroup) remember(jid, { name: senderName, text: `[sent a ${media.kind === 'document' ? `file: ${label}` : 'photo'}]${media.caption ? ` ${media.caption}` : ''}` })
    if (media.kind === 'document') addToLibrary(b, { files: [file], caption: media.caption || label, label, message: m })
    else collect(b, file, media.caption, m)
    return true
  } catch (err) {
    console.error('Could not download the shared file:', err.message)
    return false
  } finally {
    finish(b)
  }
}

// Photos are collected for a short while (an album arrives one by one).
function collect(b, file, caption, message) {
  let album = albums.get(b.key)
  if (!album) {
    album = { files: [], caption: '' }
    albums.set(b.key, album)
    begin(b)
  }
  album.files.push(file)
  if (caption) album.caption = album.caption ? `${album.caption} ${caption}` : caption
  clearTimeout(album.timer)
  album.timer = setTimeout(() => {
    albums.delete(b.key)
    const label = album.caption.slice(0, 80) || (album.files.length === 1 ? 'The photo' : `The ${album.files.length} photos`)
    addToLibrary(b, { files: album.files, caption: album.caption, label, message })
    finish(b)
  }, ALBUM_WAIT_MS)
}

// "No", "no that's all", "I'm done", "nothing else for now": only these
// words, so "no be so" or "no wait, one more" isn't taken as finished.
const DONE_CORE = /\b(no+|nope|nah|none|nothing|done|finished|that'?s\s+(all|it)|that\s+is\s+(all|it)|e\s+don\s+(do|finish))\b/i
const DONE_WORDS = /\b(no+|nope|nah|none|nothing|done|finished|finish|that'?s|that|is|it|all|e|don|do|i|i'?m|am|we|don'?t|not|have|any|more|other|others|one|ones|else|again|for|now|today|left|thanks?|thank|you|sir|ma|bro|paul|please|ok|okay|there)\b/gi
const isDone = (t) => t.length <= 70 && !t.includes('?') && DONE_CORE.test(t) && !t.replace(DONE_WORDS, '').replace(/[^\p{L}\p{N}]+/gu, '')
const MORE = /^\W*(yes|yeah|yea|yep|sure|wait|hold\s+on|one\s+more|another)\b/i

// A DM text while they're sending files: their answer to "is it for the
// library?" or "any other one?". Returns true if it was handled.
export async function completePendingMaterial(sock, jid, text, { senderId, senderName }) {
  if (await showKnownMaterial(sock, jid, text, { senderId })) return true
  const b = batches.get(`${jid}|${senderId}`)
  if (!b) return false
  const working = b.busy > 0 || Boolean(b.timer)
  if (!working && Date.now() - b.lastAt > BATCH_MS) {
    batches.delete(b.key)
    return false
  }
  const t = text.replace(/[’‘]/g, "'").trim()
  const done = isDone(t)
  const heard = () => {
    b.sock = sock
    b.lastAt = Date.now()
    remember(jid, { name: senderName, text })
  }

  if (b.held.length && b.heldAsked) {
    if (done || /^\s*(nope|nah|no,|not|it'?s not)\b/i.test(t)) {
      heard()
      b.held = []
      b.heldAsked = false
      if (working) {
        b.finished = true
        await say(b, "No wahala, I'll leave that out 👍 Let me finish the rest.")
      } else if (b.all.length) await summary(b)
      else {
        batches.delete(b.key)
        await say(b, 'No wahala 😊')
      }
      return true
    }
    if (t.includes('?') || t.length > 120) return false
    if (!ACADEMIC.test(t) && !/^\W*(yes|yeah|yea|yep|sure|ok(ay)?)\b|\bbooks?\b|\b(upload|add)\b/i.test(t)) return false
    heard()
    const items = b.held
    b.held = []
    b.heldAsked = false
    await say(b, 'Alright, adding it now 👍'.replace('it', items.length > 1 ? 'them' : 'it'))
    for (const item of items) {
      // A file that carries its own course code keeps it.
      const caption = COURSE_CODE.test(item.caption) ? `${item.caption} ${t}` : `${t} ${item.caption}`
      addToLibrary(b, { ...item, caption: caption.trim(), confirmed: true })
    }
    return true
  }

  // "Upload the above", "have you added them?" while he's still on it.
  if (working && t.length <= 70 && !COURSE_CODE.test(t) && /\b(upload(ed)?|add(ed)?|(get|got|receive|received|see|seen)\s+(it|them|the|my))\b/i.test(t)) {
    heard()
    await say(b, ['Yeah got them, adding them now 👍', "On it, I'll tell you when they're in", 'Seen them, still adding 👍'][Math.floor(Math.random() * 3)])
    return true
  }
  if (done && (b.asked || (working && !/^\W*no+\W*$/i.test(t)))) {
    heard()
    if (!working && b.all.length) await summary(b)
    else {
      b.finished = true
      await say(b, 'Alright, let me finish adding them 👍')
    }
    return true
  }
  if (b.asked && !working && t.length <= 60 && !t.includes('?') && MORE.test(t)) {
    heard()
    await say(b, 'Okay, send it 👍')
    return true
  }
  return false
}
