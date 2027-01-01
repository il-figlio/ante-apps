import { MAX_ROAM_REQUEST, type RoamAppearance } from "./roamSchema";

type Change = Partial<RoamAppearance>;

// Match an entire instruction, never keywords inside a longer request.
const phrase = (pattern: string) => new RegExp(`^(?:${pattern})$`);

// "wider chats", "make the chat wider", "widen my chat".
function describe(noun: string, quality: string, verb?: string) {
  const subject = `(?:${noun})`;
  const value = `(?:${quality})`;
  return phrase(
    `${value} ${subject}|${subject} (?:to (?:be )?)?${value}` +
      (verb ? `|(?:${verb}) ${subject}` : ""),
  );
}

const chat = "(?:chats?|conversations?|threads?)(?: area| column)?";
const text = "(?:(?:chat|message) )?(?:text|fonts?)(?: size)?";
const spacing = "(?:(?:chat|message|row|line) )?(?:spacing|gaps?)";
const composer =
  "composer|(?:message|chat|input|text) (?:box|field)|(?:message |chat )?input";
const sidebar = "side ?bar|side panel";
const files = "files|file (?:tree|browser|explorer)";
const defaults = "standard|normal|default";

function dock(side: "left" | "right") {
  return phrase(
    `(?:(?:put|place|move|dock) )?(?:${sidebar}) (?:(?:on|to) )?${side}(?: side)?|${side} (?:${sidebar})`,
  );
}

type Layout = Pick<RoamAppearance, "width" | "pin">;
const wider = (current: Layout): Change => ({
  width: current.width === "reading" ? "wide" : "full",
});
const narrower = (current: Layout): Change => ({
  width: current.width === "full" ? "wide" : "reading",
});
const unpin =
  (shortcut: "files" | "inbox") =>
  (current: Layout): Change => ({
    pin: current.pin === shortcut ? "none" : current.pin,
  });

const rules: readonly [RegExp, Change | ((current: Layout) => Change)][] = [
  [
    /^(?:reading mode|reading layout|easier to read)$/,
    { width: "reading", text: "large", spacing: "roomy" },
  ],
  [
    /^code review (?:mode|layout)$/,
    { width: "wide", tabs: "compact", pin: "files" },
  ],
  [
    /^writing (?:mode|layout)$/,
    { width: "reading", spacing: "roomy", composer: "tall" },
  ],
  [describe(chat, "wide"), { width: "wide" }],
  [describe(chat, "wider|broader", "widen|expand"), wider],
  [
    phrase(`give ${chat} more (?:space|room)|more (?:space|room) for ${chat}`),
    wider,
  ],
  [describe(chat, "narrower", "narrow"), narrower],
  [describe(chat, "narrow|reading width"), { width: "reading" }],
  [describe(chat, "full width"), { width: "full" }],
  [/^(?:chat width (?:to )?full|full width)$/, { width: "full" }],
  [
    describe(
      spacing,
      "tight|tighter|compact|less|denser",
      "tighten|reduce|decrease",
    ),
    { spacing: "compact" },
  ],
  [
    describe(spacing, "roomy|roomier|looser|more|relaxed", "loosen|increase"),
    { spacing: "roomy" },
  ],
  [
    /^more (?:space|room) between (?:messages|lines|rows)$/,
    { spacing: "roomy" },
  ],
  [/^less space between (?:messages|lines|rows)$/, { spacing: "compact" }],
  [
    describe(text, "large|larger|big|bigger", "enlarge|increase"),
    { text: "large" },
  ],
  [
    describe(text, defaults + "|smaller", "shrink|decrease|reduce|reset"),
    { text: "standard" },
  ],
  [
    phrase(`(?:${chat}|${text}) easier to read`),
    { text: "large", spacing: "roomy" },
  ],
  [
    describe(
      "tabs?|tab bar",
      "compact|small|smaller|narrow|narrower",
      "shrink|compact",
    ),
    { tabs: "compact" },
  ],
  [
    describe("tabs?|tab bar", defaults + "|larger", "reset"),
    { tabs: "standard" },
  ],
  [
    describe(composer, "tall|taller|larger|bigger", "enlarge|expand"),
    { composer: "tall" },
  ],
  [
    describe(composer, defaults + "|shorter|smaller", "shrink|reset"),
    { composer: "standard" },
  ],
  [dock("left"), { sidebar: "left" }],
  [dock("right"), { sidebar: "right" }],
  [phrase(`pin (?:${files})(?: to sidebar)?`), { pin: "files" }],
  [/^pin inbox(?: to sidebar)?$/, { pin: "inbox" }],
  [/^unpin files$/, unpin("files")],
  [/^unpin inbox$/, unpin("inbox")],
  [
    /^(?:unpin shortcut|(?:clear|remove) (?:pin|pinned shortcut))$/,
    { pin: "none" },
  ],
];

/** Explicit Customize requests only. Leave ambiguous or mixed requests to Ante. */
export function matchRoamRequest(
  request: string,
  current: Layout = { width: "reading", pin: "none" },
): Change | null {
  if (!request || request.length > MAX_ROAM_REQUEST) return null;
  const words = request
    .toLowerCase()
    .replace(/\b(?:the|a|my)\b/g, " ")
    .replace(/\bfull-width\b/g, "full width")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?]$/, "")
    .replace(
      /^(?:(?:can|could|would) you|i want|i would like|i['’]d like) /,
      "",
    )
    .replace(/ please$/, "");
  const result: Change = {};
  const clauses = words.split(
    /[,;] *(?:and )?(?:then )?|\band (?:then )?|\bthen |&/,
  );
  for (const part of clauses) {
    const clause = part
      .trim()
      .replace(/^please /, "")
      .replace(/^(?:make|set|use) /, "");
    const match = rules.find(([pattern]) => pattern.test(clause));
    if (!match) return null;
    const change =
      typeof match[1] === "function" ? match[1](current) : match[1];
    for (const key of Object.keys(change) as (keyof Change)[]) {
      if (key in result && result[key] !== change[key]) return null;
    }
    Object.assign(result, change);
  }
  return result;
}
