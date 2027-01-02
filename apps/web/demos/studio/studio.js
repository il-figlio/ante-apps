import { Muxer, ArrayBufferTarget } from 'mp4-muxer'
import { $, $$, esc, still, fit, icon, dock, tour, onTourStop } from '../shell.js'
import { EPISODES } from './clips.js'
import { RELS } from './changelog.js'
import { makeMusic } from './music.js'
import { ENG_CSS, fontsReady, fontCss, DIM, shell, makeStage } from './stage.js'

// ---- Small pictures are copies of a real frame: the engine is moved to that moment and its page is cloned.
const park = document.createElement('div')
park.className = 'park'
park.setAttribute('aria-hidden', 'true')
document.body.append(park)
const bench = makeStage(false)
park.append(bench.host)
let benchKey = ''
function snapAt(s, t, w) {
  s.seek(t)
  const r = s.root,
    sc = [...r.querySelectorAll('.scene')].filter((e) => e.style.display !== 'none'),
    n = shell(s.tall, '', true),
    box = document.createElement('div')
  box.id = 'stage'
  for (const q of ['#light', '#grid']) box.append(r.querySelector(q).cloneNode(true))
  const sw = document.createElement('div')
  sw.id = 'scenes'
  for (const e of sc) {
    const c = e.cloneNode(true),
      a = [...e.querySelectorAll('canvas')]
    ;[...c.querySelectorAll('canvas')].forEach((x, i) => {
      if (r.querySelector('#endlogo') && +getComputedStyle(e.querySelector('#endlogo')).opacity === 1)
        x.remove()
      else x.getContext('2d').drawImage(a[i], 0, 0)
    })
    sw.append(c)
  }
  box.append(sw, r.querySelector('#hud').cloneNode(true), r.querySelector('#vignette').cloneNode(true))
  n.root.append(box)
  if (r.dataset.look) n.root.dataset.look = r.dataset.look
  n.scale(w / n.w)
  const th = document.createElement('div')
  th.className = 'th'
  th.style.cssText = `width:${w}px;height:${(w * n.h) / n.w}px`
  th.append(n.host)
  return th
}
const onBench = (key, ep) => {
  if (benchKey !== key) {
    bench.load(ep)
    benchKey = key
  }
  return bench.timeline()
}
const restAt = (s) => (s.type === 'end' ? s.end - 0.2 : s.type === 'kinetic' ? s.end - 0.2 : s.end - 0.36) // the moment just before a scene leaves
// ---- Content. These are Ante's own feature clips, scene for scene.
const KINDS = {
  hook: 'Hook',
  terminal: 'Terminal',
  statement: 'Statement',
  columns: 'Table',
  list: 'List',
  title: 'Title card',
  split: 'Side by side',
  kinetic: 'Words',
  end: 'End card',
}
const uid = () => Math.random().toString(36).slice(2, 9),
  copy = (o) => JSON.parse(JSON.stringify(o)),
  f1 = (n) => n.toFixed(1),
  FW = 344,
  LH = 300
const tagged = (ep, sc) => ({ ...copy(sc), hnum: ep.num, hlabel: ep.label, hser: ep.series })
const LANES = Object.fromEntries(EPISODES.map((e) => [e.label, e]))
const SPOT = {
  Goal: [0, 0],
  Offline: [4 * FW + 90, 0],
  Steering: [0, LH],
  Headless: [5 * FW + 90, LH],
  Approvals: [0, 2 * LH],
}
const baseFrames = () =>
  Object.keys(SPOT).flatMap((l) =>
    LANES[l].scenes.map((sc, i) => ({
      id: l + i,
      lane: l,
      i,
      x: SPOT[l][0] + i * FW,
      y: SPOT[l][1],
      sc: tagged(LANES[l], sc),
    })),
  )
const laneEp = (l) =>
  LANES[l] || {
    num: 'R1',
    label: l,
    series: 'Release',
    format: 'release',
    scenes: P.F.filter((f) => f.lane === l)
      .sort((a, b) => a.i - b.i)
      .map((f) => f.sc),
  }
const noteText = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>')
// ---- State
const clipOf = (f, o = {}) => ({
  id: uid(),
  fid: f.id,
  from: /^v/.test(f.lane) ? f.lane + ' changelog' : f.lane + ' clip',
  sc: copy(f.sc),
  ...o,
})
const fresh = () => {
  const F = baseFrames()
  return {
    name: 'Goal',
    shape: 'wide',
    format: 'feature',
    rel: '',
    src: [],
    F,
    clips: F.filter((f) => f.lane === 'Goal').map((f) => clipOf(f)),
  }
}
let P = fresh(),
  view = 'canvas',
  sel = P.clips[0].id,
  T = 0,
  playing = !still,
  undo = [],
  prop = null,
  asked = '',
  lastKey = '',
  cam = { x: 0, y: 0, z: 0.3 },
  punch = null,
  hot = null,
  rel = 0,
  picks = RELS.map((r) => r.n.map((n) => !!n.on)),
  style = { len: 'Full', look: 'Ink' },
  auto = false,
  job = null,
  ok = null,
  out = null,
  rec = null,
  post = '',
  fps = 60,
  music = true
// The cut is an ordinary episode for the engine. Loading it gives the real timeline, snapped to the beat.
const stages = {},
  stageFor = (tall) => stages[tall] || (stages[tall] = makeStage(tall))
const cutEp = () => {
  const s = P.clips[0]?.sc || {}
  return {
    num: s.hnum,
    label: s.hlabel,
    series: s.hser,
    format: P.format,
    scenes: P.clips.map((c) => copy(c.sc)),
  }
}
let TL = { duration: 0, beat: 0.5, scenes: [] },
  cutKey = '',
  cutJson = ''
function ensure() {
  const j = JSON.stringify([P.format, P.clips.map((c) => c.sc)]),
    k = j + P.shape
  cutJson = j
  if (k === cutKey) return
  cutKey = k
  const s = stageFor(P.shape === 'tall')
  TL = P.clips.length ? s.load(cutEp()) : { duration: 0, beat: 0.5, scenes: [] }
  shown = -1
}
let shown = -1
const DIMS = () => DIM(P.shape === 'tall'),
  total = () => TL.duration,
  idx = (id) => P.clips.findIndex((c) => c.id === id),
  cur = () => P.clips.find((s) => s.id === sel) || P.clips[0],
  seg = (id) => TL.scenes[idx(id)] || { start: 0, end: 0 },
  startOf = (id) => seg(id).start,
  lenOf = (id) => {
    const s = seg(id)
    return s.end - s.start
  },
  endish = (id) => {
    const s = seg(id)
    return Math.max(s.start, restAt(s))
  }
const clipAt = (t) => P.clips[TL.scenes.findIndex((s) => t < s.end)] || P.clips.at(-1)
const stale = () => {
  ok = null
  if (out) {
    URL.revokeObjectURL(out.url)
    out = null
  }
}
const change = (fn, key = '') => {
  if (!key || key !== lastKey) undo.push(JSON.stringify(P))
  lastKey = key
  if (undo.length > 60) undo.shift()
  fn()
  stale()
  render(key)
}
const select = (id) => {
  sel = id
  T = playing ? startOf(id) : endish(id)
  lastKey = ''
  render()
}
const go = (v) => {
  if (rec) return
  view = v
  lastKey = ''
  render()
  if ($('#win').getBoundingClientRect().top < 0) $('#win').scrollIntoView()
  if (v === 'canvas') requestAnimationFrame(() => fitBoard())
}
const addClip = (f, i = P.clips.length) =>
  change(() => {
    const c = clipOf(f)
    P.clips.splice(i, 0, c)
    sel = c.id
  })
