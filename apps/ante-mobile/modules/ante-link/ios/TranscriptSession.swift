import CryptoKit
import Foundation
import AnteLinkCore
import UIKit

enum TranscriptNative {
  static func call(_ input: [String: Any]) throws -> Any {
    let data = try JSONSerialization.data(withJSONObject: input)
    let request = String(decoding: data, as: UTF8.self)
    let response: String = try request.withCString { pointer in
      guard let output = ante_link_call(pointer) else {
        throw failure("Native connection failed")
      }
      defer { ante_link_free(output) }
      return String(cString: output)
    }
    guard let bytes = response.data(using: .utf8),
      let envelope = try JSONSerialization.jsonObject(with: bytes) as? [String: Any]
    else { throw failure("Invalid native response") }
    guard envelope["ok"] as? Bool == true else {
      throw failure(envelope["error"] as? String ?? "Desktop connection failed")
    }
    return envelope["result"] ?? NSNull()
  }
  static func failure(_ message: String) -> NSError {
    NSError(domain: "AnteTranscript", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
  }
}

/// Slow connection/request calls must not occupy the layout worker.
private final class TranscriptRequest {
  private let lock = NSLock()
  private var result: Result<[String: Any], Error>?
  private let discard: (([String: Any]) -> Void)?
  init(
    discard: (([String: Any]) -> Void)? = nil, ready: @escaping () -> Void,
    _ work: @escaping () throws -> [String: Any]
  ) {
    self.discard = discard
    DispatchQueue.global(qos: .userInitiated).async {
      let result = autoreleasepool { Result { try work() } }
      self.lock.lock()
      self.result = result
      self.lock.unlock()
      ready()
    }
  }
  deinit { if case .success(let value) = result { discard?(value) } }
  func take() -> Result<[String: Any], Error>? {
    lock.lock()
    defer { lock.unlock() }
    let value = result
    result = nil
    return value
  }
}

/// Transcript snapshots kept on this phone, per paired desktop: `Caches/native-transcripts/<pin>/`,
/// named by SHA-256 of the conversation id. A desktop's folder can be closed ("Forget this desktop"):
/// from then on its workers neither read nor write snapshots (a worker saving as it stops included), and
/// a later pairing opens a new generation, so a worker from the old pairing still cannot write. Writes,
/// reads and erasing all hold one lock, so an erase waits for a write in progress and none follows it.
/// Snapshots directly in `native-transcripts/` are older, flat ones named SHA-256("<pin>/<conversation>");
/// they are never read. Erasing a desktop deletes those whose name its own pin and one of its known
/// conversations produce, which only that desktop's can, and counts the rest.
enum TranscriptCache {
  private static let lock = NSLock()
  private static var generations: [String: Int] = [:]
  private static var closed: Set<String> = []
  static var root: URL {
    FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("native-transcripts", isDirectory: true)
  }
  static func isPin(_ pin: String) -> Bool {
    pin.count == 64 && pin.allSatisfy { $0.isHexDigit }
  }
  static func sha256(_ text: String) -> String {
    SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
  }
  static func directory(_ pin: String) -> URL { root.appendingPathComponent(pin, isDirectory: true) }
  /// The generation a new worker writes under, or nil while the desktop is closed.
  static func lease(_ pin: String) -> Int? {
    lock.lock()
    defer { lock.unlock() }
    return closed.contains(pin) ? nil : generations[pin, default: 0]
  }
  private static func live(_ pin: String, _ lease: Int) -> Bool {
    !closed.contains(pin) && generations[pin, default: 0] == lease
  }
  static func read(_ url: URL, pin: String, lease: Int) -> Data? {
    lock.lock()
    defer { lock.unlock() }
    guard live(pin, lease) else { return nil }
    return try? Data(contentsOf: url)
  }
  static func write(_ data: Data, to url: URL, pin: String, lease: Int) {
    lock.lock()
    defer { lock.unlock() }
    guard live(pin, lease) else { return }
    let folder = url.deletingLastPathComponent()
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try? data.write(to: url, options: .atomic)
    // Match the existing twelve-conversation cache bound, per desktop.
    if let urls = try? FileManager.default.contentsOfDirectory(
      at: folder, includingPropertiesForKeys: [.contentModificationDateKey])
    {
      let newest = urls.sorted {
        ((try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate)
          ?? .distantPast)
          > ((try? $1.resourceValues(forKeys: [.contentModificationDateKey])
            .contentModificationDate) ?? .distantPast)
      }
      for old in newest.dropFirst(12) { try? FileManager.default.removeItem(at: old) }
    }
  }
  /// A new pairing of the desktop: a fresh generation; workers of an earlier one stay refused.
  static func open(_ pin: String) {
    lock.lock()
    closed.remove(pin)
    generations[pin, default: 0] += 1
    lock.unlock()
  }
  /// Whether something is at `url`: `missing` only when the file system says it does not exist (ENOENT).
  /// A permission error, a path component that is not a directory, or any other failure is `unknown`:
  /// unreadable state is never taken for absence.
  enum Presence { case missing, present, unknown }
  static func presence(_ url: URL) -> Presence {
    var info = stat()
    if lstat(url.path, &info) == 0 { return .present }
    return errno == ENOENT ? .missing : .unknown
  }
  private static func isDirectory(_ url: URL) -> Bool {
    var info = stat()
    return lstat(url.path, &info) == 0 && (info.st_mode & S_IFMT) == S_IFDIR
  }
  /// Removes `url` if it is there, and confirms it is gone; false when that cannot be confirmed.
  /// Also used for the project-background folders (BackgroundFolders.swift).
  static func remove(_ url: URL) -> Bool {
    switch presence(url) {
    case .missing: return true
    case .unknown: return false
    case .present:
      try? FileManager.default.removeItem(at: url)
      return presence(url) == .missing
    }
  }
  /// Closes the desktop's snapshots and erases them. `erased` only when its folder and every flat
  /// snapshot of its known conversations are confirmed gone and the cache folder could be read;
  /// `legacyKept` counts the flat snapshots left, and is absent when they could not be counted.
  /// A cache folder that does not exist means nothing was ever kept; one that exists but cannot be read,
  /// or is not a folder, is reported as not erased, so the caller's erase stays unfinished.
  static func erase(_ pin: String, conversations: [String]) -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }
    closed.insert(pin)
    generations[pin, default: 0] += 1
    switch presence(root) {
    case .missing: return ["erased": true, "legacyKept": 0]
    case .unknown: return ["erased": false]
    case .present: if !isDirectory(root) { return ["erased": false] }
    }
    var erased = remove(directory(pin))
    for conversation in conversations {
      if !remove(root.appendingPathComponent(sha256("\(pin)/\(conversation)") + ".json")) { erased = false }
    }
    guard
      let entries = try? FileManager.default.contentsOfDirectory(
        at: root, includingPropertiesForKeys: [.isRegularFileKey])
    else { return ["erased": false] }
    let legacyKept = entries.filter {
      $0.pathExtension == "json"
        && ((try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) ?? false)
    }.count
    return ["erased": erased, "legacyKept": legacyKept]
  }
}

