// The music bed and sound effects, made from the cue sheet of a clip. Returns two channels of samples.
export const makeMusic = (CUES) => {
  const TL = { duration: CUES.duration, bpm: CUES.bpm || 120 }
  // Groove and key per format: 'four' (default), 'drive' (release), 'half' (story); key in semitones.
  const MUS = { pattern: 'four', key: 0, ...(CUES.music || {}) }

  const SR = 48000,
    DUR = TL.duration + 0.5,
    N = Math.ceil(SR * DUR)
  const L = new Float32Array(N),
    R = new Float32Array(N)
  const beat = 60 / TL.bpm
  let seed = 12345
  const noise = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 2147483648 - 1
  }
  const add = (i, l, r = l) => {
    if (i >= 0 && i < N) {
      L[i] += l
      R[i] += r
    }
  }
  const note = (m) => 440 * Math.pow(2, (m - 69) / 12)

  // Sections: intro 0–4, drop 4–24 (claps from 14), breakdown 24–27.5, outro 27.5–end
  const kickOn = (t) =>
    (t >= CUES.drop && t < CUES.breakStart) || (t >= CUES.endAt && t < CUES.duration - 0.5)

  function kick(t0, amp = 1) {
    const n = SR * 0.45
    let ph = 0
    for (let i = 0; i < n; i++) {
      const t = i / SR,
        f = 45 + 110 * Math.exp(-t * 28)
      ph += (2 * Math.PI * f) / SR
      const v = Math.sin(ph) * Math.exp(-t * 7) * amp + (i < 60 ? noise() * 0.3 * amp * (1 - i / 60) : 0)
      add(Math.round(t0 * SR) + i, v * 0.9)
    }
  }
  function hat(t0, amp = 0.12, dec = 60) {
    let lp = 0
    const n = SR * 0.08
    for (let i = 0; i < n; i++) {
      const x = noise()
      lp += (x - lp) * 0.5
      const v = (x - lp) * Math.exp((-i / SR) * dec) * amp
      add(Math.round(t0 * SR) + i, v * 0.8, v)
    }
  }
  function clap(t0, amp = 0.35) {
    let bp = 0,
      lp = 0
    const n = SR * 0.25
    for (let i = 0; i < n; i++) {
      const t = i / SR,
        env = (t < 0.03 ? (Math.floor(t * 110) % 2 ? 0.6 : 1) : 1) * Math.exp(-t * 16)
      const x = noise()
      lp += (x - lp) * 0.35
      bp = x - lp
      add(Math.round(t0 * SR) + i, bp * env * amp, bp * env * amp * 0.9)
    }
  }
  function blip(t0, f = 1400, amp = 0.1) {
    const n = SR * 0.09
    for (let i = 0; i < n; i++) {
      const t = i / SR,
        v = Math.sin(2 * Math.PI * f * t * (1 + t * 3)) * Math.exp(-t * 45) * amp
      add(Math.round(t0 * SR) + i, v * 0.8, v)
    }
  }
  function tick(t0, amp = 0.05) {
    const n = SR * 0.012
    for (let i = 0; i < n; i++) {
      const v = noise() * Math.exp((-i / SR) * 400) * amp
      add(Math.round(t0 * SR) + i, v, v * 0.7)
    }
  }
  function impact(t0, amp = 1) {
    kick(t0, 1.2 * amp)
    let lp = 0
    const n = SR * 1.6
    for (let i = 0; i < n; i++) {
      const t = i / SR
      const x = noise()
      lp += (x - lp) * 0.05
      const boom = Math.sin(2 * Math.PI * 38 * t) * Math.exp(-t * 2.2) * 0.6
      const wash = lp * Math.exp(-t * 3) * 0.9
      add(Math.round(t0 * SR) + i, (boom + wash) * amp, (boom - wash * 0.3) * amp)
    }
  }
  function riser(t0, t1, amp = 0.25) {
    let lp = 0
    const n = Math.round((t1 - t0) * SR)
    let ph = 0
    for (let i = 0; i < n; i++) {
      const k = i / n,
        x = noise()
      lp += (x - lp) * (0.01 + k * k * 0.5)
      ph += (2 * Math.PI * (200 + 1400 * k * k)) / SR
      const v = (lp * 0.8 + Math.sin(ph) * 0.15) * k * k * amp
      add(Math.round(t0 * SR) + i, v * (1 - k * 0.3), v * (0.7 + k * 0.3))
    }
  }

  // Sidechain envelope follows the kick grid
  const duck = (t) => (kickOn(t) ? 1 - 0.7 * Math.exp(-(t % beat) * 9) : 1)

  // Chords (A minor): Am – F – C – G, one per bar
  const PROG = [
    [57, 60, 64],
    [53, 57, 60],
    [48, 52, 55],
    [55, 59, 62],
  ].map((c) => c.map((n) => n + MUS.key))
  const BASS = [33, 29, 36, 31].map((n) => n + MUS.key)
  function pads() {
    let lpL = 0,
      lpR = 0,
      lpB = 0
    const phs = new Float64Array(12)
    let bph = 0
    for (let i = 0; i < N; i++) {
      const t = i / SR,
        bar = Math.floor(t / (beat * 4)) % 4,
        ch = PROG[bar]
      // detuned saws
      let sl = 0,
        sr = 0
      ch.forEach((m, j) =>
        [-0.08, 0.08].forEach((d, k) => {
          const idx = j * 2 + k
          phs[idx] = (phs[idx] + note(m + 12 + d) / SR) % 1
          const s = phs[idx] * 2 - 1
          if (k) sr += s
          else sl += s
        }),
      )
      const open =
        t < CUES.drop
          ? 0.02 + 0.06 * (t / CUES.drop)
          : t >= CUES.breakStart && t < CUES.endAt
            ? 0.03 + 0.08 * ((t - CUES.breakStart) / (CUES.endAt - CUES.breakStart))
            : 0.09
      lpL += (sl - lpL) * open
      lpR += (sr - lpR) * open
      const padAmp =
        (t < 0.3 ? t / 0.3 : 1) *
        (t > TL.duration - 1 ? Math.max(0, 1 - (t - TL.duration + 1) / 1.4) : 1) *
        0.045
      const d = duck(t)
      add(i, lpL * padAmp * d, lpR * padAmp * d)
      // bass on 8ths from the drop
      if (kickOn(t)) {
        const f = note(BASS[bar])
        bph = (bph + f / SR) % 1
        const e8 = (t % (beat / 2)) / (beat / 2),
          env = Math.exp(-e8 * 3.5)
        const saw = bph * 2 - 1
        lpB += (saw - lpB) * (0.03 + env * 0.05)
        const sub = Math.sin(2 * Math.PI * bph)
        add(i, (lpB * 0.5 + sub * 0.5) * env * 0.32 * d)
      }
    }
  }

  // ---- arrangement ----
  pads()
  CUES.hits.forEach((at) => {
    kick(at, 0.8)
    blip(at, 900, 0.06)
  })
  kick(0, 0.5)
  riser(Math.max(0, CUES.drop - 2), CUES.drop, 0.3)
  for (let t = CUES.drop; t < TL.duration - 0.5; t += beat) {
    if (!kickOn(t)) continue
    const inBar = Math.round(((t - CUES.drop) % (beat * 4)) / beat)
    if (MUS.pattern === 'half') {
      // half-time: kick on 1 and the "and" of 2, a clap on 3, sparse hats
      if (inBar === 0) kick(t, 0.85)
      if (inBar === 1) kick(t + beat / 2, 0.55)
      hat(t + beat / 2, 0.07)
      if (t >= CUES.clapsFrom && inBar === 2) clap(t, 0.4)
      continue
    }
    kick(t, 0.85)
    hat(t + beat / 2, 0.11)
    if (MUS.pattern === 'drive') {
      for (const q of [1, 3]) hat(t + (q * beat) / 4, 0.055, 80)
      if (t >= CUES.drop + 2) hat(t + beat / 2, 0.05, 30)
    } else if (t >= CUES.drop + 4) {
      hat(t + beat / 4, 0.04, 90)
      hat(t + (3 * beat) / 4, 0.04, 90)
    }
    if (t >= CUES.clapsFrom && (inBar === 1 || inBar === 3)) clap(t)
  }
  // breakdown: half-time hats, then snare roll into the end card
  for (let t = CUES.breakStart; t < CUES.endAt; t += beat) hat(t + beat / 2, 0.07)
  for (let k = 0; k < 16; k++) {
    const t = CUES.endAt - 1 + k * (1 / 16)
    if (t > CUES.breakStart) clap(t, 0.08 + k * 0.015)
  }
  riser(Math.max(CUES.breakStart, CUES.endAt - 2), CUES.endAt, 0.35)
  CUES.impacts.forEach(([at, amp]) => impact(at, amp))
  CUES.blips.forEach((at) => blip(at, 1500, 0.07))
  CUES.typing.forEach((ty) => {
    for (let c = 0; c < ty.text.length; c++) tick(ty.start + c / ty.cps + noise() * 0.004)
  })
  CUES.confirms.forEach((at) => {
    blip(at, 1800, 0.08)
    blip(at + 0.07, 2400, 0.06)
  })

  // ---- master: soft clip, normalize to -1 dBFS, fade tail ----
  let peak = 0
  for (let i = 0; i < N; i++) {
    L[i] = Math.tanh(L[i] * 1.3)
    R[i] = Math.tanh(R[i] * 1.3)
    peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]))
  }
  const g = 0.89 / peak

  for (let i = 0; i < N; i++) {
    const t = i / SR,
      f = g * (t > TL.duration - 0.6 ? Math.max(0, (TL.duration - t) / 0.6) : 1)
    L[i] *= f
    R[i] *= f
  }
  return { L, R, rate: SR }
}
