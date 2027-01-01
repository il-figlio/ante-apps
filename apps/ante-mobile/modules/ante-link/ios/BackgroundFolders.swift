import Foundation

/// The project-background folders "Forget this desktop" erases: `Documents/backgrounds/<pin>/` (picked
/// photos) and `Caches/background-dither/<pin>/` (their renders), under the same document and cache
/// directories expo-file-system uses. Expo's `Directory.exists` is also false when a folder can't be read,
/// so absence is decided here with TranscriptCache's file-state check: only "not found" is missing; a
/// folder that can't be inspected is never reported as erased.
enum BackgroundFolders {
  static func roots(documents: URL, caches: URL) -> [URL] {
    [
      documents.appendingPathComponent("backgrounds", isDirectory: true),
      caches.appendingPathComponent("background-dither", isDirectory: true),
    ]
  }
  /// `erased` only when both of the desktop's folders are confirmed gone. `legacyKept` counts the older,
  /// unscoped files at the top of the two folders, and is absent when they could not be counted.
  static func erase(_ pin: String, documents: URL, caches: URL) -> [String: Any] {
    guard TranscriptCache.isPin(pin) else { return ["erased": false] }
    var erased = true
    var legacyKept: Int? = 0
    for root in roots(documents: documents, caches: caches) {
      if !TranscriptCache.remove(root.appendingPathComponent(pin, isDirectory: true)) { erased = false }
      switch TranscriptCache.presence(root) {
      case .missing: continue
      case .unknown: legacyKept = nil
      case .present:
        guard
          let entries = try? FileManager.default.contentsOfDirectory(
            at: root, includingPropertiesForKeys: [.isRegularFileKey])
        else {
          legacyKept = nil
          continue
        }
        let files = entries.filter {
          (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) ?? false
        }.count
        legacyKept = legacyKept.map { $0 + files }
      }
    }
    var result: [String: Any] = ["erased": erased]
    if let legacyKept { result["legacyKept"] = legacyKept }
    return result
  }
}