/// One background worker owns the watch, Rust projection and CoreText layout.
/// Control messages are small; streaming text is never delivered to React.
final class TranscriptSession {

  var onFrame: ((TranscriptLayoutFrame) -> Void)?
  var onSelection: ((String) -> Void)?
  private let lock = NSCondition()
  private var wakeRevision: UInt64 = 0
  private var running = true
  private var active = true
  private var watchID: Int?
  private var commands: [[String: Any]] = []
  private var style = TranscriptStyle()
  private var viewport = CGRect.zero
  private var dirtyLayout = true
  private var purgeLayouts = false
  private let configuration: [String: Any]
  /// This conversation's snapshot in its desktop's folder, and the generation this worker may use it
  /// under; nil without a well-formed pin or while that desktop is closed (TranscriptCache).
  private let cache: (url: URL, pin: String, lease: Int)?

  init(configuration: [String: Any], style: TranscriptStyle) {
    self.configuration = configuration
    self.style = style
    let pin = configuration["pin"] as? String ?? ""
    // The conversation ID is hashed into a filename, never a path; the pin is 64 hex characters.
    if TranscriptCache.isPin(pin), let lease = TranscriptCache.lease(pin) {
      let name = TranscriptCache.sha256(configuration["conversationId"] as? String ?? "")
      cache = (TranscriptCache.directory(pin).appendingPathComponent(name + ".json"), pin, lease)
    } else {
      cache = nil
    }
  }
  func start() {
    DispatchQueue(label: "ante.transcript.worker", qos: .userInitiated).async { [self] in run()
    }
  }

