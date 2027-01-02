// The engine behind Ante's feature clips. It lays a clip out on the beat and draws any moment of it with seek(t),
// so the same call serves playback, thumbnails and export. Scene types and their fields:
//   hook       words, hot                     one short line per beat
//   kinetic    words, hot                     full-screen words
//   terminal   eyebrow, title, sub, side, header, lines
//   columns    eyebrow, title, items [cmd, k, lbl], sub, plain
//   statement  eyebrow, lines, sub, align
//   list       eyebrow, title, items [tag, text]
//   split      eyebrow, left [label, lines], right [label, lines]
//   title      kicker, title, sub, date
//   end        cta, url                       cells gather into the logo, always last
// Any scene may set look (ink, paper), transition (cut, dissolve, wipe), camera (push, drift, none), min and dur.
// A clip may set format (feature, release, story) and music (pattern, key). Terminal line types are cmd, input,
// out, tool, diff, ok, menu, approval, code and gap.
export const makeEngine = (ROOT, PORTRAIT, LOGO_SRC) => {
  const W = PORTRAIT ? 1080 : 1920,
    H = PORTRAIT ? 1920 : 1080
  const MOTION = {
    bpm: 120,
    cps: { cmd: 30, input: 36 },
    lineIn: { dur: 0.7, exit: 0.3, travel: 140, stagger: 0.08 },
    panel: { dur: 0.8, exit: 0.3, dy: 70, exitDy: 30 },
    termLine: { fade: 0.35, dy: 12 },
    terminal: {
      lead: 0.55,
      afterType: 0.35,
      spin: 0.7,
      afterTool: 0.42,
      menuOpen: 0.45,
      menuStep: 0.32,
      menuHold: 0.3,
      afterMenu: 0.4,
      codeLine: 0.1,
      ok: 0.45,
      gap: 0.15,
      diff: 0.5,
      line: 0.28,
      tail: 1.1,
      copyAt: 0.15,
      panelAt: 0.02,
    },
    hook: { first: 0.5, every: 1, tail: 0.7, wordDur: 0.55, stackDur: 0.6, dimDur: 0.4 },
    slot: { first: 1, every: 0.5, subGap: 0.7, tail: 1.6, step: 0.5, eyebrowAt: 0.05, labelAt: 0.12 },
    columns: { first: 0.6, every: 0.5, subGap: 0.7, tail: 1.4, dy: 40, copyAt: 0.05 },
    statement: { base: 2.2, perLine: 0.25, sub: 0.6, at: 0.1, stagger: 0.22 },
    end: {
      cardAt: 1.75,
      tail: 2.75,
      text: [0.2, 0.4, 0.65, 0.9],
      born: 0.45,
      grow: 0.25,
      gatherAt: 0.35,
      spread: 0.7,
      gather: 0.6,
      wander: 26,
    },
    hud: { in: [0.2, 0.8], out: 0.4 },
    title: { base: 2.6, sub: 0.5 },
    list: { first: 0.8, every: 0.45, tail: 1.5 },
    chat: { first: 0.6, typing: 0.55, gap: 0.35, perChar: 0.012, tail: 1.3 },
    split: { base: 3.4 },
    kinetic: { first: 0.25, every: 0.5, tail: 0.6 },
    camera: { push: 0.045, drift: 36 },
    swarm: { orbit: 6, field: 8, wall: 8, verify: 7, winddown: 6 },
    snap: true,
  }
  // Formats change the feel without touching copy: tempo, reveal speed, holds, default camera, music.
  const FORMATS = {
    feature: {},
    release: {
      bpm: 128,
      lineIn: { dur: 0.55 },
      panel: { dur: 0.6 },
      terminal: { tail: 0.8, lead: 0.45 },
      hook: { every: 0.75, tail: 0.5 },
      kinetic: { every: 0.469 },
      list: { every: 0.38 },
      camera: { default: 'push' },
    },
    story: {
      bpm: 96,
      lineIn: { dur: 0.95, stagger: 0.12 },
      panel: { dur: 1.1 },
      terminal: { tail: 1.5 },
      hook: { every: 1.25, tail: 1 },
      kinetic: { every: 0.625 },
      statement: { base: 2.8 },
      camera: { default: 'drift' },
    },
  }
  const MUSIC = {
    feature: { pattern: 'four', key: 0 },
    release: { pattern: 'drive', key: 2 },
    story: { pattern: 'half', key: -3 },
  }
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
  const merge = (a, b) => {
    if (!isObj(b)) return a
    const o = { ...a }
    for (const k in b) o[k] = isObj(a[k]) && isObj(b[k]) ? merge(a[k], b[k]) : b[k]
    return o
  }
  let M = MOTION
  const beat = () => 60 / M.bpm

  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x))
  const prog = (t, a, b) => clamp((t - a) / (b - a))
  const lerp = (a, b, k) => a + (b - a) * k
  const E = {
    out: (x) => 1 - Math.pow(1 - x, 3),
    in: (x) => x * x * x,
    quint: (x) => 1 - Math.pow(1 - x, 5),
    inOut: (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2),
  }
  const $ = (s, r = ROOT) => r.querySelector(s)
  const $$ = (s, r = ROOT) => [...r.querySelectorAll(s)]
  const snapTo = (x, m) => (m.snap === false ? x : Math.ceil(x / beat() - 1e-6) * beat())
  function rng(seed) {
    return () => {
      seed |= 0
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
  // inline markup for copy: *word* -> orange accent
  const md = (s) => esc(s).replace(/\*(.+?)\*/g, '<em>$1</em>')
  const CHECK =
    '<svg class="chk" viewBox="0 0 16 16"><path d="M2.5 8.5l3.5 3.5 7.5-8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="square"/></svg>'
  const caret = (t) => `<span class="caret" style="opacity:${Math.floor(t * 2.4) % 2 === 0 ? 1 : 0}"></span>`
  const src = (p) => (p ? ` data-src="${p}"` : '')
  const ln = (html, cls = '', p = '') => `<span class="ln ${cls}"${src(p)}><span>${html}</span></span>`

  function lineIn(el, t, at, out = 1e9, dur = M.lineIn.dur) {
    const inner = el.firstElementChild,
      L = M.lineIn
    const k = E.quint(prog(t, at, at + dur)),
      x = E.in(prog(t, out - L.exit, out))
    inner.style.transform = `translateY(${(1 - k) * L.travel - x * L.travel}%)`
    el.style.visibility = t < at ? 'hidden' : 'visible'
  }
  const linesIn = (root, t, at, out, st = M.lineIn.stagger) =>
    $$('.ln', root).forEach((el, i) => lineIn(el, t, at + i * st, out))
  function panel(el, t, at, out, dy = M.panel.dy) {
    const p = M.panel,
      k = E.quint(prog(t, at, at + p.dur)),
      x = E.in(prog(t, out - p.exit, out))
    el.style.opacity = k * (1 - x)
    el.style.transform = `translateY(${(1 - k) * dy - x * p.exitDy}px)`
  }

  // ---------- layout: turn the episode into timed scenes + an audio cue sheet ----------
  let cues
  function layoutTerminal(sc, t0, m) {
    const T = m.terminal
    let c = t0 + T.lead
    for (const L of sc.lines) {
      L.at = c + (L.delay || 0)
      c = L.at
      const typedLen = L.type === 'cmd' || L.type === 'input' ? L.text.length : 0
      if (typedLen) {
        L.cps = L.type === 'cmd' ? m.cps.cmd : m.cps.input
        L.end = L.at + typedLen / L.cps
        cues.typing.push({ start: L.at, cps: L.cps, text: L.text })
        c = L.end + T.afterType
      } else if (L.type === 'tool') {
        L.end = L.at + (L.spin ? T.spin : 0)
        cues.blips.push(L.at)
        if (L.spin) cues.confirms.push(L.end)
        c = L.end + T.afterTool
      } else if (L.type === 'menu' || L.type === 'approval') {
        L.steps = L.pick || 0
        L.end = L.at + T.menuOpen + L.steps * T.menuStep + T.menuHold
        for (let i = 0; i < L.steps; i++) cues.blips.push(L.at + T.menuOpen + (i + 1) * T.menuStep)
        cues.confirms.push(L.end)
        c = L.end + T.afterMenu
      } else if (L.type === 'code') {
        L.end = L.at + L.lines.length * T.codeLine
        c = L.end + 0.3
      } else if (L.type === 'ok') {
        cues.confirms.push(L.at)
        c = L.at + T.ok
      } else if (L.type === 'gap') {
        c = L.at + T.gap
      } else {
        c = L.at + (L.type === 'diff' ? T.diff : T.line)
      }
    }
    return c
  }
  function layout(ep) {
    cues = { hits: [], blips: [], confirms: [], typing: [], impacts: [] }
    let t = 0
    ep.scenes.forEach((sc) => {
      const m = (sc.m = merge(M, sc.motion))
      sc.start = t
      let content = t + 1.5
      if (sc.type === 'hook') {
        const h = m.hook
        sc.wordAt = sc.words.map((w, j) => t + h.first + j * h.every)
        cues.hits.push(...sc.wordAt)
        content = t + h.first + sc.words.length * h.every + h.tail
      }
      if (sc.type === 'terminal') content = layoutTerminal(sc, t, m) + m.terminal.tail
      if (sc.type === 'slot') {
        const s = m.slot
        sc.at = sc.words.map((_, j) => t + s.first + j * s.every)
        sc.subAt = sc.at.at(-1) + s.subGap
        content = sc.subAt + s.tail
      }
      if (sc.type === 'columns') {
        const s = m.columns
        sc.at = sc.items.map((_, j) => t + s.first + j * s.every)
        sc.subAt = sc.at.at(-1) + s.subGap
        content = sc.subAt + s.tail
        cues.blips.push(...sc.at)
      }
      if (sc.type === 'statement') {
        const s = m.statement
        content = t + s.base + (sc.lines.length - 1) * s.perLine + (sc.sub ? s.sub : 0)
      }
      if (sc.type === 'end') {
        sc.cellsAt = t
        sc.cardAt = t + m.end.cardAt
        content = sc.cardAt + m.end.tail
      }
      if (['partner', 'image'].includes(sc.type) || (sc.type === 'end' && sc.treatment === 'shared'))
        content = t + 4
      if (sc.type === 'title') {
        cues.hits.push(t + 0.3)
        content = t + m.title.base + (sc.sub ? m.title.sub : 0)
      }
      if (sc.type === 'list') {
        const L = m.list
        sc.at = (sc.items || []).map((_, j) => t + L.first + j * L.every)
        cues.blips.push(...sc.at)
        content = (sc.at.at(-1) ?? t) + L.tail
      }
      if (sc.type === 'chat') {
        const C = m.chat
        let c = t + C.first
        sc.at = (sc.messages || []).map((msg) => {
          const ante = msg.who !== 'you'
          const typing = ante ? c : null
          if (ante) c += C.typing
          const at = c
          c += C.gap + String(msg.text || '').length * C.perChar + 0.35
          cues.blips.push(at)
          return { typing, at }
        })
        content = c + C.tail
      }
      if (sc.type === 'split')
        content = t + m.split.base + Math.max(sc.left?.lines?.length || 0, sc.right?.lines?.length || 0) * 0.2
      if (sc.type === 'kinetic') {
        const K = m.kinetic
        sc.at = (sc.words || []).map((_, j) => t + K.first + j * K.every)
        cues.hits.push(...sc.at)
        content = (sc.at.at(-1) ?? t) + K.every + K.tail
      }
      sc.end = snapTo(sc.dur ? t + sc.dur : Math.max(content, t + (sc.min || 0)), m)
      t = sc.end
    })
    ep.duration = t
    const end = ep.scenes.at(-1)
    const drop =
      ['hook', 'kinetic', 'title'].includes(ep.scenes[0].type) && ep.scenes[1] ? ep.scenes[1].start : 0
    const fmtMusic = MUSIC[ep.format] || MUSIC.feature
    Object.assign(cues, {
      duration: t,
      bpm: M.bpm,
      drop,
      breakStart: end?.type === 'end' ? end.start : t,
      endAt: end?.type === 'end' ? end.cardAt : t,
      clapsFrom: drop + 4,
      music: { ...fmtMusic, ...(ep.music || {}) },
    })
    cues.impacts.push([drop, 1])
    if (end?.type === 'end') cues.impacts.push([end.cardAt, 1])
    if (!drop) cues.impacts.shift()
  }

  // ---------- build DOM ----------
  function build(ep) {
    const root = $('#scenes')
    root.innerHTML = ''
    ep.scenes.forEach((sc, i) => {
      const S = `scenes.${i}`
      const el = document.createElement('section')
      el.className = 'scene'
      el.id = 'sc' + i
      sc.el = el
      el.dataset.scene = i
      const eyebrow = sc.eyebrow
        ? ln(`<b>${esc((sc.hnum ?? ep.num) || '')}</b>${esc(sc.eyebrow)}`, 'eyebrow', `${S}.eyebrow`)
        : ''
      const sub = (style = '') =>
        sc.sub ? `<div class="sub"${style}>${ln(md(sc.sub), '', `${S}.sub`)}</div>` : ''
      if (sc.type === 'hook') {
        el.innerHTML = `<div class="stack">${sc.words.map((w, j) => `<div class="w ln ${j === sc.hot ? 'hot' : ''}" style="font-size:var(--h1)"${src(`${S}.words.${j}`)}><span>${md(w)}</span></div>`).join('')}</div>`
        el.querySelector('.stack').style.cssText =
          'position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center;align-items:center'
        $$('.w', el).forEach(
          (w) =>
            (w.style.cssText += ';font-weight:700;letter-spacing:-0.05em;line-height:.96;white-space:nowrap'),
        )
      }
      if (sc.type === 'terminal') {
        const copy = `<div class="copy">${eyebrow}<div class="h2">${sc.title.map((l, j) => ln(md(l), '', `${S}.title.${j}`)).join('')}</div>${sub()}</div>`
        const term = `<div class="term"><div class="hd"><span class="l"><img src="${LOGO_SRC}" alt="">${esc(sc.header?.[0] || 'ante')}</span><span>${esc(sc.header?.[1] || '~/project')}</span></div><div class="body"></div></div>`
        el.innerHTML = `<div class="split ${sc.side === 'right' ? '' : 'rev'}">${copy}${term}</div>`
      }
      if (sc.type === 'slot') {
        el.innerHTML = `<div class="center" id="s4x">${eyebrow}<div class="lbl">${ln(esc(sc.label), '', `${S}.label`)}${ln(esc(sc.lastLabel || sc.label), '', `${S}.lastLabel`)}</div><div id="slot"><div class="col">${['', ...sc.words].map((w, j) => `<div${src(j ? `${S}.words.${j - 1}` : '')}>${esc(w)}</div>`).join('')}</div></div>${sub()}</div>`
        el.querySelector('.center').style.cssText =
          'position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:0 var(--pad)'
        el.id = 's4'
      }
      if (sc.type === 'columns') {
        el.innerHTML = `<div class="wrap"><div class="copy">${eyebrow}<div class="h2">${ln(md(sc.title), '', `${S}.title`)}</div></div><div class="cols">${sc.items.map((it, j) => `<div class="col4"${src(`${S}.items.${j}`)}><div class="rule"></div><div class="cmd">${esc(it.cmd)}</div><div class="k">${esc(it.k)}</div><div class="lbl">${esc(it.lbl)}</div></div>`).join('')}</div>${sub()}</div>`
        el.id = 's5'
        if (sc.items.length === 3)
          el.querySelector('.cols').style.gridTemplateColumns = PORTRAIT ? '1fr' : 'repeat(3, 1fr)'
        if (sc.plain) el.classList.add('plain')
      }
      if (sc.type === 'statement') {
        el.innerHTML = `<div class="copy solo ${sc.align === 'left' ? '' : 'center'}">${eyebrow}<div class="big">${sc.lines.map((l, j) => ln(md(l), '', `${S}.lines.${j}`)).join('')}</div>${sub(' style="max-width:1100px"')}</div>`
      }
      if (sc.type === 'end') {
        el.innerHTML = `<canvas class="cells"></canvas><div id="end"><img id="endlogo" src="${LOGO_SRC}" alt="">
        <div class="t name ln"><span>Ante</span></div>
        <div class="t made ln"${src('made')}><span>${esc(ep.made || 'by Antigma')}</span></div>
        <div class="t"${src(`${S}.cta`)}><span class="pill"><span class="ps">$</span>${esc(sc.cta || 'curl -fsSL https://ante.run/install.sh | bash')}</span></div>
        <div class="t url ln"${src(`${S}.url`)}><span>${esc(sc.url || 'antigma.ai')}</span></div></div>`
      }
      if (sc.type === 'title') {
        el.innerHTML = `<div class="copy solo center">${sc.kicker ? ln(esc(sc.kicker), 'eyebrow kick', `${S}.kicker`) : ''}<div class="mega">${ln(md(sc.title || ''), '', `${S}.title`)}</div>${sc.sub ? `<div class="sub" style="max-width:1100px">${ln(md(sc.sub), '', `${S}.sub`)}</div>` : ''}${sc.date ? ln(esc(sc.date), 'date', `${S}.date`) : ''}</div>`
      }
      if (sc.type === 'list') {
        el.innerHTML = `<div class="wrap listwrap"><div class="copy">${eyebrow}<div class="h2">${ln(md(sc.title || ''), '', `${S}.title`)}</div></div><div class="rows">${(sc.items || []).map((it, j) => `<div class="row"${src(`${S}.items.${j}`)}><span class="rtag t-${esc(String(it.tag || '').toLowerCase())}">${esc(it.tag || '')}</span><span class="txt">${md(it.text || '')}</span></div>`).join('')}</div></div>`
      }
      if (sc.type === 'chat') {
        el.innerHTML = `<div class="split chatsplit rev"><div class="copy">${eyebrow}<div class="h2">${(Array.isArray(sc.title) ? sc.title : [sc.title || '']).map((l, j) => ln(md(l), '', `${S}.title${Array.isArray(sc.title) ? `.${j}` : ''}`)).join('')}</div>${sub()}</div><div class="thread">${(sc.messages || []).map((msg, j) => `<div class="bub ${msg.who === 'you' ? 'you' : 'ante'}"${src(`${S}.messages.${j}`)}><b>${esc(msg.who === 'you' ? 'You' : msg.who === 'ante' ? 'Ante' : msg.who)}</b><p>${md(msg.text || '')}</p></div><div class="typing"><i></i><i></i><i></i></div>`).join('')}</div></div>`
      }
      if (sc.type === 'split') {
        const side = (k, d) =>
          `<div class="side ${k}"${src(`${S}.${k}`)}><div class="lbl">${esc(d?.label || '')}</div>${(d?.lines || []).map((l) => `<div class="sl">${md(l)}</div>`).join('')}</div>`
        el.innerHTML = `<div class="wrap splitwrap"><div class="copy">${eyebrow}${sc.title ? `<div class="h2">${ln(md(sc.title), '', `${S}.title`)}</div>` : ''}</div><div class="pair">${side('left', sc.left)}<div class="divider"></div>${side('right', sc.right)}</div></div>`
      }
      if (sc.type === 'kinetic') {
        el.innerHTML = `<div class="kin">${(sc.words || [])
          .map((w, j) => {
            const n = String(w).replace(/\*/g, '').length
            const fs = Math.round(
              Math.min(PORTRAIT ? 220 : 300, (PORTRAIT ? 900 : 1680) / Math.max(1, n * 0.56)),
            )
            return `<div class="kw ${j === sc.hot ? 'hot' : ''}" style="font-size:${fs}px"${src(`${S}.words.${j}`)}><span>${md(w)}</span></div>`
          })
          .join('')}</div>`
      }
      if (sc.type === 'partner' || (sc.type === 'end' && sc.treatment === 'shared')) {
        const look = sc.look || ep.look || 'ink',
          asset = look === 'paper' ? sc.logoPaper || sc.logoInk : sc.logoInk || sc.logoPaper
        el.innerHTML = `<div class="collaboration copy${sc.layout === 'split' ? ' partner-split' : ''}"><div class="brandpair"><div class="brandmark"><img class="ante-mark" src="${LOGO_SRC}" alt="Antigma"><span>Antigma</span></div><span class="join">×</span><div class="brandmark">${asset?.src ? `<img src="${esc(asset.src)}" alt="${esc(sc.partner || 'Partner')}">` : '<div class="asset-placeholder">Add partner logo</div>'}<span>${esc(sc.partner || 'Partner')}</span></div></div><div class="h2">${ln(md(sc.title || ''), '', `${S}.title`)}</div>${sub()}${sc.type === 'end' ? `<div class="sub">${ln(esc(sc.cta || ''), '', `${S}.cta`)}${ln(esc(sc.url || ''), '', `${S}.url`)}</div>` : ''}</div>`
      }
      if (sc.type === 'image') {
        el.innerHTML = `<div class="media-scene"><div class="copy"><div class="h2">${ln(md(sc.title || ''), '', `${S}.title`)}</div>${sc.caption ? `<div class="sub">${ln(md(sc.caption), '', `${S}.caption`)}</div>` : ''}</div><div class="media-picture">${sc.asset?.src ? `<img src="${esc(sc.asset.src)}" alt="${esc(sc.alt || '')}" style="object-fit:${sc.fit === 'cover' ? 'cover' : 'contain'}">` : '<div class="asset-placeholder">Add an image or screenshot</div>'}</div></div>`
      }
      const look = sc.look || ep.look || (ep.scenes.some((s) => s.look || s.transition) ? 'ink' : null)
      if (look) {
        el.dataset.look = look
        el.classList.add('scene-look')
      }
      const PARTS = {
        '.copy': 'copy',
        '.term': 'terminal',
        '.stack': 'words',
        '.cols': 'columns',
        '.rows': 'rows',
        '.thread': 'thread',
        '.pair': 'pair',
        '.kin': 'words',
        '#slot': 'slot',
        '#end': 'card',
        '.mascot-stage': 'mascot',
        '.swarm-meta': 'meta',
        '.swarm-chain': 'chain',
        '.swarm-waves': 'waves',
      }
      for (const [q, name] of Object.entries(PARTS))
        for (const x of el.querySelectorAll(q)) if (!x.dataset.part) x.dataset.part = name
      const off = sc.layout?.[PORTRAIT ? 'portrait' : 'landscape']
      if (off)
        for (const [name, v] of Object.entries(off))
          if (Array.isArray(v))
            for (const x of el.querySelectorAll(`[data-part="${name}"]`))
              x.style.translate = `${+v[0] || 0}px ${+v[1] || 0}px`
      root.appendChild(el)
    })
  }

  // ---------- terminal renderer ----------
  function renderTerm(sc, t) {
    const m = sc.m,
      T = m.terminal
    let h = ''
    const f = Math.floor(t * 8) % 3
    const spin = `<span class="spin">${[0, 1, 2].map((i) => `<i style="opacity:${i === f ? 1 : 0.25}"></i>`).join('')}</span>`
    const lastIdx = sc.lines.reduce((mx, L, i) => (L.at <= t ? i : mx), -1)
    const S = `scenes.${sc.el.dataset.scene}.lines`
    for (const [idx, L] of sc.lines.entries()) {
      if (t < L.at) break
      const k = E.quint(prog(t, L.at, L.at + m.termLine.fade))
      const wrap = (s) =>
        `<span class="line"${src(`${S}.${idx}`)} style="opacity:${k};transform:translateY(${(1 - k) * m.termLine.dy}px)">${s}</span>`
      const typing = L.type === 'cmd' || L.type === 'input'
      if (typing) {
        const n = clamp(Math.floor((t - L.at) * L.cps), 0, L.text.length)
        const mark = L.type === 'cmd' ? '<span class="ps">$</span>' : '<span class="ps">›</span>'
        h += `<span class="line"${src(`${S}.${idx}`)}>${mark} ${esc(L.text.slice(0, n))}${idx === lastIdx ? caret(t) : ''}</span>`
        continue
      }
      if (L.type === 'out') h += wrap(`<span class="${L.cls ?? 'd'}">${L.html || esc(L.text)}</span>`)
      if (L.type === 'gap') h += '<span class="line">&nbsp;</span>'
      if (L.type === 'tool')
        h += wrap(
          `<span class="tool"><span class="sq"></span><span class="verb">${esc(L.verb)}</span><span class="d">${esc(L.arg || '')}</span>${L.spin ? (t < L.end ? spin : `<span class="ok">${CHECK} ${esc(L.done || '')}</span>`) : L.meta ? `<span class="m">${esc(L.meta)}</span>` : ''}</span>`,
        )
      if (L.type === 'diff')
        h += wrap(
          `<span class="diff">${(L.del ? [].concat(L.del) : []).map((d) => `<span class="no">- ${esc(d)}</span>`).join('')}${[]
            .concat(L.add || [])
            .map((a) => `<span class="ok">+ ${esc(a)}</span>`)
            .join('')}</span>`,
        )
      if (L.type === 'ok') h += wrap(`<span class="ok">${CHECK}</span> ${md(L.text)}`)
      if (L.type === 'code') {
        const n = Math.floor((t - L.at) / T.codeLine) + 1
        h += `<span class="code">${L.lines
          .slice(0, n)
          .map((x) => `<span class="line">${x}</span>`)
          .join('')}</span>`
      }
      if (L.type === 'menu' || L.type === 'approval') {
        const step = clamp(Math.floor((t - L.at - T.menuOpen) / T.menuStep) + 1, 0, L.steps)
        const done = t >= L.end
        if (done && L.result) {
          h += wrap(`<span class="ok">${CHECK}</span> ${md(L.result)}`)
          continue
        }
        h += wrap(
          `<span class="box"><span class="ttl">${md(L.title)}</span>${L.items.map((it, i) => `<span class="opt ${i === step ? 'on' : ''}">${md(it)}</span>`).join('')}</span>`,
        )
      }
    }
    $('.body', sc.el).innerHTML = h
  }

  // ---------- cells + end ----------
  const LOGO_D = [
    'M15.4735 25.7564L16.831 27.5194C17.3384 28.1811 17.3253 29.1045 16.797 29.7479L15.4839 31.3461C14.7515 32.238 13.3809 32.2145 12.6773 31.299L11.3669 29.5884C10.8725 28.9449 10.8725 28.0504 11.3669 27.4069L12.6328 25.7564C13.3495 24.8226 14.7568 24.8226 15.4735 25.7564Z',
    'M12.6572 0.753317L0.332215 18.0559C-0.115063 18.6837 -0.109832 19.5259 0.342677 20.1484L4.69252 26.1278C5.39352 27.093 6.8269 27.114 7.55667 26.1723L12.7017 19.5364C13.4184 18.6104 14.8151 18.6104 15.5318 19.5364L20.6768 26.1723C21.4092 27.1166 22.84 27.093 23.541 26.1278L27.8908 20.1484C28.3433 19.5259 28.3486 18.6837 27.9013 18.0559L15.5737 0.753317C14.8596 -0.248481 13.3687 -0.248481 12.6546 0.753317H12.6572Z',
  ].map((d) => new Path2D(d))
  const LOGO = PORTRAIT ? { cy: 700, h: 400 } : { cy: 330, h: 320 }
  LOGO.w = (LOGO.h * 28.2308) / 32
  LOGO.x = W / 2 - LOGO.w / 2
  LOGO.y = LOGO.cy - LOGO.h / 2
  const CELL = PORTRAIT ? 13 : 11
  const cells = (() => {
    const c = document.createElement('canvas').getContext('2d'),
      out = [],
      s = LOGO.h / 32,
      r = rng(7)
    for (let y = LOGO.y + CELL / 2; y < LOGO.y + LOGO.h; y += CELL)
      for (let x = LOGO.x + CELL / 2; x < LOGO.x + LOGO.w; x += CELL)
        if (LOGO_D.some((p) => c.isPointInPath(p, (x - LOGO.x) / s, (y - LOGO.y) / s))) {
          const ang = r() * Math.PI * 2,
            rad = lerp(0.25, 0.75, r()) * Math.max(W, H)
          out.push({
            tx: x,
            ty: y,
            sx: W / 2 + Math.cos(ang) * rad,
            sy: H / 2 + Math.sin(ang) * rad * 0.8,
            born: r(),
            delay: r(),
            ph: r() * 6.28,
            sp: lerp(0.6, 1.6, r()),
            white: r() < 0.18,
          })
        }
    return out
  })()
  function drawCells(cx, t, t0, solid, e) {
    cx.clearRect(0, 0, W, H)
    for (const c of cells) {
      const bornAt = t0 + c.born * e.born,
        b = E.out(prog(t, bornAt, bornAt + e.grow))
      if (b <= 0) continue
      const gs = t0 + e.gatherAt + c.delay * e.spread,
        g = E.inOut(prog(t, gs, gs + e.gather))
      const wander = (1 - g) * e.wander
      const x = lerp(c.sx, c.tx, g) + Math.sin(t * 3 * c.sp + c.ph) * wander
      const y = lerp(c.sy, c.ty, g) + Math.cos(t * 2.6 * c.sp + c.ph) * wander
      const sz = (CELL - 2.5) * b
      cx.globalAlpha = clamp(b) * (1 - solid)
      cx.fillStyle = c.white && g < 1 ? '#f4f1ee' : '#ea5518'
      cx.beginPath()
      cx.roundRect(x - sz / 2, y - sz / 2, sz, sz, sz * 0.28)
      cx.fill()
    }
    cx.globalAlpha = 1
  }
  function placeEnd(sc) {
    const lg = $('#endlogo', sc.el)
    Object.assign(lg.style, {
      left: LOGO.x + 'px',
      top: LOGO.y + 'px',
      height: LOGO.h + 'px',
      width: LOGO.w + 'px',
    })
    let y = LOGO.y + LOGO.h + (PORTRAIT ? 80 : 50)
    const gaps = PORTRAIT ? [0, 190, 110, 150] : [0, 162, 84, 128]
    $$('#end .t', sc.el).forEach((el, i) => {
      y += gaps[i]
      el.style.top = y + 'px'
    })
    const cv = $('canvas', sc.el)
    cv.width = W
    cv.height = H
    cv.style.cssText = 'position:absolute;inset:0'
    sc.cx = cv.getContext('2d')
  }

  // ---------- scene renderers ----------
  const R = {
    hook(sc, t) {
      const h = sc.m.hook,
        ws = $$('.w', sc.el),
        words = sc.wordAt
      let shown = 0
      words.forEach((at, i) => {
        if (i) shown += E.quint(prog(t, at, at + h.stackDur))
      })
      const lh = parseFloat(getComputedStyle(ROOT).getPropertyValue('--h1')) * 0.96
      $('.stack', sc.el).style.transform = `translateY(${((ws.length - 1) / 2 - shown) * lh}px)`
      ws.forEach((w, i) => {
        lineIn(w, t, words[i], sc.end, h.wordDur)
        const later = words[i + 1] !== undefined ? E.out(prog(t, words[i + 1], words[i + 1] + h.dimDur)) : 0
        if (i !== sc.hot) {
          const paper = sc.el.dataset.look === 'paper'
          w.firstElementChild.style.color = later
            ? paper
              ? `rgb(${lerp(33, 117, later)},${lerp(29, 105, later)},${lerp(25, 94, later)})`
              : `rgb(${lerp(244, 95, later)},${lerp(241, 88, later)},${lerp(238, 82, later)})`
            : ''
        }
      })
    },
    terminal(sc, t) {
      linesIn($('.copy', sc.el), t, sc.start + sc.m.terminal.copyAt, sc.end)
      panel($('.term', sc.el), t, sc.start + sc.m.terminal.panelAt, sc.end)
      renderTerm(sc, t)
    },
    slot(sc, t) {
      const s = sc.m.slot
      lineIn($('.eyebrow', sc.el) || document.createElement('i'), t, sc.start + s.eyebrowAt, sc.end)
      const [l1, l2] = $$('.lbl .ln', sc.el)
      const last = sc.at.at(-1)
      lineIn(l1, t, sc.start + s.labelAt, sc.lastLabel ? last : sc.end)
      if (sc.lastLabel) lineIn(l2, t, last + 0.05, sc.end)
      else l2.style.visibility = 'hidden'
      let idx = 0,
        k = 1
      sc.at.forEach((at, i) => {
        if (t >= at) {
          idx = i + 1
          k = prog(t, at, at + s.step)
        }
      })
      const rowH = PORTRAIT ? 160 : 200
      const y = idx === 0 ? 0 : lerp((idx - 1) * rowH, idx * rowH, E.quint(k))
      const x = E.in(prog(t, sc.end - 0.3, sc.end))
      $('#slot .col', sc.el).style.transform = `translateY(${-y - x * rowH}px)`
      $$('#slot .col div', sc.el).forEach((d, i) => {
        d.style.opacity = 1 - clamp((Math.abs(i * rowH - y - x * rowH) / rowH) * 1.4)
      })
      const sub = $('.sub .ln', sc.el)
      if (sub) lineIn(sub, t, sc.subAt, sc.end, 0.8)
    },
    columns(sc, t) {
      const s = sc.m.columns
      linesIn($('.copy', sc.el), t, sc.start + s.copyAt, sc.end)
      $$('.col4', sc.el).forEach((el, i) => {
        panel(el, t, sc.at[i], sc.end, s.dy)
        $('.rule', el).style.width = E.quint(prog(t, sc.at[i], sc.at[i] + 0.7)) * 100 + '%'
      })
      const sub = $('.sub .ln', sc.el)
      if (sub) lineIn(sub, t, sc.subAt, sc.end, 0.8)
    },
    statement(sc, t) {
      linesIn($('.copy', sc.el), t, sc.start + sc.m.statement.at, sc.end, sc.m.statement.stagger)
    },
    title(sc, t) {
      const [k, ...rest] = $$('.ln', sc.el),
        hasK = !!sc.kicker
      if (hasK) lineIn(k, t, sc.start + 0.1, sc.end)
      const lns = hasK ? rest : [k, ...rest]
      lns.forEach((el, i) =>
        lineIn(el, t, sc.start + (i === 0 ? 0.25 : 0.55 + i * 0.15), sc.end, i === 0 ? 0.9 : 0.7),
      )
    },
    list(sc, t) {
      linesIn($('.copy', sc.el), t, sc.start + 0.08, sc.end)
      $$('.row', sc.el).forEach((el, i) => panel(el, t, sc.at[i], sc.end, 26))
    },
    chat(sc, t) {
      linesIn($('.copy', sc.el), t, sc.start + 0.1, sc.end)
      const bubs = $$('.bub', sc.el),
        typ = $$('.typing', sc.el)
      bubs.forEach((el, i) => {
        const a = sc.at[i]
        panel(el, t, a.at, sc.end, 24)
        el.style.display = t < a.at ? 'none' : ''
        const ty = typ[i]
        const on = a.typing != null && t >= a.typing && t < a.at
        ty.style.display = on ? '' : 'none'
        if (on)
          $$('i', ty).forEach((d, j) => {
            d.style.opacity = 0.3 + 0.7 * (Math.floor(t * 6) % 3 === j)
          })
      })
    },
    split(sc, t) {
      linesIn($('.copy', sc.el), t, sc.start + 0.05, sc.end)
      const [L, R] = $$('.side', sc.el)
      ;[
        [L, 0.3],
        [R, 0.9],
      ].forEach(([el, d]) => {
        if (!el) return
        panel(el, t, sc.start + d, sc.end, 30)
        $$('.sl', el).forEach((x, j) => {
          const k = E.quint(prog(t, sc.start + d + 0.25 + j * 0.2, sc.start + d + 0.6 + j * 0.2))
          x.style.opacity = k
          x.style.transform = `translateY(${(1 - k) * 12}px)`
        })
      })
      const dv = $('.divider', sc.el)
      if (dv)
        dv.style.transform = `${PORTRAIT ? 'scaleX' : 'scaleY'}(${E.quint(prog(t, sc.start + 0.2, sc.start + 1))})`
    },
    kinetic(sc, t) {
      const K = sc.m.kinetic
      $$('.kw', sc.el).forEach((el, i) => {
        const at = sc.at[i],
          next = sc.at[i + 1] ?? sc.end
        const inner = el.firstElementChild,
          k = E.quint(prog(t, at, at + Math.min(0.35, K.every * 0.8))),
          x = E.in(prog(t, next - 0.12, next))
        el.style.visibility = t >= at && t < next + 0.01 ? 'visible' : 'hidden'
        inner.style.transform = `translateY(${(1 - k) * 110 - x * 110}%)`
      })
    },
    partner(sc, t) {
      const at = sc.start === 0 ? -0.9 : sc.start
      panel($('.brandpair', sc.el), t, at, sc.end, 20)
      linesIn($('.copy', sc.el), t, at + 0.25, sc.end)
    },
    image(sc, t) {
      const at = sc.start === 0 ? -0.9 : sc.start
      linesIn($('.copy', sc.el), t, at + 0.1, sc.end)
      panel($('.media-picture', sc.el), t, at + 0.1, sc.end, 24)
      const img = $('.media-picture img', sc.el)
      if (!img || !['idle', 'hop'].includes(sc.mascotMotion)) return
      const b = Math.max(0, t - sc.start) / (60 / sc.m.bpm)
      let y = 0,
        sx = 1,
        sy = 1,
        angle = 0
      if (sc.mascotMotion === 'idle') {
        const breathe = Math.sin((b * Math.PI) / 2)
        sy += breathe * 0.025
        sx -= breathe * 0.015
        angle = Math.sin((b * Math.PI) / 4) * 1.5
      } else {
        const phase = b % 4
        if (phase < 0.35) {
          const k = E.inOut(phase / 0.35)
          sx += 0.12 * k
          sy -= 0.12 * k
          angle = -3 * k
        } else if (phase < 1.8) {
          const k = (phase - 0.35) / 1.45
          y = -12 * 4 * k * (1 - k)
          sx -= 0.07 * Math.sin(Math.PI * k)
          sy += 0.09 * Math.sin(Math.PI * k)
          angle = -3 + 6 * k
        } else if (phase < 2.25) {
          const k = Math.sin((Math.PI * (phase - 1.8)) / 0.45)
          sx += 0.14 * k
          sy -= 0.14 * k
          angle = 3 * (1 - E.out((phase - 1.8) / 0.45))
        }
      }
      img.style.transformOrigin = '50% 85%'
      img.style.transform = `translateY(${y}%) rotate(${angle}deg) scale(${sx},${sy})`
    },
    end(sc, t) {
      if (sc.treatment === 'shared') {
        R.partner(sc, t)
        return
      }
      const e = sc.m.end
      drawCells(sc.cx, t, sc.cellsAt, E.out(prog(t, sc.cardAt, sc.cardAt + 0.4)), e)
      $('#endlogo', sc.el).style.opacity = E.out(prog(t, sc.cardAt, sc.cardAt + 0.4))
      const T = $$('#end .t', sc.el),
        a = sc.cardAt
      lineIn(T[0], t, a + e.text[0], 1e9)
      lineIn(T[1], t, a + e.text[1], 1e9)
      panel(T[2], t, a + e.text[2], 1e9, 30)
      lineIn(T[3], t, a + e.text[3], 1e9)
    },
  }

  // ---------- main ----------
  let EPI,
    lastT = 0
  function seek(t) {
    lastT = t
    $('#grid').style.transform = `translate(${(-t * 12) % 96}px, ${(-t * 20) % 96}px)`
    $('#light').style.transform = `translateX(calc(-50% + ${Math.sin(t * 0.3) * W * 0.04}px))`
    const r = rng(Math.floor(t * 24) + 1)
    $('#grain').style.transform = `translate(${r() * 100 - 50}px, ${r() * 100 - 50}px)`
    const T = Math.min(t, EPI.duration - 1e-3)
    const current = EPI.scenes.findIndex((sc) => T >= sc.start && T < sc.end)
    const incoming = EPI.scenes[current],
      effect = current > 0 ? incoming?.transition : 'cut'
    const duration = Math.min(beat(), (incoming?.end - incoming?.start) / 2)
    const blend = incoming ? prog(T, incoming.start, incoming.start + duration) : 1
    for (const [index, sc] of EPI.scenes.entries()) {
      const outgoing = index === current - 1 && ['dissolve', 'wipe'].includes(effect) && blend < 1
      const on = (T >= sc.start && T < sc.end) || outgoing
      const sample = outgoing ? sc.end - Math.min(beat(), (sc.end - sc.start) / 2) : T
      if (EPI.scenes.some((s) => s.transition || s.look) || EPI.look) {
        sc.el.style.opacity = index === current && effect === 'dissolve' ? blend : 1
        sc.el.style.clipPath =
          index === current && effect === 'wipe' ? `inset(0 ${(1 - E.inOut(blend)) * 100}% 0 0)` : ''
      }
      sc.el.style.display = on ? 'block' : 'none'
      if (on) {
        R[sc.type](sc, sample)
        const cam = sc.camera ?? (sc.type === 'end' ? 'none' : sc.m.camera.default) ?? 'none',
          k = prog(T, sc.start, sc.end)
        sc.el.style.transform =
          cam === 'push'
            ? `scale(${1 + sc.m.camera.push * E.inOut(k)})`
            : cam === 'drift'
              ? `translateX(${(0.5 - k) * sc.m.camera.drift}px)`
              : ''
      }
    }
    ROOT.dataset.look = incoming?.look || EPI.look || 'ink'
    const first =
        ['hook', 'kinetic', 'title'].includes(EPI.scenes[0].type) && EPI.scenes[1] ? EPI.scenes[1].start : 0,
      last = EPI.scenes.at(-1).type === 'end' ? EPI.scenes.at(-1).start : EPI.duration
    const hud = $('#hud')
    hud.style.opacity =
      prog(T, first + M.hud.in[0], first + M.hud.in[1]) * (1 - prog(T, last - M.hud.out, last))
    $('.ch', hud).textContent =
      '/  ' +
      ((incoming?.hser ?? EPI.series) || 'Feature') +
      ' ' +
      ((incoming?.hnum ?? EPI.num) || '') +
      '  ' +
      ((incoming?.hlabel ?? EPI.label) || '')
    if (incoming?.type === 'end') hud.style.opacity = 0
    $('.track b', hud).style.width = prog(T, first, last) * 100 + '%'
  }

  function getTimeline() {
    return {
      duration: EPI.duration,
      beat: beat(),
      scenes: EPI.scenes.map((sc, i) => ({
        i,
        type: sc.type,
        start: sc.start,
        end: sc.end,
        label: sc.eyebrow || sc.type,
        marks:
          sc.type === 'terminal'
            ? sc.lines.map((L, j) => ({ j, type: L.type, at: L.at, end: L.end ?? L.at }))
            : (sc.at || sc.wordAt || []).map((value, j) => {
                const at = typeof value === 'object' ? value.at : value
                return { j, type: 'beat', at, end: at }
              }),
      })),
    }
  }

  // (Re)load an episode object. Safe to call repeatedly; the original object is never mutated.
  function loadEpisode(obj) {
    EPI = structuredClone(obj)
    M = merge(merge(MOTION, FORMATS[EPI.format] || {}), EPI.motion)
    layout(EPI)
    build(EPI)
    EPI.scenes.filter((s) => s.type === 'end' && s.treatment !== 'shared').forEach(placeEnd)
    seek(Math.min(lastT, EPI.duration - 1e-3))
    return getTimeline()
  }

  return {
    load: loadEpisode,
    seek,
    timeline: getTimeline,
    cues: () => JSON.parse(JSON.stringify(cues)),
    duration: () => EPI.duration,
  }
}
