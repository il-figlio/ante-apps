/**
 * Plain-text model routing for Delegate (pure, IO-free).
 *
 * The user may write routing rules per project ("tests and docs: a fast
 * model; migrations: the strongest one"). The lead reads them when it
 * proposes a plan and picks each task's model by the first source that
 * applies:
 *
 *   1. a model the user names in the request,
 *   2. the routing rules,
 *   3. the roster's default worker,
 *   4. the composer's model (the lead's own).
 *
 * The lead reports which source it used per task (`decidedBy`). What can be
 * checked is checked: a model "named in the request" must appear in it, the
 * default worker and the composer's model must match exactly, and "rules"
 * needs rules. A claim that does not hold is relabelled with a note rather
 * than rejecting the plan, so the card always says honestly where a model
 * came from. Whether a model actually follows the rules' prose cannot be
 * checked here; the card shows the label so the user can judge.
 *
 * With no rules nothing changes for the lead: the planning prompt is the one
 * it always was, and the label is inferred ("Lead's choice" for a model none
 * of the other sources explain).
 */

/** Same limit as the composer stores per project; longer text is cut. */
export const MAX_ROUTING_RULES_CHARS = 4000;
/** A lead's note per task, shown on the card. */
export const MAX_DECISION_NOTE_CHARS = 200;

/** The routing order the lead must follow, highest first. */
export const ROUTED_SOURCES = ["request", "rules", "roster", "composer"] as const;
export type RoutedSource = (typeof ROUTED_SOURCES)[number];
/**
 * Where a task's model came from: one of the routed sources, the lead's own
 * judgement (only when there are no rules), or the user's edit on the card.
 */
export type ModelSource = RoutedSource | "lead" | "user";
export const MODEL_SOURCES: readonly ModelSource[] = [...ROUTED_SOURCES, "lead", "user"];

export const MODEL_SOURCE_LABEL: Record<ModelSource, string> = {
  request: "Named in your request",
  rules: "Routing rules",
  roster: "Default worker",
  composer: "Composer model",
  lead: "Lead's choice",
  user: "Changed by you",
};

type Target = { harness: string; model: string };
type Choice = Target & { name: string };

export type RoutingContext = {
  request: string;
  rules: string;
  defaultWorker?: Target;
  composer?: Target;
  choices: readonly Choice[];
};

export function isModelSource(value: unknown): value is ModelSource {
  return typeof value === "string" && (MODEL_SOURCES as readonly string[]).includes(value);
}

/** Trimmed rules text, line endings normalized, capped; anything else is "". */
export function normalizeRoutingRules(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n?/g, "\n").trim().slice(0, MAX_ROUTING_RULES_CHARS).trim();
}

function sameTarget(a: Target | undefined, b: Target | undefined): boolean {
  return !!a && !!b && a.harness === b.harness && a.model === b.model;
}

const WORD = /[a-z0-9_-]/;

/** `needle` occurs in `text` as a whole token (ids such as "gpt-6" or names such as "sonnet 4.5"). */
function mentions(text: string, needle: string): boolean {
  if (needle.length < 3) return false;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const before = at === 0 ? "" : text[at - 1];
    const after = text[at + needle.length] ?? "";
    const next = text[at + needle.length + 1] ?? "";
    const leftOk = !before || !(WORD.test(before) || before === ".");
    const rightOk = !after || !(WORD.test(after) || (after === "." && WORD.test(next)));
    if (leftOk && rightOk) return true;
  }
  return false;
}

/** True when the request names this model by its id or its catalog name. */
export function namedInRequest(request: string, target: Target, choices: readonly Choice[]): boolean {
  const text = request.toLowerCase();
  const name = choices.find((choice) => sameTarget(choice, target))?.name;
  return [target.model, name]
    .filter((value): value is string => !!value)
    .some((value) => mentions(text, value.toLowerCase()));
}

const MISMATCH: Record<Exclude<ModelSource, "user">, string> = {
  request: "The lead said the request names this model, but it does not.",
  rules: "The lead cited the routing rules, but none are set.",
  roster: "The lead cited the default worker, but this is not it.",
  composer: "The lead cited the composer's model, but this is not it.",
  lead: "The lead chose freely although routing rules are set.",
};

