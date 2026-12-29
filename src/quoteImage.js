import sharp from 'sharp'
import { fileURLToPath } from 'node:url'
import { config } from './config.js'

// Draws the morning verse / study tip as a square card, the way the app
// shows them: logo, label, the quote (shrunk to fit so the card stays
// square), the reference and @rcfmouaulibrary. Made in memory and sent;
// nothing is written to disk. Fonts are bundled in assets/fonts because the
// server may have none installed.

const SIZE = 1080
const font = (name) => fileURLToPath(new URL(`../assets/fonts/${name}`, import.meta.url))
const SERIF = { file: font('PlayfairDisplay-Bold.ttf'), family: 'Playfair Display Bold' }
const SANS = { file: font('Inter-SemiBold.ttf'), family: 'Inter SemiBold' }
const SANS_BOLD = { file: font('Inter-Bold.ttf'), family: 'Inter Bold' }
export const HANDLE = '@rcfmouaulibrary'

const THEMES = {
  verse: { bg: '#16235e', glow: '#2c3f9c', text: '#ffffff', soft: '#ffffffb3', faint: '#ffffff73', logoRing: '#ffffff' },
  tip: { bg: '#ffffff', glow: '#eef1fb', text: '#27272a', soft: '#16235e', faint: '#16235e80', logoRing: '#16235e' },
}

const escape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// One block of text as a transparent PNG. size is in pixels.
async function text(str, { face, size, color, width, spacing = 0 }) {
  const markup = `<span foreground="${color}"${spacing ? ` letter_spacing="${Math.round(spacing * 1024)}"` : ''}>${escape(str)}</span>`
  const buf = await sharp({
    text: { text: markup, fontfile: face.file, font: `${face.family} ${size}`, width, align: 'centre', rgba: true, wrap: 'word', dpi: 72 },
  })
    .png()
    .toBuffer()
  const { width: w, height: h } = await sharp(buf).metadata()
  return { buf, w, h }
}

// The app's round logo, fetched each time (no local copy). Skipped if offline.
async function logo(ring) {
  try {
    const res = await fetch(`${config.siteUrl}/android-chrome-192x192.png`, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) return null
    const d = 132
    const mask = Buffer.from(`<svg width="${d}" height="${d}"><circle cx="${d / 2}" cy="${d / 2}" r="${d / 2}"/></svg>`)
    const round = await sharp(Buffer.from(await res.arrayBuffer())).resize(d, d).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer()
    const outer = d + 12
    const ringSvg = Buffer.from(`<svg width="${outer}" height="${outer}"><circle cx="${outer / 2}" cy="${outer / 2}" r="${outer / 2}" fill="${ring}" fill-opacity="0.35"/></svg>`)
    return { buf: await sharp(ringSvg).composite([{ input: round, left: 6, top: 6 }]).png().toBuffer(), w: outer, h: outer }
  } catch {
    return null
  }
}

// "Book of the day": the real cover, big and centred with a soft shadow, on
// a blurred, darkened copy of itself, with a label on top and the handle at
// the bottom. cover = the cover image buffer. Returns a JPEG buffer.
export async function coverCard({ cover, label = 'Book of the day' }) {
  const background = await sharp(cover)
    .resize(SIZE, SIZE, { fit: 'cover' })
    .blur(45)
    .modulate({ brightness: 0.42, saturation: 1.3 })
    .toBuffer()

  // Scans often have white strips round the cover: trim them, then fit the
  // cover inside 640 x 760, keeping its shape.
  const trimmed = await sharp(cover).trim({ threshold: 30 }).toBuffer().catch(() => cover)
  const front = await sharp(trimmed).resize(640, 760, { fit: 'inside' }).toBuffer()
  const { width: w, height: h } = await sharp(front).metadata()
  const radius = 18
  const mask = Buffer.from(`<svg width="${w}" height="${h}"><rect width="${w}" height="${h}" rx="${radius}" ry="${radius}"/></svg>`)
  const rounded = await sharp(front).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer()

  const top = 150 + Math.round((760 - h) / 2)
  const left = Math.round((SIZE - w) / 2)
  const pad = 70
  const shadow = Buffer.from(
    `<svg width="${w + pad * 2}" height="${h + pad * 2}" xmlns="http://www.w3.org/2000/svg">
      <filter id="s"><feGaussianBlur stdDeviation="26"/></filter>
      <rect x="${pad}" y="${pad + 22}" width="${w}" height="${h}" rx="${radius}" fill="#000" fill-opacity="0.7" filter="url(#s)"/>
    </svg>`
  )

  const layers = [
    { input: shadow, left: left - pad, top: top - pad },
    { input: rounded, left, top },
  ]
  const center = (img, y) => layers.push({ input: img.buf, left: Math.round((SIZE - img.w) / 2), top: Math.round(y) })
  const labelImg = await text(label.toUpperCase(),{ face: SANS_BOLD, size: 34, color: '#ffffff', width: 1000, spacing: 6 })
  center(labelImg, 74 - labelImg.h / 2 + 10)
  const footer = await text(`${HANDLE}  ·  ${config.siteUrl.replace(/^https?:\/\//, '')}`, { face: SANS, size: 24, color: '#ffffffb3', width: 1000 })
  center(footer, SIZE - 52 - footer.h / 2)

  return sharp(background).composite(layers).jpeg({ quality: 88 }).toBuffer()
}

