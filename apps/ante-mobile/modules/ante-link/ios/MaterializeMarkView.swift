import ExpoModulesCore
import UIKit

/// The Ante Studio "materializing mark" (apps/studio/studio/ui/beat.js in the private Ante monorepo, `drawMat`),
/// ported natively: a 46 × 46 field of noise glyphs whose cells inside the mark lock into solid
/// accent squares. Touch disturbs the cells under the finger back into noise; they re-lock after.
///
/// The shape is a mask: by default the Antigma arrowhead (below), or, from JS, any sprite as a grid of
/// colour cells (`maskSize`, `palette`, `mask`; see spriteMask.ts), whose cells lock into their own colours.
final class MaterializeMarkView: ExpoView {
  private static let defaultN = 46
  private var n = MaterializeMarkView.defaultN
  private static let glyphs = Array("01·:+ante$>/").map(String.init)
  private static let accent = UIColor(red: 0xEA / 255, green: 0x55 / 255, blue: 0x18 / 255, alpha: 1)
  /// The media-kit mark's vector paths, as in beat.js (no pixel reads).
  private static let markPaths = [
    "M319.64,416.92l21.96,28.52c8.23,10.69,8,25.65-.56,36.09l-21.23,25.87c-11.85,14.44-34.05,14.07-45.42-.75l-21.23-27.67c-7.99-10.41-7.99-24.89,0-35.3l20.5-26.72c11.59-15.11,34.36-15.13,45.98-.04Z",
    "M274.02,12.17L74.52,292.27c-7.23,10.15-7.16,23.79.17,33.88l70.4,96.8c11.36,15.62,34.53,15.98,46.37.71l83.27-107.41c11.61-14.97,34.22-14.97,45.83,0l83.27,107.41c11.83,15.27,35.01,14.91,46.37-.71l70.4-96.8c7.33-10.08,7.4-23.72.17-33.88L321.26,12.17c-11.56-16.23-35.67-16.23-47.24,0Z",
  ].map(SVGPath.parse)

  /// Which cells are inside the mark (same scale and offsets as beat.js).
  private static let markMask: [Bool] = {
    let n = Double(MaterializeMarkView.defaultN)
    let sc = n * 0.62 / 518, ox = (n - 457 * sc) / 2, oy = n * 0.1
    return (0..<(MaterializeMarkView.defaultN * MaterializeMarkView.defaultN)).map { i in
      let x = (Double(i % MaterializeMarkView.defaultN) + 0.5 - ox) / sc + 69.14
      let y = (Double(i / MaterializeMarkView.defaultN) + 0.5 - oy) / sc
      return markPaths.contains { $0.contains(CGPoint(x: x, y: y)) }
    }
  }()

  private static func hash(_ i: Int) -> Double {
    let x = sin(Double(i) * 12.9898) * 43758.5453
    return x - floor(x)
  }

  private var link: CADisplayLink?
  private var start: CFTimeInterval = 0
  private var last: CFTimeInterval = 0
  private var progress = 0.0
  private var tick = 0
  private var pulse = 0.0
  private var settling = true
  /// Per-cell disturbance from touch, 0…1, decaying back to 0.
  private var disturb = [Double](repeating: 0, count: MaterializeMarkView.defaultN * MaterializeMarkView.defaultN)
  /// Which cells are in the shape, and each one's own colour (nil: the accent).
  private var inMark = MaterializeMarkView.markMask
  private var cellColor = [UIColor?](repeating: nil, count: MaterializeMarkView.defaultN * MaterializeMarkView.defaultN)
  var maskSize = MaterializeMarkView.defaultN
  var palette: [String] = []
  var maskCells = ""
  private var glyphCache: [String: UIImage] = [:]
  private var glyphCell: CGFloat = 0

  var duration = 2.4
  var reduceMotion = false { didSet { if reduceMotion { progress = 1; setNeedsDisplay() } } }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isOpaque = false
    backgroundColor = .clear
    contentMode = .redraw
    isMultipleTouchEnabled = true
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    link?.invalidate()
    link = nil
    guard window != nil else { return }
    start = CACurrentMediaTime()
    progress = reduceMotion ? 1 : 0
    let l = CADisplayLink(target: self, selector: #selector(step))
    l.preferredFrameRateRange = CAFrameRateRange(minimum: 24, maximum: 60, preferred: 30)
    l.add(to: .main, forMode: .common)
    link = l
  }

