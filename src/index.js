import makeWASocket, { DisconnectReason, downloadMediaMessage, fetchLatestWaWebVersion } from '@whiskeysockets/baileys'
import QRCode from 'qrcode'
import pino from 'pino'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { config } from './config.js'
import { handleMessage, handlePrivateMessage, maybeChimeIn, maybePrayAlong, isTryAgainLine, REACT_MARKER, takeAiCall, thanksReply } from './handler.js'
import { logChat, startChatLog } from './chatLog.js'
import { speak, suitsVoice } from './voice.js'
import { addBookPreviews } from './linkPreview.js'
import { aiHealth, transcribeVoice } from './ai.js'
import { remember, recentChat, inPrayer, loadChat } from './chatMemory.js'
import { startPoster, queueWelcome, allowRepostToday } from './poster.js'
import { loadAuth } from './authStore.js'
import { isAllowedGroup, refreshGroups, reportGroup, reportAllGroups, groupSettings, whenNewGroup, whenSettingsChange, markLeft } from './groups.js'
import { rememberPost, introSignature, cleanUpGroup, recallLatestFeatured } from './cleanup.js'
import { setStatus, startHeartbeat, currentStatus } from './status.js'
import { HEART, isThanksOnly, isBirthdayWish, isGoodNews, shouldReact, isPrayerLike } from './reactions.js'
import { initStickers, learnSticker, forgetLastSticker, relabelLastSticker, stickerSummary, maybeSendSticker, splitStickerTag, MOODS } from './stickers.js'
import { handleBirthdayWish } from './birthday.js'
import { initState, getState, setState } from './state.js'
import { startLiveSettings } from './liveSettings.js'
import { startActivityLog, logActivity } from './activity.js'
import { handleIncomingMaterial, handleQuotedMaterial, completePendingMaterial, showKnownMaterial } from './materials.js'
import { answerAway, catchUpCommand, owed, startAwayReplies } from './catchup.js'
import { dmNightLine, groupNightLine, inDanger, isOffline, missed, noteMissed } from './night.js'
import { visualKind, readVisual } from './visuals.js'

const QR_FILE = 'qr.png'
const GROUP_REFRESH_MS = 60 * 1000
// Sent while the server was down: older than this is left alone, and newer
// than JUST_NOW (a quick restart) is answered as if it just came.
const MISSED_MAX_MS = 3 * 24 * 60 * 60 * 1000
const JUST_NOW_MS = 10 * 60 * 1000

// WhatsApp refuses an out-of-date WhatsApp Web version with code 405
// ("Connection Failure") before any QR is shown. Baileys' bundled version goes
// stale, so when the latest can't be fetched we use the newest version known
// to work (checked 31 Dec 2026), or WA_VERSION from the host's settings
// (e.g. 2.3000.1061147668) if this ever happens again.
const KNOWN_GOOD_WA_VERSION = [2, 3000, 1061147668]
let waVersion = null
let refused = 0 // 405s in a row

const newer = (a, b) => (a[2] >= b[2] ? a : b)

async function getWaVersion() {
  const forced = String(process.env.WA_VERSION || '').trim().split('.').map(Number)
  if (forced.length === 3 && forced.every((n) => Number.isInteger(n) && n > 0)) return forced
  if (waVersion) return waVersion
  const { version, isLatest, error } = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10000) })
  if (isLatest) {
    console.log(`Using latest WhatsApp Web version ${version.join('.')}`)
    waVersion = version // only a fetched version is remembered; a failed fetch is tried again next time
    return version
  }
  const fallback = newer(version, KNOWN_GOOD_WA_VERSION)
  console.warn(`Could not fetch latest WhatsApp Web version${error?.message ? `: ${error.message}` : ''}; using ${fallback.join('.')}`)
  return fallback
}

const announcedGroups = new Set()
// 🙏 on prayers during a session, at most this often per group, so it reads
// as joining in rather than a reaction on every line.
const PRAYER_REACT_GAP_MS = 30 * 1000
const lastPrayerReact = new Map()
let currentSock = null
let activeSock = null
let relinkSock = null

const bareId = (jid) => String(jid || '').split('@')[0].split(':')[0]
const botIds = (sock) => [sock.user?.id, sock.user?.lid].filter(Boolean).map(bareId)

// Disappearing-message and view-once wrappers hide the real message inside.
function unwrap(msg) {
  return msg?.ephemeralMessage?.message || msg?.viewOnceMessageV2?.message || msg?.viewOnceMessage?.message || msg
}

function readText(msg) {
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    msg.documentWithCaptionMessage?.message?.documentMessage?.caption ||
    ''
  )
}

function readContext(msg) {
  return (
    msg.extendedTextMessage?.contextInfo ||
    msg.imageMessage?.contextInfo ||
    msg.videoMessage?.contextInfo ||
    msg.documentMessage?.contextInfo ||
    msg.documentWithCaptionMessage?.message?.documentMessage?.contextInfo ||
    msg.stickerMessage?.contextInfo ||
    msg.audioMessage?.contextInfo ||
    {}
  )
}

