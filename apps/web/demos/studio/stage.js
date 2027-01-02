import { makeEngine } from './engine.js'
import ENG_CSS from './engine.css'
import ENG_DOM from './stage.html'
import mark from '../../../../packages/brand/mark.svg'
import grotesk from './fonts/space-grotesk-clips.woff2'
import mono from '../../../../packages/brand/fonts/ibm-plex-mono-400.ttf'

const LOGO = 'data:image/svg+xml;base64,' + mark
const FONTS = { Grotesk: [grotesk, '300 700'], Mono: [mono, '400'] },
  fontUrl = (f) => new URL(f, import.meta.url).href
// ---- The clip engine, one stage at a time. Each stage lives in its own shadow root, so its styles and the page's never meet.
const SHEET = new CSSStyleSheet()
SHEET.replaceSync(ENG_CSS)
const ZOOM = new CSSStyleSheet()
ZOOM.replaceSync('*{will-change:auto!important}') // for frames that are scaled by the canvas

const fontsReady = Promise.all(
  Object.entries(FONTS).map(async ([n, [file, weight]]) => {
    const f = new FontFace(n, `url(${fontUrl(file)})`, { weight })
    document.fonts.add(f)
    await f.load()
  }),
).catch(() => {})
// An exported frame is drawn as a picture, and a picture can only use fonts that are written into it.
const fontCss = async () =>
  (
    await Promise.all(
      Object.entries(FONTS).map(async ([n, [file, weight]]) => {
        const b = new Uint8Array(await (await fetch(fontUrl(file))).arrayBuffer())
        let s = ''
        for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192))
        return `@font-face{font-family:'${n}';src:url(data:font/${file.split('.').pop()};base64,${btoa(s)});font-weight:${weight}}`
      }),
    )
  ).join('')
const DIM = (tall) => (tall ? [1080, 1920] : [1920, 1080])
function shell(tall, inner, zoom) {
  const host = document.createElement('div'),
    sh = host.attachShadow({ mode: 'open' }),
    root = document.createElement('div'),
    [w, h] = DIM(tall)
  sh.adoptedStyleSheets = zoom ? [SHEET, ZOOM] : [SHEET]
  root.className = 'eng' + (tall ? ' portrait' : '')
  root.style.cssText = `--w:${w}px;--h:${h}px;transform-origin:0 0`
  root.innerHTML = inner
  sh.append(root)
  host.className = 'stg'
  return {
    host,
    root,
    w,
    h,
    scale(k) {
      root.style.transform = k === 1 ? '' : `scale(${k})`
    },
  }
}
function makeStage(tall, zoom) {
  const s = shell(tall, ENG_DOM.replaceAll('LOGO', LOGO), zoom)
  return Object.assign(s, { tall }, makeEngine(s.root, tall, LOGO))
}

export { ENG_CSS, fontsReady, fontCss, DIM, shell, makeStage }
