import UIKit

/// How long the app was in the background, by iOS's own notices.
///
/// The app lock can't time this in JS: iOS may suspend the app before JS hears that it went to the
/// background. It then hears on the way back, and the time away looks like nothing.
final class TimeAway {
  static let shared = TimeAway()
  private let lock = NSLock()
  private var since: UInt64?
  private var longest: UInt64?
  private var unreadable = false
  private var observers: [NSObjectProtocol] = []

  /// Keeps counting while the phone sleeps, and changing the date doesn't move it: see clock_gettime(3).
  /// (systemUptime and CLOCK_UPTIME_RAW stop during sleep.) Zero when it can't be read.
  private static func now() -> UInt64 { clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) }

  func start() {
    lock.lock()
    defer { lock.unlock() }
    guard observers.isEmpty else { return }
    let center = NotificationCenter.default
    // No queue: handled as iOS sends it, before the app can be suspended.
    observers = [
      center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil) { [weak self] _ in
        self?.left()
      },
      center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: nil) { [weak self] _ in
        self?.returned()
      },
    ]
  }

  private func left() {
    lock.lock()
    defer { lock.unlock() }
    if since == nil { since = Self.now() }
  }

  private func returned() {
    lock.lock()
    defer { lock.unlock() }
    if let since { note(since) }
    since = nil
  }

  /// Unreadable stays unreadable until it is taken: a later short absence can't hide it.
  private func note(_ start: UInt64) {
    let end = Self.now()
    guard start > 0, end >= start else { return unreadable = true }
    longest = max(longest ?? 0, end - start)
  }

  /// The longest time away since this was last asked, in milliseconds. Nil when the app was never in the
  /// background, and -1 when it was but the time can't be told. An absence still going on is counted again
  /// when it ends.
  func take() -> Double? {
    lock.lock()
    defer { lock.unlock() }
    if let since { note(since) }
    let away: Double? = unreadable ? -1 : longest.map { Double($0) / 1_000_000 }
    longest = nil
    unreadable = false
    return away
  }
}