const MAX_VOICE_SECONDS = 180

// A voice note turned into text, so it's handled like a typed message.
// Returns '' when it isn't a voice note, is too long, or couldn't be heard.
// source = the message holding the audio when it isn't m itself (a voice
// note m replies to); replies about it still quote m.
async function voiceText(sock, m, msg, jid, source = m) {
  const audio = msg?.audioMessage
  if (!audio) return ''
  if ((audio.seconds || 0) > MAX_VOICE_SECONDS) {
    await sock.sendMessage(jid, { text: 'That voice note is a bit long for me 😅 Can you send a shorter one (under 3 minutes) or type it?' }, { quoted: m }).catch(() => {})
    return ''
  }
  if (!takeAiCall()) return ''
  try {
    sock.sendPresenceUpdate('composing', jid).catch(() => {})
    const buffer = await downloadMediaMessage(source, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage })
    const text = await transcribeVoice(buffer, audio.mimetype || 'audio/ogg')
    if (text) console.log(`[voice] Heard ${audio.seconds || '?'}s voice note: "${text.slice(0, 80)}"`)
    else await sock.sendMessage(jid, { text: "I couldn't catch that voice note 🎧 Can you say it again or type it?" }, { quoted: m }).catch(() => {})
    return text
  } catch (err) {
    console.error('Voice note transcription failed:', err.message)
    await sock.sendMessage(jid, { text: 'Network dey do me small, I no fit play that voice note 😅 Try again in a minute or type it?' }, { quoted: m }).catch(() => {})
    return ''
  }
}

// A typed message replying to a voice note ("Bro Paul, answer this"): listen
// to that voice note too, even one sent before the bot could hear them.
// A bare tag becomes just the voice note; anything longer keeps both.
async function withQuotedVoice(sock, m, jid, text, ctx) {
  const quoted = unwrap(ctx.quotedMessage)
  if (!quoted?.audioMessage) return text
  const source = { key: { remoteJid: jid, id: ctx.stanzaId, participant: ctx.participant }, message: ctx.quotedMessage }
  const heard = await voiceText(sock, m, quoted, jid, source)
  if (!heard) return text
  const typed = text.replace(/@\S+/g, ' ').replace(/\bbro\s*paul\b/i, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  return typed.length < 15 ? heard : `${text}\n(The voice note they replied to says: "${heard}")`
}

// One-to-one chat (phone number or WhatsApp's newer @lid ids). Status
// updates, channels and broadcast lists are not chats and are ignored.
const isPrivateChat = (jid) => /@(s\.whatsapp\.net|lid)$/.test(jid)

// The owner (CREATOR_PHONE, or anyone in STICKER_TEACHERS) can teach stickers.
// WhatsApp may show a private chat as an @lid id; the phone number then
// comes in remoteJidAlt / senderPn.
function isStickerTeacher(m, jid) {
  const digits = config.creatorPhone.replace(/\D/g, '')
  const owner = digits.startsWith('0') ? `234${digits.slice(1)}` : digits
  const allowed = [owner, ...config.stickerTeachers]
  const ids = [jid, m.key.remoteJidAlt, m.key.senderPn, m.key.participantAlt].filter(Boolean).map(bareId)
  return ids.some((id) => allowed.includes(id))
}

const MOOD_WORD = MOODS.join('|')

// Owner-only text commands about the sticker pack. Returns a reply or null.
async function stickerCommand(text) {
  const t = text.trim().toLowerCase()
  if (/^(my\s+|your\s+)?stickers\??$|^sticker\s+pack\??$/.test(t)) return stickerSummary()
  if (/\b(forget|delete|remove)\s+(the\s+)?last\s+sticker\b/.test(t)) {
    const gone = await forgetLastSticker()
    return gone ? `Done, I've forgotten that ${gone.mood} sticker 🗑️` : 'There is no sticker to forget yet.'
  }
  const relabel = new RegExp(`\\blast\\s+sticker\\s+(is|=|means|for)\\s+(${MOOD_WORD})\\b`).exec(t)
  if (relabel) {
    const s = await relabelLastSticker(relabel[2])
    return s ? `Got it, I'll use that one for *${s.mood}* ✅` : 'There is no sticker to correct yet.'
  }
  return null
}

async function learnFromOwner(sock, m, jid) {
  try {
    const webp = await downloadMediaMessage(m, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage })
    const { sticker, isNew } = await learnSticker(webp)
    const reply = isNew
      ? `Got it ${sticker.emoji || '✅'} I see: _${sticker.description || 'a sticker'}_.\nI'll use it for *${sticker.mood}* moments.\n\nWrong? Say *last sticker is thanks* (or funny, celebrate, prayer, greeting...).`
      : `I already have this one (${sticker.mood}) 👍`
    await sock.sendMessage(jid, { text: reply })
  } catch (err) {
    console.error('Learning sticker failed:', err.message)
    await sock.sendMessage(jid, { text: "I couldn't read that sticker. Please send it again in a minute 🙏" }).catch(() => {})
  }
}

