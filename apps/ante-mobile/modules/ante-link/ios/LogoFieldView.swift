import ExpoModulesCore
import UIKit

/// The landing screen's backdrop: a field of tiny Antigma logos (the pixel arrowhead-and-diamond
/// sprite from JS), shimmering with the same interfering waves the ASCII field had, coloured in
/// bands sweeping across the hues. A finger scatters the logos nearby away from it; they spring back
/// when it lifts. Still, with no touch response, when Reduce Motion is on or `still` is set.
///
/// The numbers (`metrics`) and the touch and spring formulas are those of src/features/background/logoField.ts,
/// which is tested; keep the two in step.
/// metrics: [cellWidth, cellHeight, pixel, reach, radius, push, stiffness, damping]
final class LogoFieldView: ExpoView {
  var reduceMotion = false
  var still = false
  var sprite: [String] = []
  var hues: [String] = []
  var metrics: [Double] = [13, 14, 1, 0.55, 72, 22, 90, 11]

  private var link: CADisplayLink?
  private var start: CFTimeInterval = 0
  private var last: CFTimeInterval = 0
  private var tick = -1
  private var cols = 0
  private var rows = 0
  /// Offsets and velocities, per logo.
  private var ox: [Float] = []
  private var oy: [Float] = []
  private var vx: [Float] = []
  private var vy: [Float] = []
  private var touches: [ObjectIdentifier: CGPoint] = [:]
  private var moving = false
  private var images: [UIImage] = []
  private var logoSize = CGSize.zero