// ---- From a changelog to a cut, laid out the way Ante's own release clips are.
function draft() {
  const r = RELS[rel],
    n0 = r.v.slice(1),
    ns = r.n.filter((n, i) => picks[rel][i]),
    lead = ns.find((n) => n.words) || ns[0],
    rest = ns.filter((n) => n !== lead),
    short = style.len === 'Short',
    c = []
  c.push({
    type: 'kinetic',
    words: lead.words || lead.s.split(' ').slice(0, 5),
    hot: (lead.words || lead.s.split(' ').slice(0, 5)).length - 1,
    camera: 'push',
  })
  c.push({ type: 'title', kicker: 'Release', title: r.v, sub: lead.s, date: r.D, camera: 'push', min: 3 })
  if (lead.open) c.push(copy(lead.open))
  for (let i = 0; i < rest.length && (!short || i < 1); i += 4)
    c.push({
      type: 'list',
      eyebrow: 'Also in ' + n0,
      title: i ? 'And *more*' : 'Under the *hood*',
      items: rest.slice(i, i + 4).map((n) => ({ tag: n.g, text: n.s })),
      camera: 'drift',
      min: 4,
    })
  if (!short)
    c.push({
      type: 'terminal',
      eyebrow: 'Stable channel',
      title: ['Stay *current*', 'from your shell'],
      sub: 'Updates report when there is nothing newer.',
      side: 'right',
      header: ['zsh', '~/project'],
      lines: [
        { type: 'cmd', text: 'ante update' },
        { type: 'ok', text: 'no newer version' },
      ],
      camera: 'push',
      min: 4,
    })
  c.push({ type: 'end' })
  if (style.look === 'Paper') c.forEach((s) => (s.look = 'paper'))
  P.F = P.F.filter((f) => f.lane !== r.v)
  const taken = [...new Set(P.F.filter((f) => /^v/.test(f.lane)).map((f) => f.lane))]
  for (const k of thumbs.keys()) if (k.startsWith(r.v)) thumbs.delete(k)
  const ep = { num: 'R1', label: r.v, series: 'Release' }
  c.forEach((k, i) =>
    P.F.push({
      id: r.v + i,
      lane: r.v,
      i,
      x: i * FW,
      y: -LH - 40 - taken.length * LH,
      sc: tagged(ep, k),
      fresh: 1,
    }),
  )
  P.format = 'release'
  P.clips = P.F.filter((f) => f.lane === r.v).map((f) => clipOf(f))
  P.name = 'Ante ' + r.v
  P.rel = r.v
  P.src = ns.map((n) => [n.g, n.s])
  sel = P.clips[0].id
  T = 0
  post = ''
}
const STEPS = () => {
  const n = picks[rel].filter(Boolean).length
  return [
    `Read ${RELS[rel].v}`,
    `Keep ${n} of ${RELS[rel].n.length} notes`,
    'Write the frames',
    'Cut them to the beat',
    'Wait for your approval',
  ]
}
function produce(then) {
  if (job || rec || !picks[rel].some(Boolean)) return
  const before = JSON.stringify(P)
  job = { i: 0 }
  render()
  const next = () => {
    if (!job) return
    job.i++
    if (job.i < 4) {
      render()
      job.t = setTimeout(next, still ? 60 : 620)
      return
    }
    job = null
    undo.push(before)
    stale()
    draft()
    playing = !still
    go(then)
    if (then === 'canvas') requestAnimationFrame(() => fitBoard(RELS[rel].v))
  }
  job.t = setTimeout(next, still ? 60 : 620)
}
// ---- Views
function logView() {
  $('#rels').innerHTML = RELS.map(
    (r, i) => `<button data-rel="${i}" aria-pressed="${i === rel}">${r.v}<span>${r.d}</span></button>`,
  ).join('')
  const r = RELS[rel]
  $('#notes').innerHTML =
    `<h3>What changed in ${r.v}</h3><p class="note2">Pick what belongs in the video. The first pick leads.</p>` +
    ['Added', 'Changed', 'Fixed']
      .map(
        (g) =>
          `<h2>${g}</h2>` +
          r.n
            .map((n, i) =>
              n.g === g
                ? `<label class="nx"><input type="checkbox" data-pick="${i}" ${picks[rel][i] ? 'checked' : ''}><span>${noteText(n.t)}</span></label>`
                : '',
            )
            .join(''),
      )
      .join('')
}
// What can be edited in each kind of scene: [name, label, rows, read, write]
const lines = (k, l, r) => [
    k,
    l,
    r,
    (s) => [].concat(s[k] || []).join('\n'),
    (s, v) => {
      s[k] = v.split('\n')
    },
  ],
  text = (k, l, r = 1) => [
    k,
    l,
    r,
    (s) => s[k] || '',
    (s, v) => {
      s[k] = v
    },
  ]
const typed = (s) => s.lines.find((l) => l.type === 'cmd' || l.type === 'input'),
  rows = (l, ks, r) => [
    'items',
    l,
    r,
    (s) => s.items.map((i) => ks.map((k) => i[k] || '').join(' | ')).join('\n'),
    (s, v) => {
      s.items = v
        .split('\n')
        .filter((x) => x.trim())
        .slice(0, 5)
        .map((x) => {
          const p = x.split('|').map((q) => q.trim())
          return Object.fromEntries(ks.map((k, i) => [k, p[i] || '']))
        })
    },
  ]
const half = (k, l) => [
  k,
  l,
  3,
  (s) => s[k].lines.join('\n'),
  (s, v) => {
    s[k].lines = v.split('\n')
  },
]
const FIELDS = {
  hook: [lines('words', 'Lines, one per beat', 3)],
  kinetic: [lines('words', 'Words, one per beat', 4)],
  statement: [lines('lines', 'Lines', 3), text('sub', 'Smaller text', 2)],
  terminal: [
    lines('title', 'Headline', 2),
    text('sub', 'Smaller text', 2),
    [
      'typed',
      'Typed in the terminal',
      2,
      (s) => typed(s)?.text || '',
      (s, v) => {
        const l = typed(s)
        if (l) l.text = v.replace(/\n/g, ' ')
      },
    ],
  ],
  columns: [text('title', 'Headline'), rows('Columns, as name | detail | label', ['cmd', 'k', 'lbl'], 5)],
  list: [text('title', 'Headline'), rows('Rows, as tag | text', ['tag', 'text'], 5)],
  title: [text('title', 'Title'), text('sub', 'Smaller text', 2)],
  split: [text('title', 'Headline'), half('left', 'Left side'), half('right', 'Right side')],
  end: [
    [
      'cta',
      'Command',
      2,
      (s) => s.cta || 'curl -fsSL https://ante.run/install.sh | bash',
      (s, v) => {
        s.cta = v
      },
    ],
    [
      'url',
      'Address',
      1,
      (s) => s.url || 'antigma.ai',
      (s, v) => {
        s.url = v
      },
    ],
  ],
}
const FORMATS = { feature: ['Feature', 120], release: ['Release', 128], story: ['Story', 96] }
const seg3 = (k, opts, on) =>
  `<div class="tabs wide">${opts.map(([v, l]) => `<button data-${k}="${v}" aria-pressed="${on === v}" ${rec ? 'disabled' : ''}>${l}</button>`).join('')}</div>`