// The owner, typing on the bot's own phone, replies "answer" to a member's
// voice note (e.g. one sent before the bot could hear them): the "answer"
// is removed and the bot answers the voice note as if it had just arrived.
const ANSWER_CMD = /^\W*(bro\s*paul\W*)?(answer|reply)(\s+(am|this|it|him|her))?\W*$/i

async function answerOnBehalf(sock, m, jid) {
  const msg = unwrap(m.message)
  const text = msg ? readText(msg) : ''
  if (!text || !ANSWER_CMD.test(text)) return
  const ctx = readContext(msg)
  if (!unwrap(ctx.quotedMessage)?.audioMessage || !ctx.stanzaId) return
  sock.sendMessage(jid, { delete: m.key }).catch(() => {})
  console.log(`[voice] Owner asked to answer an earlier voice note in ${bareId(jid)}`)
  const voiceNote = { key: { remoteJid: jid, id: ctx.stanzaId, fromMe: false }, message: ctx.quotedMessage, pushName: '' }
  return onPrivateMessage(sock, voiceNote, jid)
}

// A voice note gets a voice note back when the reply suits being spoken (no
// links or lists) and today's AI limit allows; otherwise, or if the voice
// fails, the usual text. Voice notes are for private chats only (the free
// voice allowance is small); groups always get text. Returns { sent, spoken }.
async function sendReply(sock, jid, reply, { asVoice = false, quoted } = {}) {
  const opts = quoted ? { quoted } : undefined
  const privateChat = !jid.endsWith('@g.us')
  if (asVoice && privateChat && suitsVoice(reply) && takeAiCall()) {
    sock.sendPresenceUpdate('recording', jid).catch(() => {})
    const voice = await speak(reply)
    sock.sendPresenceUpdate('paused', jid).catch(() => {})
    if (voice) {
      const sent = await sock.sendMessage(jid, { audio: voice.audio, mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: voice.seconds }, opts)
      return { sent, spoken: true }
    }
  }
  return { sent: await sock.sendMessage(jid, { text: reply }, opts), spoken: false }
}

// No "our chats are saved" notice under his replies any more: a DM should
// feel like talking to a friend. If someone asks, he answers honestly (see
// PRIVATE_RULES in ai.js).

// Messages sent while the server was down come when he reconnects. Files are
// added now; the rest is kept with the time it was sent, and answered in a
// few minutes, or in the morning (catchup.js).
async function onMissedMessage(sock, m, jid, at) {
  if (!config.privateChats || m.key.fromMe) return
  const msg = unwrap(m.message)
  if (!msg) return
  await loadChat(jid)
  const senderName = m.pushName || ''
  if (await handleIncomingMaterial(sock, m, msg, { jid, isGroup: false, senderId: jid, senderName, owner: isStickerTeacher(m, jid), late: true, at })) return
  const kind = visualKind(msg)
  const isVoice = Boolean(msg.audioMessage)
  const text = isVoice ? await voiceText(sock, m, msg, jid) : readText(msg)
  if (!text) return kind ? void remember(jid, { name: senderName, text: `[sent a ${kind}]`, at }) : undefined
  // Already have it (WhatsApp sometimes hands one over twice).
  const history = recentChat(jid)
  if (history.some((h) => !h.fromBot && Math.abs(h.at - at) < 5000 && h.text.endsWith(text.slice(0, 500)))) return
  if (inDanger(text, history)) return onPrivateMessage(sock, m, jid)
  remember(jid, { name: senderName, text: isVoice ? `(voice note) ${text}` : text, at })
  logChat({ chatJid: jid, chatName: senderName, senderName, kind: isVoice ? 'voice' : 'text', text })
  noteMissed(jid, at)
}

const awayJobs = new Map() // jid -> he's answering what they sent while he was away

