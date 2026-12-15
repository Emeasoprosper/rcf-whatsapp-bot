import { config } from './config.js'

// Bro Paul's backup brain: used only when Gemini can't answer (see
// callGemini in ai.js). Off until GROQ_API_KEY is set. Text and voice notes
// only: stickers and photos still need Gemini.
const API = 'https://api.groq.com/openai/v1'

// model -> time it can be tried again (out of its free allowance, or gone).
const restingUntil = new Map()
const MINUTE = 60 * 1000

export const groqReady = () => Boolean(config.groqApiKey)

async function failure(res, model) {
  const body = await res.text().catch(() => '')
  const wait = Number(res.headers.get('retry-after')) * 1000 || 0
  if (res.status === 429) restingUntil.set(model, Date.now() + Math.min(Math.max(wait, 20 * 1000), 60 * MINUTE))
  if (res.status === 404 || /decommissioned|does not exist/i.test(body)) restingUntil.set(model, Date.now() + 24 * 60 * MINUTE)
  return new Error(`Groq ${model} failed (${res.status}): ${body.slice(0, 200)}`)
}

async function askModel(model, { system, text, temperature, maxTokens }) {
  const thinks = model.startsWith('openai/gpt-oss')
  const res = await fetch(`${API}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.groqApiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: text }],
      temperature,
      // These models think before writing, and that counts as output too.
      max_completion_tokens: maxTokens + (thinks ? 600 : 0),
      ...(thinks ? { reasoning_effort: 'low' } : {}),
    }),
    signal: AbortSignal.timeout(config.aiTimeoutMs),
  })
  if (!res.ok) throw await failure(res, model)
  const data = await res.json()
  const answer = String(data.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim()
  if (!answer) throw new Error(`Groq ${model} returned no content`)
  return answer
}

// Tries each model in turn: every one has its own free allowance.
export async function askGroq(request) {
  let lastErr = new Error('Every Groq model is resting (free limit reached)')
  for (const model of config.groqModels) {
    if ((restingUntil.get(model) || 0) > Date.now()) continue
    try {
      return await askModel(model, request)
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr
}

export async function groqTranscribe(audio, mimeType = 'audio/ogg') {
  const type = mimeType.split(';')[0]
  const form = new FormData()
  form.append('model', config.groqVoiceModel)
  form.append('response_format', 'json')
  form.append('temperature', '0')
  form.append('file', new Blob([audio], { type }), `voice.${/mp4|m4a|aac/.test(type) ? 'm4a' : /mpeg|mp3/.test(type) ? 'mp3' : 'ogg'}`)
  const res = await fetch(`${API}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.groqApiKey}` },
    body: form,
    signal: AbortSignal.timeout(config.aiTimeoutMs),
  })
  if (!res.ok) throw await failure(res, config.groqVoiceModel)
  return String((await res.json()).text || '').trim()
}