  /// Applies `maskSize`, `palette` and `mask` once the props are in. A mask that does not
  /// check out (wrong length, size out of range) leaves the Antigma mark.
  func applySprite() {
    let side = maskSize
    let chars = Array(maskCells)
    guard side >= 8, side <= 128, chars.count == side * side, !palette.isEmpty else {
      useMark()
      return
    }
    let colors = palette.map { Self.color(hex: $0) }
    var inside = [Bool](repeating: false, count: side * side)
    var tints = [UIColor?](repeating: nil, count: side * side)
    for (i, c) in chars.enumerated() {
      guard let v = Int(String(c), radix: 36), v >= 1, v <= colors.count
      else { continue }
      inside[i] = true
      tints[i] = colors[v - 1]
    }
    n = side
    inMark = inside
    cellColor = tints
    disturb = [Double](repeating: 0, count: side * side)
    glyphCache.removeAll()
    replay()
  }

  private func useMark() {
    guard n != Self.defaultN || cellColor.contains(where: { $0 != nil }) else { return }
    n = Self.defaultN
    inMark = Self.markMask
    cellColor = [UIColor?](repeating: nil, count: n * n)
    disturb = [Double](repeating: 0, count: n * n)
    glyphCache.removeAll()
    replay()
  }

  private static func color(hex: String) -> UIColor {
    var h = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
    if h.count == 3 { h = h.map { "\($0)\($0)" }.joined() }
    guard h.count == 6, let v = UInt32(h, radix: 16) else { return accent }
    return UIColor(red: CGFloat((v >> 16) & 255) / 255, green: CGFloat((v >> 8) & 255) / 255, blue: CGFloat(v & 255) / 255, alpha: 1)
  }

  /// Plays the materialization again from noise.
  func replay() {
    start = CACurrentMediaTime()
    progress = reduceMotion ? 1 : 0
    settling = true
    setNeedsDisplay()
  }

  @objc private func step(_ l: CADisplayLink) {
    let now = l.targetTimestamp
    let dt = last == 0 ? 1 / 30 : min(0.1, now - last)
    last = now
    let t = now - start
    if !reduceMotion {
      // Ease-out ramp, as the outro frames reach the locked mark.
      let x = min(1, t / duration)
      progress = 1 - pow(1 - x, 3)
    }
    tick = Int((now * 15).rounded(.down))
    pulse = max(0, pulse - dt * 2.5)
    var any = false
    for i in disturb.indices where disturb[i] > 0 {
      disturb[i] = max(0, disturb[i] - dt * 0.9)
      any = true
    }
    // Once locked and untouched the frame no longer changes.
    if any || progress < 1 || pulse > 0 || settling { setNeedsDisplay() }
    settling = any || progress < 1 || pulse > 0
  }