async function onPrivateMessage(sock, m, jid) {
  if (!config.privateChats) return
  if (m.key.fromMe) return answerOnBehalf(sock, m, jid)
  const msg = unwrap(m.message)
  if (!msg) return

  // Stickers sent to the bot: the owner is teaching the pack. From anyone
  // else (and GIFs), he looks at it and answers it like part of the chat.
  let visualText = ''
  if (isOffline() && !isStickerTeacher(m, jid) && (msg.stickerMessage || msg.videoMessage?.gifPlayback)) return void remember(jid, { name: m.pushName || '', text: `[sent a ${visualKind(msg)}]` })
  if (msg.stickerMessage || msg.videoMessage?.gifPlayback) {
    if (msg.stickerMessage && isStickerTeacher(m, jid)) return learnFromOwner(sock, m, jid)
    const kind = visualKind(msg)
    await loadChat(jid)
    const seen = takeAiCall()
      ? await readVisual(sock, m, msg, { history: recentChat(jid), quoted: readText(unwrap(readContext(msg).quotedMessage) || {}), senderName: m.pushName || '' }).catch((err) => {
          console.error(`Reading a ${kind} failed:`, err.message)
          return null
        })
      : null
    if (!seen) return void remember(jid, { name: m.pushName || '', text: `[sent a ${kind}]` }) // no blind 😂
    visualText = seen.text
  }

  await loadChat(jid) // what they talked about before a restart
  // A file for the library (past questions, notes, audio…): Bro Paul adds it.
  if (!visualText && (await handleIncomingMaterial(sock, m, msg, { jid, isGroup: false, senderId: jid, senderName: m.pushName || '', owner: isStickerTeacher(m, jid) }))) return

  const isVoice = Boolean(msg.audioMessage)
  if (isVoice && !isOffline()) sock.readMessages([m.key]).catch(() => {})
  let text = visualText || (isVoice ? await voiceText(sock, m, msg, jid) : readText(msg))
  if (!text) return
  if (!isVoice && !visualText) text = await withQuotedVoice(sock, m, jid, text, readContext(msg))
  // "Upload this one", "you didn't do this", replying to a file they sent.
  const ctx = readContext(msg)
  if (!isVoice && !visualText && ctx.quotedMessage && !botIds(sock).includes(bareId(ctx.participant))) {
    const quoted = { key: { remoteJid: jid, id: ctx.stanzaId, participant: ctx.participant }, message: unwrap(ctx.quotedMessage) }
    const who = { jid, senderId: jid, senderName: m.pushName || '', owner: isStickerTeacher(m, jid) }
    if (await handleQuotedMaterial(sock, text, quoted, who)) {
      sock.readMessages([m.key]).catch(() => {})
      if (isOffline() && !who.owner) return
      const line = pickOne(['Okay, let me add it now 👍', 'Ahh my bad, adding it now 🙏', 'Seen, let me add it 👍'])
      await sock.sendMessage(jid, { text: line })
      return void remember(jid, { text: line, fromBot: true })
    }
  }
  // Their answer to "Is it for the library?" or "Is there any other one?".
  if (!isVoice && !visualText && (await completePendingMaterial(sock, jid, text, { senderId: jid, senderName: m.pushName || '' }))) return

  if (!isVoice && isStickerTeacher(m, jid)) {
    const answer = (await stickerCommand(text)) || (await catchUpCommand(() => currentSock || sock, jid, text))
    if (answer) return void sock.sendMessage(jid, { text: answer })
  }

  const senderName = m.pushName || ''
  await awayJobs.get(jid)
  const history = recentChat(jid)
  const away = !isOffline() && !visualText ? owed(jid) : null
  // What was seen in a sticker is only for answering it: never saved.
  const saved = visualText ? `[sent a ${visualKind(msg)}]` : text
  const saidAt = Date.now()
  remember(jid, { name: senderName, text: isVoice ? `(voice note) ${text}` : saved, at: saidAt })
  logChat({ chatJid: jid, chatName: senderName, senderName, kind: isVoice ? 'voice' : 'text', text: saved })

  // They wrote while he was away and he hasn't answered that yet.
  if (away) {
    sock.readMessages([m.key]).catch(() => {})
    sock.sendPresenceUpdate('composing', jid).catch(() => {})
    const job = answerAway(sock, away, text)
    awayJobs.set(jid, job)
    const done = await job
    awayJobs.delete(jid)
    if (done?.covers) return
    if (done) history.push({ name: config.botName, text: done.reply, fromBot: true, at: Date.now() })
  }

  // Offline for the night: kept for the morning (night.js). Not marked as read.
  if (isOffline() && !isStickerTeacher(m, jid) && !inDanger(text, history)) {
    const line = isThanksOnly(text) ? null : dmNightLine(history)
    if (line) {
      await sock.sendMessage(jid, { text: line })
      remember(jid, { text: line, fromBot: true })
    }
    return
  }

  if (isThanksOnly(text)) {
    // Now and then a "thank you" sticker instead of the heart.
    if (await maybeSendSticker(sock, jid, 'thanks', { chance: 0.2 })) return
    const welcome = thanksReply(text)
    if (welcome) {
      await sock.sendMessage(jid, { text: welcome })
      remember(jid, { text: welcome, fromBot: true })
      return
    }
    if (config.reactions) await sock.sendMessage(jid, { react: { text: HEART, key: m.key } }).catch(() => {})
    return
  }

  // Blue ticks + "typing…" while the AI thinks, like a real person.
  sock.readMessages([m.key]).catch(() => {})
  sock.sendPresenceUpdate('composing', jid).catch(() => {})
  const raw = await handlePrivateMessage({ id: m.key.id, senderId: jid, senderName, text, history, isVisual: Boolean(visualText) })
  sock.sendPresenceUpdate('paused', jid).catch(() => {})
  if (!raw) return

  // The AI couldn't answer a casual message: react like a person instead.
  const reaction = REACT_MARKER.exec(raw)
  if (reaction) return void sock.sendMessage(jid, { react: { text: reaction[1], key: m.key } }).catch(() => {})

  const { text: reply, sticker } = splitStickerTag(raw)
  // His AI failed: he says it once, then comes back to it by himself.
  if (isTryAgainLine(reply)) {
    const waiting = history.some((h) => h.fromBot && h.text === reply.trim() && h.at > Date.now() - 10 * 60 * 1000) || Boolean(missed()[jid]?.stuck)
    noteMissed(jid, saidAt, { stuck: true })
    if (waiting) return
  }
  if (reply) {
    const { spoken } = await sendReply(sock, jid, reply, { asVoice: isVoice })
    remember(jid, { text: reply, fromBot: true, kind: spoken ? 'voice' : 'text' })
  }
  if (sticker) await maybeSendSticker(sock, jid, sticker)
  // Private chats stay private: the admin Activity tab only sees that one happened.
  logActivity('private', null, 'Answered a private chat')
}

