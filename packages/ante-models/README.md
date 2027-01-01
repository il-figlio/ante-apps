# @ante/models

An open, curated registry of AI models: a proper display name, a one-line summary and orchestration
guidance for each model, plus the lookup that maps any harness's raw model id to its entry. Source only,
no dependencies, no build step. Apps import it as `@ante/models` through a path alias (see
`apps/ante-desktop/tsconfig.json`, `vite.config.ts` and `vitest.config.ts`).

Harness catalogs often return bare ids (`gpt-6.1-sol`, `ante:openai~me~gpt-6.1-sol`). The registry lets
an app show "GPT-6.1 Sol" with a short line on what it is good for, and lets an orchestrating model pick
workers from facts instead of guessing.

## API

| Export | What it does |
|---|---|
| `MODEL_ENTRIES` | The curated entries (`src/entries.ts`). |
| `findModelEntry(rawId, entries?)` | The entry for a raw id from any harness, or `undefined`. |
| `modelKey(rawId)` | The normalized key `findModelEntry` compares. |
| `validateEntries(entries)` | Every problem as one line; an empty array means valid. |
| `modelGuide(entries)` | Compact prompt text, one line per entry. |
| `MODEL_PROVIDERS` | Provider id to display name. Logos belong to the apps, not here. |

### How ids are matched

`modelKey` lowercases the id, drops a harness prefix up to the first `:` (`claude:`, `ante:`), keeps
the text after the last `~` (Ante ids are `ante:<provider>~<credential>~<model>`) and after the last `/`
(gateway ids such as `anthropic/claude-opus-5.5`), drops a trailing bracket suffix (`[1m]`,
`[effort=high]`) and a trailing date stamp (`-20261017`, `-2026-10-17`, `-1017`), and turns `.` and `_`
into `-`. An entry matches when its `id` or one of its `aliases` has the same key. Claude Code's short
ids (`opus-5-5`) also match `claude-` plus the key.

Nothing else is stripped: `gpt-6.2-sol-pro` never matches `gpt-6.2-sol`, and the reverse. A variant
that is a different model (pro, mini, fast) needs its own entry.

## Fields

| Field | Required | Rule |
|---|---|---|
| `id` | yes | The vendor's API id, lowercase. Unique. |
| `aliases` | no | Other spellings of the same model. No two ids or aliases in the registry may share a key. |
| `name` | yes | Display name, e.g. "Claude Opus 5.5". |
| `shortName` | no | For tight spaces. |
| `provider` | yes | One of the ids in `src/providers.ts`. |
| `summary` | yes | One line, at most 48 characters. Shown under the name in pickers. |
| `description` | yes | At most 240 characters. |
| `bestFor` | yes | One to four task words from the vocabulary below. |
| `cautions` | yes | Zero to three, each at most 60 characters: known weaknesses a planner should weigh. |
| `input` | yes | Any of `text`, `image`, `audio`, `video`. |
| `contextWindow` | no | Tokens, a positive integer. |
| `openWeights` | no | `true` when the weights are published. |
| `costTier` | no | 1-4, see below. |
| `released` | no | `YYYY-MM`. |
| `sources` | yes | At least one `https` URL. |
| `reviewed` | yes | `YYYY-MM-DD` the entry was last checked against its sources. |

### Cost tiers

From the vendor's published output price per million tokens (standard tier, no batch or cache
discounts):

| Tier | Output $/MTok | Guide |
|---|---|---|
| 1 | up to $2 | `$` |
| 2 | up to $10 | `$$` |
| 3 | up to $30 | `$$$` |
| 4 | over $30 | `$$$$` |

Leave `costTier` out when no price is published (for example, a model only offered inside a
subscription).

### Task vocabulary

| Task | Meaning |
|---|---|
| `planning` | Breaking a request into steps and choosing who does what. |
| `architecture` | Designing systems, interfaces and large refactors. |
| `implementation` | Writing and changing code to a clear spec. |
| `front-end` | UI code, layout and styling. |
| `code-review` | Finding bugs and risks in a diff. |
| `debugging` | Reproducing and fixing failures. |
| `search` | Finding code or facts quickly. |
| `subagent` | Cheap, fast delegated work with a narrow scope. |
| `long-context` | Reading very large inputs in one pass. |
| `vision` | Understanding screenshots, diagrams and images. |
| `writing` | Prose: docs, messages, summaries. |
| `math` | Quantitative reasoning and proofs. |
| `data` | Tables, SQL and analysis. |
| `agentic` | Long multi-step tool use with little supervision. |

## Contributing

- Write every summary, description and caution in your own words. Never copy text from another
  product's model picker, a vendor's marketing copy or a third-party leaderboard.
- Every fact (context window, price, release month, input types, open weights) must be backed by a URL
  in `sources`, preferably the vendor's own model page or pricing page. Leave a field out rather than
  guess.
- Judgements in `bestFor` and `cautions` must be supportable from the cited sources (vendor guidance,
  published evaluations); keep them short and neutral.
- Update `reviewed` whenever you check an entry again, even if nothing changed.
- Run the tests: `apps/ante-desktop/node_modules/.bin/vitest run --root packages/ante-models`.
  `validateEntries(MODEL_ENTRIES)` must be empty.
