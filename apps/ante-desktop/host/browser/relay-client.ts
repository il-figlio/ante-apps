/**
 * The host's client for the browse relay's owner routes (Ante patches 0001 and 0003). Loopback only: the relay is
 * never reached over a network, and both secrets (the relay token and the owner token) travel only on 127.0.0.1.
 */
export type RelayPhase = "agent" | "entry" | "held";
export type RelayStatus = { phase: RelayPhase; blind: boolean; startedAt?: number; origin?: string };
export type PendingCommit = {
  id: string;
  category: "purchase" | "post" | "deploy" | "delete";
  method: string;
  origin: string;
  path: string;
  queryNames: string[];
  fieldNames: string[];
  requestedAt: number;
};
export type CommitListing = { enabled: boolean; policy: { mode: "protected" | "all"; origins: string[] }; pending: PendingCommit[] };

export interface RelayLike {
  status(): Promise<RelayStatus>;
  begin(): Promise<RelayStatus>;
  heartbeat(): Promise<RelayStatus>;
  hold(): Promise<RelayStatus>;
  done(): Promise<RelayStatus & { finished?: { origin?: string; durationMs: number; cleared: number; unreachableFrames: number } }>;
  discard(): Promise<RelayStatus>;
  commitListing(): Promise<CommitListing>;
  commitDecide(id: string, decision: "allow" | "deny"): Promise<boolean>;
}

export class RelayClient implements RelayLike {
  constructor(
    private readonly options: {
      port: number;
      relayToken: () => string;
      ownerToken: () => string;
      fetch?: typeof fetch;
    },
  ) {
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error("Invalid relay port");
  }

  private async call<T>(method: "GET" | "POST", path: string, owner: boolean, body?: unknown): Promise<T> {
    const response = await (this.options.fetch ?? fetch)(`http://127.0.0.1:${this.options.port}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.options.relayToken()}`,
        ...(owner ? { "x-browse-owner-token": this.options.ownerToken() } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }
    if (!response.ok) throw new Error(String((parsed as { error?: unknown }).error ?? `The browser relay answered ${response.status}`));
    return parsed as T;
  }

  status = () => this.call<RelayStatus>("GET", "/owner-entry/status", false);
  begin = () => this.call<RelayStatus>("POST", "/owner-entry/begin", true);
  heartbeat = () => this.call<RelayStatus>("POST", "/owner-entry/heartbeat", true);
  hold = () => this.call<RelayStatus>("POST", "/owner-entry/hold", true);
  done = () => this.call<RelayStatus & { finished?: { origin?: string; durationMs: number; cleared: number; unreachableFrames: number } }>("POST", "/owner-entry/done", true);
  discard = () => this.call<RelayStatus>("POST", "/owner-entry/discard", true);
  commitListing = () => this.call<CommitListing>("GET", "/commit-gate/pending", true);
  async commitDecide(id: string, decision: "allow" | "deny") {
    return (await this.call<{ decided: boolean }>("POST", "/commit-gate/decide", true, { id, decision })).decided;
  }
}