  func configure(style: TranscriptStyle, viewport: CGRect) {
    lock.lock()
    if self.style != style || self.viewport != viewport {
      self.style = style
      self.viewport = viewport
      dirtyLayout = true
      signal()
    }
    lock.unlock()
  }
  func command(_ command: [String: Any]) {
    lock.lock()
    commands.append(command)
    signal()
    lock.unlock()
  }
  func setActive(_ value: Bool) {
    lock.lock()
    if active != value {
      active = value
      signal()
    }
    let id = watchID
    lock.unlock()
    if !value, let id { closeWatch(id) }
  }
  func purge() {
    lock.lock()
    purgeLayouts = true
    signal()
    lock.unlock()
  }
  func stop() {
    lock.lock()
    running = false
    signal()
    let id = watchID
    lock.unlock()
    if let id { closeWatch(id) }
  }
  private func closeWatch(_ id: Int) {
    DispatchQueue.global(qos: .userInitiated).async {
      _ = try? TranscriptNative.call(["operation": "unwatch", "watchId": id])
    }
  }

  /// Called under the condition lock. A revision prevents a completion or
  /// command arriving during layout from being lost just before we wait.
  private func signal() {
    wakeRevision &+= 1
    lock.broadcast()
  }
  private func wake() {
    lock.lock()
    signal()
    lock.unlock()
  }
  private func wait(after revision: UInt64, until deadline: Date? = nil) {
    lock.lock()
    while running && wakeRevision == revision {
      if let deadline {
        if !lock.wait(until: deadline) { break }
      } else {
        lock.wait()
      }
    }
    lock.unlock()
  }