// ---------- Christmas look (1 Dec – 6 Jan, Lagos), same as the app ----------
// Verse: warm parchment card with the tree. Quote / tip: dark card with the
// snowman. Both with the red ribbon label. The pictures come from the site.
export function isChristmasSeason(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', month: 'numeric', day: 'numeric' }).formatToParts(now)
  const month = Number(parts.find((p) => p.type === 'month').value)
  const day = Number(parts.find((p) => p.type === 'day').value)
  return month === 12 || (month === 1 && day <= 6)
}

const XMAS = {
  verse: { bg: ['#fffdf7', '#fff1d6'], text: '#1c1c1c', soft: '#7a5a2a', snow: '#d6aa60', snowOpacity: 0.22, deco: 'tree.webp' },
  tip: { bg: ['#2c2c2e', '#161618'], text: '#ffffff', soft: '#ffffffb3', snow: '#ffffff', snowOpacity: 0.16, deco: 'snowman.webp' },
}

async function sitePicture(path, width, height) {
  try {
    const res = await fetch(`${config.siteUrl}${path}`, { signal: AbortSignal.timeout(10000) })
    if (!res.ok) return null
    const buf = await sharp(Buffer.from(await res.arrayBuffer())).resize({ width, height, fit: 'inside' }).png().toBuffer()
    const { width: w, height: h } = await sharp(buf).metadata()
    return { buf, w, h }
  } catch {
    return null
  }
}

// One block of left-aligned text (the seasonal card reads from the left).
async function leftText(str, { face, size, color, width }) {
  const buf = await sharp({
    text: { text: `<span foreground="${color}">${escape(str)}</span>`, fontfile: face.file, font: `${face.family} ${size}`, width, align: 'left', rgba: true, wrap: 'word', dpi: 72 },
  }).png().toBuffer()
  const { width: w, height: h } = await sharp(buf).metadata()
  return { buf, w, h }
}

