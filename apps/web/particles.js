import {BufferAttribute, BufferGeometry, Color, NormalBlending, AdditiveBlending, OrthographicCamera, Points, Scene, ShaderMaterial, WebGLRenderer} from 'three'
import {MARK} from './mark.js'

// The Antigma mark as particles, sampled from the exact paths in packages/brand/mark.svg.
function sampleMark(step = 3) {
  const H = 420, W = Math.ceil(H * 28.2308 / 32)
  const c = document.createElement('canvas')
  c.width = W; c.height = H
  const g = c.getContext('2d')
  g.scale(H / 32, H / 32)
  MARK.forEach(d => g.fill(new Path2D(d)))
  const data = g.getImageData(0, 0, W, H).data, out = []
  for (let y = 0; y < H; y += step) for (let x = 0; x < W; x += step)
    if (data[(y * W + x) * 4 + 3] > 128) out.push((x + Math.random() * step - W / 2) / H, .5 - (y + Math.random() * step) / H)
  return out
}

const vertex = `
attribute float seed;
uniform float uTime, uScatter, uSize, uMarkSize;
uniform vec2 uView, uCenter, uPointer;
varying float vA;
void main() {
  vec2 p;
  if (position.z > .5) {
    p = uCenter + position.xy * uMarkSize;
    float a = seed * 6.2832;
    p += vec2(cos(a), sin(a)) * uScatter * (80. + seed * 520.);
    p += vec2(sin(uTime * .7 + seed * 40.), cos(uTime * .6 + seed * 31.)) * 2.2;
    vA = .5 + .5 * sin(uTime * 1.2 + seed * 23.);
  } else {
    p = position.xy * uView;
    p.x += sin(uTime * .08 + seed * 9.) * 50.;
    p.y = mod(p.y + uTime * (5. + seed * 9.) + uView.y * .5, uView.y) - uView.y * .5;
    vA = .28;
  }
  vec2 d = p - uPointer;
  float l = length(d);
  p += d / max(l, 1.) * 70. * exp(-l * l / 7000.);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 0., 1.);
  gl_PointSize = uSize * (position.z > .5 ? 1. : .75);
}`
const fragment = `
uniform vec3 uColor; uniform float uAlpha;
varying float vA;
void main() {
  vec2 c = gl_PointCoord - .5;
  if (dot(c, c) > .25) discard;
  gl_FragColor = vec4(uColor, vA * uAlpha);
}`

export function particles(canvas, reduced) {
  const renderer = new WebGLRenderer({canvas, alpha: true, antialias: false})
  const scene = new Scene(), camera = new OrthographicCamera(-1, 1, 1, -1, -1, 1)
  const mark = sampleMark(), count = mark.length / 2, ambient = 1100
  const pos = new Float32Array((count + ambient) * 3), seed = new Float32Array(count + ambient)
  for (let i = 0; i < count; i++) pos.set([mark[i * 2], mark[i * 2 + 1], 1], i * 3)
  for (let i = count; i < count + ambient; i++) pos.set([Math.random() - .5, Math.random() - .5, 0], i * 3)
  seed.forEach((_, i) => seed[i] = Math.random())
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(pos, 3))
  geometry.setAttribute('seed', new BufferAttribute(seed, 1))
  const u = {uTime: {value: 0}, uScatter: {value: 0}, uSize: {value: 2}, uMarkSize: {value: 600}, uAlpha: {value: .8},
    uView: {value: [1, 1]}, uCenter: {value: [0, 0]}, uPointer: {value: [9e4, 9e4]}, uColor: {value: new Color()}}
  const material = new ShaderMaterial({vertexShader: vertex, fragmentShader: fragment, uniforms: u, transparent: true, depthWrite: false})
  const points = new Points(geometry, material)
  points.frustumCulled = false
  scene.add(points)

  const dark = matchMedia('(prefers-color-scheme: dark)')
  function theme() {
    const isDark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'dark' : dark.matches
    u.uColor.value.set(isDark ? '#ea5518' : '#c2410c')
    u.uAlpha.value = isDark ? 1 : .7
    material.blending = isDark ? AdditiveBlending : NormalBlending
    material.needsUpdate = true
  }
  function resize() {
    const w = innerWidth, h = innerHeight
    renderer.setPixelRatio(Math.min(2, devicePixelRatio))
    renderer.setSize(w, h, false)
    Object.assign(camera, {left: -w / 2, right: w / 2, top: h / 2, bottom: -h / 2})
    camera.updateProjectionMatrix()
    u.uView.value = [w, h]
    // Large and slightly right of centre: the peak rises behind the window, the base sits below it.
    u.uMarkSize.value = Math.min(h * 1.15, w * 1.05)
    u.uCenter.value = [0, -h * .06]
    u.uSize.value = Math.min(2, devicePixelRatio) * (w < 700 ? 1.8 : 2.6)
    renderer.render(scene, camera)
  }
  addEventListener('resize', resize)
  addEventListener('pointermove', e => u.uPointer.value = [e.clientX - innerWidth / 2, innerHeight / 2 - e.clientY])
  document.addEventListener('pointerleave', () => u.uPointer.value = [9e4, 9e4])
  dark.addEventListener('change', theme)
  resize(); theme()

  let pulseAt = -1e9, last = performance.now()
  function frame(now) {
    const dt = Math.min(50, now - last) / 1000
    last = now
    if (!reduced) u.uTime.value += dt
    const t = (now - pulseAt) / 1500
    u.uScatter.value = t < 1 ? .55 * Math.sin(Math.PI * t) ** 2 : 0
    renderer.render(scene, camera)
    if (!reduced) requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
  return {pulse() { if (!reduced) pulseAt = performance.now() }}
}
