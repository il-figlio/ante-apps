import { hasCapability } from "@/features/workspace/capabilities";

/** What the paired host is, as far as deciding its approvals goes. */
export type ApprovalHost = {
  /** An Ante Box: there is no Mac beside it to decide anything on. */
  box: boolean;
  /** An older host can leave part of a request out without saying so, tool or app action alike. */
  needsUpdate: boolean;
  /** What is known of the host is a saved copy: it has not reported since this connection began. */
  checking?: boolean;
};

type HostCatalog = {
  supportedMethods?: unknown;
  compat?: { features?: unknown } | null;
  host?: { name?: unknown } | null;
};

/**
 * A Box is known by how it was paired (`boxSlot`) or by what it reports. Any one sign is enough: older
 * Boxes lack some of them, and Ante Desktop sends none. `fullToolRequest` is the host's promise that a
 * tool request is whole or says it is not (OPERATOR_LINK_CONTRACT.md); a host without it needs the update.
 */
export function approvalHost(
  catalog: object | null | undefined,
  desktop?: { boxSlot?: unknown } | null,
  reported = true,
): ApprovalHost {
  const { supportedMethods, compat, host } = (catalog ?? {}) as HostCatalog;
  const box =
    desktop?.boxSlot !== undefined ||
    hasCapability(catalog, "boxAuth") ||
    host?.name === "Ante Box" ||
    Array.isArray(supportedMethods);
  const whole = Array.isArray(compat?.features) && compat.features.includes("fullToolRequest");
  return reported ? { box, needsUpdate: !whole } : { box, needsUpdate: !whole, checking: true };
}
