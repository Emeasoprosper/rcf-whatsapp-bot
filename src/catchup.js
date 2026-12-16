// Late replies for people whose DMs he never really answered (the AI was
// down, so he only reacted). Only the owner starts it, from their own chat:
//   "who is waiting"  -> each person, what they said and the reply he'd send
//   "skip 2"          -> leaves that person out
//   "send catch-up"   -> sends those exact replies, minutes apart
//   "stop catch-up"   -> stops the ones not sent yet
// One message per person, never in groups: many at once looks like spam to
// WhatsApp and could get the number banned.
import { config, isActiveHours } from './config.js'
import { getPool } from './authStore.js'
import { askLateReply } from './ai.js'
import { asksCheckBack, isBusyLine, lateMaterial, takeAiCall } from './handler.js'
import { nightFiles, toldNightFiles } from './filesLog.js'
import { closingTime, isOffline, lastClosing, lastOpening, missed, missedDone, openingTime, promiseKept, promises, toldHours } from './night.js'
import { getState, setState } from './state.js'
import { loadChat, recentChat, remember } from './chatMemory.js'
import { isThanksOnly } from './reactions.js'
import { logActivity } from './activity.js'

const DAYS = 7
const MAX_PEOPLE = 10
const SETTLE_MINUTES = 10 // newer than this may still be getting an answer
const PLAN_MS = 60 * 60 * 1000
const lateGapMs = () => (6 + Math.random() * 10) * 1000 // people who wrote to him first, so sooner
const gapMs = () => (2 + Math.random() * 2) * 60 * 1000

let plan = null // { people: [{ jid, name, texts, reply }], at }
let sending = null // { people, timer, sock }

