import type { ModelProviderId } from "./types";

/** Who makes each model. Names only: logos belong to the apps, not this package. */
export const MODEL_PROVIDERS: Record<ModelProviderId, { name: string }> = {
  anthropic: { name: "Anthropic" },
  openai: { name: "OpenAI" },
  google: { name: "Google" },
  xai: { name: "xAI" },
  moonshot: { name: "Moonshot AI" },
  alibaba: { name: "Alibaba Qwen" },
  deepseek: { name: "DeepSeek" },
  zhipu: { name: "Z.ai" },
  minimax: { name: "MiniMax" },
  meta: { name: "Meta" },
  tencent: { name: "Tencent" },
  xiaomi: { name: "Xiaomi" },
  reflection: { name: "Reflection AI" },
  nvidia: { name: "NVIDIA" },
};
