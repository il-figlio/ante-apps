import ExpoModulesCore
import AnteLinkCore

public class AnteLinkModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AnteLink")
    Constant("nativeTranscriptVersion") { 1 }
    Constant("typingPostureVersion") { 1 }
    // 2: the mask can come from JS (maskSize, palette, mask). 1 had the Antigma mark only.
    Constant("materializeMarkVersion") { 2 }
    Constant("logoFieldVersion") { 1 }
    // 1: per-desktop transcript snapshots that "Forget this desktop" can close and erase.
    Constant("transcriptCacheVersion") { 1 }
    // 1: the app lock and privacy cover, in a window above every screen, sheet and alert.
    // 2: once armed it also goes up natively when the app stops being active, before JS hears of it.
    Constant("appCoverVersion") { 2 }
    Events("onAppCoverUnlock")
    // 1: how long the app was in the background, timed natively for the app lock (TimeAway.swift).
    Constant("timeAwayVersion") { 1 }
    OnCreate {
      TimeAway.shared.start()
      AppCover.shared.start()
    }
    Function("takeTimeAway") { () -> Double? in TimeAway.shared.take() }
    AsyncFunction("setAppCover") { (state: AppCoverState) in
      AppCover.shared.set(state) { [weak self] in self?.sendEvent("onAppCoverUnlock", [:]) }
    }.runOnQueue(.main)
    AsyncFunction("transcriptCacheOpen") { (pin: String) in
      if TranscriptCache.isPin(pin) { TranscriptCache.open(pin) }
    }
    AsyncFunction("transcriptCacheErase") { (pin: String, conversations: [String]) -> [String: Any] in
      guard TranscriptCache.isPin(pin) else { return ["erased": false, "legacyKept": 0] }
      return TranscriptCache.erase(pin, conversations: conversations)
    }.runOnQueue(.global(qos: .userInitiated))
    // 1: the project-background folders, erased with a file-state check that tells "not found" from
    // "can't be read" (BackgroundFolders.swift).
    Constant("backgroundFoldersVersion") { 1 }
    AsyncFunction("backgroundFoldersErase") { (pin: String) -> [String: Any] in
      guard let documents = self.appContext?.config.documentDirectory,
        let caches = self.appContext?.config.cacheDirectory
      else { return ["erased": false] }
      return BackgroundFolders.erase(pin, documents: documents, caches: caches)
    }.runOnQueue(.global(qos: .userInitiated))
    View(NativeTranscriptView.self) {
      Events("onStatus", "onAction", "onScrollState")
      Prop("configuration") { (view: NativeTranscriptView, value: String) in
        view.setConfiguration(value)
      }
      Prop("pending") { (view: NativeTranscriptView, value: String) in view.setPending(value) }
      Prop("appearance") { (view: NativeTranscriptView, value: String) in view.setAppearance(value)
      }
      Prop("active") { (view: NativeTranscriptView, value: Bool) in view.setActive(value) }
      Prop("topInset") { (view: NativeTranscriptView, value: Double) in view.setInsets(top: value) }
      Prop("bottomInset") { (view: NativeTranscriptView, value: Double) in
        view.setInsets(bottom: value)
      }
      Prop("composerExtra") { (view: NativeTranscriptView, value: Double) in
        view.setInsets(extra: value)
      }
      Prop("keyboardOffset") { (view: NativeTranscriptView, value: Double) in
        view.setInsets(keyboardOffset: value)
      }
      OnViewDidUpdateProps { (view: NativeTranscriptView) in view.updateProps() }
      AsyncFunction("scrollToEnd") { (view: NativeTranscriptView) in view.jumpToEnd() }
      AsyncFunction("selectText") { (view: NativeTranscriptView, text: String) in
        view.selectText(text)
      }
    }
    View(TypingPostureView.self) {
      Events("onEnterTypingPosture")
      Prop("enabled") { (view: TypingPostureView, value: Bool) in view.enabled = value }
      OnViewDidUpdateProps { (view: TypingPostureView) in view.updatePosture() }
    }
    View(MaterializeMarkView.self) {
      Prop("reduceMotion") { (view: MaterializeMarkView, value: Bool) in view.reduceMotion = value }
      Prop("duration") { (view: MaterializeMarkView, value: Double) in view.duration = value }
      Prop("maskSize") { (view: MaterializeMarkView, value: Int) in view.maskSize = value }
      Prop("palette") { (view: MaterializeMarkView, value: [String]) in view.palette = value }
      Prop("mask") { (view: MaterializeMarkView, value: String) in view.maskCells = value }
      OnViewDidUpdateProps { (view: MaterializeMarkView) in view.applySprite() }
    }
    View(LogoFieldView.self) {
      Prop("reduceMotion") { (view: LogoFieldView, value: Bool) in view.reduceMotion = value }
      Prop("still") { (view: LogoFieldView, value: Bool) in view.still = value }
      Prop("sprite") { (view: LogoFieldView, value: [String]) in view.sprite = value }
      Prop("hues") { (view: LogoFieldView, value: [String]) in view.hues = value }
      Prop("metrics") { (view: LogoFieldView, value: [Double]) in view.metrics = value }
      OnViewDidUpdateProps { (view: LogoFieldView) in view.rebuild() }
    }
    AsyncFunction("hideScrollEdgeEffects") { (testID: String) -> Bool in
      MainActor.assumeIsolated { ScrollEdgeEffects.hide(testID: testID) }
    }.runOnQueue(.main)
    AsyncFunction("execute") { (input: String) -> String in
      return input.withCString { pointer in
        guard let output = ante_link_call(pointer) else {
          return "{\"ok\":false,\"error\":\"Native connection failed\"}"
        }
        defer { ante_link_free(output) }
        return String(cString: output)
      }
    }.runOnQueue(.global(qos: .userInitiated))
  }
}
