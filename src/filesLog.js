// What happened to each file people sent him, so he tells the truth about
// them: the AI is given this list, and "send the link" uses the real links.
// Saved, so a restart doesn't make him forget. Newest last.
// { [senderId]: [{ title, url, status, at }] }
// status: 'adding' | 'added' | 'checking' (waits for the library team) |
//         'had' (already in the library) | 'unsure' | 'failed' | 'unsupported'
import { getState, setState } from './state.js'

const KEEP = 20
const PEOPLE = 400
const DAY = 24 * 60 * 60 * 1000

export const filesOf = (id, withinMs = 7 * DAY) => (getState('files', {})[id] || []).filter((f) => f.at > Date.now() - withinMs)

// name = the file's own name, kept so an update finds the same entry.
export function logFile(id, name, patch) {
  if (!id) return
  const all = { ...getState('files', {}) }
  const list = [...(all[id] || [])]
  const i = list.findLastIndex((f) => f.name === name)
  const entry = { ...(i >= 0 ? list[i] : { name, title: name }), ...patch, at: Date.now() }
  if (i >= 0) list.splice(i, 1)
  all[id] = [...list, entry].slice(-KEEP)
  const ids = Object.keys(all)
  if (ids.length > PEOPLE) {
    const last = (k) => all[k][all[k].length - 1]?.at || 0
    ids.sort((a, b) => last(a) - last(b))
    for (const k of ids.slice(0, ids.length - PEOPLE)) delete all[k]
  }
  setState('files', all)
}

// A file still "being added" long after was cut off by a restart.
const ADDING_MS = 20 * 60 * 1000
const SAYS = {
  adding: 'being added right now, not in yet',
  added: 'in the library now',
  checking: 'with the library team, waiting for their check',
  had: 'was already in the library',
  unsure: "NOT added: you asked if it's for the library and they haven't said",
  failed: 'NOT added, it did not go through',
  unsupported: "NOT added, it's a kind of file you can't add",
}
const statusOf = (f) => (f.status === 'adding' && Date.now() - f.at > ADDING_MS ? 'failed' : f.status)

// One line per file for the AI.
export const fileFacts = (id) => filesOf(id).slice(-12).map((f) => `${f.title}: ${SAYS[statusOf(f)]}`)

// The plain truth, for when the AI says something about files it can't know.
export function filesTruth(id) {
  const files = filesOf(id)
  const names = (s) => files.filter((f) => s.includes(statusOf(f))).slice(-6).map((f) => `*${f.title}*`).join(', ')
  const lines = []
  if (names(['adding'])) lines.push(`Still adding ${names(['adding'])}, not in yet.`)
  if (names(['added', 'had'])) lines.push(`In the library: ${names(['added', 'had'])}.`)
  if (names(['checking'])) lines.push(`Waiting for the library team to check: ${names(['checking'])}.`)
  if (names(['failed', 'unsupported', 'unsure'])) lines.push(`Not added: ${names(['failed', 'unsupported', 'unsure'])}.`)
  if (!lines.length) return "I've not added any file from you yet o. Send it here and I'll add it now."
  return `${lines.join('\n')}\nAny other one hasn't reached me, so send it again.`
}

// He says a file is in, or going in.
const CLAIM = new RegExp(
  [
    `\\b(i'?m|i\\s+am|i\\s+dey|dey)\\s+(now\\s+|currently\\s+|already\\s+|still\\s+|just\\s+)?(upload|add)(ing)?\\s+(am|it|them|this|that|these|those|your|the)\\b`,
    `\\buploading\\b`,
    `\\b(i'?ve|i\\s+have|i)\\s+(just\\s+|already\\s+)?uploaded\\b`,
    `\\b(i'?ve|i\\s+have|i)\\s+(just\\s+|already\\s+)?added\\s+(it|them|this|that|these|those|your|the|all|both)\\b`,
    `\\b(it|they|all|files?|audios?|those|these|both|that)\\b[^.?!\\n]{0,40}\\b(uploaded|added\\s+(to|in|already)|(already|been)\\s+added|in\\s+the\\s+library)\\b`,
    `(\\b(is|are)|'s|'re)\\s+(all\\s+|now\\s+|already\\s+)?live\\b`,
    `\\bdon\\s+(upload|add|enter)\\b`,
  ].join('|'),
  'i'
)
const NOT_A_CLAIM = /\b(not|n'?t|never|yet|once|when|if|after|until|before|you\s+can|anyone|members?)\b|\?/i
export const claimsFiles = (reply) =>
  String(reply).replace(/[’‘]/g, "'").split(/(?<=[.!?\n])\s*/).some((s) => CLAIM.test(s) && !NOT_A_CLAIM.test(s))

// ---------- files that came while he was offline for the night ----------
// Added quietly; he tells the person in the morning (catchup.js).
export const nightFiles = () => getState('nightFiles', {})
export function keepForMorning(jid, { added = [], had = [], unsure = [], failed = [], name = '' }) {
  const all = { ...nightFiles() }
  const b = all[jid] || { added: [], had: [], unsure: [], failed: [], name }
  const slim = (r) => ({ title: r.title, url: r.url, status: r.status })
  all[jid] = {
    added: [...b.added, ...added.map(slim)],
    had: [...b.had, ...had.map(slim)],
    unsure: [...new Set([...b.unsure, ...unsure])],
    failed: [...new Set([...b.failed, ...failed])],
    name: name || b.name,
    at: Date.now(),
  }
  setState('nightFiles', all)
}
export function toldNightFiles(jid) {
  const all = { ...nightFiles() }
  if (!all[jid]) return
  delete all[jid]
  setState('nightFiles', all)
}
