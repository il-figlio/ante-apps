import { ensureAnteRegistered } from "../providers/ante/anteAdapter";
import { ensureClaudeRegistered } from "../providers/claude/claudeAdapter";
import { ensureCodexRegistered } from "../providers/codex/codexAdapter";
import { ensureCursorRegistered } from "../providers/cursor/cursorAdapter";
import { ensureGrokRegistered } from "../providers/grok/grokAdapter";
import { ensureHermesRegistered } from "../providers/hermes/hermesAdapter";
import { ensureOpenCodeRegistered } from "../providers/opencode/opencodeAdapter";
import { ensureAntigravityRegistered } from "../providers/antigravity/antigravityAdapter";
import { ensureDevinRegistered } from "../providers/devin/devinAdapter";

/** Register all live harness adapters. Idempotent. Not Pi, omp and fx (`retiredHarnesses.ts`). */
export function registerBuiltinHarnesses(): void {
  ensureAnteRegistered();
  ensureClaudeRegistered();
  ensureCursorRegistered();
  ensureCodexRegistered();
  ensureGrokRegistered();
  ensureOpenCodeRegistered();
  ensureHermesRegistered();
  ensureAntigravityRegistered();
  ensureDevinRegistered();
}
