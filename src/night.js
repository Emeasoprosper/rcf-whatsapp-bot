// Bro Paul's day ends at activeToHour (9pm) and starts at activeFromHour
// (both set in the admin app). After that he's really offline for chat: one
// "I'm going offline" line if they were talking, then quiet. What people sent
// is answered in the morning (see morningReplies in catchup.js). Someone in
// danger is always answered, and the owner too. NIGHT_OFF=false turns it off.
import { config, isActiveHours } from './config.js'
import { getState, setState } from './state.js'

const MINUTE = 60 * 1000
const WIND_DOWN_MINUTES = 25

function lagosMinutes(at = Date.now()) {
  const [h, m] = new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hour12: false }).split(':').map(Number)
  return (h % 24) * 60 + m
}

const keepsHours = () => config.nightOff && config.activeFromHour < config.activeToHour && config.activeToHour < 24

export const isOffline = () => keepsHours() && !isActiveHours()

// "9pm", for what he says.
export const closingTime = () => `${((config.activeToHour + 11) % 12) + 1}${config.activeToHour >= 12 ? 'pm' : 'am'}`

// The last stretch before he goes off: long things are kept for tomorrow.
export function isWindingDown() {
  const left = config.activeToHour * 60 - lagosMinutes()
  return keepsHours() && left > 0 && left <= WIND_DOWN_MINUTES
}

// When he last went offline (milliseconds).
export function lastClosing() {
  const since = (lagosMinutes() - config.activeToHour * 60 + 24 * 60) % (24 * 60)
  return Date.now() - since * MINUTE
}

// Never left for the morning.
const DANGER = /\b(suicid\w*|kill(ing)?\s+my\s*self|end(ing)?\s+(my\s+life|it\s+all)|(want|wan|wish|going|ready)\s+(to\s+|i\s+(was|were)\s+)?(die|dead)|better\s+off\s+dead|no\s+reason\s+to\s+live|don'?t\s+want\s+to\s+(live|be\s+alive)|(hurt|harm|cut)(ing|ting)?\s+my\s*self|self[\s-]?harm|overdos\w*|(being|been|was|got)\s+(raped|attacked|kidnapped)|rape[ds]?|kidnap\w*|emergency|bleeding|can'?t\s+breathe)\b/i

export function inDanger(text, history = []) {
  const plain = (t) => String(t).replace(/[’‘]/g, "'")
  return DANGER.test(plain(text)) || history.some((h) => !h.fromBot && h.at > Date.now() - 3 * 60 * MINUTE && DANGER.test(plain(h.text)))
}

// ---------- what he says ----------
const GOING = [
  (t) => `It's past ${t}, I'm going offline now 😴 I'll answer you in the morning. Good night 🌙`,
  (t) => `Ahh it's ${t} already, I go offline by now. I'll reply you tomorrow morning, good night 🌙`,
]
const GROUP = [(t) => `I go offline by ${t} 😴 Ask me again in the morning. Good night 🌙`]
const pick = (lines) => lines[Math.floor(Math.random() * lines.length)](closingTime())

// Saying good night isn't an answer: they're still waiting for one.
export const isNightLine = (text) => /go(ing)? offline (by|now)/i.test(text) && /good night 🌙$/i.test(text)

// DM at night: the line to say, or null for quiet. Only when he was just
// talking with them, once a night.
export function dmNightLine(history) {
  const last = [...history].reverse().find((h) => h.fromBot)
  if (!last || isNightLine(last.text) || Date.now() - last.at > 30 * MINUTE) return null
  return pick(GOING)
}

const groupTold = new Map() // groupId -> when he last said it
export function groupNightLine(groupId) {
  if ((groupTold.get(groupId) || 0) >= lastClosing()) return null
  groupTold.set(groupId, Date.now())
  return pick(GROUP)
}

// ---------- "I'll do it tomorrow" ----------
// Saved, so a restart doesn't make him break his word: { jid: { text, name, at } }
export const promises = () => getState('promises', {})

export function promise(jid, { text, name }) {
  const all = { ...promises() }
  const before = all[jid]?.text
  all[jid] = { text: `${before ? `${before}\n` : ''}${text}`.slice(-800), name: name || '', at: Date.now() }
  setState('promises', all)
}

export function promiseKept(jid) {
  const all = { ...promises() }
  delete all[jid]
  setState('promises', all)
}
