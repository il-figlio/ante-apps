package expo.modules.antelink

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class AnteLinkModule : Module() {
  companion object { init { System.loadLibrary("ante_desktop_mobile_link") } }
  private external fun nativeCall(input: String): String
  override fun definition() = ModuleDefinition {
    Name("AnteLink")
    AsyncFunction("execute") { input: String -> nativeCall(input) }
  }
}