function side() {
  const b = (k, v, on, l = v) => `<button data-${k}="${v}" aria-pressed="${on}">${l}</button>`,
    I = $('#insp')
  $('#ante').hidden = view !== 'edit'
  if (view === 'log') {
    I.innerHTML = job
      ? `<h2>Ante is drafting</h2><ul id="steps" style="padding:0">${STEPS()
          .map((s, i) => `<li class="${i < job.i ? 'ok' : i === job.i ? 'on' : ''}">${s}</li>`)
          .join('')}</ul>`
      : `<div><span class="lab">Length</span><div class="chips">${b('len', 'Short', style.len === 'Short')}${b('len', 'Full', style.len === 'Full')}</div></div><div><span class="lab">Look</span>${inkSw(style.look, 'slook')}</div>
    <button class="btn pri" id="draft" ${picks[rel].some(Boolean) ? '' : 'disabled'}>Draft the cut</button><hr style="border:0;border-top:1px solid var(--line);width:100%">
    <label class="switch">Draft when a release ships<input type="checkbox" id="auto" ${auto ? 'checked' : ''}><span>Ante reads the changelog, writes the frames and cuts them together. It always waits for you before exporting.</span></label>${auto ? `<button class="btn" id="ship">Pretend ${RELS[rel].v} just shipped</button>` : ''}`
  }
  if (view === 'edit') {
    const c = cur()
    if (!c) {
      I.innerHTML = '<p class="note2">The cut is empty. Add frames from the canvas.</p>'
      return
    }
    const i = idx(c.id),
      s = c.sc
    I.innerHTML = `<h2>${KINDS[s.type]}<small>Clip ${i + 1} of ${P.clips.length}, from the ${esc(c.from)}</small></h2>${FIELDS[s.type].map(([k, l, r, get]) => `<div><label for="f-${k}">${l}</label><textarea id="f-${k}" data-field="${k}" rows="${r}" maxlength="420" spellcheck="false">${esc(get(s))}</textarea></div>`).join('')}
    <div><label for="dur">Length <span id="durv">${f1(lenOf(c.id))}s</span></label><input id="dur" type="range" min="2" max="${Math.max(24, Math.round(lenOf(c.id) / TL.beat))}" step="1" value="${Math.round(lenOf(c.id) / TL.beat)}"></div>
    ${
      i
        ? `<div><span class="lab">Comes in with</span>${seg3(
            'tr',
            [
              ['cut', 'Cut'],
              ['dissolve', 'Dissolve'],
              ['wipe', 'Wipe'],
            ],
            s.transition || 'cut',
          )}</div>`
        : ''
    }
    <div><span class="lab">Camera</span>${seg3(
      'cam',
      [
        ['none', 'Still'],
        ['push', 'Push'],
        ['drift', 'Drift'],
      ],
      s.camera || (s.type === 'end' ? 'none' : { release: 'push', story: 'drift' }[P.format] || 'none'),
    )}</div>
    <div><span class="lab">Look</span>${inkSw(s.look === 'paper' ? 'Paper' : 'Ink', 'look')}</div><div class="row"><button class="btn" id="dup">Duplicate</button><button class="btn" id="del">Remove</button></div>
    <div><span class="lab">Pace of the whole cut</span>${seg3(
      'fmt',
      Object.entries(FORMATS).map(([k, v]) => [k, v[0]]),
      P.format,
    )}</div>`
  }
  if (view === 'export') {
    const n = P.clips.length,
      [w, h] = DIMS()
    if (!post) post = writePost()
    I.innerHTML = `<div><span class="lab">Shape</span>${seg3(
      'shape',
      [
        ['wide', '16:9'],
        ['tall', '9:16'],
      ],
      P.shape,
    )}</div><div><span class="lab">Quality</span>${seg3(
      'fps',
      [
        ['60', 'Release, 60 fps'],
        ['30', 'Draft, 30 fps'],
      ],
      String(fps),
    )}</div><label class="switch">Include the music<input type="checkbox" id="music" ${music ? 'checked' : ''} ${rec ? 'disabled' : ''}></label>
    ${!n ? '<p>The cut is empty. Add frames from the canvas first.</p>' : rec ? '<p>Each frame is drawn in turn, so this can take a minute or more.</p><button class="btn" id="stop">Cancel</button>' : !ok ? '<p>Watch it through, then approve. Any later edit asks for approval again.</p><button class="btn pri" id="approve">Approve this cut</button>' : out ? `<button class="btn pri" id="save">Save video</button><p class="note2" id="saved" role="status">${(out.size / 1e6).toFixed(1)} MB MP4${out.note}</p><button class="btn" id="again">Back to the cut</button>` : `<button class="btn pri" id="render">Render video</button><p class="note2" id="rerr" role="status"></p>`}
    <dl><dt>Made from</dt><dd>${esc(P.rel ? P.rel + ' changelog' : 'Canvas frames')}</dd><dt>Size</dt><dd>${w} by ${h}</dd><dt>Length</dt><dd>${f1(total())}s, ${n} clips</dd><dt>Approved</dt><dd>${ok ? ok : 'Not yet'}</dd></dl>
    <div><label for="post">Post to go with it</label><textarea id="post" rows="7">${esc(post)}</textarea></div><button class="btn" id="copy">Copy post</button>`
  }
}
const INKS = { Ink: ['#0B0A09', '#EA5518'], Paper: ['#F4F1EE', '#EA5518'] }
const inkSw = (on, k) =>
  `<div class="sw">${Object.entries(INKS)
    .map(
      ([n, v]) =>
        `<button data-${k}="${n}" title="${n}" aria-label="${n}" aria-pressed="${n === on}" style="background-image:linear-gradient(135deg,${v[0]} 62%,${v[1]} 62%)"></button>`,
    )
    .join('')}</div>`
const plain = (s) => [].concat(s).join(' ').replace(/\*/g, '')
const writePost = () =>
  P.rel
    ? `Ante ${P.rel} is out.\n\n${P.src.map(([g, s]) => `${g}: ${s}`).join('\n')}\n\nantigma.exe.xyz/changelog`
    : `${P.clips
        .filter((c) => /^(hook|kinetic|statement)$/.test(c.sc.type))
        .map((c) => plain(c.sc.words || c.sc.lines))
        .join('\n\n')}\n\nantigma.ai`
const setLook = (s, n) => {
  if (n === 'Paper') s.look = 'paper'
  else delete s.look
}
const IDEAS = [
  ['Pick up the pace', /short|tight|pace|trim|fast|quick|second/i],
  ['Put it on paper', /paper|light|white|bright/i],
  ['Make a phone version', /phone|tall|vertical|portrait|9:16/i],
  ['Soften the cuts', /soft|dissolve|fade|smooth|transition/i],
]
function propose(text) {
  asked = text
  const k = IDEAS.findIndex((i) => i[1].test(text)),
    before = JSON.stringify(P),
    t0 = total()
  let list = []
  if (!P.clips.length) return
  if (k === 0) {
    if (P.format === 'release') list = ['It already runs at the release pace, so nothing changes']
    else {
      P.format = 'release'
      ensure()
      list = [
        `${FORMATS.release[1]} beats a minute, up from ${FORMATS[JSON.parse(before).format][1]}`,
        `Whole cut: ${f1(t0)}s to ${f1(total())}s`,
        'Every cut stays on the beat',
      ]
    }
  }
  if (k === 1) {
    P.clips.forEach((c) => (c.sc.look = 'paper'))
    list = [`All ${P.clips.length} clips move to the paper look`]
  }
  if (k === 2) {
    P.shape = 'tall'
    list = ['Shape: 1080 by 1920', 'Every frame is laid out again to fit']
  }
  if (k === 3) {
    P.clips.slice(1).forEach((c) => (c.sc.transition = 'dissolve'))
    list = [`${P.clips.length - 1} cuts become dissolves, one beat each`]
  }
  T = k === 3 ? Math.max(0, (TL.scenes[1]?.start || 0) - 1) : 0
  prop = k < 0 ? { none: 1 } : { before, list }
  if (k >= 0) {
    playing = !still
    sel = P.clips[0].id
  }
  render()
  const a = $('aside')
  a.scrollTop = a.scrollHeight
}
function ante() {
  $('#ante').innerHTML =
    `<h2>${$('.brand svg').outerHTML}Ask Ante</h2>` +
    (prop && !prop.none
      ? `<div id="prop"><b>${esc(asked)}</b><ul>${prop.list.map((l) => `<li>${esc(l)}</li>`).join('')}</ul><span class="lab" style="margin:0">You're seeing a preview.</span><div class="row"><button class="btn pri" id="ok">Accept</button><button class="btn" id="no">Discard</button></div></div>`
      : `${prop ? '<p>This demo only has scripted replies. Try one of these.</p>' : ''}<div class="chips">${IDEAS.map((i, k) => `<button data-idea="${k}">${i[0]}</button>`).join('')}</div><form class="ask"><input id="ask" aria-label="Ask Ante" placeholder="Describe a change" autocomplete="off"><button class="btn">Ask</button></form>`)
}
// ---- Canvas
const B = $('#board'),
  frameOf = (id) => P.F.find((f) => f.id === id),
  thumbs = new Map()