/**
 * The source to show for one task the lead proposed: its claim when the
 * claim holds, otherwise the first source the evidence supports, with a note
 * saying the claim was corrected. `decisionNote` is the lead's own note.
 */
export function resolveModelSource(
  task: Target & { decidedBy?: unknown; decisionNote?: unknown },
  context: RoutingContext,
): { decidedBy: ModelSource; decisionNote?: string } {
  const hasRules = context.rules.length > 0;
  const holds: Record<Exclude<ModelSource, "user">, boolean> = {
    request: namedInRequest(context.request, task, context.choices),
    rules: hasRules,
    roster: sameTarget(task, context.defaultWorker),
    composer: sameTarget(task, context.composer),
    lead: !hasRules,
  };
  const leadNote =
    typeof task.decisionNote === "string" && task.decisionNote.trim()
      ? task.decisionNote.trim().slice(0, MAX_DECISION_NOTE_CHARS)
      : undefined;
  const claim =
    isModelSource(task.decidedBy) && task.decidedBy !== "user" ? task.decidedBy : undefined;
  if (claim && holds[claim]) return { decidedBy: claim, ...(leadNote ? { decisionNote: leadNote } : {}) };
  // Checkable sources first; "rules" can only be taken on trust.
  const inferred: ModelSource = holds.request
    ? "request"
    : holds.roster
      ? "roster"
      : holds.composer
        ? "composer"
        : hasRules
          ? "rules"
          : "lead";
  const note = [claim ? MISMATCH[claim] : undefined, leadNote].filter(Boolean).join(" ");
  return { decidedBy: inferred, ...(note ? { decisionNote: note } : {}) };
}

function describe(target: Target): string {
  return `harness ${JSON.stringify(target.harness)}, model ${JSON.stringify(target.model)}`;
}

/** Planning-prompt lines for the rules; none when there are no rules. */
export function routingPromptLines(input: {
  rules: string;
  defaultWorker?: Target;
  composer?: Target;
}): string[] {
  if (!input.rules) return [];
  const steps = [
    "(1) a model the user names for that work in <user_request>",
    "(2) the user's routing rules in <routing_rules>",
    input.defaultWorker
      ? `(3) the default worker (${describe(input.defaultWorker)})`
      : "(3) the default worker (none is set; skip this step)",
    input.composer ? `(4) your own model (${describe(input.composer)})` : "(4) your own model",
  ];
  return [
    `Model routing: choose each task's harness and model by the first source that applies, in this order: ${steps.join("; ")}. Follow the routing rules over your own preferences about cost or capability. If a rule calls for a model that is not in <available_models>, skip that rule, use the next source, and say so in "decisionNote".`,
    'For every task set "decidedBy" to "request", "rules", "roster" or "composer" for the source you used, and add a short "decisionNote" when you skipped a source or the choice is not obvious.',
    `<routing_rules>\n${input.rules}\n</routing_rules>`,
  ];
}

/** Appended to a catalog error so the repair turn falls back instead of guessing. */
export function routingCatalogHint(rules: string): string {
  return rules
    ? ' If the routing rules call for a model that is not available, use the next source in the routing order and say so in "decisionNote".'
    : "";
}

/**
 * What a Delegate run keeps so workers the lead adds mid-run follow the same
 * routing as the approved plan: the original request, the rules, the default
 * worker (with its effort / reasoning) and the composer's model.
 */
export type RunRouting = {
  request: string;
  rules?: string;
  defaultWorker?: Target & { modelSettings: Record<string, string> };
  composer?: Target;
};

/** Context for `resolveModelSource` from a run's routing. */
export function runRoutingContext(routing: RunRouting | undefined, choices: readonly Choice[]): RoutingContext {
  return {
    request: routing?.request ?? "",
    rules: normalizeRoutingRules(routing?.rules),
    defaultWorker: routing?.defaultWorker,
    composer: routing?.composer,
    choices,
  };
}

