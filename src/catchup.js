// Late replies for people whose DMs he never really answered (the AI was
// down, so he only reacted). Only the owner starts it, from their own chat:
//   "who is waiting"  -> each person, what they said and the reply he'd send
//   "skip 2"          -> leaves that person out
//   "send catch-up"   -> sends those exact replies, minutes apart
//   "stop catch-up"   -> stops the ones not sent yet
// One message per person, never in groups: many at once looks like spam to
// WhatsApp and could get the number banned.
import { config, isActiveHours, lagosHour } from './config.js'
import { getPool } from './authStore.js'
import { askLateReply } from './ai.js'
import { isBusyLine, lateMaterial, takeAiCall } from './handler.js'
import { closingTime, isOffline, lastClosing, promiseKept, promises } from './night.js'
import { getState, setState } from './state.js'
import { loadChat, recentChat, remember } from './chatMemory.js'
import { isThanksOnly } from './reactions.js'
import { logActivity } from './activity.js'

const DAYS = 7
const MAX_PEOPLE = 10
const SETTLE_MINUTES = 10 // newer than this may still be getting an answer
const PLAN_MS = 60 * 60 * 1000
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

async function findWaiting(exceptJid, { since = 0, max = MAX_PEOPLE } = {}) {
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
    const said = unanswered(history).filter((m) => m.at >= since)
    if (said.some((m) => !nothingToAnswer(m.text))) people.push({ jid, name: said[said.length - 1].name, said, history })
    if (people.length >= max) break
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
  if (!person.promised && !unanswered(recentChat(person.jid)).length) return sendNext()
  sock
    .sendMessage(person.jid, { text: person.reply })
    .then(() => {
      job.sent += 1
      remember(person.jid, { text: person.reply, fromBot: true })
      if (person.promised) promiseKept(person.jid)
      logActivity('private', null, 'Sent a late reply in a private chat')
    })
    .catch((err) => console.error('Late reply not sent:', err.message))
    .finally(() => again(job.people.length ? gapMs() : 0))
}

// ---------- every morning ----------
// People who wrote after he went offline, and what he promised to do today.
// Automatic, one message each, minutes apart.
const MORNING_MAX = 15
const MORNING_HOURS = 5 // not up by then (a long outage): leave it
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' })
const tries = { day: '', n: 0 }
let working = false

async function writeMorningReply(w) {
  if (!takeAiCall()) throw new Error('daily AI limit reached')
  return askLateReply({ name: w.name, said: w.said, history: w.history, night: true, promised: Boolean(w.promised), closing: closingTime() })
}

export async function morningReplies(getSock) {
  const from = Math.max(config.activeFromHour, 7)
  const hour = lagosHour()
  if (!config.nightOff || !config.privateChats || isOffline() || hour < from || hour >= from + MORNING_HOURS) return
  if (working || sending || !getSock() || !process.env.DATABASE_URL || getState('morningDone') === today()) return
  working = true
  try {
    if (tries.day !== today()) Object.assign(tries, { day: today(), n: 0 })
    tries.n += 1
    const waiting = await findWaiting('', { since: lastClosing(), max: MORNING_MAX })
    for (const [jid, p] of Object.entries(promises())) {
      await loadChat(jid)
      const also = waiting.find((w) => w.jid === jid)
      const said = [{ text: p.text, at: p.at }, ...(also?.said || [])]
      if (also) Object.assign(also, { said, promised: true })
      else waiting.unshift({ jid, name: p.name, said, history: recentChat(jid), promised: true })
    }
    const people = []
    let failed = 0
    for (const w of waiting.slice(0, MORNING_MAX)) {
      try {
        const wanted = w.promised ? null : [...w.said].reverse().find((m) => !nothingToAnswer(m.text))
        const found = wanted && (await lateMaterial(wanted.text, w.jid, w.name))
        const reply = found ? `Good morning! Sorry, I was offline, I normally go off by ${closingTime()} 😴\n\n${found}`.slice(0, 1800) : await writeMorningReply(w)
        if (reply) people.push({ ...w, reply })
        else if (w.promised) promiseKept(w.jid)
      } catch (err) {
        failed += 1
        console.error('Morning reply could not be written:', err.message)
      }
    }
    // Any that failed are tried again on the next rounds, a few times.
    if (!failed || tries.n >= 4) setState('morningDone', today())
    if (people.length) {
      console.log(`[morning] Answering ${people.length} from last night`)
      sending = { people, sent: 0, ownerJid: null, sock: getSock, timer: null }
      sendNext()
    }
  } catch (err) {
    console.error('Morning replies failed:', err.message)
  } finally {
    working = false
  }
}

export function startMorningReplies(getSock) {
  setInterval(() => morningReplies(getSock), 5 * 60 * 1000)
}

const PREVIEW = /^\W*(bro\s*paul\W+)?(who('?s|\s+is|\s+are)?\s+(still\s+)?waiting|(show\s+)?(me\s+)?(the\s+)?catch[\s-]?up)\W*$/i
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