const pickOne = (list) => list[Math.floor(Math.random() * list.length)]

async function onMessage(sock, m) {
  const jid = m.key?.remoteJid
  if (jid && isPrivateChat(jid)) return onPrivateMessage(sock, m, jid)
  if (!jid || !jid.endsWith('@g.us')) return
  const msg = unwrap(m.message)
  if (!msg) return

  if (!isAllowedGroup(jid)) {
    if (config.botApiKey) {
      // New group: register it. The backend switches it on and notifies the
      // superadmins, so the bot answers from the next message on.
      reportGroup(sock, jid)
    } else if (!announcedGroups.has(jid)) {
      // Safety without the backend: never reply until ALLOWED_GROUP_JID is set.
      announcedGroups.add(jid)
      const hint = config.allowedGroups.length
        ? `add it to ALLOWED_GROUP_JID in .env (comma separated) to enable replies there too`
        : `put ALLOWED_GROUP_JID=${jid} in .env to enable replies there`
      console.log(`[setup] Message seen in group ${jid} -> ${hint}`)
    }
    return
  }

  const fromMe = Boolean(m.key.fromMe)
  const hasDocument = Boolean(msg.documentMessage || msg.documentWithCaptionMessage)

  // Past questions / notes shared for the library (in groups where an admin
  // switched "Ask for materials" on): Bro Paul adds them and says thanks.
  if (!fromMe && (hasDocument || msg.imageMessage)) {
    const mediaCtx = readContext(msg)
    const myIds = botIds(sock)
    const handled = await handleIncomingMaterial(sock, m, msg, {
      jid,
      isGroup: true,
      senderId: m.key.participant || jid,
      senderName: m.pushName || '',
      mentionedBot: (mediaCtx.mentionedJid || []).some((j) => myIds.includes(bareId(j))),
      repliedToBot: Boolean(mediaCtx.quotedMessage) && myIds.includes(bareId(mediaCtx.participant)),
    })
    if (handled) return
  }
  const react = async () => {
    if (!config.reactions) return
    try {
      await sock.sendMessage(jid, { react: { text: HEART, key: m.key } })
      logActivity('react', jid, `🤍 on ${m.pushName || 'a member'}'s message`)
    } catch (err) {
      console.error('React failed:', err.message)
    }
  }

  // Voice notes can't @mention anyone, so in groups the bot only listens to
  // ones sent as a reply to its own message.
  const voiceCtx = msg.audioMessage ? readContext(msg) : null
  const voiceToBot = !fromMe && voiceCtx?.quotedMessage && botIds(sock).includes(bareId(voiceCtx.participant))
  const isVoice = Boolean(voiceToBot)
  let text = isVoice ? await voiceText(sock, m, msg, jid) : readText(msg)
  // A sticker, GIF or photo (no caption) that answers Bro Paul: he looks at
  // it, understands what it means in the conversation and responds like a
  // person who saw it. Others are just noted, so he knows the chat's mood.
  let visualToBot = false
  if (!text) {
    const kind = fromMe ? null : visualKind(msg)
    if (kind) {
      const visualCtx = readContext(msg)
      const toBot = Boolean(visualCtx.quotedMessage) && botIds(sock).includes(bareId(visualCtx.participant))
      await loadChat(jid)
      const before = recentChat(jid)
      const last = before[before.length - 1]
      // Sent right after Bro Paul spoke, before anyone else did: it's about him.
      const afterBot = !toBot && Boolean(last?.fromBot) && Date.now() - last.at < 3 * 60 * 1000
      if (!toBot && !afterBot) {
        remember(jid, { name: m.pushName || '', text: `[sent a ${kind}]` })
        return
      }
      const quoted = toBot ? readText(unwrap(visualCtx.quotedMessage) || {}) : last?.text || ''
      const seen = takeAiCall()
        ? await readVisual(sock, m, msg, { history: before, quoted, senderName: m.pushName || '' }).catch((err) => {
            console.error(`Reading a ${kind} failed:`, err.message)
            return null
          })
        : null
      if (!seen) {
        // Couldn't watch it, or no clear meaning: stay quiet, no blind 😂.
        remember(jid, { name: m.pushName || '', text: `[sent a ${kind}]` })
        return
      }
      text = seen.text
      visualToBot = true
    } else {
      // A shared file with no caption: probably materials, worth a heart.
      if (!fromMe && hasDocument && shouldReact(jid, { text: '', hasDocument })) await react()
      return
    }
  }

  const ctx = readContext(msg)
  const ids = botIds(sock)
  const mentioned = ctx.mentionedJid || []
  const mentionedBot = mentioned.some((j) => ids.includes(bareId(j)))
  const repliedToBot = visualToBot || (Boolean(ctx.quotedMessage) && ids.includes(bareId(ctx.participant)))
  const senderName = m.pushName || ''
  const senderId = m.key.participant || jid
  // "@Bro Paul" as a reply to someone's voice note: listen to it and answer.
  if (!fromMe && !isVoice && (mentionedBot || /^\W*bro\s*paul\b/i.test(text))) text = await withQuotedVoice(sock, m, jid, text, ctx)

  // History is taken before this message is added, so the AI sees it once.
  await loadChat(jid)
  const history = recentChat(jid)
  // What was seen in a sticker is only for answering it: never saved.
  const saved = visualToBot ? `[sent a ${visualKind(msg)}]` : text
  if (!fromMe) remember(jid, { name: senderName, text: isVoice ? `(voice note) ${text}` : saved })

  // Prayer session: no banter. Depending on the group's setting, 🙏 the
  // prayers and now and then add a short prayer. Talking to Bro Paul
  // directly still gets an answer (a reverent one, see handler.js).
  if (!fromMe && !mentionedBot && !repliedToBot && inPrayer(jid) && isPrayerLike(text) && !isBirthdayWish(text)) {
    const mode = groupSettings(jid).prayer
    if (mode !== 'quiet' && config.reactions && Date.now() - (lastPrayerReact.get(jid) || 0) > PRAYER_REACT_GAP_MS) {
      lastPrayerReact.set(jid, Date.now())
      await sock.sendMessage(jid, { react: { text: '🙏', key: m.key } }).catch(() => {})
    }
    if (mode === 'join') {
      const prayer = await maybePrayAlong(jid)
      if (prayer && currentSock) {
        await currentSock.sendMessage(jid, { text: prayer })
        remember(jid, { text: prayer, fromBot: true })
        logActivity('prayer', jid, prayer)
      }
    }
    return
  }

  if (!fromMe && (mentionedBot || repliedToBot) && isThanksOnly(text)) {
    // "thanks Bro Paul" gets a few words (or now and then a sticker), "ok" a heart.
    if (await maybeSendSticker(sock, jid, 'thanks', { chance: 0.2 })) return
    const welcome = thanksReply(text)
    if (!welcome) return void (await react())
    await sock.sendMessage(jid, { text: welcome }, { quoted: m })
    remember(jid, { text: welcome, fromBot: true })
    return
  }

  if (!fromMe && !visualToBot && config.birthdayWishes && groupSettings(jid).birthdays && isBirthdayWish(text)) {
    if (shouldReact(jid, { text, birthday: true })) await react()
    // What the wish replies to (a flyer someone posted, or the person's own
    // news), so Bro Paul wishes the real celebrant, not whoever posted.
    const quotedMsg = ctx.quotedMessage ? unwrap(ctx.quotedMessage) : null
    const quotedSource = quotedMsg ? { key: { remoteJid: jid, id: ctx.stanzaId, participant: ctx.participant }, message: ctx.quotedMessage } : null
    const readPicture = (source, image) => async () => ({
      buffer: await downloadMediaMessage(source, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }),
      mimetype: image.mimetype || 'image/jpeg',
    })
    handleBirthdayWish({
      groupId: jid,
      text,
      mentioned: mentioned.filter((j) => !ids.includes(bareId(j))),
      quoted: quotedMsg
        ? {
            id: ctx.stanzaId,
            author: ctx.participant,
            text: readText(quotedMsg),
            mentions: (readContext(quotedMsg).mentionedJid || []).filter((j) => !ids.includes(bareId(j))),
            hasImage: Boolean(quotedMsg.imageMessage),
            readImage: quotedMsg.imageMessage ? readPicture(quotedSource, quotedMsg.imageMessage) : null,
          }
        : null,
      ownImage: msg.imageMessage ? readPicture(m, msg.imageMessage) : null,
      messageId: m.key.id,
      senderId,
      send: async (content) => {
        const live = currentSock
        if (!live) return
        await live.sendMessage(jid, content)
        remember(jid, { text: content.text, fromBot: true })
        logActivity('birthday', jid, content.text)
        await maybeSendSticker(live, jid, 'celebrate', { chance: 0.6 })
      },
    })
    return
  }

  // Offline for the night: he says so once per group to whoever calls him.
  if (!fromMe && isOffline() && !inDanger(text)) {
    const called = mentionedBot || repliedToBot || /^\W*bro\s*paul\b/i.test(text)
    const line = called && !inPrayer(jid) ? groupNightLine(jid) : null
    if (line) {
      await sock.sendMessage(jid, { text: line }, { quoted: m })
      remember(jid, { text: line, fromBot: true })
    }
    return
  }

  // "Show me" after he said we already have what they sent.
  if (!fromMe && !visualToBot && (mentionedBot || repliedToBot) && (await showKnownMaterial(sock, jid, text, { senderId, quoted: m }))) return

  const raw = await handleMessage({
    id: m.key.id,
    groupId: jid,
    senderId,
    senderName,
    text,
    isGroup: true,
    fromMe,
    mentionedBot,
    repliedToBot,
    isVisual: visualToBot,
    history,
  })

  // A message Bro Paul answers goes to the chat log, just before his reply.
  if (raw && !fromMe) logChat({ chatJid: jid, senderName, kind: isVoice ? 'voice' : 'text', text: saved })

  if (raw && REACT_MARKER.test(raw)) {
    // The AI couldn't answer a casual message: react like a person instead.
    const emoji = REACT_MARKER.exec(raw)[1]
    await sock.sendMessage(jid, { react: { text: emoji, key: m.key } }).catch(() => {})
    logActivity('react', jid, `${emoji} on ${senderName || 'a member'}'s message`)
    return
  }

  if (raw) {
    // The AI may end its reply with [sticker: mood]: text first, then the sticker.
    const { text: reply, sticker } = splitStickerTag(raw)
    if (reply) {
      const { sent, spoken } = await sendReply(sock, jid, reply, { asVoice: isVoice, quoted: m })
      // "Who are you?" gets the introduction: remember it so it can be
      // cleaned up if the group's settings change.
      if (reply.startsWith('Hello everyone! 👋')) rememberPost(jid, sent?.key, 'intro', { signature: introSignature(jid) })
      remember(jid, { text: reply, fromBot: true, kind: spoken ? 'voice' : 'text' })
      const kind = /^Here's what I found|^I couldn't find/.test(reply) ? 'search' : 'reply'
      logActivity(kind, jid, `${senderName || 'Member'}: "${saved.slice(0, 80)}" → ${reply.slice(0, 120)}`)
    }
    if (sticker && !inPrayer(jid)) await maybeSendSticker(sock, jid, sticker)
    return
  }

  if (fromMe) return
  const chime = await maybeChimeIn(jid)
  if (chime) {
    await sock.sendMessage(jid, { text: chime })
    remember(jid, { text: chime, fromBot: true })
    console.log(`[chime] Joined the discussion in ${jid}`)
    logActivity('chime', jid, chime)
    return
  }

  // Good news, testimonies, shared materials: sometimes just a heart; for
  // good news, now and then a celebration sticker instead.
  if (shouldReact(jid, { text, hasDocument })) {
    if (isGoodNews(text) && (await maybeSendSticker(sock, jid, 'celebrate', { chance: 0.5 }))) return
    await react()
  }
}