  private var animated: Bool { !reduceMotion && !still }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isOpaque = false
    backgroundColor = .clear
    contentMode = .redraw
    clipsToBounds = true
    isMultipleTouchEnabled = true
  }

  /// Re-reads the props: the sprite in each hue, the grid for the current size.
  func rebuild() {
    guard sprite.count > 0, !hues.isEmpty, metrics.count >= 8 else { return }
    let px = CGFloat(metrics[2])
    let w = sprite.map { $0.count }.max() ?? 0
    logoSize = CGSize(width: CGFloat(w) * px, height: CGFloat(sprite.count) * px)
    let scale = UIScreen.main.scale
    let format = UIGraphicsImageRendererFormat()
    format.scale = scale
    format.opaque = false
    images = hues.map { hue in
      let color = Self.color(hex: hue)
      return UIGraphicsImageRenderer(size: logoSize, format: format).image { ctx in
        ctx.cgContext.setFillColor(color.cgColor)
        for (y, row) in sprite.enumerated() {
          for (x, c) in row.enumerated() where c == "#" {
            ctx.cgContext.fill(CGRect(x: CGFloat(x) * px, y: CGFloat(y) * px, width: px, height: px))
          }
        }
      }
    }
    resize()
    tick = -1
    updateLink()
    setNeedsDisplay()
  }

  private func resize() {
    guard metrics.count >= 8, bounds.width > 0,
          metrics.allSatisfy({ $0.isFinite }), metrics[0] >= 4, metrics[1] >= 4, metrics[2] > 0,
          (0...1).contains(metrics[3]) else { return }
    let c = Int(ceil(bounds.width / CGFloat(metrics[0])))
    let r = Int(ceil(bounds.height * CGFloat(metrics[3]) / CGFloat(metrics[1])))
    guard c != cols || r != rows else { return }
    cols = c
    rows = r
    let count = c * r
    ox = [Float](repeating: 0, count: count)
    oy = ox
    vx = ox
    vy = ox
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    resize()
    setNeedsDisplay()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    updateLink()
  }

  private func updateLink() {
    link?.invalidate()
    link = nil
    guard window != nil, animated else { return }
    start = CACurrentMediaTime()
    last = 0
    let l = CADisplayLink(target: self, selector: #selector(step))
    l.preferredFrameRateRange = CAFrameRateRange(minimum: 10, maximum: 60, preferred: 30)
    l.add(to: .main, forMode: .common)
    link = l
  }

  @objc private func step(_ l: CADisplayLink) {
    let now = l.targetTimestamp
    let dt = last == 0 ? Float(1.0 / 30) : Float(min(0.05, now - last))
    last = now
    let frameTick = Int((now - start) * 10)
    var redraw = frameTick != tick
    tick = frameTick
    if moving || !touches.isEmpty {
      moving = stepSprings(dt)
      redraw = true
    }
    if redraw { setNeedsDisplay() }
  }

  /// Springs every logo toward its target; true while anything is still moving.
  private func stepSprings(_ dt: Float) -> Bool {
    guard cols > 0, metrics.count >= 8 else { return false }
    let cw = CGFloat(metrics[0]), ch = CGFloat(metrics[1])
    let radius = metrics[4], push = metrics[5]
    let k = Float(metrics[6]), damping = Float(metrics[7])
    var any = false
    let fingers = Array(touches.values)
    for r in 0..<rows {
      for c in 0..<cols {
        let i = r * cols + c
        var tx: Float = 0, ty: Float = 0
        if !fingers.isEmpty {
          let rest = CGPoint(x: (CGFloat(c) + 0.5) * cw, y: (CGFloat(r) + 0.5) * ch)
          for f in fingers {
            let dx = Double(rest.x - f.x), dy = Double(rest.y - f.y)
            let d = hypot(dx, dy)
            guard d < radius else { continue }
            let ux = d < 1e-6 ? 0 : dx / d, uy = d < 1e-6 ? -1 : dy / d
            let fall = pow(1 - d / radius, 2)
            tx += Float(ux * push * fall)
            ty += Float(uy * push * fall)
          }
        }
        vx[i] += ((tx - ox[i]) * k - vx[i] * damping) * dt
        vy[i] += ((ty - oy[i]) * k - vy[i] * damping) * dt
        ox[i] += vx[i] * dt
        oy[i] += vy[i] * dt
        if abs(ox[i]) > 0.02 || abs(oy[i]) > 0.02 || abs(vx[i]) > 0.02 || abs(vy[i]) > 0.02 {
          any = true
        } else {
          ox[i] = 0; oy[i] = 0; vx[i] = 0; vy[i] = 0
        }
      }
    }
    return any
  }

  // MARK: touch

  override func touchesBegan(_ set: Set<UITouch>, with event: UIEvent?) {
    guard animated else { return }
    set.forEach { touches[ObjectIdentifier($0)] = $0.location(in: self) }
    moving = true
  }

  override func touchesMoved(_ set: Set<UITouch>, with event: UIEvent?) {
    guard animated else { return }
    set.forEach { touches[ObjectIdentifier($0)] = $0.location(in: self) }
  }

  override func touchesEnded(_ set: Set<UITouch>, with event: UIEvent?) {
    set.forEach { touches[ObjectIdentifier($0)] = nil }
  }

  override func touchesCancelled(_ set: Set<UITouch>, with event: UIEvent?) {
    set.forEach { touches[ObjectIdentifier($0)] = nil }
  }

  // MARK: drawing

  private static func color(hex: String) -> UIColor {
    let h = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
    guard h.count == 6, let v = UInt32(h, radix: 16) else { return .white }
    return UIColor(red: CGFloat((v >> 16) & 255) / 255, green: CGFloat((v >> 8) & 255) / 255, blue: CGFloat(v & 255) / 255, alpha: 1)
  }

  override func draw(_ rect: CGRect) {
    guard let g = UIGraphicsGetCurrentContext(), cols > 0, !images.isEmpty, metrics.count >= 8 else { return }
    g.interpolationQuality = .none
    let cw = CGFloat(metrics[0]), ch = CGFloat(metrics[1])
    let t = animated ? Double(tick < 0 ? 0 : tick) / 10 : 0
    let nHues = images.count
    for y in 0..<rows {
      let fade = pow(1 - Double(y) / Double(rows), 1.6)
      for x in 0..<cols {
        let dx = Double(x) - Double(cols) / 2
        let dy = (Double(y) + Double(rows) * 0.1) * 2
        let wave = sin(Double(x) * 0.11 + t * 0.6) + sin(Double(y) * 0.23 - t * 0.45)
          + sin(Double(x + y * 2) * 0.07 + t * 0.3) + sin(sqrt(dx * dx + dy * dy) * 0.16 - t * 0.9)
          + sin(Double(x) * 0.42 - Double(y) * 0.6 + t * 1.3) * 0.6
        let level = pow((wave + 4.6) / 9.2, 1.4) * fade
        // About as many marks as the ASCII ramp had visible characters.
        guard level > 0.09 else { continue }
        let i = y * cols + x
        let sweep = (Double(x) * 0.012 + Double(y) * 0.025 + wave * 0.05 - t * 0.04)
          .truncatingRemainder(dividingBy: 1)
        let hue = Int(((sweep + 1).truncatingRemainder(dividingBy: 1)) * Double(nHues)) % nHues
        g.setAlpha(CGFloat(min(1, level * 1.5)))
        let px = (CGFloat(x) + 0.5) * cw - logoSize.width / 2 + CGFloat(ox[i])
        let py = (CGFloat(y) + 0.5) * ch - logoSize.height / 2 + CGFloat(oy[i])
        images[hue].draw(at: CGPoint(x: px.rounded(), y: py.rounded()))
      }
    }
    g.setAlpha(1)
  }

  deinit { link?.invalidate() }
}