function frameThumb(f, w = 320) {
  const ep = laneEp(f.lane),
    tl = onBench('lane' + f.lane + JSON.stringify(ep.scenes).length, ep)
  return snapAt(bench, restAt(tl.scenes[f.i]), w)
}
const laneTime = (l) => {
  const ep = laneEp(l)
  return onBench('lane' + l + JSON.stringify(ep.scenes).length, ep)
}
function board() {
  const lanes = [...new Set(P.F.map((f) => f.lane))]
  for (const l of lanes)
    for (const f of P.F)
      if (f.lane === l && !thumbs.has(f.id)) {
        const s = laneTime(l).scenes[f.i]
        const t = frameThumb(f)
        t.len = s.end - s.start
        thumbs.set(f.id, t)
      }
  $('#world').innerHTML =
    '<svg><path id="wires" fill="none" stroke="#EA5518" stroke-width="3" stroke-dasharray="2 9" stroke-linecap="round"/></svg>' +
    lanes
      .map((l) => {
        const A = P.F.filter((f) => f.lane === l),
          r = SPOT[l],
          y = r ? r[1] : (A[0].home ?? (A[0].home = A[0].y))
        return `<div class="lane" style="left:${r ? r[0] : 0}px;top:${y - 50}px">${l}<small>${!r ? 'Drafted from the changelog' : 'Feature ' + LANES[l].num}, ${f1(A.reduce((a, f) => a + thumbs.get(f.id).len, 0))}s</small></div>`
      })
      .join('') +
    P.F.map((f) => {
      const n = P.clips.map((c, k) => (c.fid === f.id ? k + 1 : 0)).filter(Boolean)
      return `<div class="fr ${f.fresh ? 'new' : ''}" data-f="${f.id}" tabindex="0" role="button" aria-label="${f.lane}, ${KINDS[f.sc.type]}. Punch in" style="left:${f.x}px;top:${f.y}px;${f.fresh ? `animation-delay:${0.5 + f.i * 0.14}s` : ''}">${n.length ? `<b class="n">${n.join(', ')}</b>` : ''}<button class="plus" data-plus aria-label="Add to cut" tabindex="-1">+</button><p>${KINDS[f.sc.type]}<span>${f1(thumbs.get(f.id).len)}s</span></p></div>`
    }).join('')
  $$('.fr').forEach((e) => e.prepend(thumbs.get(e.dataset.f)))
  P.F.forEach((f) => delete f.fresh)
  liveOn = null
  wires()
  camera()
  strip()
  tools()
}
function wires() {
  const q = P.clips.map((c) => frameOf(c.fid)).filter(Boolean)
  $('#wires').setAttribute(
    'd',
    q
      .slice(1)
      .map((b, i) => {
        const a = q[i],
          r = b.x >= a.x,
          x1 = a.x + (r ? 320 : 0),
          y1 = a.y + 90,
          x2 = b.x + (r ? 0 : 320),
          y2 = b.y + 90,
          k = Math.max(20, Math.abs(x2 - x1) * 0.4) * (r ? 1 : -1)
        return `M${x1} ${y1}C${x1 + k} ${y1} ${x2 - k} ${y2} ${x2} ${y2}`
      })
      .join(''),
  )
}
function camera() {
  $('#world').style.transform = `translate(${cam.x}px,${cam.y}px) scale(${cam.z})`
  const g = 26 * Math.max(0.5, cam.z * 1.6)
  B.style.backgroundSize = `${g}px ${g}px`
  B.style.backgroundPosition = `${cam.x}px ${cam.y}px`
}
const fly = () => {
  const w = $('#world')
  if (!still) {
    w.classList.add('fly')
    clearTimeout(fly.t)
    fly.t = setTimeout(() => w.classList.remove('fly'), 740)
  }
}
function fitBoard(lane) {
  const A = P.F.filter((f) => !lane || f.lane === lane)
  if (!A.length || !B.clientWidth) return
  const narrow = B.clientWidth < 600,
    C = narrow ? A.filter((f) => f.x < FW * 2 && (lane || f.y < LH * 3)) : A,
    x0 = Math.min(...C.map((f) => f.x)),
    y0 = Math.min(...C.map((f) => f.y)) - 60,
    x1 = Math.max(...C.map((f) => f.x)) + 320,
    y1 = Math.max(...C.map((f) => f.y)) + 210,
    w = B.clientWidth,
    h = B.clientHeight
  punch = null
  B.classList.remove('in')
  fly()
  cam.z = Math.max(0.16, Math.min(1, (w - 44) / (x1 - x0), (h - 90) / (y1 - y0)))
  cam.x = (w - (x1 - x0) * cam.z) / 2 - x0 * cam.z
  cam.y = (h - 56 - (y1 - y0) * cam.z) / 2 - y0 * cam.z
  camera()
  tools()
}
function punchIn(id) {
  const f = frameOf(id)
  if (!f) return
  punch = id
  hot = null
  punch0 = performance.now()
  const w = B.clientWidth,
    h = B.clientHeight,
    z = Math.min((w - 32) / 320, (h - 92) / 180)
  fly()
  cam = { z, x: w / 2 - (f.x + 160) * z, y: (h - 60) / 2 - (f.y + 90) * z }
  B.classList.add('in')
  $$('.fr').forEach((e) => e.classList.toggle('hot', e.dataset.f === id))
  camera()
  tools()
}
let punch0 = 0,
  liveOn = null,
  live = null,
  liveTL = null,
  liveKey = ''