async function start() {
  setStatus('connecting')
  const version = await getWaVersion()
  const auth = await loadAuth()
  // Messages with one library book link show its cover as the link preview.
  const sock = addBookPreviews(makeWASocket({ auth: auth.state, version, logger: pino({ level: 'silent' }) }))
  activeSock = sock
  currentSock = null

  sock.ev.on('creds.update', auth.saveCreds)

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update

    if (qr) {
      console.log('\nScan this QR with the BOT number: WhatsApp > Linked devices > Link a device\n')
      console.log(await QRCode.toString(qr, { type: 'terminal', small: true }))
      // Terminal QR is hard to scan on small screens, so also save a big image.
      await QRCode.toFile(QR_FILE, qr, { width: 600, margin: 4 }).catch(() => {})
      console.log(`Too small? Open ${path.resolve(QR_FILE)} or the WhatsApp Bot page in the admin app`)
      setStatus('qr', { qrDataUrl: await QRCode.toDataURL(qr, { width: 400, margin: 2 }) })
    }

    if (connection === 'open') {
      refused = 0
      fs.rmSync(QR_FILE, { force: true })
      currentSock = sock
      // For the "DM me" link when business comes up in a group.
      config.botPhone = bareId(sock.user?.id)
      console.log(`Connected as ${sock.user?.id} (login saved in ${auth.where}). ${config.botName} is online.`)
      setStatus('online', { phone: bareId(sock.user?.id) })
      setTimeout(async () => {
        await recallLatestFeatured(currentSock).catch((err) => console.error('Book of the day recall failed:', err.message))
        allowRepostToday()
      }, 15000)
      startPoster(() => currentSock)
      await refreshGroups()
      reportAllGroups(sock)
    }

    if (connection === 'close') {
      if (activeSock === sock) activeSock = null
      currentSock = null
      if (relinkSock === sock) {
        relinkSock = null
        console.log('Fresh QR requested while connecting. Clearing the saved login...')
        await auth.clear()
        setStatus('connecting')
        setTimeout(start, 2000)
        return
      }
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        // Unlinked from the phone, or a superadmin asked for a new number.
        // Forget the old login and show a fresh QR (terminal + admin page).
        console.log('Logged out from WhatsApp. Clearing the saved login and showing a new QR...')
        await auth.clear()
        setTimeout(start, 2000)
        return
      }
      setStatus('connecting')
      // 405: WhatsApp refused this version. Fetch it again next time, and back
      // off (5s, 10s, 20s… up to a minute) instead of retrying every 5 seconds.
      if (code === 405) {
        refused += 1
        waVersion = null
      } else {
        refused = 0
      }
      const delay = code === DisconnectReason.restartRequired ? 0 : Math.min(5000 * 2 ** Math.max(refused - 1, 0), 60000)
      const reason = lastDisconnect?.error?.output?.payload?.message || lastDisconnect?.error?.message || 'unknown reason'
      const location = lastDisconnect?.error?.data?.location
      console.log(`Connection closed (code ${code ?? 'unknown'}, reason ${reason}${location ? `, location ${location}` : ''}). Reconnecting...`)
      setTimeout(start, delay)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    // 'append' = sent while he was disconnected (also copies of his own posts).
    for (const m of messages) {
      try {
        if (type !== 'notify') {
          const at = Number(m.messageTimestamp?.toNumber?.() ?? m.messageTimestamp) * 1000
          const jid = m.key?.remoteJid
          if (m.key?.fromMe || !at || !jid || Date.now() - at > MISSED_MAX_MS) continue
          if (Date.now() - at > JUST_NOW_MS) {
            if (isPrivateChat(jid)) await onMissedMessage(sock, m, jid, at)
            continue
          }
        }
        await onMessage(sock, m)
      } catch (err) {
        console.error('Message handling failed:', err.message)
      }
    }
  })

  // Someone added the bot to a new group.
  sock.ev.on('groups.upsert', (metas) => {
    for (const meta of metas) reportGroup(sock, meta.id, meta)
  })

  sock.ev.on('group-participants.update', ({ id, participants = [], action }) => {
    // Newer Baileys versions send objects instead of plain ids.
    const ids = participants.map((p) => (typeof p === 'string' ? p : p?.id)).filter(Boolean)
    const mine = botIds(sock)
    // Any form of his id (phone number or WhatsApp's @lid id) counts as him.
    const isMe = (p) =>
      [typeof p === 'string' ? p : p?.id, p?.lid, p?.phoneNumber].filter(Boolean).some((j) => mine.includes(bareId(j)))
    if ((action === 'remove' || action === 'leave') && participants.some(isMe)) {
      logActivity('left', id, 'Removed from the group: switched off there')
      markLeft(id)
      return
    }
    if (action !== 'add') return
    if (participants.some(isMe)) reportGroup(sock, id)
    const newcomers = ids.filter((j) => !mine.includes(bareId(j)))
    if (newcomers.length) queueWelcome(() => currentSock, id, newcomers)
  })
}