const nothingToAnswer = (text) =>
  isThanksOnly(text) || /^\[(sent|sticker|GIF|photo|video)\b/.test(text) || !/[\p{L}\p{N}]/u.test(text) || /^\W*(lol|lmao|haha\w*|ok(ay)?|k|nice|cool|alright|good\s*night.*|gn|bye+|see\s+you.*)\W*$/i.test(text)

// What someone said since his last real answer, oldest first. "Network dey
// do me small" isn't an answer. messages: [{ text, fromBot, at }], oldest first.
export function unanswered(messages) {
  const said = []
  for (const m of [...messages].reverse()) {
    if (m.fromBot && !isBusyLine(m.text)) break
    if (!m.fromBot) said.unshift(m)
  }
  return said.some((m) => !nothingToAnswer(m.text)) ? said.filter((m) => !/^\[sent\b/.test(m.text)) : []
}

async function findWaiting(exceptJid) {
  const { rows } = await getPool().query(
    `SELECT chat_jid, max(at) AS last FROM bot_chat_memory
     WHERE chat_jid NOT LIKE '%@g.us' AND chat_jid <> $1 AND NOT from_bot AND at > now() - make_interval(days => $2)
     GROUP BY chat_jid HAVING max(at) < now() - make_interval(mins => $3) ORDER BY last DESC`,
    [exceptJid, DAYS, SETTLE_MINUTES]
  )
  const people = []
  for (const { chat_jid: jid } of rows) {
    await loadChat(jid)
    const history = recentChat(jid)
    const said = unanswered(history)
    if (said.some((m) => !nothingToAnswer(m.text))) people.push({ jid, name: said[said.length - 1].name, said, history })
    if (people.length >= MAX_PEOPLE) break
  }
  return people
}

async function preview(sock, ownerJid) {
  if (sending) return `I'm still sending the last ones, ${sending.people.length} left. Say *stop catch-up* to stop.`
  const waiting = await findWaiting(ownerJid)
  if (!waiting.length) return `Nobody is waiting 🙌 Everyone who sent me a DM in the last ${DAYS} days has been answered.`
  await sock.sendMessage(ownerJid, { text: `${waiting.length === 1 ? 'One person is' : `${waiting.length} people are`} waiting. Let me write the replies…` })
  const people = []
  let failed = 0
  for (const w of waiting) {
    try {
      if (!takeAiCall()) throw new Error('daily AI limit reached')
      const reply = await askLateReply({ name: w.name, said: w.said, history: w.history })
      if (reply) people.push({ ...w, reply })
    } catch (err) {
      failed += 1
      console.error('Late reply could not be written:', err.message)
    }
  }
  const trouble = failed ? `\n\n⚠️ I couldn't write ${failed} of them just now. Ask me again in a few minutes.` : ''
  if (!people.length) return failed ? trouble.trim() : 'Nobody needs a late reply, their last messages were only greetings or thanks 🙌'
  plan = { people, at: Date.now() }
  const list = people.map((p, i) => `*${i + 1}. ${p.name || 'Member'}*\nThey said: ${p.said.slice(-4).map((m) => `"${m.text.slice(0, 120)}"`).join(', ')}\nMy reply: _${p.reply.replace(/[_\n]+/g, ' ')}_`)
  return `${list.join('\n\n')}${trouble}\n\nNothing is sent yet. Say *send catch-up* to send, or *skip 1* to leave someone out.`
}

function sendNext() {
  const job = sending
  if (!job) return
  const person = job.people[0]
  if (!person) {
    sending = null
    if (job.ownerJid) job.sock()?.sendMessage(job.ownerJid, { text: `Done, I've replied to ${job.sent} ${job.sent === 1 ? 'person' : 'people'} ✅` }).catch(() => {})
    return
  }
  const again = (ms) => {
    job.timer = setTimeout(sendNext, ms)
  }
  const sock = job.sock()
  if (!sock || !isActiveHours()) return again(10 * 60 * 1000) // reconnecting, or night time
  job.people.shift()
  // They wrote again meanwhile and he answered: no late reply needed.
  if (person.late ? !person.promised && !owed(person.jid) : !unanswered(recentChat(person.jid)).length) return sendNext()
  sock
    .sendMessage(person.jid, { text: person.reply })
    .then(() => {
      job.sent += 1
      remember(person.jid, { text: person.reply, fromBot: true })
      if (person.late) settle(person)
      logActivity('private', null, 'Sent a late reply in a private chat')
    })
    .catch((err) => console.error('Late reply not sent:', err.message))
    .finally(() => again(job.people.length ? (person.late ? lateGapMs() : gapMs()) : 0))
}

// ---------- back online ----------
// Everyone who wrote in DM while he was away (offline for the night, or the
// server was down) gets one message when he's back: sorry, I was offline, and
// a real answer. Same for files sent at night and what he promised to do.
// Who was told is saved, so nobody gets it twice, even after a restart.
const AWAY_MAX = 15 // written at a time; the rest in the next rounds
const DAY = 24 * 60 * 60 * 1000
const fails = new Map() // jid -> { n, next }: the reply couldn't be written, try again then
const MAX_TRIES = 12
let working = false

const handled = () => getState('awayHandled', {})

// What he owes this person from while he was away, or null.
export function owed(jid) {
  const history = recentChat(jid)
  const down = missed()[jid]
  const after = handled()[jid] || 0
  const night = (m) => config.nightOff && m.at >= lastClosing() && m.at < lastOpening()
  const gone = (m) => Boolean(down) && m.at >= down.from && m.at <= down.to
  // What came while the server was down was never answered, whatever he said
  // since (a thank-you for a file they sent with it isn't an answer).
  const open = new Set(unanswered(history))
  const said = history.filter((m) => !m.fromBot && m.at > after && (gone(m) || (open.has(m) && night(m))) && !/^\[sent\b/.test(m.text))
  const real = said.some((m) => !nothingToAnswer(m.text))
  const files = nightFiles()[jid] || null
  if (!real && !files) return null
  return { jid, name: said[said.length - 1]?.name || files?.name || '', said: real ? said : [], files, history, night: said.some(night) || Boolean(files), stuck: Boolean(down?.stuck) && !files && !said.some(night), late: true }
}

function settle({ jid, promised }) {
  const all = Object.fromEntries(Object.entries(handled()).filter(([, at]) => at > Date.now() - 4 * DAY))
  setState('awayHandled', { ...all, [jid]: Date.now() })
  missedDone(jid)
  toldNightFiles(jid)
  if (promised) promiseKept(jid)
  fails.delete(jid)
}

function greeting() {
  const h = Number(new Date().toLocaleString('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', hour12: false }))
  return h < 12 ? 'Good morning' : h < 16 ? 'Good afternoon' : 'Good evening'
}

// "Good morning! Sorry, I was offline…": his hours only the first time.
const sorry = (w) => w.stuck ? 'Sorry for the wait 🙏' : `${greeting()}! Sorry, I was offline${w.night && !toldHours(w.history) ? `, I normally go off by ${closingTime()} and come back by ${openingTime()}` : ''} 🙏`

function filesNote({ added, had, unsure, failed }) {
  const links = (list) => list.map((r) => `*${r.title}*${r.status === 'pending' ? ' (the library team will check it first)' : ''}\n${r.url}`).join('\n\n')
  const names = (list) => list.map((n) => `• *${n}*`).join('\n')
  const lines = []
  if (added.length) lines.push(`Thank you for what you sent ❤️ ${added.length === 1 ? "It's" : `${added.length === 2 ? 'Both' : `All ${added.length}`} are`} in the library now:\n\n${links(added)}`)
  if (had.length) lines.push(`We already have ${had.length === 1 ? 'this one' : 'these'} in the library 😊\n${names(had.map((r) => r.title))}`)
  if (unsure.length) lines.push(`I'm not sure about ${unsure.length === 1 ? 'this one' : 'these'}, is it for the library? If yes, send it again and tell me the title:\n${names(unsure)}`)
  if (failed.length) lines.push(`I couldn't add ${failed.length === 1 ? 'this one' : 'these'}. If it's PDF, Word, PowerPoint, a photo or audio, please send it again:\n${names(failed)}`)
  return lines.join('\n\n')
}

// The one message for this person, or null when nothing needs saying.
async function writeLate(w) {
  let text = null
  if (w.said.length || w.promised) {
    const wanted = w.promised ? null : [...w.said].reverse().find((m) => !nothingToAnswer(m.text))
    const found = wanted && (await lateMaterial(wanted.text, w.jid, w.name))
    if (found) text = `${sorry(w)}\n\n${found}`
    else {
      if (!takeAiCall()) throw new Error('daily AI limit reached')
      text = await askLateReply({ name: w.name, said: w.said, history: w.history, night: w.night, promised: Boolean(w.promised), closing: closingTime(), opening: openingTime(), greeting: greeting().toLowerCase(), told: toldHours(w.history), away: !w.stuck, stuck: w.stuck, files: w.files })
    }
  }
  if (w.files) text = `${text || sorry(w)}\n\n${filesNote(w.files)}`
  return text ? text.slice(0, 3000) : null
}

export async function awayReplies(getSock) {
  if (!config.privateChats || isOffline() || working || sending || !getSock() || !process.env.DATABASE_URL) return
  working = true
  try {
    const jids = new Set([...Object.keys(promises()), ...Object.keys(nightFiles()), ...Object.keys(missed())])
    if (config.nightOff) {
      const { rows } = await getPool().query(
        `SELECT DISTINCT chat_jid FROM bot_chat_memory WHERE chat_jid NOT LIKE '%@g.us' AND NOT from_bot AND at >= $1 AND at < $2`,
        [new Date(lastClosing()), new Date(lastOpening())]
      )
      rows.forEach((r) => jids.add(r.chat_jid))
    }
    const people = []
    for (const jid of jids) {
      if (people.length >= AWAY_MAX) break
      const bad = fails.get(jid)
      if (bad && (bad.n >= MAX_TRIES || Date.now() < bad.next)) continue
      // More may still be coming in from while the server was down.
      if (Date.now() - (missed()[jid]?.noted || 0) < 15 * 1000) continue
      await loadChat(jid)
      let w = owed(jid)
      const p = promises()[jid]
      if (p) w = { ...(w || { jid, files: null, history: recentChat(jid), late: true }), name: w?.name || p.name, said: [{ text: p.text, at: p.at }, ...(w?.said || [])], promised: true }
      if (!w) {
        missedDone(jid)
        continue
      }
      try {
        const reply = await writeLate(w)
        if (reply) people.push({ ...w, reply })
        else settle(w)
      } catch (err) {
        const n = (fails.get(jid)?.n || 0) + 1
        fails.set(jid, { n, next: Date.now() + Math.min(n, 10) * 60 * 1000 })
        console.error('Late reply could not be written:', err.message)
      }
    }
    if (people.length) {
      console.log(`[back] Answering ${people.length} who wrote while I was away`)
      sending = { people, sent: 0, ownerJid: null, sock: getSock, timer: null }
      sendNext()
    }
  } catch (err) {
    console.error('Replies to people who wrote while away failed:', err.message)
  } finally {
    working = false
  }
}

// They wrote again before he got to them: what they sent earlier is answered
// first. Returns the reply he sent and whether it covers the new message too
// ("hey", "I messaged you yesterday"), or null if it couldn't be done.
export async function answerAway(sock, w, text) {
  const covers = /^\W*(hi+|hey+|hello+|helo|yo|sup|bro\s*paul|paul|good\s*(morning|afternoon|evening|day)|morning|how\s+far)[\s\p{P}\p{S}]*(bro\s*paul|paul|sir)?[\s\p{P}\p{S}]*$/iu.test(text) || nothingToAnswer(text) || asksCheckBack(text)
  try {
    const reply = await writeLate(covers && w.said.length ? { ...w, said: [...w.said, { text, at: Date.now() }] } : w)
    if (!reply) {
      settle(w)
      return null
    }
    await sock.sendMessage(w.jid, { text: reply })
    remember(w.jid, { text: reply, fromBot: true })
    settle(w)
    return { reply, covers }
  } catch (err) {
    console.error('Could not answer what came earlier:', err.message)
    return null
  }
}

export function startAwayReplies(getSock) {
  setInterval(() => awayReplies(getSock), 20 * 1000)
}

const PREVIEW = /^\W*(bro\s*paul\W+)?((who|what)('?s|\s+is|\s+are)?\s+(still\s+)?waiting|(show\s+)?(me\s+)?(the\s+)?catch[\s-]?up)\W*$/i
const SEND = /^\W*(bro\s*paul\W+)?send\s+(the\s+)?catch[\s-]?up\W*$/i
const STOP = /^\W*(bro\s*paul\W+)?(stop|cancel)\s+(the\s+)?catch[\s-]?up\W*$/i
const SKIP = /^\W*skip\s+(\d{1,2})\W*$/i

// The same asked in their own words: "have you responded to the rest?".
const PREVIEW_ASK = /\b(repl(y|ied|ying)|respond(ed|ing)?|answer(ed|ing)?)\b.{0,30}\b(the\s+rest|the\s+others?|others|everyone|everybody|people|those|waiting)\b/i

// The owner's commands. Returns what to tell them, or null when the message
// isn't one. sock = the current connection, asked for at each send.
export async function catchUpCommand(getSock, ownerJid, text) {
  const t = text.replace(/[’‘]/g, "'")
  const ready = plan && Date.now() - plan.at < PLAN_MS
  if (PREVIEW.test(t) || (t.length <= 100 && PREVIEW_ASK.test(t))) {
    try {
      return await preview(getSock(), ownerJid)
    } catch (err) {
      console.error('Catch-up failed:', err.message)
      return "I couldn't check who is waiting just now. Please try again in a minute."
    }
  }
  if (STOP.test(t)) {
    const left = sending?.people.length || 0
    clearTimeout(sending?.timer)
    sending = null
    plan = null
    return left ? `Stopped. ${left} not sent.` : "Okay, I won't send any."
  }
  if (SKIP.test(t) && ready) {
    const person = plan.people[Number(SKIP.exec(t)[1]) - 1]
    if (!person) return "There's no one with that number."
    person.skip = true
    return `Okay, I'll leave out ${person.name || 'that one'}. Say *send catch-up* when you're ready.`
  }
  if (SEND.test(t)) {
    if (sending) return `I'm already sending them, ${sending.people.length} left.`
    if (!ready) return 'Say *who is waiting* first, so you can see the replies before I send them.'
    const people = plan.people.filter((p) => !p.skip)
    plan = null
    if (!people.length) return 'You skipped everyone, so there is nothing to send.'
    sending = { people, sent: 0, ownerJid, sock: getSock, timer: null }
    sending.timer = setTimeout(sendNext, 5000)
    return `Okay, sending ${people.length === 1 ? 'it' : `${people.length} replies, a few minutes apart`}${isActiveHours() ? '' : ' in the morning, since it is late now'}. Say *stop catch-up* to stop.`
  }
  return null
}