/**
 * The model for a worker the lead delegates mid-run.
 *
 * With a model given, it must be permitted; its source is resolved like a
 * plan task's (the lead's `decidedBy` claim, checked). Without one, the app
 * fills it in by the routing order it can apply itself: the default worker,
 * then the composer's model (each only when permitted and, if the lead named
 * a harness, on that harness), then the first permitted model of the named
 * harness. Rules cannot be applied by the app; the lead applies them by
 * naming a model. A default worker's effort / reasoning carries over when
 * its model is used and the lead set none.
 */
export function chooseDelegatedModel(input: {
  harness?: string;
  model?: string;
  decidedBy?: unknown;
  decisionNote?: unknown;
  permitted: readonly Choice[];
  routing?: RunRouting;
}):
  | { ok: true; harness: string; model: string; modelSettings?: Record<string, string>; decidedBy: ModelSource; decisionNote?: string }
  | { ok: false; error: string } {
  const { permitted, routing } = input;
  const onHarness = (target: Target | undefined) =>
    !!target &&
    (!input.harness || target.harness === input.harness) &&
    permitted.some((choice) => sameTarget(choice, target));
  const listed = (items: readonly Choice[]) => items.map((c) => `${c.harness}/${c.model}`).join(", ") || "none available";
  let target: Target;
  let claim: unknown = input.decidedBy;
  if (input.model) {
    const matches = permitted.filter(
      (choice) => choice.model === input.model && (!input.harness || choice.harness === input.harness),
    );
    const harnesses = [...new Set(matches.map((choice) => choice.harness))];
    if (harnesses.length !== 1)
      return {
        ok: false,
        error: harnesses.length
          ? `Model "${input.model}" exists on several harnesses (${harnesses.join(", ")}); set "harness" too.`
          : `Choose a model ID returned by list${
              input.harness
                ? ` for ${input.harness}: ${permitted.filter((c) => c.harness === input.harness).map((c) => c.model).join(", ") || "none available"}`
                : `: ${listed(permitted)}`
            }.${routingCatalogHint(normalizeRoutingRules(routing?.rules))}`,
      };
    target = { harness: harnesses[0], model: input.model };
  } else if (onHarness(routing?.defaultWorker)) {
    target = routing!.defaultWorker!;
    claim = "roster";
  } else if (onHarness(routing?.composer)) {
    target = routing!.composer!;
    claim = "composer";
  } else {
    const first = permitted.find((choice) => !input.harness || choice.harness === input.harness);
    if (!first)
      return { ok: false, error: `No model is available${input.harness ? ` for ${input.harness}` : ""}; choose one returned by list: ${listed(permitted)}.` };
    target = first;
    claim = undefined;
  }
  const source = resolveModelSource(
    { ...target, decidedBy: claim, decisionNote: input.decisionNote },
    runRoutingContext(routing, permitted),
  );
  const inherited =
    routing?.defaultWorker && sameTarget(target, routing.defaultWorker) && Object.keys(routing.defaultWorker.modelSettings).length
      ? { ...routing.defaultWorker.modelSettings }
      : undefined;
  return {
    ok: true,
    harness: target.harness,
    model: target.model,
    ...(inherited ? { modelSettings: inherited } : {}),
    ...source,
  };
}

/** Lead-prompt lines for a running Delegate run; none when there are no rules. */
export function runRoutingPromptLines(routing: RunRouting | undefined): string[] {
  const rules = normalizeRoutingRules(routing?.rules);
  if (!rules) return [];
  return [
    `When you delegate a new task, choose its model in this order: a model the user named for that work, then the routing rules below, then the default worker${routing?.defaultWorker ? ` (${describe(routing.defaultWorker)})` : " (none is set)"}, then your own model${routing?.composer ? ` (${describe(routing.composer)})` : ""}. Set "decidedBy" ("request", "rules", "roster" or "composer") on delegate, and a short "decisionNote" when you skipped a rule whose model list does not offer. If you omit "model", the app uses the default worker, then your own model.`,
    `<routing_rules>\n${rules}\n</routing_rules>`,
  ];
}
