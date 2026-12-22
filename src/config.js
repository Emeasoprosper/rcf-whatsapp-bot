import 'dotenv/config'

const num = (value, fallback) => {
  if (value === undefined || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export const config = {
  backendUrl: (process.env.BACKEND_URL || 'https://rcf-library-backend-8zsw.onrender.com').replace(/\/+$/, ''),
  siteUrl: (process.env.SITE_URL || 'https://rcf-mouau-library.vercel.app').replace(/\/+$/, ''),
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  // Same default your backend uses in rcf-library-backend/src/services/aiAnalysis.js.
  // Copy the GEMINI_MODEL value from your Render backend env to be safe.
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  visionModel: process.env.VISION_MODEL || 'gemini-3.5-flash', // watches stickers and GIFs
  // Backup brain for when Gemini can't answer (see groq.js). Empty = off.
  groqApiKey: (process.env.GROQ_API_KEY || '').trim(),
  groqModels: (process.env.GROQ_MODELS || 'openai/gpt-oss-120b,llama-3.3-70b-versatile,openai/gpt-oss-20b').split(',').map((s) => s.trim()).filter(Boolean),
  groqVoiceModel: process.env.GROQ_VOICE_MODEL || 'whisper-large-v3-turbo',
  // Bro Paul's spoken replies (voice note in, voice note out). The voice is
  // one of Gemini's male voices; switch the replies off from the admin app.
  voiceReplies: process.env.VOICE_REPLIES !== 'false',
  ttsModel: process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts',
  ttsVoice: process.env.GEMINI_TTS_VOICE || 'Charon',
  // 'tag_only' = answer only when tagged. 'tag_and_requests' = also answer
  // clear "I need X book / past question" messages without a tag.
  botMode: process.env.BOT_MODE === 'tag_only' ? 'tag_only' : 'tag_and_requests',
  // One or more group ids, comma separated. Empty = setup mode (never replies).
  allowedGroups: (process.env.ALLOWED_GROUP_JID || '').split(',').map((s) => s.trim()).filter(Boolean),
  dailyAiLimit: num(process.env.DAILY_AI_LIMIT, 150),
  senderCooldownMs: num(process.env.SENDER_COOLDOWN_SECONDS, 600) * 1000,
  groupCooldownMs: num(process.env.GROUP_COOLDOWN_SECONDS, 30) * 1000,
  // Render free backend can take a while to wake up, so be patient on search.
  searchTimeoutMs: 45000,
  aiTimeoutMs: 25000,
  maxResults: 5,
  // How many recent group messages the AI sees so it can follow the chat.
  chatMemorySize: 15,
  // Must match BOT_API_KEY on the Render backend. Empty = admin posts to
  // WhatsApp are switched off.
  botApiKey: process.env.BOT_API_KEY || '',
  announcementPollMs: 60 * 1000,
  // "Upload to the library" adverts. 0 turns them off.
  promoEveryHours: num(process.env.PROMO_EVERY_HOURS, 48),
  welcomeNewMembers: process.env.WELCOME_NEW_MEMBERS !== 'false',
  // These and most switches here can also be changed live from the admin
  // app (WhatsApp Bot page > Settings), see liveSettings.js.
  birthdayWishes: true,
  newMonthWishes: true,
  // Send stickers from the owner's pack at fitting moments (see stickers.js).
  stickers: process.env.STICKERS !== 'false',
  // Numbers allowed to teach stickers, besides CREATOR_PHONE (comma separated,
  // any format; WhatsApp @lid ids work too).
  stickerTeachers: (process.env.STICKER_TEACHERS || '').split(',').map((s) => s.replace(/\D/g, '')).filter(Boolean),
  // Verse of the day + study tip in every group each morning from 7am.
  morningPost: process.env.MORNING_POST !== 'false',
  // "Book of the day": one library resource with its cover, posted in every
  // group once a day at this Lagos hour, or as soon as the bot is back if it
  // was offline then (until 10pm). See poster.js.
  featuredPost: process.env.FEATURED_POST !== 'false',
  featuredHour: num(process.env.FEATURED_HOUR, 12),
  reactions: true,
  // Files people send Bro Paul for the library get uploaded by him (admin
  // app > AI Library switches this live).
  autoUploadMaterials: true,
  // Join a lively discussion without being tagged, when the AI thinks it can
  // genuinely help. At most once per cooldown per group.
  chimeIn: process.env.CHIME_IN !== 'false',
  chimeCooldownMs: num(process.env.CHIME_IN_COOLDOWN_MINUTES, 60) * 60 * 1000,
  // Answer people who message the bot number directly (one-to-one chats).
  // Each person gets this many AI answers a day there, so nobody can use up
  // the shared daily limit on their own.
  privateChats: process.env.PRIVATE_CHATS !== 'false',
  privateDailyLimit: num(process.env.PRIVATE_DAILY_LIMIT, 30),
  chimeMinMessages: 8,
  chimeMinPeople: 3,
  chimeWindowMs: 10 * 60 * 1000,
  // The bot never starts a post (adverts, announcements, welcomes) outside
  // these Lagos hours, so nobody gets pinged at night.
  activeFromHour: num(process.env.ACTIVE_FROM_HOUR, 7),
  activeToHour: num(process.env.ACTIVE_TO_HOUR, 21),
  // Offline for chat outside those hours too, answering in the morning (night.js).
  nightOff: process.env.NIGHT_OFF !== 'false',
  libraryHod: process.env.LIBRARY_HOD || 'HOD for Library',
  botName: 'Bro Paul',
  creatorName: process.env.CREATOR_NAME || 'Emeaso Prosper',
  creatorPhone: process.env.CREATOR_PHONE || '08069305651',
  creatorSkills: 'Web Developer · Data Analyst · Graphic Designer · Video Editor',
}

export function lagosHour() {
  return Number(new Date().toLocaleString('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', hour12: false }))
}

export function isActiveHours() {
  const h = lagosHour()
  return h >= config.activeFromHour && h < config.activeToHour
}
