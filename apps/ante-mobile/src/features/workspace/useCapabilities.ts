import { useMemo } from "react";

import { useConnection } from "@/features/connection/ConnectionProvider";

import { type Capability, parseCapabilities } from "./capabilities";

/** The paired desktop's capabilities; stable between polls that do not change them. */
export function useCapabilities(): readonly Capability[] {
  const catalog = useConnection()?.catalog;
  const key = parseCapabilities(catalog).join(",");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => parseCapabilities(catalog), [key]);
}

export function useHasCapability(name: Capability): boolean {
  return useCapabilities().includes(name);
}
