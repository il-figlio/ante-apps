// Page shell shared by both demos: background field, dock and guided tour.
export const $ = (s, r = document) => r.querySelector(s)
export const $$ = (s, r = document) => [...r.querySelectorAll(s)]
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
export const still = matchMedia('(prefers-reduced-motion:reduce)').matches
export const rng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
// Size a canvas to its box at device resolution; returns a context in CSS pixels.
export function fit(c) {
  const d = Math.min(devicePixelRatio || 1, 2),
    w = c.clientWidth,
    h = c.clientHeight
  if (c.width !== Math.round(w * d) || c.height !== Math.round(h * d)) {
    c.width = Math.round(w * d)
    c.height = Math.round(h * d)
  }
  const x = c.getContext('2d')
  x.setTransform(d, 0, 0, d, 0, 0)
  return [x, w, h]
}
{
  // A sparse column of warm dots behind the window.
  const c = $('#field'),
    r = rng(7),
    P = Array.from({ length: 520 }, () => ({
      x: (r() + r() + r() - 1.5) * 0.34,
      y: r(),
      s: 0.6 + r() * 1.3,
      v: 0.004 + r() * 0.012,
      far: r() < 0.22,
      u: r(),
    }))
  const paint = (t) => {
    const [x, w, h] = fit(c)
    x.clearRect(0, 0, w, h)
    x.fillStyle = '#C2410C'
    for (const p of P) {
      const y = (p.y + t * p.v) % 1
      x.globalAlpha = p.far ? 0.25 : 0.6
      const px = p.far ? p.u * w : w / 2 + p.x * w * (0.3 + 0.5 * Math.abs(y - 0.5))
      x.fillRect(px, h - y * h, p.s, p.s)
    }
  }
  let last = 0
  const loop = (t) => {
    if (t - last > 50) {
      last = t
      paint(t / 1e3)
    }
    requestAnimationFrame(loop)
  }
  if (still) {
    paint(0)
    addEventListener('resize', () => paint(0))
  } else requestAnimationFrame(loop)
}
export const icon = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`
export function dock(items) {
  $('#dock').innerHTML = items
    .map((d, i) =>
      d
        ? `<button class="tile ${d.tour ? 'tour' : ''}" data-i="${i}" ${d.h != null ? `data-h style="--h:${d.h}"` : ''} aria-label="${d.name}"><i>${icon(d.icon)}</i><span>${d.name}</span></button>`
        : '<hr>',
    )
    .join('')
  $('#dock').onclick = (e) => {
    const b = e.target.closest('.tile')
    if (b) items[b.dataset.i].run()
  }
  return () =>
    $$('.tile').forEach((b) => {
      const on = items[b.dataset.i].on
      if (on) b.setAttribute('aria-pressed', on())
    })
}
// Tour: moves a drawn cursor through real controls. Any real click or key press hands control back.
let tourRun = 0
export async function tour(steps) {
  const id = ++tourRun,
    cur = $('#cur'),
    wait = (ms) => new Promise((r) => setTimeout(r, ms)),
    live = () => id === tourRun
  cur.hidden = false
  for (const s of steps) {
    const el = $(s.at)
    if (!el) continue
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const b = el.getBoundingClientRect(),
      x = b.left + b.width * (s.x ?? 0.5),
      y = b.top + b.height * (s.y ?? 0.5)
    const place = (x, y) => {
      $('#say').style.left =
        Math.max(10 - x, Math.min(22, innerWidth - 10 - x - $('#say').offsetWidth)) + 'px'
      const h = $('#say').offsetHeight
      $('#say').style.top = (y + 30 + h > innerHeight ? -h - 8 : 24) + 'px'
      cur.style.transform = `translate(${x}px,${y}px)`
    }
    $('#say').textContent = s.say
    place(x, y)
    await wait(900)
    if (!live()) return
    cur.classList.add('down')
    s.run
      ? await s.run(
          el,
          (px, py) => {
            place(px, py)
            return wait(760)
          },
          live,
        )
      : s.run !== null && el.click()
    if (!live()) return
    await wait(160)
    cur.classList.remove('down')
    await wait(s.hold ?? 2200)
    if (!live()) return
  }
  stopTour()
}
let whenStopped = () => {}
export const onTourStop = (fn) => {
  whenStopped = fn
}
function stopTour() {
  tourRun++
  whenStopped()
  $('#cur').hidden = true
}
for (const n of ['pointerdown', 'keydown'])
  addEventListener(n, (e) => e.isTrusted && !$('#cur').hidden && stopTour(), true)
