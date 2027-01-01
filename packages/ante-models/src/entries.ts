import type { ModelEntry } from "./types";

/**
 * The registry. Every entry is curated and sourced: written in our own words,
 * every fact backed by a URL in `sources`, and `reviewed` updated whenever it
 * is checked again. See README.md for the fields and contribution rules;
 * `validateEntries(MODEL_ENTRIES)` must stay empty (validate.test.ts).
 * `costTier` follows the published output price per million tokens. The
 * comment above an entry records what its sources leave uncertain.
 */
export const MODEL_ENTRIES: readonly ModelEntry[] = [
  // Released 2026-09-22. Anthropic lists typical uses as multihour autonomous coding agents, large-scale
  // refactoring, complex systems engineering, vision-heavy workflows and computer use. code-review rests on an
  // early-tester quote in the launch post (72% of known bugs caught at lowest effort) plus Anthropic's statement
  // about code review; treat it as medium-strength. Artificial Analysis ranked Opus 5.5 (max) first on its Coding
  // Agent Index as of 2026-10-28. Default effort is medium. Fast mode costs $8/$40 per MTok. Cache reads are
  // $0.20/MTok.
  {
    "id": "claude-opus-5-5",
    "name": "Claude Opus 5.5",
    "shortName": "Opus 5.5",
    "provider": "anthropic",
    "summary": "Long agentic coding runs and knowledge work",
    "description": "Anthropic's suggested starting model, aimed at multi-hour coding agents, large refactors and migrations, and systems work. Thinking cannot be switched off, and most security-testing requests are rerouted to Opus 4.8.",
    "bestFor": [
      "agentic",
      "implementation",
      "architecture",
      "code-review"
    ],
    "cautions": [
      "Thinking is always on",
      "Most cyber tasks fall back to Opus 4.8"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1000000,
    "costTier": 3,
    "released": "2026-09",
    "sources": [
      "https://platform.claude.com/docs/en/models/opus-5-5/overview",
      "https://platform.claude.com/docs/en/models/overview",
      "https://www.anthropic.com/claude-opus-5-5",
      "https://artificialanalysis.ai/articles/gemini-4-carbon-new-number-1"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-09-28. front-end rests on the launch post's statements that testers found it has a knack for
  // design and adds polish to user interfaces. Anthropic halved its cache-read price to $0.10/MTok at the Haiku
  // 5.5 launch. Thinking is on by default; the lowest setting is between_tools. Comparative latency is listed as
  // Fast.
  {
    "id": "claude-sonnet-5-5",
    "name": "Claude Sonnet 5.5",
    "shortName": "Sonnet 5.5",
    "provider": "anthropic",
    "summary": "Well-scoped coding, docs and everyday agents",
    "description": "Faster and cheaper than Opus 5.5 and close to it on several coding and knowledge-work benchmarks. Good for bug fixes, targeted code and polished documents, but Anthropic says Opus 5.5 is clearly better at open-ended work.",
    "bestFor": [
      "implementation",
      "debugging",
      "front-end",
      "writing"
    ],
    "cautions": [
      "Weaker than Opus 5.5 on open-ended work",
      "High-risk cyber tasks fall back to Sonnet 5",
      "Rejects temperature/top_p/top_k"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1000000,
    "costTier": 2,
    "released": "2026-09",
    "sources": [
      "https://platform.claude.com/docs/en/models/sonnet-5-5/overview",
      "https://platform.claude.com/docs/en/models/overview",
      "https://www.anthropic.com/claude-sonnet-5-5"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-10-07. The listed price applies to prompts up to 100,000 tokens. Prompts over 100,000 tokens
  // cost $0.50 input and $2.50 output per MTok for the whole request. The launch post also positions it for
  // browser and computer use and for live customer support, but those do not map to a bestFor value. It uses the
  // newer tokenizer, which counts about 30% more tokens than Haiku 4.5 for the same text.
  {
    "id": "claude-haiku-5-5",
    "name": "Claude Haiku 5.5",
    "shortName": "Haiku 5.5",
    "provider": "anthropic",
    "summary": "Cheap, fast subagent and high-volume tasks",
    "description": "Anthropic's fastest and cheapest current model, for classification, extraction, routing, summaries and subagent work. Anthropic says Sonnet 5.5 and Opus 5.5 remain better for complex agentic coding.",
    "bestFor": [
      "subagent",
      "data"
    ],
    "cautions": [
      "Not for complex agentic coding",
      "Prices rise 5x for prompts over 100K tokens"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1000000,
    "costTier": 1,
    "released": "2026-10",
    "sources": [
      "https://platform.claude.com/docs/en/models/haiku-5-5/overview",
      "https://platform.claude.com/docs/en/about-claude/pricing",
      "https://www.anthropic.com/claude-haiku-5-5"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-11-09. planning and architecture rest on launch-post tester quotes (it coordinates faster models
  // like an incident commander, plays planner and coordinator roles, and shows staff-engineer-level judgment).
  // math rests on Anthropic's Lean formalization of Fermat's Last Theorem and the physics results. Blocked cyber
  // requests are answered by Opus 4.8 and blocked biology requests by Opus 5. The docs say it requires 30-day
  // retention and is not available under legacy ZDR unless authorized; the launch post says eligible customers can
  // use ZDR through Enterprise Frontier Safeguards. Anthropic says that at High effort it matched Opus 5.5's best
  // FrontierCode score at about half the cost per task, so the per-token gap overstates the per-task gap. Default
  // effort is high.
  {
    "id": "claude-fable-5-2",
    "name": "Claude Fable 5.2",
    "shortName": "Fable 5.2",
    "provider": "anthropic",
    "summary": "Hardest reasoning and long-horizon agent work",
    "description": "Anthropic's most capable generally available model, for hours-long agent sessions, deep research and hard reasoning, and it can coordinate other agents. It costs twice Opus 5.5 per token, and most security work is blocked.",
    "bestFor": [
      "planning",
      "agentic",
      "architecture",
      "math"
    ],
    "cautions": [
      "2x Opus 5.5 per-token price",
      "Cyber and biology requests fall back",
      "30-day data retention by default"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1000000,
    "costTier": 4,
    "released": "2026-11",
    "sources": [
      "https://platform.claude.com/docs/en/models/fable-5-2/overview",
      "https://platform.claude.com/docs/en/models/overview",
      "https://www.anthropic.com/claude-fable-and-mythos-5-2"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-07-24; status Active (legacy), retirement not sooner than 2027-07-24. debugging rests on a
  // launch-post partner quote about root-cause analysis. The writing caution comes from the Opus 5.5 launch post,
  // which says clearer writing addressed common feedback about Opus 5. Reliable knowledge cutoff is May 2026.
  {
    "id": "claude-opus-5",
    "name": "Claude Opus 5",
    "shortName": "Opus 5",
    "provider": "anthropic",
    "summary": "Previous Opus for agentic coding and analysis",
    "description": "Legacy Opus from July 2026 for agentic coding, debugging, computer use and knowledge work. Anthropic recommends moving to Opus 5.5, which costs less per token, runs faster and writes more clearly.",
    "bestFor": [
      "agentic",
      "implementation",
      "debugging"
    ],
    "cautions": [
      "Legacy; superseded by Opus 5.5",
      "Pricier per token than Opus 5.5",
      "Less clear writing than Opus 5.5"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1000000,
    "costTier": 3,
    "released": "2026-07",
    "sources": [
      "https://platform.claude.com/docs/en/models/opus-5/overview",
      "https://www.anthropic.com/news/claude-opus-5",
      "https://www.anthropic.com/claude-opus-5-5"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-06-30; status Active (legacy). The $2/$10 launch price was introductory and is now standard; the
  // planned rise to $3/$15 was cancelled. debugging rests on a launch-post partner quote about root-cause fixes in
  // brownfield code. Sonnet 5.5 reports 70.6% vs 10.3% on Terminal-Bench 4.0 (Anthropic's numbers). Sampling
  // parameters return a 400 error.
  {
    "id": "claude-sonnet-5",
    "name": "Claude Sonnet 5",
    "shortName": "Sonnet 5",
    "provider": "anthropic",
    "summary": "Previous Sonnet for agentic coding and tools",
    "description": "Legacy Sonnet from June 2026 for planning, tool use and autonomous agent work at a lower price than Opus. Sonnet 5.5 costs the same per token and scores much higher on Anthropic's coding benchmarks.",
    "bestFor": [
      "agentic",
      "implementation",
      "debugging"
    ],
    "cautions": [
      "Legacy; superseded by Sonnet 5.5",
      "Older knowledge cutoff (Jan 2026)"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1000000,
    "costTier": 2,
    "released": "2026-06",
    "sources": [
      "https://platform.claude.com/docs/en/models/sonnet-5/overview",
      "https://www.anthropic.com/news/claude-sonnet-5",
      "https://www.anthropic.com/claude-sonnet-5-5"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-06-09; status Active (legacy). The fetched legacy page did not show an input-to-output row, so
  // input modalities come from the launch post's vision claims and Anthropic's lineup-wide statement; treat input
  // as likely but not confirmed on the model page. The launch post said 30-day retention applies to Mythos-class
  // traffic, which covers Fable 5. Knowledge cutoff is Jan 2026.
  {
    "id": "claude-fable-5",
    "name": "Claude Fable 5",
    "shortName": "Fable 5",
    "provider": "anthropic",
    "summary": "Previous Fable for long, complex agent work",
    "description": "Legacy Fable from June 2026 for long, complex work across coding, knowledge work and vision, with strong long-context memory. It costs more per token than Fable 5.2, and its safeguards send some requests to Opus 4.8.",
    "bestFor": [
      "agentic",
      "implementation",
      "vision",
      "long-context"
    ],
    "cautions": [
      "Legacy; superseded by Fable 5.2",
      "Pricier per token than Fable 5.2",
      "Some requests fall back to Opus 4.8"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1000000,
    "costTier": 4,
    "released": "2026-06",
    "sources": [
      "https://platform.claude.com/docs/en/models/fable-5/overview",
      "https://www.anthropic.com/news/claude-fable-5-mythos-5"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-05-28; status Active (legacy). The context window is 1M on the Claude API, Bedrock and Google
  // Cloud but 200K on Microsoft Foundry (claude.com changelog). long-context rests on Anthropic's 'what's new'
  // page (better long-context handling, fewer compactions). Artificial Analysis ranked it first on its
  // Intelligence Index at launch (May 2026); that ranking is now dated. Anthropic uses it as the fallback model
  // for blocked cyber requests on newer models.
  {
    "id": "claude-opus-4-8",
    "name": "Claude Opus 4.8",
    "shortName": "Opus 4.8",
    "provider": "anthropic",
    "summary": "Older Opus for agentic coding and enterprise",
    "description": "Legacy Opus from May 2026 for complex agentic coding and enterprise work, with better long-context handling than Opus 4.7. Anthropic recommends Opus 5.5, which costs less per token and scores higher.",
    "bestFor": [
      "agentic",
      "implementation",
      "long-context"
    ],
    "cautions": [
      "Legacy; superseded by Opus 5.5",
      "Older knowledge cutoff (Jan 2026)"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1000000,
    "costTier": 3,
    "released": "2026-05",
    "sources": [
      "https://platform.claude.com/docs/en/models/opus-4-8/overview",
      "https://docs.anthropic.com/en/about-claude/models/whats-new-claude-4-8",
      "https://claude.com/changelog/claude-opus-4-8",
      "https://artificialanalysis.ai/articles/claude-opus-4-8-analysis-and-benchmarks"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2025-10-15; status Active (legacy). The pinned snapshot id is claude-haiku-4-5-20251001 and claude-
  // haiku-4-5 is Anthropic's alias for it. Anthropic lists retirement as 'not sooner than October 15, 2026', a
  // date already past on 2026-12-14, so it may be retired with notice. Max output is 64K tokens; it uses manual
  // extended thinking and does not support the effort parameter. Reliable knowledge cutoff is Feb 2025.
  {
    "id": "claude-haiku-4-5",
    "name": "Claude Haiku 4.5",
    "shortName": "Haiku 4.5",
    "provider": "anthropic",
    "summary": "Older small model for quick, low-cost tasks",
    "description": "Legacy Haiku from October 2025 with coding close to Sonnet 4 at lower cost and latency, often used for subagents. Haiku 5.5 is cheaper for prompts under 100K tokens and has a 1M-token window.",
    "bestFor": [
      "subagent",
      "implementation"
    ],
    "cautions": [
      "200K-token context window",
      "Past its earliest retirement date"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 200000,
    "costTier": 2,
    "released": "2025-10",
    "sources": [
      "https://platform.claude.com/docs/en/models/haiku-4-5/overview",
      "https://www.anthropic.com/news/claude-haiku-4-5",
      "https://www.anthropic.com/claude-haiku-5-5"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-12-11. Maximum input is 922,000 tokens within the 1,050,000-token window. front-end is mapped
  // from OpenAI's 'visual design', and search from 'research'. Video is supported through a video understanding
  // tool, not as a direct input modality. Above 272K input tokens the whole request is billed at $16 input and $60
  // output per MTok. Persistent reasoning (beta) lets it work on a goal for up to 24 hours per turn. As of
  // 2026-12-11, the Silicon Report benchmark board had no scores for it yet, so bestFor rests on OpenAI's
  // positioning only.
  {
    "id": "gpt-6.3-astra",
    "name": "GPT-6.3 Astra",
    "shortName": "6.3 Astra",
    "provider": "openai",
    "summary": "Hard coding, visual design and research",
    "description": "OpenAI's newest flagship reasoning model for complex coding, visual design and research; it checks its own work and accepts audio. It has OpenAI's top general-model price, and prompts over 272K tokens cost more.",
    "bestFor": [
      "implementation",
      "front-end",
      "search",
      "agentic"
    ],
    "cautions": [
      "Prompts over 272K tokens cost more",
      "Little independent evaluation yet"
    ],
    "input": [
      "text",
      "image",
      "audio"
    ],
    "contextWindow": 1050000,
    "costTier": 4,
    "released": "2026-12",
    "sources": [
      "https://developers.openai.com/api/docs/models/gpt-6.3-astra",
      "https://developers.openai.com/api/docs/changelog",
      "https://www.siliconreport.com/which-openai-model-to-use-astra-sol-terra-luna"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-11-17. debugging comes from OpenAI's Codex guide (trace a bug across services). planning comes
  // from Multi-agent beta support for delegating to subagents. writing comes from OpenAI's claims about
  // professional slides, spreadsheets and documents. Silicon Report measured 38.2 tokens/s. On its board, Sol at
  // max (57.3) matched Astra at medium (57), and Astra led only from high effort up. Audio and video input are not
  // supported. The API rejects reasoning effort none.
  {
    "id": "gpt-6.2-astra",
    "name": "GPT-6.2 Astra",
    "shortName": "6.2 Astra",
    "provider": "openai",
    "summary": "Demanding coding, computer use and documents",
    "description": "OpenAI's previous flagship for hard coding, computer use and professional documents, and it can delegate to subagents. Independent tests found it the slowest of OpenAI's main models, with GPT-6.2 Sol close behind for less.",
    "bestFor": [
      "implementation",
      "debugging",
      "planning",
      "writing"
    ],
    "cautions": [
      "Slowest of OpenAI's main models",
      "GPT-6.2 Sol often close for 1/4 price",
      "Superseded by GPT-6.3 Astra"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1050000,
    "costTier": 4,
    "released": "2026-11",
    "sources": [
      "https://developers.openai.com/api/docs/models/gpt-6.2-astra",
      "https://openai.com/index/introducing-gpt-6-2-astra-sol",
      "https://learn.chatgpt.com/docs/models",
      "https://developers.openai.com/api/docs/changelog",
      "https://www.siliconreport.com/which-openai-model-to-use-astra-sol-terra-luna"
    ],
    "reviewed": "2026-12-14"
  },
  // OpenAI has no model page for this id: developers.openai.com/api/docs/models/gpt-6.2-astra-pro returned 404.
  // OpenAI documents a reasoning.mode of 'pro' for GPT-5.6 and GPT-6 models that does more model work and bills
  // those tokens at the model's standard rates; this id appears to be a gateway alias for gpt-6.2-astra with that
  // mode. The display name 'GPT-6.2 Astra Pro' is the gateway's label, not an OpenAI-published name. OpenAI does
  // not say which task types benefit from pro mode beyond 'difficult tasks', so bestFor is limited and should be
  // checked. Release month follows the base model; the third-party listing shows 2026-11-17. Specs mirror
  // gpt-6.2-astra.
  {
    "id": "gpt-6.2-astra-pro",
    "name": "GPT-6.2 Astra Pro",
    "provider": "openai",
    "summary": "Hardest problems where waiting longer is fine",
    "description": "GPT-6.2 Astra run in OpenAI's pro reasoning mode, which does more model work per request on difficult problems. Per-token rates match the standard model, but each request uses more tokens and takes longer.",
    "bestFor": [
      "debugging",
      "planning"
    ],
    "cautions": [
      "Higher latency than standard mode",
      "More tokens and cost per request"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1050000,
    "costTier": 4,
    "released": "2026-11",
    "sources": [
      "https://developers.openai.com/api/docs/guides/reasoning",
      "https://developers.openai.com/api/docs/models/gpt-6.2-astra",
      "https://cloudprice.net/models/openai-gpt-6-2-astra-pro"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-11-17. OpenAI's pages conflict on the default: its models index says to start with GPT-6.2
  // Astra, while its model selection guide (quoted by Silicon Report) says most API workflows should start with
  // GPT-6.2 Sol at medium effort. planning comes from OpenAI's Codex guide ('turning project notes into a plan')
  // and Multi-agent beta support. Above 272K input tokens, input and cache rates double and output costs 1.5x for
  // the whole request. Audio and video input are not supported.
  {
    "id": "gpt-6.2-sol",
    "name": "GPT-6.2 Sol",
    "shortName": "6.2 Sol",
    "provider": "openai",
    "summary": "Everyday coding and agents at mid-range cost",
    "description": "OpenAI's suggested default for most API work, covering everyday coding, clear writing and multi-step agent workflows, with subagent delegation. Independent scores put it near GPT-6.2 Astra at a quarter of the token price.",
    "bestFor": [
      "implementation",
      "agentic",
      "writing",
      "planning"
    ],
    "cautions": [
      "Trails Astra at high effort settings",
      "Prompts over 272K tokens cost more"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1050000,
    "costTier": 2,
    "released": "2026-11",
    "sources": [
      "https://developers.openai.com/api/docs/models/gpt-6.2-sol",
      "https://openai.com/index/introducing-gpt-6-2-astra-sol",
      "https://learn.chatgpt.com/docs/models",
      "https://developers.openai.com/api/docs/changelog",
      "https://www.siliconreport.com/which-openai-model-to-use-astra-sol-terra-luna"
    ],
    "reviewed": "2026-12-14"
  },
  // OpenAI has no model page for this id: developers.openai.com/api/docs/models/gpt-6.2-sol-pro returned 404. This
  // appears to be a gateway alias for gpt-6.2-sol with reasoning.mode set to 'pro'; OpenAI documents that mode for
  // GPT-5.6 and GPT-6 models and bills it at standard per-token rates. Its existence and pricing were confirmed
  // only on a third-party model list (ai123), and the name is not OpenAI-published. bestFor is not vendor-stated
  // for pro mode specifically. Release month follows the base model.
  {
    "id": "gpt-6.2-sol-pro",
    "name": "GPT-6.2 Sol Pro",
    "provider": "openai",
    "summary": "Hard problems at Sol rates with extra thinking",
    "description": "GPT-6.2 Sol run in OpenAI's pro reasoning mode, which does more model work per request on difficult problems. Per-token rates match standard Sol, but each request uses more tokens and takes longer.",
    "bestFor": [
      "debugging",
      "planning"
    ],
    "cautions": [
      "Higher latency than standard mode",
      "More tokens and cost per request"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1050000,
    "costTier": 2,
    "released": "2026-11",
    "sources": [
      "https://developers.openai.com/api/docs/guides/reasoning",
      "https://developers.openai.com/api/docs/models/gpt-6.2-sol",
      "https://ai123.com/companies/openai-models"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-09-29. The API context window is 1,050,000 tokens; Codex and ChatGPT Work default to 500K.
  // Reasoning effort none and minimal are not supported; the default is medium. Cached input is $0.10/MTok. No
  // independent evaluation was found that isolates its strengths.
  {
    "id": "gpt-6.1-sol",
    "name": "GPT-6.1 Sol",
    "shortName": "6.1 Sol",
    "provider": "openai",
    "summary": "Long, repeated coding and document work",
    "description": "Earlier Sol model that OpenAI describes as close to GPT-6 Astra on complex work at lower cost, suited to repeated long-running tasks. GPT-6.2 Sol has the same token price and OpenAI calls it smarter and more efficient.",
    "bestFor": [
      "implementation",
      "agentic"
    ],
    "cautions": [
      "Superseded by GPT-6.2 Sol at same price",
      "500K default context in Codex and Work"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1050000,
    "costTier": 2,
    "released": "2026-09",
    "sources": [
      "https://developers.openai.com/api/docs/models/gpt-6.1-sol",
      "https://developers.openai.com/api/docs/changelog",
      "https://learn.chatgpt.com/docs/models",
      "https://openai.com/index/introducing-gpt-6-2-astra-sol"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-10-26. On Silicon Report's board, Terra at max scored 51.4 vs Sol at medium 52.4. It abstained
  // instead of answering wrong 65% of the time (Sol 45%), but its accuracy was 48% (Sol 62%). Silicon Report
  // measured 59.3 tokens/s. Computer use is part of OpenAI's positioning, but Silicon Report notes OpenAI's own
  // selection guide ranked Sol above Terra for computer use, so 'agentic' was left out.
  {
    "id": "gpt-6.1-terra",
    "name": "GPT-6.1 Terra",
    "shortName": "6.1 Terra",
    "provider": "openai",
    "summary": "Reading screens and charts, and clear writing",
    "description": "A fast, lower-cost OpenAI model for reading images and screens, computer use and clear writing. Independent tests found it more willing than Sol to say it does not know, but it answered fewer questions correctly.",
    "bestFor": [
      "vision",
      "writing"
    ],
    "cautions": [
      "Sol at medium effort scores higher",
      "Lower accuracy than Sol on knowledge tests"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1050000,
    "costTier": 2,
    "released": "2026-10",
    "sources": [
      "https://developers.openai.com/api/docs/models/gpt-6.1-terra",
      "https://developers.openai.com/api/docs/changelog",
      "https://learn.chatgpt.com/docs/models",
      "https://www.siliconreport.com/which-openai-model-to-use-astra-sol-terra-luna"
    ],
    "reviewed": "2026-12-14"
  },
  // OpenAI has no model page for this id: developers.openai.com/api/docs/models/gpt-6.1-terra-pro returned 404.
  // This appears to be a gateway alias for gpt-6.1-terra with reasoning.mode set to 'pro'. OpenAI's reasoning
  // guide says pro mode applies to GPT-5.6 and GPT-6 models but does not name GPT-6.1 Terra explicitly. The name
  // is the gateway's label. bestFor is limited to the base model's vendor positioning (visual reasoning); OpenAI
  // gives no task guidance for pro mode beyond 'difficult tasks'. Release date 2026-10-26 matches the base model.
  {
    "id": "gpt-6.1-terra-pro",
    "name": "GPT-6.1 Terra Pro",
    "provider": "openai",
    "summary": "Terra with extra thinking for harder requests",
    "description": "GPT-6.1 Terra run in OpenAI's pro reasoning mode, which does more model work per request on difficult problems. Per-token rates match standard Terra, but each request uses more tokens and takes longer.",
    "bestFor": [
      "vision"
    ],
    "cautions": [
      "Higher latency than standard mode",
      "More tokens and cost per request"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1050000,
    "costTier": 2,
    "released": "2026-10",
    "sources": [
      "https://developers.openai.com/api/docs/guides/reasoning",
      "https://developers.openai.com/api/docs/models/gpt-6.1-terra",
      "https://openrouter.ai/openai/gpt-6.1-terra-pro-20261026"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-09-03. Reasoning effort none is not supported, and neither are logprobs. Tool calling requires
  // the Responses API. Misalignment monitoring can raise safety alerts or stop a conversation for review. OpenAI's
  // Codex guide suggests starting it at low effort. In ChatGPT Chat it powers 'GPT-6 Pro'.
  {
    "id": "gpt-6-astra",
    "name": "GPT-6 Astra",
    "shortName": "6 Astra",
    "provider": "openai",
    "summary": "Older flagship for complex end-to-end work",
    "description": "OpenAI's September 2026 flagship for reasoning, coding, computer use, research and document creation. GPT-6.2 Astra costs 20% less per token, and OpenAI says it needs fewer tokens per task.",
    "bestFor": [
      "implementation",
      "agentic",
      "search",
      "writing"
    ],
    "cautions": [
      "Pricier per token than GPT-6.2 Astra",
      "No custom temperature or top_p"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1050000,
    "costTier": 4,
    "released": "2026-09",
    "sources": [
      "https://developers.openai.com/api/docs/models/gpt-6-astra",
      "https://developers.openai.com/api/docs/changelog",
      "https://openai.com/index/introducing-gpt-6-2-astra-sol"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-09-22. Cached input is $0.20/MTok (GPT-6.2 Sol: $0.10). On 2026-09-25 OpenAI fixed an image-
  // encoding bug that had degraded its image understanding. On Chat Completions, function calling works only with
  // reasoning effort none. No independent evaluation isolating this model was found.
  {
    "id": "gpt-6-sol",
    "name": "GPT-6 Sol",
    "shortName": "6 Sol",
    "provider": "openai",
    "summary": "Earlier Sol for coding and agent workflows",
    "description": "OpenAI's September 2026 model for complex coding and agentic workflows. OpenAI points to newer Sol versions, and GPT-6.2 Sol has the same input and output rates with cheaper cached input.",
    "bestFor": [
      "implementation",
      "agentic"
    ],
    "cautions": [
      "Superseded by newer Sol models"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1050000,
    "costTier": 2,
    "released": "2026-09",
    "sources": [
      "https://developers.openai.com/api/docs/models/gpt-6-sol",
      "https://developers.openai.com/api/docs/changelog",
      "https://developers.openai.com/api/docs/models/gpt-6.2-sol"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-09-22. Silicon Report measured 149.7 tokens/s with an intelligence score of 27.9 (Terra at low
  // effort scored 29.4). OpenAI also names 'focused coding' as a use. 'subagent' was not added because OpenAI does
  // not use that framing, though its profile fits narrow delegated tasks. The Codex guide suggests starting at
  // High effort.
  {
    "id": "gpt-6-luna",
    "name": "GPT-6 Luna",
    "shortName": "6 Luna",
    "provider": "openai",
    "summary": "Cheap, fast extraction and repeatable tasks",
    "description": "OpenAI's lowest-cost general model for focused, high-volume work such as extraction, classification, summaries and narrow coding. Independent tests show it is fast but scores far below OpenAI's larger models.",
    "bestFor": [
      "data"
    ],
    "cautions": [
      "Scores far below Terra and Sol",
      "Best when the expected output is clear"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1050000,
    "costTier": 1,
    "released": "2026-09",
    "sources": [
      "https://developers.openai.com/api/docs/models/gpt-6-luna",
      "https://learn.chatgpt.com/docs/models",
      "https://developers.openai.com/api/docs/changelog",
      "https://www.siliconreport.com/which-openai-model-to-use-astra-sol-terra-luna"
    ],
    "reviewed": "2026-12-14"
  },
  // OpenAI has no model page for this id. This appears to be a gateway alias for gpt-6-luna with reasoning.mode
  // set to 'pro'; OpenAI documents that mode for GPT-6 models and bills it at standard per-token rates. The name
  // is the gateway's label. bestFor is limited to the base model's vendor positioning. Release date 2026-09-22
  // matches the base model.
  {
    "id": "gpt-6-luna-pro",
    "name": "GPT-6 Luna Pro",
    "provider": "openai",
    "summary": "Luna with extra thinking for harder requests",
    "description": "GPT-6 Luna run in OpenAI's pro reasoning mode, which does more model work per request on difficult problems. Per-token rates match standard Luna, but each request uses more tokens and takes longer.",
    "bestFor": [
      "data"
    ],
    "cautions": [
      "Higher latency than standard mode",
      "More tokens and cost per request"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1050000,
    "costTier": 1,
    "released": "2026-09",
    "sources": [
      "https://developers.openai.com/api/docs/guides/reasoning",
      "https://developers.openai.com/api/docs/models/gpt-6-luna",
      "https://openrouter.ai/openai/gpt-6-luna-pro-20260922"
    ],
    "reviewed": "2026-12-14"
  },
  // Announced 2026-10-28 for limited cyber-defender access and generally available 2026-11-10, so released uses
  // the GA month. The 1,048,576-token window is shared by input and output; default synchronous output is 65,536
  // tokens, and long decode allows up to 1M. Inputs also include Office and OpenDocument files. Google suggests
  // escalating to Carbon when Neon at high or xhigh gets stuck. Artificial Analysis (2026-10-28) ranked it first
  // on Intelligence Index v5 and second to Claude Opus 5.5 on its Coding Agent Index, but not leading on agentic
  // knowledge work. Introductory $2/$10 pricing ended 2026-11-30. Only implicit caching is supported.
  {
    "id": "gemini-4-carbon",
    "name": "Gemini 4 Carbon",
    "shortName": "4 Carbon",
    "provider": "google",
    "summary": "Long background runs, deep research and audits",
    "description": "Google's most capable reasoning model, for long background agent runs, deep verification, research, proofs and security audits. It spends more thinking per turn than Neon, so it is slower, and it needs the paid API tier.",
    "bestFor": [
      "debugging",
      "search",
      "math",
      "agentic"
    ],
    "cautions": [
      "Slowest of the Gemini 4 models",
      "Paid API tier only"
    ],
    "input": [
      "text",
      "image",
      "audio",
      "video"
    ],
    "contextWindow": 1048576,
    "costTier": 3,
    "released": "2026-11",
    "sources": [
      "https://aistudio.google.com/docs/models/gemini-4-carbon",
      "https://aistudio.google.com/docs/choosing-a-model",
      "https://blog.google/innovation-and-ai/models-and-research/gemini-models/gemini-4-carbon-now-available",
      "https://artificialanalysis.ai/articles/gemini-4-carbon-new-number-1"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-11-18. Google cites Artificial Analysis Intelligence Index 61 at xhigh (#3 overall) and #2 on
  // the Vals Index. Folkbench, a secondary analysis of Artificial Analysis data, reports Neon at high matching
  // Carbon at high (60) for under half the cost per task. data maps to Google's 'analytical tasks' and its
  // spreadsheet and finance benchmark claims. Inputs also include Office and OpenDocument files. Default thinking
  // level is high.
  {
    "id": "gemini-4-neon",
    "name": "Gemini 4 Neon",
    "shortName": "4 Neon",
    "provider": "google",
    "summary": "Interactive refactors, debugging and analysis",
    "description": "Google's middle Gemini 4 model, reasoning nearly as well as Carbon while finishing faster with fewer tokens. Suited to multi-file refactors, repository-wide debugging and analysis while someone waits.",
    "bestFor": [
      "implementation",
      "debugging",
      "data"
    ],
    "cautions": [
      "Paid API tier only",
      "xhigh thinking adds latency and tokens"
    ],
    "input": [
      "text",
      "image",
      "audio",
      "video"
    ],
    "contextWindow": 1048576,
    "costTier": 3,
    "released": "2026-11",
    "sources": [
      "https://aistudio.google.com/docs/models/gemini-4-neon",
      "https://aistudio.google.com/docs/choosing-a-model",
      "https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-neon",
      "https://folkbench.com/en/blog/gemini-4-series-deep-dive"
    ],
    "reviewed": "2026-12-14"
  },
  // Released in November 2026: Folkbench gives 2026-11-12, while Google's blog shows 'last updated November 16,
  // 2026' and was not checked for the original date. front-end maps to Google's 'interactive web apps'. Google
  // says it cuts fabricated claims more than 5x vs Gemini 3.8 Flash by flagging missing context, and it batches
  // read and search tool calls in parallel. Artificial Analysis Intelligence Index is 51 at high and 54 at xhigh
  // (Google and Folkbench figures). Pricing is flat across the 1M window, and a free tier exists.
  {
    "id": "gemini-4-hydrogen",
    "name": "Gemini 4 Hydrogen",
    "shortName": "4 Hydrogen",
    "provider": "google",
    "summary": "Fast everyday coding and parallel subagents",
    "description": "Google's fast, lower-cost Gemini 4 model for routine code edits, web apps, document pipelines and parallel worker subagents, often paired with Carbon or Neon as the executor. It reasons less deeply than either.",
    "bestFor": [
      "subagent",
      "implementation",
      "front-end"
    ],
    "cautions": [
      "Shallower reasoning than Neon or Carbon",
      "Free-tier prompts may train Google models"
    ],
    "input": [
      "text",
      "image",
      "audio",
      "video"
    ],
    "contextWindow": 1048576,
    "costTier": 2,
    "released": "2026-11",
    "sources": [
      "https://aistudio.google.com/docs/models/gemini-4-hydrogen",
      "https://aistudio.google.com/docs/choosing-a-model",
      "https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-hydrogen",
      "https://folkbench.com/en/blog/gemini-4-series-deep-dive"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-07-21. contextWindow is the input token limit (1,048,576); output is limited separately to
  // 65,536 tokens, unlike the unified window on Gemini 4. Google cites Artificial Analysis measuring about 350
  // output tokens/s. Default thinking level is minimal. Context caching is not available on the free tier.
  {
    "id": "gemini-3.5-flash-lite",
    "name": "Gemini 3.5 Flash-Lite",
    "shortName": "Flash-Lite 3.5",
    "provider": "google",
    "summary": "Lowest-cost Gemini for bulk extraction",
    "description": "Google's fastest, cheapest general Gemini model for translation, summaries, JSON extraction, document parsing and simple subagent tasks. Output is capped at 64K tokens, and it predates Gemini 4.",
    "bestFor": [
      "subagent",
      "data"
    ],
    "cautions": [
      "64K-token output cap",
      "Free-tier prompts may train Google models"
    ],
    "input": [
      "text",
      "image",
      "audio",
      "video"
    ],
    "contextWindow": 1048576,
    "costTier": 2,
    "released": "2026-07",
    "sources": [
      "https://aistudio.google.com/docs/models/gemini-3.5-flash-lite",
      "https://aistudio.google.com/docs/choosing-a-model",
      "https://blog.google/innovation-and-ai/models-and-research/gemini-models/gemini-3-6-flash-3-5-flash-lite-3-5-flash-cyber"
    ],
    "reviewed": "2026-12-14"
  },
  // released uses AI Studio's 'Latest update September 2026'; the exact launch day was not confirmed. The listed
  // price is promotional through 2026-12-31 and becomes $1.50/$7.50 per MTok on 2027-01-01. The model card warns
  // of possible hallucinations, occasional slowness or timeouts, and extra token use at higher effort. Google says
  // Gemini 4 Hydrogen cuts fabricated claims more than 5x compared with this model. Output is limited to 65,536
  // tokens, and thinking level minimal returns an error.
  {
    "id": "gemini-3.8-flash",
    "name": "Gemini 3.8 Flash",
    "shortName": "3.8 Flash",
    "provider": "google",
    "summary": "Low-cost long-horizon coding and agents",
    "description": "Google's strongest Flash model, for long-horizon software engineering, agents and enterprise workflows at Flash prices. Google now recommends moving to Gemini 4 Hydrogen, and its price doubles on 2027-01-01.",
    "bestFor": [
      "implementation",
      "agentic"
    ],
    "cautions": [
      "Price doubles on 2027-01-01",
      "Can use many tokens at high effort",
      "Google suggests moving to Gemini 4 Hydrogen"
    ],
    "input": [
      "text",
      "image",
      "audio",
      "video"
    ],
    "contextWindow": 1048576,
    "costTier": 2,
    "released": "2026-09",
    "sources": [
      "https://aistudio.google.com/docs/models/gemini-3.8-flash",
      "https://deepmind.google/models/model-cards/gemini-3-8-flash",
      "https://blog.google/innovation-and-ai/models-and-research/gemini-models/3-8-flash-and-3-8-flash-cyber",
      "https://aistudio.google.com/docs/choosing-a-model"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-09-21 (xAI news post; xAI now brands itself SpaceXAI/SpaceXSI on its docs). From 200K prompt
  // tokens, the whole request is billed at $4/$12 per MTok. Artificial Analysis at launch measured about 81k
  // output tokens per Intelligence Index task (vs 27k for GPT-6 Astra) and scored it 46. Its current model page
  // shows 35 on an updated index, 105k output tokens per task and 18.9 minutes per task; the two figures come from
  // different index versions. Vals ranks it mid-pack overall but near the top on Terminal-Bench 4.0 and Vibe Code
  // Bench at launch. The fast variant is not on the public API. Default reasoning effort is high.
  {
    "id": "grok-4.7",
    "name": "Grok 4.7",
    "provider": "xai",
    "summary": "Coding and knowledge work at mid-range cost",
    "description": "xAI's flagship for coding, agentic tasks and knowledge work such as documents and presentations, at lower per-token prices than most frontier models. Independent tests found it uses many output tokens and is slow per task.",
    "bestFor": [
      "implementation",
      "agentic",
      "writing"
    ],
    "cautions": [
      "High output-token use per task",
      "Slow per task at xhigh effort",
      "Long-context rates double at 200K+"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 500000,
    "costTier": 2,
    "released": "2026-09",
    "sources": [
      "https://docs.x.ai/developers/grok-4-7",
      "https://docs.x.ai/developers/pricing",
      "https://x.ai/news/grok-4-7",
      "https://artificialanalysis.ai/articles/benchmarking-grok-4-7",
      "https://artificialanalysis.ai/models/grok-4-7",
      "https://www.vals.ai/models/grok_grok-4.7"
    ],
    "reviewed": "2026-12-14"
  },
  // Price is the Kimi API cache-miss input rate; cache hits are $0.20/MTok and cache writes are billed separately.
  // A Highspeed variant (kimi-k3.1-pro-highspeed) costs twice as much. Launched 2026-10-23/24; full weights were
  // promised by 2026-11-04 and the Hugging Face repo is live under the custom Kimi K3.1 Pro License. Moonshot's
  // tables show 1,048,576 tokens; the Alibaba listing says 1M.
  {
    "id": "kimi-k3.1-pro",
    "name": "Kimi K3.1 Pro",
    "shortName": "K3.1 Pro",
    "provider": "moonshot",
    "summary": "Long coding and agent runs with image input",
    "description": "Moonshot's open-weight 2.8T MoE flagship, post-trained from K3, with a 1M context and image input; strongest at long coding and agent tasks. It always reasons, so short requests still spend thinking tokens.",
    "bestFor": [
      "implementation",
      "agentic",
      "long-context"
    ],
    "cautions": [
      "Thinking cannot be turned off",
      "Images must be base64 or uploaded files, not public URLs",
      "Built-in web search not yet recommended for production"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1048576,
    "openWeights": true,
    "costTier": 2,
    "released": "2026-10",
    "sources": [
      "https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart",
      "https://www.kimi.ai/resources/kimi-k3-1-pro-pricing",
      "https://huggingface.co/moonshotai/Kimi-K3.1-Pro",
      "https://www.kimi.ai/blog/kimi-k3-1-pro",
      "https://www.kimi.com/code/docs/en/kimi-code/whats-new.html"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-07-16; weights published 2026-07-27 under the Kimi K3 License. Price is the cache-miss input
  // rate; cache hits are $0.30/MTok. Moonshot's blog states that K3 still trails the strongest proprietary models.
  // No OpenRouter-style alias was given in Ante's catalog.
  {
    "id": "kimi-k3",
    "name": "Kimi K3",
    "shortName": "K3",
    "provider": "moonshot",
    "summary": "Previous Kimi flagship for long coding work",
    "description": "Moonshot's previous open-weight 2.8T flagship with 1M context and image and video input, built for long-horizon coding and knowledge work. K3.1 Pro succeeds it and is listed at lower token prices.",
    "bestFor": [
      "implementation",
      "agentic",
      "long-context"
    ],
    "cautions": [
      "Superseded by K3.1 Pro, which costs less per token",
      "Thinking cannot be turned off",
      "API access unlocks only after a minimum top-up"
    ],
    "input": [
      "text",
      "image",
      "video"
    ],
    "contextWindow": 1048576,
    "openWeights": true,
    "costTier": 3,
    "released": "2026-07",
    "sources": [
      "https://platform.kimi.ai/docs/guide/kimi-k3-quickstart",
      "https://platform.kimi.ai/",
      "https://www.kimi.ai/blog/kimi-k3",
      "https://github.com/moonshotai/Kimi-K3",
      "https://www.kimi.com/news/kimi-k3-open-source",
      "https://www.kimi.com/code/docs/en/kimi-code/whats-new.html"
    ],
    "reviewed": "2026-12-14"
  },
  // Released and open-sourced 2026-06-12 under a Modified MIT License. Moonshot's model list (read 2026-12-14)
  // marks kimi-k2.7-code as unavailable to users registered after Nov 1 and expects deprecation in late December
  // 2026. Third-party hosts may keep serving the open weights after that. Price is the cache-miss rate; cache hits
  // are $0.19/MTok.
  {
    "id": "kimi-k2.7-code",
    "name": "Kimi K2.7 Code",
    "provider": "moonshot",
    "summary": "Coding agent model with a 256K context",
    "description": "Moonshot's open-weight 1T MoE coding model, tuned for long-horizon software engineering and lighter on thinking tokens than K2.6. Its context is 256K, and Moonshot is retiring it from the Kimi API in late December 2026.",
    "bestFor": [
      "implementation",
      "agentic"
    ],
    "cautions": [
      "Closed to new signups; Kimi API retiring late Dec 2026",
      "Thinking mode only",
      "256K context, smaller than the K3 series"
    ],
    "input": [
      "text",
      "image",
      "video"
    ],
    "contextWindow": 262144,
    "openWeights": true,
    "costTier": 2,
    "released": "2026-06",
    "sources": [
      "https://www.kimi.ai/resources/kimi-k2-7-code",
      "https://platform.moonshot.ai/docs/pricing/chat-k27-code",
      "https://huggingface.co/moonshotai/Kimi-K2.7-Code",
      "https://platform.moonshot.ai/docs/models",
      "https://www.kimi.com/code/docs/en/kimi-code/whats-new.html"
    ],
    "reviewed": "2026-12-14"
  },
  // Price is Model Studio Singapore (International); Global and Beijing deployments list $1.65/$4.951. Input
  // modalities come from Alibaba's description (native vision, long-video parsing); I did not read a capability
  // table for this model. Open weights ship as Qwen3.8-2.4T-A95B under the Qwen3.8-Max License; the card says the
  // hosted Max adds vision and a 1M default context. The latest snapshot is qwen3.8-max-0902. First listed
  // 2026-08-02.
  {
    "id": "qwen3.8-max",
    "aliases": [
      "qwen3.8-max-0902"
    ],
    "name": "Qwen3.8-Max",
    "provider": "alibaba",
    "summary": "Large Qwen model for coding and office work",
    "description": "Alibaba's 2.4T MoE Qwen3.8 flagship with 1M context and native vision, aimed at coding, professional office work and long autonomous tasks. Qwen4-Max now replaces it at lower list prices.",
    "bestFor": [
      "implementation",
      "agentic",
      "long-context"
    ],
    "cautions": [
      "Superseded by Qwen4-Max, which Alibaba says costs less",
      "Open checkpoint lacks vision; defaults to 262K context"
    ],
    "input": [
      "text",
      "image",
      "video"
    ],
    "contextWindow": 1000000,
    "openWeights": true,
    "costTier": 2,
    "released": "2026-08",
    "sources": [
      "https://www.alibabacloud.com/help/en/model-studio/qwen3-8-max?lang=en",
      "https://help.aliyun.com/zh/model-studio/qwen3-8-max",
      "https://www.alibabacloud.com/help/en/model-studio/newly-released-models",
      "https://huggingface.co/Qwen/Qwen3.8-2.4T-A95B",
      "https://www.alibabacloud.com/blog/qwen4-max-one-flagship-for-complex-work-and-at-a-price-that-scales_603806"
    ],
    "reviewed": "2026-12-14"
  },
  // Price is Model Studio International (Singapore); Global scope is $0.113/$0.382. First listed 2026-08-26. I
  // found no open-weight release named Qwen3.8-Flash. A related open model, Qwen3.8-Flash-Next, exists, but no
  // source says it is the same model, so openWeights is null. The 'subagent' tag rests on Alibaba's high-
  // concurrency and low-cost positioning; no independent evaluation was found.
  {
    "id": "qwen3.8-flash",
    "name": "Qwen3.8-Flash",
    "provider": "alibaba",
    "summary": "Low-cost coding and vision for high volume",
    "description": "A fast, inexpensive multimodal Qwen model with 1M context, aimed at coding help, agent workflows and chart or video reading. Alibaba pitches it for high-concurrency apps rather than as its most capable model.",
    "bestFor": [
      "implementation",
      "agentic",
      "vision",
      "subagent"
    ],
    "cautions": [],
    "input": [
      "text",
      "image",
      "video"
    ],
    "contextWindow": 1000000,
    "costTier": 1,
    "released": "2026-08",
    "sources": [
      "https://www.alibabacloud.com/help/en/model-studio/qwen3-8-flash",
      "https://www.alibabacloud.com/help/en/model-studio/model-pricing",
      "https://www.alibabacloud.com/help/en/model-studio/newly-released-models"
    ],
    "reviewed": "2026-12-14"
  },
  // Pricing is tiered by input length: $0.4/$1.6 up to 256K input tokens and $1.2/$4.8 from 256K to 1M
  // (International). The $0.4/$1.6 row appeared in an excerpt without a region label next to the Singapore tier,
  // so verify it. The pricing page also showed a limited-time 20% discount. The alias tracks snapshot
  // qwen3.7-plus-2026-05-26; the release date uses that snapshot date. No open-weight release was found.
  {
    "id": "qwen3.7-plus",
    "name": "Qwen3.7-Plus",
    "provider": "alibaba",
    "summary": "Screen reading and GUI agents on a budget",
    "description": "A mid-priced Qwen3.7 model with 1M context, upgraded for vision: it reads screens, operates GUIs and mobile apps, and writes code from visual references. It is a generation behind Qwen3.8 and Qwen4.",
    "bestFor": [
      "vision",
      "agentic",
      "implementation"
    ],
    "cautions": [
      "Price triples for prompts over 256K tokens",
      "Older generation than Qwen3.8 and Qwen4"
    ],
    "input": [
      "text",
      "image",
      "video"
    ],
    "contextWindow": 1000000,
    "costTier": 1,
    "released": "2026-05",
    "sources": [
      "https://www.alibabacloud.com/help/en/model-studio/qwen3-7-plus",
      "https://help.aliyun.com/zh/model-studio/qwen3-7-plus",
      "https://www.alibabacloud.com/help/en/model-studio/model-pricing"
    ],
    "reviewed": "2026-12-14"
  },
  // Price is Model Studio International; Global scope is $1.413/$4.24, and cache-hit input is $0.075. Released
  // 2026-11-16; qwen4-max-preview was retired 2026-11-25 and now routes here. Alibaba's press release promises
  // only smaller open Qwen4 models, so openWeights is false. Benchmark claims (Code Arena #6, Work360) are
  // Alibaba's own.
  {
    "id": "qwen4-max",
    "name": "Qwen4-Max",
    "provider": "alibaba",
    "summary": "Coding, front-end and agents at moderate cost",
    "description": "Alibaba's current flagship: a 2.4T MoE with 71B active, 1M context and image and video input, aimed at coding, front-end design, office work and complex agent tasks. Weights are not open; only smaller Qwen4 models are.",
    "bestFor": [
      "implementation",
      "front-end",
      "agentic",
      "vision"
    ],
    "cautions": [],
    "input": [
      "text",
      "image",
      "video"
    ],
    "contextWindow": 1000000,
    "openWeights": false,
    "costTier": 2,
    "released": "2026-11",
    "sources": [
      "https://www.alibabacloud.com/help/en/model-studio/qwen4-max",
      "https://www.alibabacloud.com/blog/qwen4-max-one-flagship-for-complex-work-and-at-a-price-that-scales_603806",
      "https://www.alibabacloud.com/en/press-room/alibaba-unveils-qwen4-max?_p_lc=1",
      "https://www.alibabacloud.com/help/en/model-studio/newly-released-models",
      "https://qwen.day/articles/qwen4-open-weights"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-12-04. Price is Model Studio International; Global scope is $0.057/$0.339. The context window is
  // 1,000,000 on Model Studio; the open checkpoint supports 1,048,576 natively. Parameters are 35B plus 20B n-gram
  // embeddings plus 2B MTP, with about 3B active. The single-GPU claim is from vLLM's blog. The 'agentic' tag
  // rests on Qwen's description of the Qwen4 series as built for long-horizon agentic use.
  {
    "id": "qwen4-35b-a3b",
    "name": "Qwen4-35B-A3B",
    "provider": "alibaba",
    "summary": "Very cheap open model for long multimodal input",
    "description": "The first open Qwen4 model: a small Apache-2.0 MoE with about 3B active parameters, 1M context and image and video input. It runs on a single GPU and costs very little, but it is far smaller than Qwen4-Max.",
    "bestFor": [
      "long-context",
      "vision",
      "agentic"
    ],
    "cautions": [],
    "input": [
      "text",
      "image",
      "video"
    ],
    "contextWindow": 1000000,
    "openWeights": true,
    "costTier": 1,
    "released": "2026-12",
    "sources": [
      "https://www.alibabacloud.com/help/en/model-studio/qwen4-35b-a3b",
      "https://huggingface.co/Qwen/Qwen4-35B-A3B",
      "https://huggingface.co/blog/qwen4",
      "https://github.com/QwenLM/qwen4",
      "https://vllm.ai/blog/2026-12-04-qwen4-35b-a3b"
    ],
    "reviewed": "2026-12-14"
  },
  // First listed 2026-09-17 (International); Global scope followed 2026-12-07 at $0.113/$0.382. Price is
  // International (Singapore). The context window is published as '1M tokens', with maximum input of 991,808
  // tokens (non-thinking). Audio input covers 113 languages and dialects. No open-weight release was found. The
  // tradeoff stated in the description reflects Alibaba's positioning; no coding evaluation was found.
  {
    "id": "qwen3.8-omni-flash",
    "name": "Qwen3.8-Omni-Flash",
    "provider": "alibaba",
    "summary": "Audio and video understanding at low cost",
    "description": "A low-cost Qwen model that takes text, images, audio and video and returns text, aimed at audio and video analysis and multimodal agents. It is a perception specialist, not a coding model.",
    "bestFor": [
      "vision",
      "agentic"
    ],
    "cautions": [],
    "input": [
      "text",
      "image",
      "audio",
      "video"
    ],
    "contextWindow": 1000000,
    "costTier": 1,
    "released": "2026-09",
    "sources": [
      "https://help.aliyun.com/en/model-studio/qwen3-8-omni-flash",
      "https://www.alibabacloud.com/help/en/model-studio/model-pricing",
      "https://www.alibabacloud.com/help/en/model-studio/newly-released-models"
    ],
    "reviewed": "2026-12-14"
  },
  // The price is DeepSeek's peak rate; off-peak (outside 01:00-04:00 and 06:00-10:00 UTC on weekdays) is half,
  // $0.15/$0.60. The release date is that of the current build, V4.1-Flash-1214 (2026-12-14); V4.1-Flash first
  // shipped 2026-09-10. Context is published as '1M' without an exact token count. Weights for V4.1-Flash are on
  // Hugging Face (MIT); I did not confirm that the 1214 build's weights are published. Legacy names
  // deepseek-v4-flash and deepseek-v4-flash-vision-exp route here. Plotly's independent data-analysis test scored
  // V4.1 Flash (1017) 36/43 for $0.46.
  {
    "id": "deepseek-flash",
    "name": "DeepSeek Flash",
    "provider": "deepseek",
    "summary": "Cheap fast default for agents and coding",
    "description": "DeepSeek's rolling API name for its newest Flash model, now V4.1-Flash-1214: a 552B MoE with 1M context, image input and strong agent and coding scores at low prices. The model behind the name changes with each update.",
    "bestFor": [
      "agentic",
      "implementation",
      "vision"
    ],
    "cautions": [
      "Model behind this name changes with each DeepSeek update",
      "Weekday peak hours cost twice the off-peak rate"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1000000,
    "openWeights": true,
    "costTier": 1,
    "released": "2026-12",
    "sources": [
      "https://api-docs.deepseek.com/quick_start/pricing",
      "https://api-docs.deepseek.com/",
      "https://api-docs.deepseek.com/updates",
      "https://api-docs.deepseek.com/news/news260910/",
      "https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash",
      "https://plotly.com/blog/reflection-beam-1-0-plotly-data-analytics-bench"
    ],
    "reviewed": "2026-12-14"
  },
  // The price is the peak rate; off-peak is $0.66/$1.98. The preview launched 2026-04-24, and the GA build
  // (DeepSeek-V4-Pro-0813) shipped 2026-08-13; the release date uses the GA month. The Hugging Face card (MIT)
  // describes the preview checkpoint, and I did not confirm that the 0813 weights are published. DeepSeek planned
  // to route V4-Pro to V4.1-Flash from 2026-09-14, then reversed that and kept serving it 'until further notice'.
  // Concurrency limit is 500.
  {
    "id": "deepseek-v4-pro",
    "aliases": [
      "deepseek-v4-pro-0813"
    ],
    "name": "DeepSeek-V4-Pro",
    "provider": "deepseek",
    "summary": "Text-only DeepSeek model for agent tasks",
    "description": "DeepSeek's 1.6T MoE with 1M context, released as open weights and enhanced for agents in its August GA update. DeepSeek itself says V4.1-Flash now beats it on quality, cost and speed, and it takes no image input.",
    "bestFor": [
      "agentic",
      "implementation"
    ],
    "cautions": [
      "DeepSeek reports V4.1-Flash outperforms it at lower cost",
      "No image input on the API",
      "Phase-out announced then postponed; future unclear"
    ],
    "input": [
      "text"
    ],
    "contextWindow": 1000000,
    "openWeights": true,
    "costTier": 2,
    "released": "2026-08",
    "sources": [
      "https://api-docs.deepseek.com/quick_start/pricing",
      "https://api-docs.deepseek.com/updates",
      "https://api-docs.deepseek.com/news/news260910/",
      "https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro"
    ],
    "reviewed": "2026-12-14"
  },
  // V4.1-Flash first shipped 2026-09-10. The 1017 build served deepseek-flash until 2026-12-14, when DeepSeek
  // replaced it with V4.1-Flash-1214; third-party hosts may serve either build under this name, at their own
  // prices. The price shown is DeepSeek's peak rate (off-peak $0.15/$0.60). Weights are on Hugging Face (MIT); I
  // did not confirm which build the repo holds. Context is published as '1M'.
  {
    "id": "deepseek-v4.1-flash",
    "aliases": [
      "deepseek-v4.1-flash-1017",
      "deepseek-v4.1-flash-1214"
    ],
    "name": "DeepSeek-V4.1-Flash",
    "provider": "deepseek",
    "summary": "Cheap Flash model for agents and coding",
    "description": "DeepSeek's 552B Flash MoE with 1M context, image input and strong agent and coding results for its price. Hosts may serve its October (1017) or December (1214) build under this name.",
    "bestFor": [
      "agentic",
      "implementation",
      "vision"
    ],
    "cautions": [
      "Hosts may serve the 1017 or the newer 1214 build"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1000000,
    "openWeights": true,
    "costTier": 1,
    "released": "2026-09",
    "sources": [
      "https://api-docs.deepseek.com/updates",
      "https://api-docs.deepseek.com/quick_start/pricing?check=20261115",
      "https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash",
      "https://www.deepseek.com/news/deepseek-v4-1-flash/",
      "https://plotly.com/blog/reflection-beam-1-0-plotly-data-analytics-bench"
    ],
    "reviewed": "2026-12-14"
  },
  // API launch 2026-08-14; weights posted around 2026-08-28 under a custom GLM-5.3 license. That license requires
  // very large model-as-a-service providers (over $10B revenue) to pass a Z.ai security review. Context is
  // published as '1M'; maximum output is 128K. Z.ai also reports strong vulnerability-discovery results (CyberGym
  // 84.5); those are vendor figures.
  {
    "id": "glm-5.3",
    "name": "GLM-5.3",
    "provider": "zhipu",
    "summary": "Text-only coding and long agent tasks",
    "description": "Z.ai's open-weight 753B text model, post-trained for complex coding, terminal work and long agent tasks, with 1M context. It takes text only and always reasons, and GLM-5.4 costs the same per token.",
    "bestFor": [
      "implementation",
      "agentic"
    ],
    "cautions": [
      "Text input only",
      "Reasoning cannot be turned off",
      "Same token price as the newer GLM-5.4"
    ],
    "input": [
      "text"
    ],
    "contextWindow": 1000000,
    "openWeights": true,
    "costTier": 2,
    "released": "2026-08",
    "sources": [
      "https://docs.z.ai/guides/llm/glm-5.3",
      "https://docs.z.ai/guides/overview/pricing",
      "https://z.ai/blog/glm-5.3",
      "https://huggingface.co/zai-org/GLM-5.3",
      "https://s5labs.io/resources/insights/zai-glm-53-open-weights-license-split/"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-08-26 with MIT-licensed weights (per S5 Labs; the Hugging Face repo is live). The 'trails
  // flagships' wording rests on Z.ai's claim that it approaches, not matches, Claude Opus 4.8 on coding
  // benchmarks. Plotly's independent data-analysis test scored it 38/43 for $0.69. Context is published as '1M';
  // maximum output is 128K.
  {
    "id": "glm-5.3-flash",
    "name": "GLM-5.3-Flash",
    "provider": "zhipu",
    "summary": "Low-cost visual coding and office tasks",
    "description": "Z.ai's open-weight 320B multimodal MoE (18B active) with 1M context; it checks its own UI and game output visually and handles office documents. It is far cheaper than GLM-5.3 but trails the flagships on the hardest coding.",
    "bestFor": [
      "implementation",
      "front-end",
      "vision",
      "agentic"
    ],
    "cautions": [
      "Reasoning cannot be turned off"
    ],
    "input": [
      "text",
      "image",
      "video"
    ],
    "contextWindow": 1000000,
    "openWeights": true,
    "costTier": 1,
    "released": "2026-08",
    "sources": [
      "https://docs.z.ai/guides/vlm/glm-5.3-flash",
      "https://docs.z.ai/guides/overview/pricing",
      "https://z.ai/blog/glm-5.3-flash",
      "https://huggingface.co/zai-org/GLM-5.3-Flash",
      "https://s5labs.io/resources/insights/zai-glm-53-open-weights-license-split/",
      "https://plotly.com/blog/reflection-beam-1-0-plotly-data-analytics-bench"
    ],
    "reviewed": "2026-12-14"
  },
  // Z.ai documents FlashX on the same page as Flash and implies it is the same model served faster, but never
  // states that, so openWeights is null. Z.ai gives no FlashX release date; it appeared on the pricing page by
  // late November 2026. A legal-domain variant (glm-5.3-flashx-legal) has the same price.
  {
    "id": "glm-5.3-flashx",
    "name": "GLM-5.3-FlashX",
    "provider": "zhipu",
    "summary": "Faster GLM-5.3-Flash for latency-sensitive use",
    "description": "A faster tier of GLM-5.3-Flash that Z.ai says reaches about 200 tokens/s, with the same 1M context and multimodal input. It costs about 2.5 times as much as Flash, so pick it only when response speed matters.",
    "bestFor": [
      "implementation",
      "front-end",
      "vision",
      "agentic"
    ],
    "cautions": [
      "About 2.5x the token price of GLM-5.3-Flash",
      "Not yet available on the GLM Coding Plan",
      "Reasoning cannot be turned off"
    ],
    "input": [
      "text",
      "image",
      "video"
    ],
    "contextWindow": 1000000,
    "costTier": 1,
    "sources": [
      "https://docs.z.ai/guides/vlm/glm-5.3-flash",
      "https://docs.z.ai/guides/overview/pricing",
      "https://docs.z.ai/guides/overview/overview"
    ],
    "reviewed": "2026-12-14"
  },
  // Announced 2026-11-23. At launch it was on the Coding Plan only, with the API pending a security assessment.
  // Z.ai's pricing page, re-read 2026-12-14, now lists GLM-5.4 at $1.4/$4.4, and the model docs give the API model
  // code glm-5.4. Z.ai plans to open the weights after safety hardening, so openWeights is false for now. Z.ai
  // describes it as reaching intelligence comparable to 2-3T models; that is a vendor claim. Context is published
  // as '1M'; maximum output is 128K.
  {
    "id": "glm-5.4",
    "name": "GLM-5.4",
    "provider": "zhipu",
    "summary": "Coding-driven video, game and 3D builds",
    "description": "Z.ai's newest flagship, a 750B-scale Loop Transformer with 1M context and image and video input, aimed at code that produces games, videos, 3D scenes and CAD. Z.ai warns it can get stuck in very long thinking loops.",
    "bestFor": [
      "implementation",
      "agentic",
      "vision"
    ],
    "cautions": [
      "Can get stuck in very long thinking loops",
      "Weights not yet published"
    ],
    "input": [
      "text",
      "image",
      "video"
    ],
    "contextWindow": 1000000,
    "openWeights": false,
    "costTier": 2,
    "released": "2026-11",
    "sources": [
      "https://docs.z.ai/guides/llm/glm-5.4",
      "https://docs.z.ai/guides/overview/pricing",
      "https://z.ai/blog/glm-5.4"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-12-03. MiniMax calls M4 open-weight, but as of 2026-12-11 no weights were on Hugging Face; the
  // GitHub repo holds only the technical report. Video input comes from a third-party summary of MiniMax's API
  // reference (minimax-ai.chat); Vercel independently confirms text and image. I did not read the API reference
  // myself. Two GitHub orgs host M4 repos; MiniMax-AI is the one linked by press coverage.
  {
    "id": "minimax-m4",
    "name": "MiniMax M4",
    "provider": "minimax",
    "summary": "Long coding sessions across large codebases",
    "description": "MiniMax's 2.74T multimodal MoE with 1M context, aimed at hours-long coding across large repositories and code-driven 3D, game and video work. Weights are promised but not yet out, and MiniMax admits a gap to top Western models.",
    "bestFor": [
      "implementation",
      "agentic",
      "long-context"
    ],
    "cautions": [
      "Weights promised but not yet published",
      "Some cyber capabilities deliberately reduced",
      "Vendor reports a gap to the best overseas models"
    ],
    "input": [
      "text",
      "image",
      "video"
    ],
    "contextWindow": 1000000,
    "openWeights": false,
    "costTier": 2,
    "released": "2026-12",
    "sources": [
      "https://www.minimax.io/blog/m4",
      "https://platform.minimax.io/docs/guides/text-generation?model=MiniMax-M4",
      "https://platform.minimax.io/docs/pricing/overview",
      "https://platform.minimax.io/docs/release-notes/models",
      "https://github.com/MiniMax-AI/MiniMax-M4",
      "https://themodelpress.com/news/2026/12/minimax-m4-release-date-weights",
      "https://tsnmedia.org/minimax-m4"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-10-19. Weights are on Hugging Face under the MiniMax community license. MiniMax reports 200+
  // tokens/s output; that is a vendor figure. No independent evaluation was consulted.
  {
    "id": "minimax-m3.1-flash",
    "name": "MiniMax M3.1 Flash",
    "provider": "minimax",
    "summary": "Fast, cheap agent and coding work",
    "description": "MiniMax's open-weight 428B MoE (23B active) with 1M context and image and video input, tuned for agent tasks, coding, computer use and security work at high output speed. It is MiniMax's budget tier, below M4.",
    "bestFor": [
      "agentic",
      "implementation"
    ],
    "cautions": [],
    "input": [
      "text",
      "image",
      "video"
    ],
    "contextWindow": 1000000,
    "openWeights": true,
    "costTier": 1,
    "released": "2026-10",
    "sources": [
      "https://www.minimax.io/blog/minimax-m31f",
      "https://platform.minimax.io/docs/pricing/overview",
      "https://huggingface.co/MiniMaxAI/MiniMax-M3.1-Flash",
      "https://platform.minimax.io/docs/release-notes/models"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-10-12; the API model ID is muse-wonder-1.0. The higher-capability Muse Wonder Full is available
  // only through Muse Code subscriptions and has no API price. SiliconANGLE notes that rival models beat Wonder
  // Full on some benchmarks (ProgramBench, OSWorld, HealthBench).
  {
    "id": "muse-wonder",
    "aliases": [
      "muse-wonder-1.0"
    ],
    "name": "Muse Wonder",
    "provider": "meta",
    "summary": "Planning and running long multi-step agent work",
    "description": "Meta's most capable API model, built for large-repo engineering and long agent runs that plan, delegate to sub-agents and recover from errors. It is Meta's most expensive token tier and is still in preview.",
    "bestFor": [
      "planning",
      "implementation",
      "agentic"
    ],
    "cautions": [
      "Highest per-token price in the Muse lineup",
      "Model card lists 3D and spatial reasoning as weak",
      "Still in preview"
    ],
    "input": [
      "text",
      "image",
      "video",
      "audio"
    ],
    "contextWindow": 1048576,
    "openWeights": false,
    "costTier": 3,
    "released": "2026-10",
    "sources": [
      "https://dev.meta.ai/docs/models",
      "https://dev.meta.ai/docs/pricing-rate-limits",
      "https://dev.meta.ai/models/muse-wonder",
      "https://research.meta.ai/static/muse-wonder-model-card",
      "https://dev.meta.ai/resources/blog/build-with-muse-wonder",
      "https://siliconangle.com/2026/10/12/meta-releases-muse-wonder-ai-models-built-to-run-personal-and-professional-agents/"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-09-02. Price is Standard mode; the contributor variant (muse-spark-1.3-contributor, $0.10/$0.20)
  // is 'used to improve our products'. Default reasoning effort is high. The BenchLeader comparison (2026-12-09)
  // gives a blended-price ratio of $0.140 vs $2.00 and a quality gap within its error margin.
  {
    "id": "muse-spark-1.3",
    "name": "Muse Spark 1.3",
    "provider": "meta",
    "summary": "Mid-priced Meta model for coding agents",
    "description": "Meta's mid-tier agentic and coding model with 1M context and broad multimodal input, made to run main agent loops at lower cost than Muse Wonder. An independent comparison finds Muse Ember 1.1 about as good for much less.",
    "bestFor": [
      "agentic",
      "implementation",
      "long-context"
    ],
    "cautions": [
      "Contributor variant lets Meta train on your data",
      "Tests rate Muse Ember 1.1 similar at ~14x lower cost"
    ],
    "input": [
      "text",
      "image",
      "video",
      "audio"
    ],
    "contextWindow": 1048576,
    "openWeights": false,
    "costTier": 2,
    "released": "2026-09",
    "sources": [
      "https://dev.meta.ai/docs/models",
      "https://dev.meta.ai/docs/choose-a-model",
      "https://dev.meta.ai/docs/pricing-rate-limits",
      "https://research.meta.ai/blog/introducing-muse-spark-1-3",
      "https://www.benchleader.com/compare/muse-ember-1-1-vs-muse-spark-1-3"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-10-15 under the Muse Model License and Acceptable Use Policy. Meta publishes no per-token price
  // because it does not host the model; hosted providers set their own. Independent results: Artificial Analysis
  // Intelligence Index 39, the top US open-weight model at the time; Plotly data-analysis test 38/43.
  {
    "id": "muse-spark-open",
    "name": "Muse Spark Open",
    "provider": "meta",
    "summary": "Self-hosted multimodal coding and agents",
    "description": "The open-weight release of Muse Spark: an 816B MoE with 42B active, 1M context, and text, image, audio and video input, for self-hosted coding and agent work. Meta's API does not serve it, and it needs large GPU memory.",
    "bestFor": [
      "implementation",
      "agentic",
      "long-context"
    ],
    "cautions": [
      "Not on Meta Model API; self-host or use a third-party host",
      "Serving loads all 816B weights into GPU memory"
    ],
    "input": [
      "text",
      "image",
      "audio",
      "video"
    ],
    "contextWindow": 1048576,
    "openWeights": true,
    "released": "2026-10",
    "sources": [
      "https://dev.meta.ai/docs/muse-spark-open",
      "https://dev.meta.ai/docs/models",
      "https://research.meta.ai/blog/muse-spark-open",
      "https://artificialanalysis.ai/articles/reflection-beam",
      "https://plotly.com/blog/reflection-beam-1-0-plotly-data-analytics-bench"
    ],
    "reviewed": "2026-12-14"
  },
  // The catalog id has no version. Meta serves muse-ember-1.1 (recommended, released 2026-12-08) and muse-
  // ember-1.0 (about a month earlier per Plotly). Price and release date describe 1.1; 1.0 is $0.10/$0.50 up to
  // 200K input and $0.30/$1.50 above. 1.1 is free on Model API until 2026-12-15 23:59 PT, with a 150 RPM limit
  // during that period. The correlation caution comes from Plotly's independent test, where 1.1 scored 38/43.
  {
    "id": "muse-ember",
    "aliases": [
      "muse-ember-1.1",
      "muse-ember-1.0"
    ],
    "name": "Muse Ember",
    "provider": "meta",
    "summary": "Cheap sub-agent and bulk processing work",
    "description": "Meta's low-cost execution model that takes the same requests as Muse Spark, made for sub-agent tasks, tool calls, routing and processing many files or records. A larger Muse model should do the planning.",
    "bestFor": [
      "subagent",
      "data",
      "agentic"
    ],
    "cautions": [
      "Version 1.0 bills prompts over 200K tokens at 3x rates",
      "May answer causal questions from raw correlation"
    ],
    "input": [
      "text",
      "image",
      "video",
      "audio"
    ],
    "contextWindow": 1048576,
    "openWeights": false,
    "costTier": 1,
    "released": "2026-12",
    "sources": [
      "https://dev.meta.ai/docs/models",
      "https://dev.meta.ai/docs/choose-a-model",
      "https://dev.meta.ai/docs/pricing-rate-limits",
      "https://research.meta.ai/blog/muse-ember-1-1",
      "https://plotly.com/blog/meta-muse-ember-1-1-plotly-data-analytics-bench",
      "https://www.benchleader.com/compare/muse-ember-1-1-vs-muse-spark-1-3"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-11-04 under the Tencent Hy License. The model card says video frames can be processed, but
  // published vLLM settings disable video and the card lists text and image understanding, so video is omitted.
  // The Hy4 launch post says 'a notable gap remains' to top proprietary models on long-horizon coding, research
  // math and advanced visual QA. The ranking claims (Artificial Analysis, Agent Arena) come from Tencent's press
  // release.
  {
    "id": "hy4",
    "name": "Hy4",
    "provider": "tencent",
    "summary": "Complex coding and front-end or game work",
    "description": "Tencent's open-weight 770B MoE flagship (49B active) with 1M context and image input, which Tencent recommends for complex work such as long-horizon software engineering, game development and deep research.",
    "bestFor": [
      "implementation",
      "front-end",
      "agentic"
    ],
    "cautions": [
      "Tencent reports a gap to top models on long coding"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1048576,
    "openWeights": true,
    "costTier": 2,
    "released": "2026-11",
    "sources": [
      "https://tencent.ai/research/hy4",
      "https://huggingface.co/tencent/Hy4",
      "https://www.tencent.com/tencent-launches-hy4-flash-to-power-high-speed-cost-efficient-ai-d",
      "https://hy.tencent.ai/research/hy4-flash"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-11-16. Tencent's pages state 224B total parameters while the GitHub README says 220B; both
  // include about 64B of Engram parameters. The TokenHub listing gives a 1024K context, 960K maximum input and 64K
  // maximum output. The 'subagent' tag rests on TokenHub's 'high-frequency, large-scale workloads' wording. A 50%
  // launch discount ran on TokenHub; the price shown is list. Tencent's blind user test is internal, not
  // independent.
  {
    "id": "hy4-flash",
    "name": "Hy4 flash",
    "provider": "tencent",
    "summary": "Very cheap everyday research and documents",
    "description": "Tencent's low-cost open-weight MoE with about 12B active parameters, 1M context and image input, recommended for everyday work such as research, documents, slides and computer use. Tencent says long coding tasks dip versus Hy4.",
    "bestFor": [
      "search",
      "subagent",
      "agentic"
    ],
    "cautions": [
      "Slightly weaker than Hy4 on long-horizon coding"
    ],
    "input": [
      "text",
      "image"
    ],
    "contextWindow": 1048576,
    "openWeights": true,
    "costTier": 1,
    "released": "2026-11",
    "sources": [
      "https://hy.tencent.ai/research/hy4-flash",
      "https://www.tencent.com/tencent-launches-hy4-flash-to-power-high-speed-cost-efficient-ai-d",
      "https://github.com/Tencent-Hunyuan/Hy4-flash",
      "https://cloud.tencent.com/tokenhub/hy4-flash-en"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-09-22 with MIT-licensed weights (Pro-RL; Google's Model Garden also lists MOPD variants from
  // 2026-10-20). Xiaomi publishes the context as '1M'; Vertex Model Garden gives 1,048,576. An UltraSpeed mode
  // costs 10x ($4.35/$8.70). The Artificial Analysis score of 46 is as quoted by Xiaomi.
  {
    "id": "mimo-v2.6-pro",
    "name": "MiMo-V2.6-Pro",
    "provider": "xiaomi",
    "summary": "Low-priced open model for hard, long tasks",
    "description": "Xiaomi's open-weight 1.02T MoE (42B active) with 1M context and text, image, video and audio input, for complex projects, long tasks, security and research at a low token price. Xiaomi admits a gap to the top closed models.",
    "bestFor": [
      "implementation",
      "agentic",
      "long-context"
    ],
    "cautions": [
      "Vendor reports a gap to the strongest closed models",
      "API capped at 100 requests per minute"
    ],
    "input": [
      "text",
      "image",
      "video",
      "audio"
    ],
    "contextWindow": 1048576,
    "openWeights": true,
    "costTier": 1,
    "released": "2026-09",
    "sources": [
      "https://mimo.xiaomi.com/mimo-v2-6/article",
      "https://mimo.mi.com/docs/en-US/news/latest/v2-6",
      "https://mimo.mi.com/models/en-US/mimo-v2.6-pro",
      "https://mimo.mi.com/docs/price/pay-as-you-go",
      "https://huggingface.co/XiaomiMiMo/MiMo-V2.6-Pro-RL",
      "https://console.cloud.google.com/vertex-ai/publishers/xiaomimimo/model-garden/mimo-v2.6"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-09-22 with MIT-licensed weights. The lower-ceiling wording rests on Xiaomi positioning Pro, not
  // Flash, for complex long tasks; no independent comparison was found. Xiaomi publishes the context as '1M';
  // 1,048,576 comes from Vertex Model Garden.
  {
    "id": "mimo-v2.6-flash",
    "name": "MiMo-V2.6-Flash",
    "provider": "xiaomi",
    "summary": "Very cheap multimodal model for high volume",
    "description": "Xiaomi's open-weight 309B MoE (15B active) with 1M context and text, image, video and audio input, aimed at frequent calls, large batches and multi-agent setups. It costs a third of MiMo-V2.6-Pro, with a lower ceiling.",
    "bestFor": [
      "subagent",
      "agentic",
      "vision"
    ],
    "cautions": [
      "API capped at 100 requests per minute"
    ],
    "input": [
      "text",
      "image",
      "video",
      "audio"
    ],
    "contextWindow": 1048576,
    "openWeights": true,
    "costTier": 1,
    "released": "2026-09",
    "sources": [
      "https://mimo.mi.com/models/en-US/mimo-v2.6-flash",
      "https://mimo.mi.com/docs/price/pay-as-you-go",
      "https://mimo.mi.com/docs/en-US/quick-start/model",
      "https://huggingface.co/XiaomiMiMo/MiMo-V2.6-Flash-RL",
      "https://mimo.xiaomi.com/mimo-v2-6/article"
    ],
    "reviewed": "2026-12-14"
  },
  // Announced 2026-10-05; weights released 2026-10-16. Reflection's first-party API is a free public beta and
  // Reflection publishes no per-token price, so price is null; third-party hosts list roughly $0.25-$0.40 input
  // and $1.00-$1.20 output. The model card says 1M context; 1,048,576 comes from Ridge citing Reflection's API
  // docs, and Cloudflare serves only 262,144. Artificial Analysis measured Terminal-Bench 4.0 at 3.0%, a 47%
  // hallucination rate, and a Coding Agent Index of 28. The 'data' tag rests on Plotly's test, where Beam caught
  // all planted data-quality issues (36/43), though low cache hits made it costly there. The OpenRouter slug
  // linked from the Hugging Face page resolves through the id, since lookups drop the vendor prefix.
  {
    "id": "beam-1.0-501b-a23b",
    "name": "Beam 1.0",
    "shortName": "Beam",
    "provider": "reflection",
    "summary": "Token-efficient open model for agent workflows",
    "description": "Reflection's Apache-2.0 501B MoE (23B active), text-only with 1M context, designed for token-efficient reasoning and agent tool use. Independent tests found it strong on business workflows but weak on terminal tasks.",
    "bestFor": [
      "agentic",
      "math",
      "data"
    ],
    "cautions": [
      "Weak on terminal tasks in independent tests",
      "High hallucination rate on AA-Omniscience",
      "Text input only"
    ],
    "input": [
      "text"
    ],
    "contextWindow": 1048576,
    "openWeights": true,
    "released": "2026-10",
    "sources": [
      "https://reflection.ai/beam-model-card",
      "https://reflection.ai/blog/beam-is-available",
      "https://huggingface.co/reflection/Beam-1.0-501B-A23B",
      "https://huggingface.co/blog/reflection-beam",
      "https://artificialanalysis.ai/articles/reflection-beam",
      "https://artificialanalysis.ai/models/reflection-beam",
      "https://plotly.com/blog/reflection-beam-1-0-plotly-data-analytics-bench",
      "https://ridgebench.com/models/beam-1.0"
    ],
    "reviewed": "2026-12-14"
  },
  // Released 2026-06-04 under OpenMDW-1.1, with weights, data and recipes published. NVIDIA publishes no per-token
  // list price (build.nvidia.com is a trial service), so price is null; hosts listed $0.50-$1.00 input and
  // $1.70-$3.00 output as of 2026-12-10, per dbggr. The 262K cap is reported by dbggr for CoreWeave and others.
  // Plotly's data-analysis test scored it 34/43 for $7.06. NVIDIA's throughput comparisons are vendor figures.
  {
    "id": "nemotron-3-ultra-550b-a55b",
    "name": "NVIDIA Nemotron 3 Ultra",
    "shortName": "Nemotron 3 Ultra",
    "provider": "nvidia",
    "summary": "Open text model for long agent orchestration",
    "description": "NVIDIA's fully open 550B hybrid Mamba-Transformer MoE (55B active) with 1M context, built for high-throughput reasoning and orchestration in long-running agents. It takes text only and does not support structured output.",
    "bestFor": [
      "agentic",
      "planning",
      "long-context"
    ],
    "cautions": [
      "Text input only",
      "Structured output not supported",
      "Many hosts cap context at 262K"
    ],
    "input": [
      "text"
    ],
    "contextWindow": 1048576,
    "openWeights": true,
    "released": "2026-06",
    "sources": [
      "https://research.nvidia.com/labs/nemotron/Nemotron-3-Ultra",
      "https://build.nvidia.com/nvidia/nemotron-3-ultra-550b-a55b",
      "https://huggingface.co/nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-BF16",
      "https://developer.nvidia.com/blog/nvidia-nemotron-3-ultra-powers-faster-more-efficient-reasoning-for-long-running-agents",
      "https://research.nvidia.com/labs/nemotron/files/NVIDIA-Nemotron-3-Ultra-Technical-Report.pdf",
      "https://dbggr.dev/models/nvidia-nemotron-3-ultra",
      "https://plotly.com/blog/reflection-beam-1-0-plotly-data-analytics-bench"
    ],
    "reviewed": "2026-12-14"
  },
];