  // MARK: touch

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
    pulse = 1
    touches.forEach { stir(at: $0.location(in: self), strength: 1) }
  }

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
    touches.forEach { stir(at: $0.location(in: self), strength: 0.9) }
  }

  private func stir(at point: CGPoint, strength: Double) {
    let side = min(bounds.width, bounds.height)
    guard side > 0 else { return }
    let cell = side / CGFloat(n)
    let cx = Double(point.x / cell), cy = Double(point.y / cell)
    let r = 5.5
    let n = self.n
    // A finger dragged outside the view gives an empty range; Swift traps on lo > hi,
    // and on Int(nan), so check before converting.
    guard cx.isFinite, cy.isFinite, abs(cx) < 1e6, abs(cy) < 1e6 else { return }
    let y0 = max(0, Int(cy - r)), y1 = min(n - 1, Int(cy + r))
    let x0 = max(0, Int(cx - r)), x1 = min(n - 1, Int(cx + r))
    guard y0 <= y1, x0 <= x1 else { return }
    for y in y0...y1 {
      for x in x0...x1 {
        let d = hypot(Double(x) + 0.5 - cx, Double(y) + 0.5 - cy)
        guard d < r else { continue }
        let i = y * n + x
        disturb[i] = max(disturb[i], strength * (1 - d / r))
      }
    }
  }

  // MARK: drawing

  private func glyph(_ s: String, _ color: UIColor, _ cell: CGFloat) -> UIImage {
    if cell != glyphCell { glyphCache.removeAll(); glyphCell = cell }
    let key = "\(s)|\(color.hashValue)"
    if let hit = glyphCache[key] { return hit }
    let font = UIFont.monospacedSystemFont(ofSize: cell * 0.9, weight: .regular)
    let size = CGSize(width: cell, height: cell)
    let image = UIGraphicsImageRenderer(size: size).image { _ in
      let text = NSAttributedString(string: s, attributes: [.font: font, .foregroundColor: color])
      let b = text.size()
      text.draw(at: CGPoint(x: (cell - b.width) / 2, y: (cell - b.height) / 2))
    }
    glyphCache[key] = image
    return image
  }

  override func draw(_ rect: CGRect) {
    guard let g = UIGraphicsGetCurrentContext() else { return }
    let side = min(bounds.width, bounds.height)
    let n = self.n
    let cell = side / CGFloat(n)
    let dark = traitCollection.userInterfaceStyle == .dark
    // Film palette from beat.js: default (dark) and "paper" (light).
    let line = dark ? UIColor(white: 0.2, alpha: 1) : UIColor(red: 0xD8 / 255, green: 0xD0 / 255, blue: 0xC5 / 255, alpha: 1)
    let dim = dark ? UIColor(red: 0x93 / 255, green: 0x8B / 255, blue: 0x80 / 255, alpha: 1)
      : UIColor(red: 0x7A / 255, green: 0x71 / 255, blue: 0x68 / 255, alpha: 1)
    let acc = Self.accent
    let ox = (bounds.width - side) / 2, oy = (bounds.height - side) / 2
    let count = Self.glyphs.count
    for i in 0..<(n * n) {
      let x = ox + CGFloat(i % n) * cell, y = oy + CGFloat(i / n) * cell
      let h = Self.hash(i)
      let p = max(0, progress - disturb[i] * 0.9)
      if inMark[i] {
        let tint = cellColor[i] ?? acc
        let thr = 0.08 + h * 0.55
        if p >= thr {
          let k = min(1, (p - thr) / 0.08)
          let pad = max(0, cell * CGFloat(0.5 - 0.46 * k) - CGFloat(pulse) * cell * 0.06)
          g.setAlpha(1)
          g.setFillColor(tint.cgColor)
          g.fill(CGRect(x: x + pad, y: y + pad, width: cell - pad * 2, height: cell - pad * 2))
        } else {
          g.setAlpha(CGFloat(0.35 + 0.5 * max(0, 1 - (thr - p) * 4)))
          let s = Self.glyphs[(i * 7 + tick * 3 + Int(h * 97)) % count]
          glyph(s, p > thr - 0.15 ? tint : dim, cell).draw(at: CGPoint(x: x, y: y))
        }
      } else if h > 0.45 {
        let a = max(0, 1 - p * 1.1) * (0.25 + 0.35 * Self.hash(i + tick))
        guard a > 0.01 else { continue }
        g.setAlpha(CGFloat(a))
        glyph(Self.glyphs[(i * 3 + tick * 5) % count], line, cell).draw(at: CGPoint(x: x, y: y))
      }
    }
    g.setAlpha(1)
  }

  deinit { link?.invalidate() }
}

/// Minimal SVG path reader for the mark: M/m, L/l, C/c, Z/z with absolute or relative coordinates.
enum SVGPath {
  static func parse(_ d: String) -> CGPath {
    let path = CGMutablePath()
    var nums: [Double] = []
    var cmd: Character = "M"
    var cur = CGPoint.zero, startPt = CGPoint.zero
    var tokens: [(Character?, Double?)] = []
    var buf = ""
    func flush() { if !buf.isEmpty, let v = Double(buf) { tokens.append((nil, v)) }; buf = "" }
    for ch in d {
      if "MmLlCcZz".contains(ch) { flush(); tokens.append((ch, nil)) }
      else if ch == "," || ch == " " { flush() }
      else if ch == "-" { flush(); buf = "-" }
      else if ch == "." && buf.contains(".") { flush(); buf = "." }
      else { buf.append(ch) }
    }
    flush()
    func apply() {
      let rel = cmd.isLowercase
      switch Character(cmd.uppercased()) {
      case "M":
        var first = true
        while nums.count >= 2 {
          var p = CGPoint(x: nums[0], y: nums[1]); nums.removeFirst(2)
          if rel { p.x += cur.x; p.y += cur.y }
          if first { path.move(to: p); startPt = p; first = false } else { path.addLine(to: p) }
          cur = p
        }
      case "L":
        while nums.count >= 2 {
          var p = CGPoint(x: nums[0], y: nums[1]); nums.removeFirst(2)
          if rel { p.x += cur.x; p.y += cur.y }
          path.addLine(to: p)
          cur = p
        }
      case "C":
        while nums.count >= 6 {
          var v = Array(nums.prefix(6)); nums.removeFirst(6)
          if rel { for k in stride(from: 0, to: 6, by: 2) { v[k] += cur.x; v[k + 1] += cur.y } }
          path.addCurve(to: CGPoint(x: v[4], y: v[5]), control1: CGPoint(x: v[0], y: v[1]), control2: CGPoint(x: v[2], y: v[3]))
          cur = CGPoint(x: v[4], y: v[5])
        }
      default: break
      }
    }
    for (c, v) in tokens {
      if let c {
        apply()
        if c == "Z" || c == "z" { path.closeSubpath(); cur = startPt; nums = []; continue }
        cmd = c
      } else if let v { nums.append(v) }
    }
    apply()
    return path
  }
}