  private func run() {
    var seed = configuration["turns"] as? [[String: Any]] ?? []
    if seed.isEmpty, let cache, let data = TranscriptCache.read(cache.url, pin: cache.pin, lease: cache.lease),
      let cached = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]]
    {
      seed = cached
    }
    guard
      let created = try? TranscriptNative.call([
        "operation": "transcriptCreate", "turns": seed,
        "collapsed": configuration["collapsed"] as? Bool ?? true,
      ]) as? [String: Any], let transcriptID = created["transcriptId"] as? Int
    else {
      let engine = TranscriptLayoutEngine()
      engine.accept([
        "order": [], "rows": [],
        "status": [
          "busy": false,
          "error": "Rebuild the iOS app to enable the native transcript.", "hasTurns": false,
          "userCount": 0, "pendingId": NSNull(), "ready": false,
        ],
      ])
      onFrame?(engine.build(style: style, viewport: .zero))
      return
    }
    let engine = TranscriptLayoutEngine()
    var latest: [String: Any]?
    var watch: Int?
    var firstWatch = true
    var from: String?
    var retryAt = Date.distantPast
    /// Reads refused or unanswered in a row. A new session may take a few tries to be listed; a host
    /// that keeps refusing (access off, Tailscale only) is then asked less often.
    var failures = 0
    var saved = false
    var published = false
    var opening: TranscriptRequest?
    var reading: TranscriptRequest?
    var receiving: TranscriptRequest?
    var older: TranscriptRequest?
    let ready: () -> Void = { [weak self] in self?.wake() }
    var revealScheduled: Date?
    /// Builds a frame, and comes back to build again when a held-back
    /// "Thinking…" line is due.
    func build(_ style: TranscriptStyle, _ viewport: CGRect) -> TranscriptLayoutFrame {
      let frame = engine.build(style: style, viewport: viewport)
      if let at = engine.revealAt, at != revealScheduled {
        revealScheduled = at
        DispatchQueue.global(qos: .userInitiated).asyncAfter(
          deadline: .now() + max(0, at.timeIntervalSinceNow) + 0.01
        ) { [weak self] in
          guard let self else { return }
          self.lock.lock()
          self.dirtyLayout = true
          self.signal()
          self.lock.unlock()
        }
      }
      return frame
    }
    func update(_ command: [String: Any]) throws -> [String: Any] {
      let output =
        try TranscriptNative.call([
          "operation": "transcriptUpdate", "transcriptId": transcriptID, "command": command,
        ]) as? [String: Any] ?? [:]
      if output["status"] != nil { engine.accept(output) }
      return output
    }
    func exchange(_ method: String, _ params: [String: Any]) throws -> [String: Any] {
      var input = connectionInput("exchange")
      input["request"] = request(method, params)
      return try TranscriptNative.call(input) as? [String: Any] ?? [:]
    }
    func save() {
      guard let cache, let snapshot = try? update(["type": "snapshot"]),
        let turns = snapshot["turns"] as? [[String: Any]], !turns.isEmpty,
        let data = try? JSONSerialization.data(withJSONObject: turns)
      else { return }
      // Refused once the desktop is closed or paired again (TranscriptCache).
      TranscriptCache.write(data, to: cache.url, pin: cache.pin, lease: cache.lease)
    }
    defer {
      if let watch { closeWatch(watch) }
      save()
      _ = try? TranscriptNative.call(["operation": "transcriptDrop", "transcriptId": transcriptID])
    }
    latest = try? update(["type": "render"])
    if let pending = configuration["pending"] {
      latest = try? update(["type": "pending", "pending": pending])
    }
    func iterate() -> Bool {
      lock.lock()
      let alive = running
      let revision = wakeRevision
      let foreground = active
      let nextStyle = style
      let visible = viewport
      let relayout = dirtyLayout
      let purge = purgeLayouts
      let queued = commands
      commands.removeAll()
      dirtyLayout = false
      purgeLayouts = false
      lock.unlock()
      if !alive { return false }
      if purge { engine.purge() }
      var changed = false
      if let result = older?.take() {
        older = nil
        do {
          let page = try result.get()
          latest = try update([
            "type": "prepend", "turns": page["turns"] ?? [], "older": page["older"] ?? false,
          ])
        } catch { latest = try? update(["type": "error", "error": error.localizedDescription]) }
        changed = true
      }
      if let result = reading?.take() {
        reading = nil
        do {
          var conversation = try result.get()
          conversation["type"] = "replace"
          latest = try update(conversation)
          failures = 0
        } catch {
          latest = try? update(["type": "error", "error": error.localizedDescription])
          failures += 1
        }
        retryAt = Date().addingTimeInterval(failures > 5 ? 8 : 1)
        changed = true
      }
      for command in queued {
        do {
          if command["type"] as? String == "older" {
            if older == nil, let before = latest?["firstTurnId"] as? String {
              let params: [String: Any] = [
                "conversationId": configuration["conversationId"] ?? "", "before": before,
                "limit": 20,
              ]
              older = TranscriptRequest(ready: ready) {
                try exchange(
                  "conversation.older",
                  params)
              }
            }
          } else if command["type"] as? String == "selection" {
            let selected = try update(command)
            onSelection?(selected["text"] as? String ?? "")
          } else {
            latest = try update(command)
            changed = true
          }
        } catch {
          latest = try? update(["type": "error", "error": error.localizedDescription])
          changed = true
        }
      }
      if nextStyle.width > 0, changed || relayout || latest != nil && !published {
        onFrame?(build(nextStyle, visible))
        published = true
      }
      if !foreground {
        if let result = opening?.take() {
          opening = nil
          if case .success(let value) = result, let id = value["watchId"] as? Int { closeWatch(id) }
        }
        if let id = watch {
          closeWatch(id)
          watch = nil
          setWatch(nil)
        }
        receiving = nil
        // Coming back asks again at once.
        failures = 0
        retryAt = .distantPast
        if !saved {
          save()
          saved = true
        }
        wait(after: revision)
        return true
      }
      saved = false
      do {
        if watch == nil {
          if retryAt > Date() || reading != nil {
            wait(after: revision, until: reading == nil ? retryAt : nil)
            return true
          }
          if opening == nil {
            var params: [String: Any] = [
              "conversationId": configuration["conversationId"] ?? "", "tail": 3,
              "incremental": true,
            ]
            // Cached turns are only a preview; never use their old cursor.
            if !firstWatch, let cursor = latest?["watchFrom"] as? String {
              params["from"] = cursor
              from = cursor
            }
            var input = connectionInput("watch")
            input["request"] = request("conversation.watch", params)
            let request = input
            opening = TranscriptRequest(
              discard: { [self] value in
                if let id = value["watchId"] as? Int { closeWatch(id) }
              }, ready: ready,
              { [self] in
                let opened = try TranscriptNative.call(request) as? [String: Any] ?? [:]
                lock.lock()
                let keep = running && active
                lock.unlock()
                if !keep, let id = opened["watchId"] as? Int {
                  closeWatch(id)
                  throw TranscriptNative.failure("Conversation paused")
                }
                return opened
              })
          }
          guard let result = opening?.take() else {
            wait(after: revision)
            return true
          }
          opening = nil
          let opened = try result.get()
          watch = opened["watchId"] as? Int
          setWatch(watch)
          firstWatch = false
        }
        guard let watch else { throw TranscriptNative.failure("Could not open conversation") }
        if let result = receiving?.take() {
          receiving = nil
          let available = try result.get()
          if available["ready"] as? Bool == true {
            let response =
              try TranscriptNative.call([
                "operation": "transcriptNext", "transcriptId": transcriptID, "watchId": watch,
                "timeoutMs": 0,
              ]) as? [String: Any]
            if response?["idle"] as? Bool != true {
              // The host is answering again, so a later drop starts with quick tries.
              failures = 0
              latest = response
              if let latest { engine.accept(latest) }
              if let cursor = from {
                latest = try update(["type": "cursor", "from": cursor])
                from = nil
              }
              if latest != nil, nextStyle.width > 0 {
                onFrame?(build(nextStyle, visible))
              }
            }
          }
        }
        if receiving == nil {
          // Wait for arrival off the layout worker. Projection stays on this
          // worker so frame deltas and local commands cannot overtake each other.
          receiving = TranscriptRequest(ready: ready) {
            try TranscriptNative.call([
              "operation": "wait", "watchId": watch,
            ]) as? [String: Any] ?? [:]
          }
        }
      } catch {
        receiving = nil
        if let id = watch {
          closeWatch(id)
          watch = nil
          setWatch(nil)
        }
        // A dropped watch and an older desktop both keep working through reads.
        lock.lock()
        let stillActive = active && running
        lock.unlock()
        guard stillActive else { return true }
        if reading == nil {
          let params: [String: Any] = ["conversationId": configuration["conversationId"] ?? ""]
          reading = TranscriptRequest(ready: ready) { try exchange("conversation.read", params) }
        }
      }
      wait(after: revision)
      return true
    }
    // A long-lived DispatchQueue block needs a pool per iteration, otherwise
    // Foundation's temporary JSON/text objects survive for the entire watch.
    while autoreleasepool(invoking: iterate) {}
  }

  private func setWatch(_ id: Int?) {
    lock.lock()
    watchID = id
    lock.unlock()
  }
  private func connectionInput(_ operation: String) -> [String: Any] {
    [
      "operation": operation, "identity": configuration["identity"] ?? [:],
      "pin": configuration["pin"] ?? "", "addresses": configuration["addresses"] ?? [],
    ]
  }
  private func request(_ method: String, _ params: [String: Any]) -> [String: Any] {
    ["version": 1, "id": UUID().uuidString, "method": method, "params": params]
  }
}
