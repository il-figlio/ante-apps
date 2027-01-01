import type { AgentModel } from "../model/models";

/** Only a catalogued Ante route has an account label. Never infer one from an id. */
export function modelLabel(model: Pick<AgentModel, "name" | "harness" | "provider">) {
  const route = model.harness === "ante" ? model.provider?.name.trim() : undefined;
  return { route, label: route ? `${model.name} · ${route}` : model.name };
}

/** Clip the provider end first on narrow controls, keeping the account suffix. */
export function ModelRoute({ route }: { route: string }) {
  return (
    <span dir="rtl" title={route} className="block truncate text-left text-[11px] leading-3 text-content/60">
      <bdi>{route}</bdi>
    </span>
  );
}