// A brand-new group waits silently under "New groups" in the admin app until
// a superadmin clicks Introduce or Start quietly (see poster.js sendOutbox).
whenNewGroup((jid) => console.log(`[groups] Waiting in ${jid} until a superadmin introduces or starts Bro Paul there.`))

// Settings changed in the admin app: delete his recent posts there that no
// longer fit (see cleanup.js).
// Not connected yet (e.g. just after a restart): try again shortly.
function cleanUpWhenConnected(jid, tries = 0) {
  if (!currentSock) {
    if (tries < 10) setTimeout(() => cleanUpWhenConnected(jid, tries + 1), 60 * 1000)
    return
  }
  cleanUpGroup(currentSock, jid).catch((err) => console.error('Cleanup failed:', err.message))
}
whenSettingsChange((jid) => cleanUpWhenConnected(jid))

startHeartbeat(async () => {
  if (currentSock) {
    console.log('A superadmin requested a fresh QR. Logging out...')
    await currentSock.logout()
    return true
  }
  if (!activeSock) return false
  const sock = activeSock
  relinkSock = sock
  console.log('A superadmin requested a fresh QR while connecting. Restarting WhatsApp...')
  await sock.end(new Error('A superadmin requested a fresh QR code'))
  return true
})
setInterval(refreshGroups, GROUP_REFRESH_MS)

// Hosts like Render expect a web port. This also gives uptime monitors
// something to ping.
if (process.env.PORT) {
  http
    .createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, bot: config.botName, state: currentStatus(), ai: aiHealth() }))
    })
    .listen(process.env.PORT, () => console.log(`Health check on :${process.env.PORT}`))
}

// Render's free plan sleeps a service after ~15 minutes with no web visits,
// which drops WhatsApp. Visiting our own public address every 10 minutes
// keeps it awake (Render sets RENDER_EXTERNAL_URL). An outside monitor such
// as UptimeRobot is still needed to wake it if it ever does fall asleep.
const SELF_URL = process.env.KEEP_AWAKE_URL || process.env.RENDER_EXTERNAL_URL
if (SELF_URL && process.env.PORT) {
  setInterval(() => {
    fetch(SELF_URL, { signal: AbortSignal.timeout(30000) }).catch((err) => console.warn('Keep-awake ping failed:', err.message))
  }, 10 * 60 * 1000).unref()
}

process.on('unhandledRejection', (reason) => console.error('Unhandled promise rejection:', reason))

await initState()
await initStickers()
await startLiveSettings()
startActivityLog()
startAwayReplies(() => currentSock)
startChatLog()
start()