// Put the running engine inside one frame on the canvas, playing that scene from its own clip.
function liveIn(id) {
  const el = $(`.fr[data-f="${id}"] .th`),
    f = frameOf(id)
  if (!el || !f) return
  live || (live = makeStage(false, true))
  const k = f.lane + JSON.stringify(laneEp(f.lane).scenes).length
  if (liveKey !== k) {
    liveTL = live.load(laneEp(f.lane))
    liveKey = k
  }
  live.scale(320 / 1920)
  live.host.classList.add('live')
  el.append(live.host)
  liveOn = id
}
const liveOff = () => {
  live?.host.remove()
  liveOn = null
}
const step = (d) => {
  const i = P.F.findIndex((f) => f.id === punch)
  punchIn(P.F[(i + d + P.F.length) % P.F.length].id)
}
function tools() {
  $('#btools').innerHTML = punch
    ? '<button class="btn" data-b="back">Back to canvas</button><button class="btn" data-b="prev" aria-label="Previous frame">←</button><button class="btn" data-b="next" aria-label="Next frame">→</button><button class="btn pri" data-b="add">Add to cut</button>'
    : '<button class="btn" data-b="out" aria-label="Zoom out">−</button><button class="btn" data-b="in" aria-label="Zoom in">+</button><button class="btn" data-b="fit">Fit</button>'
}
const clipThumb = (i, w, t) => {
  onBench('cut' + cutJson, cutEp())
  const s = bench.timeline().scenes[i]
  return snapAt(bench, t ?? restAt(s), w)
}
function strip() {
  $('#cutlen').textContent = `${P.clips.length} clips, ${f1(total())}s`
  $('#strip').innerHTML = P.clips.length
    ? P.clips
        .map(
          (c, i) =>
            `<div data-c="${c.id}" aria-label="Clip ${i + 1}, ${KINDS[c.sc.type]}"><button class="rm" aria-label="Remove clip ${i + 1}">×</button></div>`,
        )
        .join('')
    : '<p class="note2">Drag frames here.</p>'
  $$('#strip [data-c]').forEach((d, i) => d.prepend(clipThumb(i, 114)))
}
// ---- Edit
let pps = 40
function timeline(films = true) {
  const w = $('#tl').clientWidth - 2
  pps = Math.max(24, Math.min(90, w / Math.max(1, total())))
  $('#clips').innerHTML = P.clips
    .map(
      (s, i) =>
        `<div class="cp ${s.id === sel ? 'on' : ''}" data-c="${s.id}" style="width:${lenOf(s.id) * pps}px" tabindex="0" role="button" aria-label="Clip ${i + 1}, ${KINDS[s.sc.type]}, ${f1(lenOf(s.id))} seconds"><div></div><span>${i + 1}</span><i class="trim"></i></div>`,
    )
    .join('')
  if (films)
    $$('#clips .cp>div').forEach((d, i) => {
      const s = TL.scenes[i],
        l = s.end - s.start,
        n = Math.max(1, Math.round((l * pps) / 124))
      for (let k = 0; k < n; k++)
        d.append(
          clipThumb(
            i,
            124,
            n === 1
              ? undefined
              : k === n - 1
                ? restAt(s)
                : s.start + Math.min(1.3, l * 0.35) + ((l - Math.min(1.3, l * 0.35) - 0.36) * k) / (n - 1),
          ),
        )
    })
  ruler()
}
function ruler() {
  const n = total(),
    st = pps < 34 ? 5 : 2
  $('#rule').style.width = n * pps + 'px'
  $('#rule').innerHTML = Array.from(
    { length: Math.ceil(n / st) },
    (_, i) => `<i style="left:${i * st * pps}px">${i * st}s</i>`,
  ).join('')
}
let sync = () => {}
function render(key = '') {
  const typing = /^(f-|dur)/.test(key)
  if (!P.clips.some((c) => c.id === sel)) sel = P.clips[0]?.id
  ensure()
  T = Math.max(0, Math.min(T, total() - 0.01))
  $('#pname').textContent = P.name
  $('#win').classList.toggle('tall', P.shape === 'tall')
  $('.body').classList.toggle('full', view === 'canvas')
  $('#undo').disabled = !undo.length || (!!prop && !prop.none) || !!rec || !!job
  $$('[data-view]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.view === view))
  $('#log').hidden = view !== 'log'
  $('#canvas').hidden = view !== 'canvas'
  $('#play').hidden = view !== 'edit' && view !== 'export'
  $('#tl').hidden = view !== 'edit'
  const v = $('#vid'),
    show = view === 'export' && !!out && !out.bad
  v.hidden = !show
  $('#cv').hidden = show
  if (show && v.src !== out.url) v.src = out.url
  if (!show && !v.paused) v.pause()
  $('.play').hidden = show
  $('#pp').disabled = $('#snd').disabled = !!rec
  if (view === 'log') logView()
  if (view === 'canvas') board()
  else liveOff()
  if (view === 'edit' && key.slice(0, 3) !== 'dur') timeline()
  if (!typing) side()
  if (view === 'edit' && !typing) ante()
  if (view === 'edit' || view === 'export') {
    const s = stageFor(P.shape === 'tall'),
      c = $('#cv')
    if (c.firstChild !== s.host) c.replaceChildren(s.host)
    s.wid = 0
    shown = -1
  }
  sound()
  sync()
}
// ---- Music: the same bed the clips are cut to, made from the cut's own cue sheet.
let ac = null,
  src = null,
  bed = { k: '', b: null },
  hear = false,
  at0 = 0,
  from0 = 0
function bedNow() {
  const s = stageFor(P.shape === 'tall')
  if (!P.clips.length) return null
  if (bed.k !== cutJson) {
    const m = makeMusic(s.cues()),
      b = new AudioBuffer({ length: m.L.length, numberOfChannels: 2, sampleRate: m.rate })
    b.copyToChannel(m.L, 0)
    b.copyToChannel(m.R, 1)
    bed = { k: cutJson, b }
  }
  return bed.b
}
function hush() {
  if (src) {
    src.onended = null
    src.stop()
    src = null
  }
}
function sound(force) {
  const want =
    hear &&
    playing &&
    !gest &&
    !rec &&
    (view === 'edit' || view === 'export') &&
    !$('#cv').hidden &&
    P.clips.length
  if (!want) {
    hush()
    return
  }
  if (src && !force && src.k === cutJson && Math.abs(from0 + ac.currentTime - at0 - T) < 0.12) return
  hush()
  ac || (ac = new AudioContext())
  ac.resume()
  src = ac.createBufferSource()
  src.buffer = bedNow()
  src.k = cutJson
  src.connect(ac.destination)
  src.start(0, T)
  at0 = ac.currentTime
  from0 = T
}
// ---- Clock
let prev = 0
function tick(now) {
  const dt = Math.min(0.1, (now - prev) / 1e3)
  prev = now
  if (view === 'edit' || view === 'export') {
    const c0 = $('#cv')
    if (!rec && playing && !gest && P.clips.length) {
      T += dt
      if (T >= total()) T = 0
    }
    if (!c0.hidden && !rec && P.clips.length) {
      const s = stageFor(P.shape === 'tall'),
        w = c0.clientWidth
      if (w && s.wid !== w) {
        s.scale(w / s.w)
        s.wid = w
      }
      if (w && shown !== T) {
        s.seek(T)
        shown = T
      }
    }
    c0.classList.toggle('none', !P.clips.length)
    if (hear) sound()
    $('#head').style.left = T * pps + 'px'
    $('#bar').style.width = (rec ? rec.p : T / Math.max(0.1, total())) * 100 + '%'
    $('#tm').textContent = rec ? `Rendering ${Math.round(rec.p * 100)}%` : `${f1(T)}s of ${f1(total())}s`
    $('#pp').textContent = playing ? 'Pause' : 'Play'
    $('#rule').setAttribute('aria-valuenow', f1(T))
    $('#rule').setAttribute('aria-valuemax', f1(total()))
  }
  if (view === 'canvas' && !still) {
    const id = punch || hot
    if (!id && liveOn) liveOff()
    if (id) {
      if (liveOn !== id) liveIn(id)
      const f = frameOf(id),
        s = liveTL?.scenes[f?.i]
      if (s) {
        const l = s.end - s.start,
          q = ((now - punch0) / 1e3) % (l + (s.type === 'end' ? 0.8 : 0.15))
        live.seek(Math.min(s.start + q, s.end - 0.01))
      }
    }
  }
  requestAnimationFrame(tick)
}
// ---- Export: every frame is drawn by the engine, then encoded at full size. Nothing leaves the browser.
const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)))
let grainTile = null
async function makeGrain() {
  if (grainTile) return grainTile
  const m = ENG_CSS.match(/#grain\s*\{[^}]*?url\((['"])(data:image\/svg\+xml.*?<\/svg>)\1\)/s),
    i = new Image()
  i.src =
    'data:image/svg+xml;charset=utf-8,' +
    encodeURIComponent(
      m[2]
        .slice(m[2].indexOf(',') + 1)
        .replace(/\\(.)/g, '$1')
        .replace(/%23/g, '#'),
    )
  await i.decode()
  const c = document.createElement('canvas')
  c.width = c.height = 256
  c.getContext('2d').drawImage(i, 0, 0)
  return (grainTile = c)
}
const cssHead = async () =>
  encodeURIComponent((await fontCss()) + ENG_CSS.replace(/#grain\s*\{[^}]*\}/, '')).replace(/'/g, '%27')
async function framePic(s, head) {
  // the engine's page for one moment, as a picture
  const r = s.root,
    c = r.cloneNode(false),
    box = document.createElement('div')
  box.id = 'stage'
  c.style.transform = ''
  for (const q of ['#light', '#grid']) box.append(r.querySelector(q).cloneNode(true))
  const sw = document.createElement('div')
  sw.id = 'scenes'
  for (const e of r.querySelectorAll('.scene'))
    if (e.style.display !== 'none') {
      const k = e.cloneNode(true),
        cv = e.querySelector('canvas')
      if (cv) {
        const x = k.querySelector('canvas'),
          lg = e.querySelector('#endlogo')
        if (lg && +lg.style.opacity === 1) x.remove()
        else {
          const g = new Image()
          g.src = cv.toDataURL()
          g.style.cssText = cv.style.cssText
          x.replaceWith(g)
        }
      }
      sw.append(k)
    }
  box.append(sw, r.querySelector('#hud').cloneNode(true), r.querySelector('#vignette').cloneNode(true))
  c.append(box)
  const xml = new XMLSerializer().serializeToString(c),
    i = new Image()
  i.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${s.w}" height="${s.h}"><foreignObject width="100%" height="100%"><style xmlns="http://www.w3.org/1999/xhtml">`)}${head}${encodeURIComponent(`</style>${xml}</foreignObject></svg>`)}`
  await i.decode()
  return i
}
async function drawFrame(c, s, t, head, tile) {
  s.seek(t)
  const g = s.root
      .querySelector('#grain')
      .style.transform.match(/-?[\d.]+(?=px)/g)
      .map(Number),
    i = await framePic(s, head)
  c.globalAlpha = 1
  c.drawImage(i, 0, 0, s.w, s.h)
  c.save()
  c.globalAlpha = 0.05
  const p = c.createPattern(tile, 'repeat')
  p.setTransform(new DOMMatrix([1, 0, 0, 1, g[0] - 100, g[1] - 100]))
  c.fillStyle = p
  c.fillRect(0, 0, s.w, s.h)
  c.restore()
}
const pickCodec = async (list, test) => {
  for (const c of list)
    try {
      if ((await test(c)).supported) return c
    } catch {}
  return null
}
async function startRender() {
  const say = (t) => {
    const e = $('#rerr')
    if (e) e.textContent = t
  }
  if (!window.VideoEncoder) {
    say("This browser can't make video files. Try a current Chrome, Edge or Safari.")
    return
  }
  const tall = P.shape === 'tall',
    [width, height] = DIM(tall),
    f = fps,
    me = (rec = { p: 0 }),
    dur = total(),
    n = Math.round(dur * f)
  render()
  const fail = (m) => {
    if (rec === me) {
      rec = null
      render()
      const e = $('#rerr')
      if (e) e.textContent = m
    }
  }
  try {
    const base = { width, height, framerate: f, bitrate: f > 30 ? 16e6 : 9e6, latencyMode: 'quality' },
      V = [
        ['avc1.64002a', 'avc'],
        ['avc1.640028', 'avc'],
        ['vp09.00.41.08', 'vp9'],
        ['av01.0.09M.08', 'av1'],
      ],
      v = await pickCodec(V, (c) => VideoEncoder.isConfigSupported({ ...base, codec: c[0] }))
    if (!v) return fail("This browser can't encode video at this size. Try a current Chrome or Safari.")
    const ab = { sampleRate: 48000, numberOfChannels: 2, bitrate: 192e3 },
      a =
        music && window.AudioEncoder
          ? await pickCodec(
              [
                ['mp4a.40.2', 'aac'],
                ['opus', 'opus'],
              ],
              (c) => AudioEncoder.isConfigSupported({ ...ab, codec: c[0] }),
            )
          : null
    const mux = new Muxer({
      target: new ArrayBufferTarget(),
      fastStart: 'in-memory',
      video: { codec: v[1], width, height, frameRate: f },
      ...(a ? { audio: { codec: a[1], sampleRate: 48000, numberOfChannels: 2 } } : {}),
    })
    let bad = null
    const ve = new VideoEncoder({ output: (c, m) => mux.addVideoChunk(c, m), error: (e) => (bad = e) })
    ve.configure({ ...base, codec: v[0], ...(v[1] === 'avc' ? { avc: { format: 'avc' } } : {}) })
    const s = makeStage(tall)
    park.append(s.host)
    s.load(cutEp())
    me.stage = s
    const cv = document.createElement('canvas')
    cv.width = width
    cv.height = height
    const c = cv.getContext('2d', { alpha: false }),
      head = await cssHead(),
      tile = await makeGrain()
    for (let i = 0; i < n; i++) {
      if (rec !== me) {
        ve.close()
        s.host.remove()
        return
      }
      if (bad) throw bad
      await drawFrame(c, s, i / f, head, tile)
      const fr = new VideoFrame(cv, { timestamp: Math.round((i * 1e6) / f), duration: Math.round(1e6 / f) })
      ve.encode(fr, { keyFrame: i % (f * 2) === 0 })
      fr.close()
      me.p = ((i + 1) / n) * 0.97
      while (ve.encodeQueueSize > 6) await new Promise((r) => setTimeout(r, 4))
    }
    await ve.flush()
    s.host.remove()
    if (a) {
      const b = bedNow(),
        ae = new AudioEncoder({ output: (c, m) => mux.addAudioChunk(c, m), error: (e) => (bad = e) })
      ae.configure({ ...ab, codec: a[0] })
      const L = b.getChannelData(0),
        R = b.getChannelData(1),
        N = Math.min(L.length, Math.round(dur * 48000))
      for (let i = 0; i < N; i += 4800) {
        const k = Math.min(4800, N - i),
          d = new Float32Array(k * 2)
        d.set(L.subarray(i, i + k))
        d.set(R.subarray(i, i + k), k)
        const ad = new AudioData({
          format: 'f32-planar',
          sampleRate: 48000,
          numberOfFrames: k,
          numberOfChannels: 2,
          timestamp: Math.round((i / 48e3) * 1e6),
          data: d,
        })
        ae.encode(ad)
        ad.close()
      }
      await ae.flush()
      ae.close()
    }
    if (bad) throw bad
    ve.close()
    mux.finalize()
    if (rec !== me) return
    const blob = new Blob([mux.target.buffer], { type: 'video/mp4' })
    rec = null
    out = {
      url: URL.createObjectURL(blob),
      blob,
      size: blob.size,
      ext: 'mp4',
      note: music && !a ? ". This browser can't add the music" : '',
    }
    render()
  } catch (e) {
    me.stage?.host.remove()
    fail('The video could not be made in this browser. Try a current Chrome.')
  }
}
const cancelRender = () => {
  if (rec) {
    rec = null
    render()
  }
}
$('#vid').onerror = () => {
  if (out && !out.bad) {
    out.bad = 1
    render()
    $('#saved').textContent += ". This page can't play it here, but you can save it."
  }
}
async function saveVideo() {
  const name = P.name.toLowerCase().replace(/[^a-z0-9.]+/g, '-') + '-' + P.shape + '.' + out.ext,
    say = (t) => {
      const e = $('#saved')
      if (e) e.textContent = t
    }
  try {
    const a = document.createElement('a')
    a.href = out.url
    a.download = name
    a.click()
    say('Saved as ' + name)
  } catch {
    say('The video was not saved.')
  }
}
// ---- Input
$('.bar').onclick = (e) => {
  const v = e.target.dataset.view
  if (v && !job) go(v)
}
const doUndo = () => {
  if (undo.length && !(prop && !prop.none) && !rec && !job) {
    P = JSON.parse(undo.pop())
    lastKey = ''
    punch = null
    B.classList.remove('in')
    post = ''
    stale()
    render()
    if (view === 'canvas') fitBoard()
  }
}
$('#undo').onclick = doUndo
$('#pp').onclick = $('#cv').onclick = () => {
  if (!rec) {
    playing = !playing
    sound(1)
  }
}
$('#snd').onclick = () => {
  hear = !hear
  $('#snd').textContent = hear ? 'Sound on' : 'Sound off'
  $('#snd').setAttribute('aria-pressed', hear)
  if (hear && !playing) playing = true
  sound(1)
}
$('#toedit').onclick = () => {
  T = 0
  playing = !still
  sel = P.clips[0]?.id
  go('edit')
}
$('#rels').onclick = (e) => {
  const b = e.target.closest('button')
  if (b && !job) {
    rel = +b.dataset.rel
    render()
  }
}
$('#notes').onchange = (e) => {
  if (e.target.dataset.pick && !job) {
    picks[rel][e.target.dataset.pick] = e.target.checked
    side()
  }
}
$('#insp').oninput = (e) => {
  const v = e.target.value,
    id = e.target.id,
    s = cur()
  if (id === 'post') {
    post = v
    return
  }
  if (view !== 'edit') return
  const k = e.target.dataset.field
  if (k) {
    const F = FIELDS[s.sc.type].find((x) => x[0] === k)
    change(
      () => {
        F[4](s.sc, v)
        playing = false
        ensure()
        T = endish(s.id)
      },
      'f-' + k + s.id,
    )
  }
  if (id === 'dur')
    change(() => {
      s.sc.dur = +v * TL.beat
      ensure()
      playing = false
      $('#durv').textContent = f1(lenOf(s.id)) + 's'
      T = endish(s.id)
      timeline()
    }, id + s.id)
}
$('#insp').onchange = (e) => {
  if (e.target.id === 'auto') {
    auto = e.target.checked
    side()
  }
  if (e.target.id === 'music') {
    music = e.target.checked
    if (out) {
      const o = ok
      stale()
      ok = o
      render()
    }
  }
}
$('#insp').onclick = (e) => {
  const b = e.target.closest('button')
  if (!b) return
  const d = b.dataset,
    s = cur()
  if (d.len) {
    style.len = d.len
    side()
  }
  if (d.slook) {
    style.look = d.slook
    side()
  }
  if (b.id === 'draft') produce('canvas')
  if (b.id === 'ship') produce('export')
  if (d.look) change(() => setLook(s.sc, d.look))
  if (d.tr)
    change(() => {
      s.sc.transition = d.tr
      T = Math.max(0, startOf(s.id) - 0.6)
    })
  if (d.cam)
    change(() => {
      s.sc.camera = d.cam
      T = startOf(s.id)
    })
  if (d.fmt)
    change(() => {
      P.format = d.fmt
    })
  if (d.shape)
    change(() => {
      P.shape = d.shape
    })
  if (d.fps) {
    fps = +d.fps
    if (out) {
      const o = ok
      stale()
      ok = o
      render()
    } else side()
  }
  if (b.id === 'dup')
    change(() => {
      const c = { ...copy(s), id: uid() }
      P.clips.splice(P.clips.indexOf(s) + 1, 0, c)
      sel = c.id
    })
  if (b.id === 'del')
    change(() => {
      const i = P.clips.indexOf(s)
      P.clips.splice(i, 1)
      sel = P.clips[Math.max(0, i - 1)]?.id
      T = startOf(sel)
    })
  if (b.id === 'approve') {
    ok = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    side()
  }
  if (b.id === 'render') startRender()
  if (b.id === 'stop') cancelRender()
  if (b.id === 'again') {
    const o = ok
    stale()
    ok = o
    render()
  }
  if (b.id === 'save') saveVideo()
  if (b.id === 'copy') {
    const t = $('#post')
    const done = () => {
        b.textContent = 'Copied'
        setTimeout(() => {
          if (b.isConnected) b.textContent = 'Copy post'
        }, 1500)
      },
      old = () => {
        t.select()
        if (document.execCommand('copy')) done()
      }
    navigator.clipboard?.writeText ? navigator.clipboard.writeText(t.value).then(done, old) : old()
  }
}
$('#ante').onclick = (e) => {
  const b = e.target.closest('button')
  if (!b) return
  if (b.dataset.idea) propose(IDEAS[b.dataset.idea][0])
  if (b.id === 'ok') {
    undo.push(prop.before)
    prop = null
    lastKey = ''
    stale()
    render()
  }
  if (b.id === 'no') drop()
}
const drop = () => {
  if (prop && !prop.none) {
    P = JSON.parse(prop.before)
  }
  prop = null
  lastKey = ''
  render()
}
$('#ante').onsubmit = (e) => {
  e.preventDefault()
  const v = $('#ask').value.trim()
  if (v) propose(v)
}
// Pointer work: pan and zoom the canvas, move frames, sequence, reorder and trim.
let gest = null
const pts = new Map(),
  zoom = (f, x, y) => {
    const z = Math.max(0.12, Math.min(4, cam.z * f))
    cam.x = x - ((x - cam.x) * z) / cam.z
    cam.y = y - ((y - cam.y) * z) / cam.z
    cam.z = z
    if (punch) {
      punch = null
      B.classList.remove('in')
      tools()
    }
    camera()
  }
const over = (x, y) => {
    const b = $('#cut').getBoundingClientRect()
    return y > b.top - 14 && y < b.bottom + 30 && x > b.left && x < b.right
  },
  slot = (box, x) => {
    const k = $$('[data-c]', box).filter((e) => !e.classList.contains('mv'))
    const i = k.findIndex((e) => {
      const r = e.getBoundingClientRect()
      return x < r.left + r.width / 2
    })
    return i < 0 ? k.length : i
  }
const ghost = (make, x, y) => {
    let g = $('#ghost')
    if (!g) {
      g = make()
      g.id = 'ghost'
      document.body.append(g)
    }
    g.style.transform = `translate(${x - 75}px,${y - 42}px)`
  },
  noGhost = () => {
    $('#ghost')?.remove()
    $('.mark')?.remove()
    $('#cut').classList.remove('over')
  }
const marker = (box, i) => {
  let m = $('.mark')
  if (!m) {
    m = document.createElement('b')
    m.className = 'mark'
  }
  const k = $$('[data-c]', box).filter((e) => !e.classList.contains('mv'))
  k[i] ? box.insertBefore(m, k[i]) : box.append(m)
}
B.addEventListener('pointerdown', (e) => {
  if (e.button || e.target.closest('.tools')) return
  pts.set(e.pointerId, [e.clientX, e.clientY])
  if (pts.size === 2) {
    noGhost()
    if (gest?.f) board()
    const [a, b] = [...pts.values()]
    gest = { pinch: Math.hypot(a[0] - b[0], a[1] - b[1]) }
    return
  }
  if (e.target.closest('.plus')) {
    gest = null
    return
  }
  const el = e.target.closest('.fr')
  gest = {
    el: punch ? null : el,
    hit: el,
    f: el && !punch ? frameOf(el.dataset.f) : null,
    x: e.clientX,
    y: e.clientY,
    cx: cam.x,
    cy: cam.y,
    before: JSON.stringify(P),
  }
  if (gest.f) {
    gest.fx = gest.f.x
    gest.fy = gest.f.y
  }
  $('#world').classList.remove('fly')
})
addEventListener('pointermove', (e) => {
  if (pts.has(e.pointerId)) pts.set(e.pointerId, [e.clientX, e.clientY])
  if (!gest) return
  if (gest.pinch) {
    if (pts.size < 2) return
    const [a, b] = [...pts.values()],
      d = Math.hypot(a[0] - b[0], a[1] - b[1]),
      q = B.getBoundingClientRect()
    zoom(d / gest.pinch, (a[0] + b[0]) / 2 - q.left, (a[1] + b[1]) / 2 - q.top)
    gest.pinch = d
    return
  }
  const dx = e.clientX - gest.x,
    dy = e.clientY - gest.y
  if (!gest.moved && Math.hypot(dx, dy) < 5) return
  gest.moved = true
  if (gest.trim) {
    const s = gest.trim,
      n = Math.max(2, Math.round((gest.d + dx / gest.pps) / TL.beat))
    if (n !== gest.n) {
      gest.n = n
      s.sc.dur = n * TL.beat
      ensure()
      $(`#clips [data-c="${s.id}"]`).style.width = lenOf(s.id) * pps + 'px'
      T = endish(s.id)
      ruler()
      const v = $('#durv')
      if (v && sel === s.id) {
        v.textContent = f1(lenOf(s.id)) + 's'
        $('#dur').value = n
      }
    }
    return
  }
  if (gest.clip) {
    ghost(() => clipThumb(idx(gest.clip.id), 150), e.clientX, e.clientY)
    gest.el.classList.add('mv')
    gest.i = slot(gest.box, e.clientX)
    marker(gest.box, gest.i)
    return
  }
  if (gest.f) {
    const on = over(e.clientX, e.clientY),
      f = gest.f
    $('#cut').classList.toggle('over', on)
    if (on) {
      ghost(() => frameThumb(f, 150), e.clientX, e.clientY)
      gest.i = slot($('#strip'), e.clientX)
      marker($('#strip'), gest.i)
      f.x = gest.fx
      f.y = gest.fy
    } else {
      noGhost()
      gest.i = null
      f.x = gest.fx + dx / cam.z
      f.y = gest.fy + dy / cam.z
    }
    gest.el.style.left = f.x + 'px'
    gest.el.style.top = f.y + 'px'
    gest.el.style.zIndex = 5
    wires()
    return
  }
  if (gest.cx != null) {
    cam.x = gest.cx + dx
    cam.y = gest.cy + dy
    camera()
  }
})
const release = (e) => {
  pts.delete(e.pointerId)
  if (!gest) return
  const g = gest
  if (g.pinch) {
    if (!pts.size) gest = null
    return
  }
  gest = null
  noGhost()
  const cancel = e.type === 'pointercancel'
  if (g.trim) {
    if (g.moved) {
      undo.push(g.before)
      lastKey = ''
      stale()
      render()
    } else select(g.trim.id)
    return
  }
  if (g.clip) {
    g.el.classList.remove('mv')
    if (!g.moved) {
      if (g.box.id === 'clips') select(g.clip.id)
      return
    }
    if (!cancel)
      change(() => {
        P.clips = P.clips.filter((c) => c !== g.clip)
        P.clips.splice(g.i, 0, g.clip)
        sel = g.clip.id
        ensure()
        T = startOf(sel)
      })
    return
  }
  if (g.f && g.moved) {
    if (g.i != null && !cancel) addClip(g.f, g.i)
    else {
      undo.push(g.before)
      lastKey = ''
      $('#undo').disabled = false
      g.el.style.zIndex = ''
    }
    return
  }
  if (g.cx != null && !g.moved && !cancel) {
    if (g.hit) punchIn(g.hit.dataset.f)
    else if (punch) fitBoard()
  }
}
addEventListener('pointerup', release)
addEventListener('pointercancel', release)
const grab = (box) =>
  box.addEventListener('pointerdown', (e) => {
    const el = e.target.closest('[data-c]')
    if (!el || e.button || e.target.closest('.rm') || (prop && !prop.none)) return
    const s = P.clips.find((c) => c.id === el.dataset.c)
    gest = { x: e.clientX, y: e.clientY, el, box, before: JSON.stringify(P) }
    if (e.target.closest('.trim')) {
      gest.trim = s
      gest.d = lenOf(s.id)
      gest.pps = pps
      playing = false
      if (sel !== s.id) {
        sel = s.id
        side()
      }
    } else gest.clip = s
  })
grab($('#strip'))
grab($('#clips'))
$('#strip').onclick = (e) => {
  if (e.target.closest('.rm'))
    change(() => {
      P.clips = P.clips.filter((c) => c.id !== e.target.closest('[data-c]').dataset.c)
    })
}
$('#clips').onkeydown = (e) => {
  const el = e.target.closest('[data-c]')
  if (!el) return
  if (e.key === 'Enter') select(el.dataset.c)
  const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key]
  if (d && e.altKey) {
    e.preventDefault()
    const i = P.clips.findIndex((c) => c.id === el.dataset.c),
      j = i + d
    if (P.clips[j]) {
      const id = el.dataset.c
      change(() => {
        ;[P.clips[i], P.clips[j]] = [P.clips[j], P.clips[i]]
        sel = id
        ensure()
        T = startOf(id)
      })
      $(`#clips [data-c="${id}"]`).focus()
    }
  }
}
B.addEventListener('click', (e) => {
  if (e.target.closest('.plus')) return addClip(frameOf(e.target.closest('.fr').dataset.f))
  const b = e.target.closest('[data-b]')
  if (!b) return
  const k = b.dataset.b,
    m = [B.clientWidth / 2, B.clientHeight / 2]
  if (k === 'back' || k === 'fit') fitBoard()
  if (k === 'prev') step(-1)
  if (k === 'next') step(1)
  if (k === 'in') zoom(1.3, ...m)
  if (k === 'out') zoom(1 / 1.3, ...m)
  if (k === 'add') {
    const id = punch
    addClip(frameOf(id))
    B.classList.add('in')
    $(`.fr[data-f="${id}"]`).classList.add('hot')
    b.textContent = 'Added'
    setTimeout(tools, 900)
  }
})
B.addEventListener('pointerover', (e) => {
  const f = e.target.closest('.fr')
  if (f && e.pointerType === 'mouse' && hot !== f.dataset.f && !gest) {
    hot = f.dataset.f
    if (!punch) punch0 = performance.now()
  }
})
B.addEventListener('pointerout', (e) => {
  if (hot && !e.relatedTarget?.closest?.(`.fr[data-f="${hot}"]`)) {
    hot = null
  }
})
B.addEventListener('scroll', () => {
  if (!B.scrollLeft && !B.scrollTop) return
  cam.x -= B.scrollLeft
  cam.y -= B.scrollTop
  B.scrollLeft = B.scrollTop = 0
  $('#world').classList.remove('fly')
  camera()
})
B.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault()
    $('#world').classList.remove('fly')
    const b = B.getBoundingClientRect()
    if (e.ctrlKey || e.metaKey) zoom(Math.exp(-e.deltaY * 0.01), e.clientX - b.left, e.clientY - b.top)
    else if (!punch) {
      cam.x -= e.deltaX
      cam.y -= e.deltaY
      camera()
    }
  },
  { passive: false },
)
const scrub = (e) => {
  const b = $('#rule').getBoundingClientRect()
  T = Math.max(0, Math.min(total() - 0.01, (e.clientX - b.left) / pps))
  const s = at(T)[0]
  if (s && s.id !== sel) {
    sel = s.id
    lastKey = ''
    side()
    $$('#clips .cp').forEach((c) => c.classList.toggle('on', c.dataset.c === sel))
  }
}
$('#rule').onpointerdown = (e) => {
  playing = false
  $('#rule').setPointerCapture(e.pointerId)
  scrub(e)
}
$('#rule').onpointermove = (e) => e.buttons && scrub(e)
$('#rule').onkeydown = (e) => {
  const d = { ArrowRight: 0.25, ArrowLeft: -0.25 }[e.key]
  if (d) {
    e.preventDefault()
    playing = false
    T = Math.max(0, Math.min(total() - 0.01, T + d))
  }
}
addEventListener('keydown', (e) => {
  if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return
  if ((e.metaKey || e.ctrlKey) && e.key === 'z') {
    e.preventDefault()
    doUndo()
  }
  if (e.key === ' ' && $('#play').hidden === false && !/BUTTON|VIDEO/.test(e.target.tagName)) {
    e.preventDefault()
    if (!rec) playing = !playing
    sound(1)
  }
  if (view === 'canvas') {
    if (punch) {
      if (e.key === 'Escape') fitBoard()
      if (e.key === 'ArrowRight') step(1)
      if (e.key === 'ArrowLeft') step(-1)
    } else if (e.key === 'Enter' && e.target.matches('.fr')) punchIn(e.target.dataset.f)
  }
})
let seen = ''
new ResizeObserver(() => {
  const k = $('#win').clientWidth + 'x' + B.clientHeight
  if (k === seen) return
  seen = k
  if (view === 'canvas') punch ? punchIn(punch) : fitBoard()
  if (view === 'edit') timeline()
}).observe($('#win'))
// ---- Tour
const guide = () => {
  cancelRender()
  if (job) {
    clearTimeout(job.t)
    job = null
  }
  if (prop) drop()
  undo.push(JSON.stringify(P))
  P = fresh()
  rel = 0
  style = { len: 'Full', look: 'Ink' }
  picks = RELS.map((r) => r.n.map((n) => !!n.on))
  stale()
  post = ''
  playing = true
  punch = null
  B.classList.remove('in')
  go('canvas')
  const mid = (s) => {
    const b = $(s).getBoundingClientRect()
    return [b.left + b.width / 2, b.top + b.height / 2]
  }
  tour([
    {
      at: '.fr[data-f=Goal1] .th',
      say: 'These are real Ante clips. Punch in to watch a scene.',
      run: () => punchIn('Goal1'),
      hold: 5200,
    },
    { at: '[data-b=next]', say: 'Step along to the end card.', run: () => punchIn('Goal3'), hold: 4700 },
    { at: '[data-b=back]', say: 'Step back out to the whole canvas.', hold: 1500 },
    {
      at: '.fr[data-f=Headless3] .th',
      say: 'Drag a frame into your cut.',
      run: async (el, move, live) => {
        const f = frameOf('Headless3'),
          a = mid('.fr[data-f=Headless3] .th'),
          s = $$('#strip [data-c]')[3],
          b = s ? [s.getBoundingClientRect().left, s.getBoundingClientRect().top + 32] : mid('#strip')
        b[0] = Math.min(b[0], innerWidth - 60)
        move(...b)
        for (let i = 1; i <= 14; i++) {
          await new Promise((r) => setTimeout(r, 54))
          if (!live()) return noGhost()
          ghost(() => frameThumb(f, 150), a[0] + ((b[0] - a[0]) * i) / 14, a[1] + ((b[1] - a[1]) * i) / 14)
        }
        marker($('#strip'), 3)
        await new Promise((r) => setTimeout(r, 400))
        noGhost()
        if (live()) addClip(f, 3)
      },
      hold: 1700,
    },
    { at: '[data-view=log]', say: 'Or start from a real release.', hold: 1900 },
    { at: '#draft', say: 'Ante picks the notes, writes the frames and cuts them to the beat.', hold: 5600 },
    { at: '#toedit', say: 'Your cut is ready to edit.', hold: 3200 },
    {
      at: '#clips .cp:nth-child(2) .trim',
      say: 'Pull an edge to trim. Cuts snap to the beat.',
      run: async (el, move, live) => {
        const s = P.clips[1],
          [x, y] = mid('#clips .cp:nth-child(2) .trim'),
          b4 = JSON.stringify(P)
        if (!s) return
        playing = false
        let n = Math.round(lenOf(s.id) / TL.beat)
        move(x - pps * TL.beat * 2, y)
        for (let i = 1; i <= 2; i++) {
          await new Promise((r) => setTimeout(r, 280))
          if (!live()) break
          s.sc.dur = Math.max(2, --n) * TL.beat
          ensure()
          el.parentNode.style.width = lenOf(s.id) * pps + 'px'
          ruler()
        }
        undo.push(b4)
        sel = s.id
        playing = !still
        stale()
        render()
      },
      hold: 1800,
    },
    { at: '[data-idea="1"]', say: 'Ask for a change. You see it before you accept.', hold: 3000 },
    { at: '#ok', say: 'Keep it.', hold: 1100 },
    { at: '[data-view=export]', say: 'Pick a shape, approve, and render a real video.', hold: 1800 },
    { at: '[data-shape=tall]', say: 'Every frame lays itself out again.', hold: 3200 },
  ])
}
onTourStop(noGhost)
$('#tourb').onclick = guide
const V = (name, v, ic) => ({ name, icon: ic, run: () => !job && go(v), on: () => view === v }),
  K = (n, h, ic) => ({
    name: n + ' look',
    h,
    icon: ic,
    run: () => {
      if (rec || job || (prop && !prop.none)) return
      change(() => P.clips.forEach((c) => setLook(c.sc, n)))
      if (view === 'log') {
        style.look = n
        side()
      }
    },
    on: () => P.clips.length > 0 && P.clips.every((c) => (c.sc.look === 'paper') === (n === 'Paper')),
  })
sync = dock([
  V('Changelog', 'log', 'M6 4h12v16H6zM9 9h6M9 13h6'),
  V('Canvas', 'canvas', 'M3 4h7v6H3zM14 14h7v6h-7zM10 7h4a3 3 0 0 1 3 3v4'),
  V('Edit', 'edit', 'M4 7h16v10H4zM9 7v10M15 7v10'),
  V('Export', 'export', 'M12 15V4M8 8l4-4 4 4M5 14v6h14v-6'),
  null,
  K('Ink', null, 'M6 5h12v14H6z'),
  K('Paper', 42, 'M7 3h7l4 4v14H7zM14 3v4h4'),
  null,
  { name: 'Watch the tour', tour: 1, icon: 'M8 5l11 7-11 7z', run: guide },
])
fontsReady.then(() => {
  render()
  requestAnimationFrame(() => fitBoard())
  requestAnimationFrame(tick)
})