async function christmasQuoteCard({ kind, label, quote, by }) {
  const t = XMAS[kind] || XMAS.verse
  // Snow dots, the same every time for the same quote.
  let seed = [...String(quote)].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7)
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) % 10000) / 10000
  const dots = Array.from({ length: 60 }, () => `<circle cx="${Math.round(rnd() * SIZE)}" cy="${Math.round(rnd() * SIZE)}" r="${(2 + rnd() * 5).toFixed(1)}"/>`).join('')
  const background = Buffer.from(
    `<svg width="${SIZE}" height="${SIZE}" xmlns="http://www.w3.org/2000/svg">
      <defs><linearGradient id="g" x1="0" y1="0" x2="0.45" y2="1"><stop offset="0" stop-color="${t.bg[0]}"/><stop offset="1" stop-color="${t.bg[1]}"/></linearGradient></defs>
      <rect width="100%" height="100%" fill="url(#g)"/>
      <g fill="${t.snow}" fill-opacity="${t.snowOpacity}">${dots}</g>
    </svg>`
  )
  const layers = []
  const left = 80

  // The tree / snowman standing on the bottom right.
  const deco = await sitePicture(`/christmas/${t.deco}`, 400, 640)
  if (deco) layers.push({ input: deco.buf, left: SIZE - deco.w - 20, top: SIZE - deco.h })
  const textWidth = deco ? 560 : 920

  // Red ribbon with the label.
  const labelImg = await text(label.toUpperCase(), { face: SANS_BOLD, size: 26, color: '#ffffff', width: 800, spacing: 2 })
  const rw = labelImg.w + 56
  const ribbon = Buffer.from(
    `<svg width="${rw + 30}" height="80" xmlns="http://www.w3.org/2000/svg">
      <defs><linearGradient id="r" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ef2b2b"/><stop offset="1" stop-color="#c4121a"/></linearGradient>
      <filter id="s"><feDropShadow dx="0" dy="5" stdDeviation="7" flood-color="#c4121a" flood-opacity="0.45"/></filter></defs>
      <rect x="4" y="6" width="${rw}" height="54" rx="27" fill="url(#r)" filter="url(#s)"/>
    </svg>`
  )
  layers.push({ input: ribbon, left: left - 4, top: 74 })
  layers.push({ input: labelImg.buf, left: left + 24, top: Math.round(74 + 6 + 27 - labelImg.h / 2) })

  // Quote: as big as fits, read from the left.
  const regionTop = 190
  const regionBottom = 820
  const byImg = by ? await leftText(`— ${by}`, { face: SANS_BOLD, size: 32, color: t.text, width: textWidth }) : null
  const gap = byImg ? 40 : 0
  let quoteImg
  for (let size = 64; size >= 30; size -= 4) {
    quoteImg = await leftText(`“${quote}”`, { face: SERIF, size, color: t.text, width: textWidth })
    if (quoteImg.h + gap + (byImg?.h || 0) <= regionBottom - regionTop) break
  }
  const block = quoteImg.h + gap + (byImg?.h || 0)
  const top = Math.round(regionTop + (regionBottom - regionTop - block) / 2)
  layers.push({ input: quoteImg.buf, left, top })
  if (byImg) layers.push({ input: byImg.buf, left, top: top + quoteImg.h + gap })

  const footer = await leftText(`${HANDLE}\n${config.siteUrl.replace(/^https?:\/\//, '')}`, { face: SANS, size: 24, color: t.soft, width: textWidth })
  layers.push({ input: footer.buf, left, top: SIZE - 60 - footer.h })

  return sharp(background).composite(layers).png().toBuffer()
}

// kind: 'verse' | 'tip'. Returns a PNG buffer. Christmas look in season.
export async function quoteCard({ kind, label, quote, by }) {
  if (isChristmasSeason()) {
    try {
      return await christmasQuoteCard({ kind, label, quote, by })
    } catch (err) {
      console.error('Christmas card could not be drawn, using the usual one:', err.message)
    }
  }
  const t = THEMES[kind] || THEMES.verse
  const background = Buffer.from(
    `<svg width="${SIZE}" height="${SIZE}" xmlns="http://www.w3.org/2000/svg">
      <rect width="100%" height="100%" fill="${t.bg}"/>
      <circle cx="${SIZE * 0.92}" cy="${SIZE * 0.06}" r="300" fill="${t.glow}" fill-opacity="0.55"/>
      <circle cx="${SIZE * 0.05}" cy="${SIZE * 0.97}" r="240" fill="${t.glow}" fill-opacity="0.45"/>
    </svg>`
  )

  const layers = []
  const center = (img, top) => layers.push({ input: img.buf, left: Math.round((SIZE - img.w) / 2), top: Math.round(top) })

  const mark = await logo(t.logoRing)
  if (mark) center(mark, 84)
  const labelImg = await text(label.toUpperCase(), { face: SANS, size: 28, color: t.faint, width: 900, spacing: 6 })
  center(labelImg, 256)

  // The quote shrinks until quote + reference fit between the label and the footer.
  const regionTop = 320
  const regionBottom = 940
  const byImg = by ? await text(`— ${by.toUpperCase()}`, { face: SANS_BOLD, size: 32, color: t.soft, width: 900, spacing: 3 }) : null
  const gap = byImg ? 44 : 0
  let quoteImg
  for (let size = 66; size >= 30; size -= 4) {
    quoteImg = await text(quote, { face: SERIF, size, color: t.text, width: 880 })
    if (quoteImg.h + gap + (byImg?.h || 0) <= regionBottom - regionTop) break
  }
  const block = quoteImg.h + gap + (byImg?.h || 0)
  const top = regionTop + (regionBottom - regionTop - block) / 2
  center(quoteImg, top)
  if (byImg) center(byImg, top + quoteImg.h + gap)

  const footer = await text(`${HANDLE}  ·  ${config.siteUrl.replace(/^https?:\/\//, '')}`, { face: SANS, size: 24, color: t.faint, width: 1000 })
  center(footer, SIZE - 74 - footer.h / 2)

  return sharp(background).composite(layers).png().toBuffer()
}
