/** What a desktop may list in `workspace.list`'s `capabilities` (plan 2.6). */
export const CAPABILITIES = [
  "boxAuth",
  "boxApiKeys",
  "approvals",
  "push",
  "scopes",
  "journal",
  "focus",
  "stats",
  "chief",
  "attention",
  // The operator link's approvals queue and audit log. Not `approvals`, which
  // is M-3's planned capability for the phone's own approvals.
  "operatorApprovals",
  // A harness permission request in a conversation this phone started can be decided here:
  // the decision echoes the digest it was shown, and the desktop re-checks it.
  "toolApprovals",
  // A follow-up sent during a running turn is queued or steers it. Only asked of a host that
  // publishes `supportedMethods`; one that does not is taken to queue, as Ante Desktop does.
  "queue",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

const NONE: readonly Capability[] = [];

/**
 * The capabilities a `workspace.list` reply carries. A desktop without the
 * field, like today's, has none; anything that is not a known name is ignored.
 */
export function parseCapabilities(catalog: object | null | undefined): readonly Capability[] {
  const raw = (catalog as { capabilities?: unknown } | null | undefined)?.capabilities;
  if (!Array.isArray(raw)) return NONE;
  const known = CAPABILITIES.filter((name) => raw.includes(name));
  return known.length ? known : NONE;
}

export function hasCapability(catalog: object | null | undefined, name: Capability): boolean {
  return parseCapabilities(catalog).includes(name);
}
