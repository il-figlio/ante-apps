import { afterEach, describe, expect, it } from "vitest";
import {
  AnteEventMapper,
  anteOpLine,
  antePermissionMode,
  antePolicy,
  anteTargetFor,
  anteAccountHeading,
  anteProviderDisplayName,
  buildAnteModels,
  buildApprovalResponse,
  buildResumeSession,
  buildStartSession,
  buildUpdateSession,
  decodeAnteModelId,
  encodeAnteModelId,
  parseAnteCatalog,
  parseAnteCredentials,
  setAnteCredentialReferences,
  verifyAnteSession,
  anteSessionInfo,
  ANTE_ACCOUNT_UNCONFIRMED,
} from "./anteProtocol";

// Fixtures follow crates/protocol-shape/src/msg.rs (v0.3.4): externally tagged
// serde enums inside `{ timestamp, id, event }`.
const frame = (event: unknown) =>
  JSON.stringify({ timestamp: "2026-11-10T00:00:00Z", id: "evt_X", event });

function run(mapper: AnteEventMapper, event: unknown) {
  const parsed = mapper.parse(frame(event));
  expect(parsed).not.toBeNull();
  return mapper.map(parsed!);
}

describe("model ids", () => {
  it("round-trips provider, credential and model", () => {
    const id = encodeAnteModelId({
      providerId: "anthropic-subscription",
      credentialName: "anthropic/personal",
      modelId: "claude-opus-5-5",
    });
    expect(id).toBe(
      "ante:anthropic-subscription~anthropic/personal~claude-opus-5-5",
    );
    expect(id).not.toContain("[");
    expect(decodeAnteModelId(id)).toEqual({
      providerId: "anthropic-subscription",
      credentialName: "anthropic/personal",
      modelId: "claude-opus-5-5",
    });
  });

  it("treats ante:default and malformed ids as no selection", () => {
    expect(decodeAnteModelId("ante:default")).toBeNull();
    expect(decodeAnteModelId("claude:sonnet-5")).toBeNull();
    expect(decodeAnteModelId("ante:a~b")).toBeNull();
    expect(decodeAnteModelId("ante:a~b~c[1m]")).toBeNull();
  });

  it("resolves a target, omitting the credential for auto", () => {
    expect(
      anteTargetFor("ante:openai~auto~gpt-6-astra", { effort: "high" }),
    ).toEqual({ provider: "openai", model: "gpt-6-astra", effort: "high" });
    expect(
      anteTargetFor("ante:anthropic-subscription~anthropic/personal~m"),
    ).toEqual({
      provider: "anthropic-subscription",
      model: "m",
      credential: "oauth:anthropic/personal",
    });
    expect(anteTargetFor("ante:default")).toEqual({});
  });
});

describe("ops", () => {
  it("wraps ops in the id envelope", () => {
    const line = JSON.parse(anteOpLine("Interrupt"));
    expect(line.op).toBe("Interrupt");
    expect(line.id).toMatch(/^op_[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it("builds StartSession with the pinned account and AskUser enabled and TodoWrite on", () => {
    const op = buildStartSession({
      cwd: "/work",
      mode: antePermissionMode("full-access"),
      target: {
        provider: "anthropic-subscription",
        model: "claude-opus-5-5",
        credential: "oauth:anthropic/personal",
        effort: "high",
      },
    });
    expect(op).toEqual({
      StartSession: {
        provider: "anthropic-subscription",
        model: "claude-opus-5-5",
        credential: "oauth:anthropic/personal",
        effort: "high",
        cwd: "/work",
        permission_mode: "yolo",
        include_tools: ["TodoWrite"],
        unattended: false,
      },
    });
  });

  it("omits provider, model and credential for ante:default", () => {
    const start = buildStartSession({ cwd: "/w", mode: "strict", target: {} });
    expect(Object.keys((start as any).StartSession).sort()).toEqual([
      "cwd",
      "include_tools",
      "permission_mode",
      "tools",
      "unattended",
    ]);
  });

  it("builds Resume and Update ops", () => {
    expect(buildResumeSession("ses_1", "yolo", "oauth:a/b")).toEqual({
      ResumeSession: {
        session_id: "ses_1",
        unattended: false,
        permission_mode: "yolo",
        include_tools: ["TodoWrite"],
        credential: "oauth:a/b",
      },
    });
    expect(
      buildUpdateSession({
        target: { provider: "openai", model: "gpt-6", effort: "low" },
        mode: "auto",
      }),
    ).toEqual({
      UpdateSession: {
        provider: "openai",
        model: { id: "gpt-6", effort: "low" },
        permission_mode: "auto",
      },
    });
  });

  it("starts and resumes a mode that asks with a fixed list of tools, without sub-agents", () => {
    const list = ["AskUser", "Bash", "Edit", "Read", "TodoWrite", "WebFetch", "WebSearch", "Write"];
    for (const [runtime, planning] of [["supervised", false], ["auto-accept-edits", false], ["full-access", true]] as const) {
      const mode = antePermissionMode(runtime, planning);
      const start = (buildStartSession({ cwd: "/w", mode, target: {} }) as any).StartSession;
      const resume = (buildResumeSession("ses_1", mode) as any).ResumeSession;
      for (const op of [start, resume]) {
        expect(op).toMatchObject({ permission_mode: "strict", tools: list, include_tools: ["TodoWrite"] });
        // Would replace the person's own exclude_tools.
        expect(op.exclude_tools).toBeUndefined();
      }
      const alone = (buildStartSession({ cwd: "/w", mode, target: {}, unattended: true }) as any).StartSession;
      expect(alone.tools).toEqual(list.filter((tool) => tool !== "AskUser"));
    }
    for (const mode of ["auto", "yolo"] as const) {
      expect((buildResumeSession("ses_1", mode) as any).ResumeSession.tools).toBeUndefined();
    }
  });

  it("maps runtime modes", () => {
    expect(antePermissionMode("supervised")).toBe("strict");
    expect(antePermissionMode("auto-accept-edits")).toBe("strict");
    expect(antePermissionMode("auto")).toBe("auto");
    expect(antePermissionMode("full-access", true)).toBe("strict");
    expect(antePolicy("auto-accept-edits", false, "Edit")).toBe("check");
    expect(antePolicy("auto-accept-edits", false, "Bash")).toBe("ask");
    expect(antePolicy("supervised", true, "Read")).toBe("allow");
    expect(antePolicy("supervised", true, "Bash")).toBe("deny");
  });
});

describe("SessionStart verification", () => {
  const start = {
    session_id: "ses_01",
    cwd: "/work",
    permission_mode: "strict",
    provider: {
      id: "anthropic-subscription",
      display_name: "Anthropic Subscription",
      credential: "oauth:anthropic/personal",
    },
    model: { id: "claude-opus-5-5", effort: "medium" },
  };

  it("accepts a matching echo", () => {
    const info = anteSessionInfo(start)!;
    expect(
      verifyAnteSession(info, {
        provider: "anthropic-subscription",
        model: "claude-opus-5-5",
        credential: "oauth:anthropic/personal",
      }),
    ).toBeNull();
  });

  it("refuses a different or missing credential echo", () => {
    const target = {
      provider: "anthropic-subscription",
      credential: "oauth:anthropic/work",
    };
    expect(verifyAnteSession(anteSessionInfo(start)!, target)).toBe(
      ANTE_ACCOUNT_UNCONFIRMED,
    );
    const bare = anteSessionInfo({
      ...start,
      provider: { id: "anthropic-subscription", display_name: "x" },
    })!;
    expect(verifyAnteSession(bare, target)).toBe(ANTE_ACCOUNT_UNCONFIRMED);
  });

  it("refuses a different model", () => {
    expect(
      verifyAnteSession(anteSessionInfo(start)!, { model: "other" }),
    ).toMatch(/provider and model/);
  });
});

describe("event mapping", () => {
  it("surfaces SessionStart for verification", () => {
    const mapper = new AnteEventMapper();
    const out = run(mapper, {
      SessionStart: { session_id: "ses_9", cwd: "/w", provider: { id: "p" } },
    });
    expect(out.sessionStart?.sessionId).toBe("ses_9");
  });

  it("streams text once, even when the whole message follows the deltas", () => {
    const mapper = new AnteEventMapper();
    const events = [
      run(mapper, { TurnStart: { turn_id: "turn_1" } }),
      run(mapper, { MessageDelta: "po" }),
      run(mapper, { MessageDelta: "ng" }),
      run(mapper, { AgentMessage: "pong" }),
      run(mapper, {
        TurnEnd: { turn_id: "turn_1", status: "Completed", steps: 1 },
      }),
    ];
    const flat = events.flatMap((e) => e.events);
    expect(flat).toEqual([
      { type: "turn.started", providerTurnId: "turn_1" },
      { type: "message.delta", text: "po" },
      { type: "message.delta", text: "ng" },
      { type: "message.completed" },
    ]);
    expect(events[4].turnEnd).toEqual({ status: "completed" });
  });

  it("uses a lone AgentMessage as the text", () => {
    const mapper = new AnteEventMapper();
    expect(run(mapper, { AgentMessage: "hi" }).events).toEqual([
      { type: "message.delta", text: "hi" },
      { type: "message.completed" },
    ]);
  });

  it("maps reasoning deltas", () => {
    const mapper = new AnteEventMapper();
    run(mapper, { ThinkingDelta: "hmm" });
    expect(run(mapper, { MessageDelta: "a" }).events).toEqual([
      { type: "reasoning.completed" },
      { type: "message.delta", text: "a" },
    ]);
  });

  it("maps a tool call through start, update and end", () => {
    const mapper = new AnteEventMapper({ cwd: "/work" });
    const started = run(mapper, {
      ToolStart: {
        id: "tu_1",
        name: "Edit",
        args: {
          file_path: "/work/src/a.ts",
          old_string: "a",
          new_string: "b",
        },
      },
    }).events[0];
    expect(started).toMatchObject({
      type: "tool.started",
      callId: "tu_1",
      kind: "edit",
      status: "in_progress",
      paths: ["/work/src/a.ts"],
    });
    expect(
      run(mapper, {
        ToolUpdate: { tool_use_id: "tu_1", seq: 1, message: "applying" },
      }).events[0],
    ).toMatchObject({ type: "tool.updated", detail: "applying" });
    expect(
      run(mapper, {
        ToolEnd: {
          tool_use_id: "tu_1",
          tool_name: "Edit",
          status: "Completed",
          result_json: { output: "ok" },
        },
      }).events[0],
    ).toMatchObject({
      type: "tool.updated",
      callId: "tu_1",
      status: "completed",
      detail: "ok",
    });
  });

  it("marks failed and denied tools", () => {
    const mapper = new AnteEventMapper();
    const failed = run(mapper, {
      ToolEnd: {
        tool_use_id: "x",
        tool_name: "Bash",
        status: "Failed",
        result_json: "boom",
      },
    }).events[0];
    expect(failed).toMatchObject({ status: "failed", detail: "boom" });
    const denied = run(mapper, {
      ToolEnd: {
        tool_use_id: "y",
        tool_name: "Bash",
        status: "Denied",
        result_json: null,
      },
    }).events[0];
    expect(denied).toMatchObject({ status: "failed", detail: "Denied" });
  });

  /** One stdout line, as Ante writes it: numbers in `args` keep every digit. */
  const pauseLine = (...calls: [id: string, name: string, args: string][]) =>
    `{"type":"event","event":{"TurnPause":{"turn_id":"t","reason":{"Approval":{"message":"?","tools":[${calls
      .map(([id, name, args]) => `{"id":"${id}","name":"${name}","args":${args}}`)
      .join(",")}]}}}}}`;
  const read = (mapper: AnteEventMapper, line: string) => {
    const event = mapper.parse(line);
    expect(event).not.toBeNull();
    return mapper.map(event!);
  };
  const askedIn = (events: any[]) => events.filter((e) => e.type === "approval.requested");

  it("does not state a call whose number was rounded when it was read", () => {
    const ask = (args: string) => askedIn(read(new AnteEventMapper(), pauseLine(["a", "Pay", args])).events)[0].request;
    for (const args of [
      '{"id":9007199254740993}',
      '{"id":-9007199254740993}',
      '{"list":[{"id":12345678901234567890}]}',
      '{"id":1e400}',
    ])
      expect(ask(args), args).toBeUndefined();
    expect(ask('{"id":9007199254740991,"price":0.1}')).toEqual({ tool: "Pay", args: { id: 9007199254740991, price: 0.1 } });
    expect(ask('{"id":"9007199254740993"}')).toEqual({ tool: "Pay", args: { id: "9007199254740993" } });
  });

  it("drops what was staged when Ante asks again about one of the calls", () => {
    const mapper = new AnteEventMapper();
    const first = read(mapper, pauseLine(["a", "Bash", '{"command":"ls"}'], ["b", "Bash", '{"command":"pwd"}'])).events;
    const [a, b] = askedIn(first).map((e) => e.requestId);
    expect(mapper.decide(a, "allow").op).toBeUndefined();
    const again = read(mapper, pauseLine(["a", "Bash", '{"command":"rm -rf x"}'], ["b", "Bash", '{"command":"pwd"}'])).events;
    expect(again.slice(0, 2)).toEqual([
      { type: "approval.resolved", requestId: a, decision: "cancelled" },
      { type: "approval.resolved", requestId: b, decision: "cancelled" },
    ]);
    // The old card for B can no longer send the Allow that was given for the old A.
    expect(mapper.decide(b, "allow")).toEqual({ events: [] });
    const [a2, b2] = askedIn(again).map((e) => e.requestId);
    mapper.decide(a2, "deny");
    expect((mapper.decide(b2, "allow").op as any).ApprovalResponse.responses).toEqual([
      { tool_use_id: "a", decision: "Deny" },
      { tool_use_id: "b", decision: "Accept" },
    ]);
  });

  it("drops the whole old pause when only one of its calls is asked again", () => {
    const mapper = new AnteEventMapper();
    const [a, b] = askedIn(read(mapper, pauseLine(["a", "Bash", "{}"], ["b", "Bash", "{}"])).events).map((e) => e.requestId);
    mapper.decide(a, "allow");
    const [a2] = askedIn(read(mapper, pauseLine(["a", "Bash", '{"command":"x"}'])).events).map((e) => e.requestId);
    expect(mapper.decide(b, "allow").op).toBeUndefined();
    expect((mapper.decide(a2, "deny").op as any).ApprovalResponse.responses).toEqual([{ tool_use_id: "a", decision: "Deny" }]);
    expect(mapper.awaitingUser()).toBe(false);
  });

  it("keeps two pauses about different calls apart", () => {
    const mapper = new AnteEventMapper();
    const [a] = askedIn(read(mapper, pauseLine(["a", "Bash", "{}"])).events).map((e) => e.requestId);
    const second = read(mapper, pauseLine(["b", "Bash", "{}"])).events;
    expect(second.some((e) => e.type === "approval.resolved")).toBe(false);
    expect((mapper.decide(a, "allow").op as any).ApprovalResponse.responses).toEqual([{ tool_use_id: "a", decision: "Accept" }]);
  });

  it("does not bring back an answer that failed to send once Ante has asked again", () => {
    const mapper = new AnteEventMapper();
    const [a] = askedIn(read(mapper, pauseLine(["a", "Bash", "{}"])).events).map((e) => e.requestId);
    const sending = mapper.decide(a, "allow");
    read(mapper, pauseLine(["a", "Bash", '{"command":"rm x"}']));
    expect(sending.restore!()).toEqual([{ type: "approval.resolved", requestId: a, decision: "cancelled" }]);
    expect(mapper.decide(a, "allow")).toEqual({ events: [] });
  });

  it("refuses two calls that share an id", () => {
    const out = read(new AnteEventMapper(), pauseLine(["a", "Bash", '{"command":"ls"}'], ["a", "Bash", '{"command":"rm x"}']));
    expect(askedIn(out.events)).toEqual([]);
    expect((out.autoResponse as any).ApprovalResponse.responses).toEqual([{ tool_use_id: "a", decision: "Deny" }]);
  });

  it("turns an approval pause into numbered requests and one response", () => {
    const mapper = new AnteEventMapper();
    const out = run(mapper, {
      TurnPause: {
        turn_id: "turn_2",
        reason: {
          Approval: {
            message: "approve?",
            tools: [
              { id: "tu_a", name: "Bash", args: { command: "ls" } },
              { id: "tu_b", name: "Write", args: { file_path: "/w/x" } },
            ],
          },
        },
      },
    });
    const asked = out.events.filter((e) => e.type === "approval.requested");
    expect(asked).toHaveLength(2);
    expect(asked.map((e: any) => e.requestId)).toEqual([1, 2]);
    expect(asked[0]).toMatchObject({
      callId: "tu_a",
      kind: "execute",
      request: { tool: "Bash", args: { command: "ls" } },
    });
    expect((asked[1] as any).request).toEqual({ tool: "Write", args: { file_path: "/w/x" } });

    const first = mapper.decide(1, "allow");
    expect(first.op).toBeUndefined();
    const second = mapper.decide(2, "deny");
    expect(second.op).toEqual(
      buildApprovalResponse("turn_2", [
        { toolUseId: "tu_a", decision: "allow" },
        { toolUseId: "tu_b", decision: "deny" },
      ]),
    );
    expect((second.op as any).ApprovalResponse.responses).toEqual([
      { tool_use_id: "tu_a", decision: "Accept" },
      { tool_use_id: "tu_b", decision: "Deny" },
    ]);
  });

  it("answers policy-settled approvals without asking", () => {
    const mapper = new AnteEventMapper({ policy: () => "allow" });
    const out = run(mapper, {
      TurnPause: {
        turn_id: "t",
        reason: {
          Approval: { message: "", tools: [{ id: "a", name: "Edit", args: {} }] },
        },
      },
    });
    expect(out.events).toEqual([]);
    expect(out.autoResponse).toEqual(
      buildApprovalResponse("t", [{ toolUseId: "a", decision: "allow" }]),
    );
  });

  it("discards a staged Allow when cancelling an incomplete batch", () => {
    const mapper = new AnteEventMapper();
    run(mapper, {
      TurnPause: {
        turn_id: "t",
        reason: { Approval: { message: "", tools: [
          { id: "a", name: "Bash", args: {} },
          { id: "b", name: "Write", args: {} },
        ] } },
      },
    });
    mapper.decide(1, "allow");
    const { events, ops } = mapper.denyAll();
    expect(events).toContainEqual({ type: "approval.resolved", requestId: 1, decision: "cancelled" });
    expect(ops).toEqual([buildApprovalResponse("t", [
      { toolUseId: "a", decision: "deny" },
      { toolUseId: "b", decision: "deny" },
    ])]);
    expect(mapper.awaitingUser()).toBe(false);
  });

  it("denies open approvals on cancel", () => {
    const mapper = new AnteEventMapper();
    run(mapper, {
      TurnPause: {
        turn_id: "t",
        reason: {
          Approval: { message: "", tools: [{ id: "a", name: "Bash", args: {} }] },
        },
      },
    });
    const { events, ops } = mapper.denyAll();
    expect(events).toEqual([
      { type: "approval.resolved", requestId: 1, decision: "deny" },
    ]);
    expect(ops).toHaveLength(1);
  });

  it("maps turn endings", () => {
    const mapper = new AnteEventMapper();
    expect(
      run(mapper, {
        TurnEnd: {
          turn_id: "t",
          status: { Interrupted: { reason: "user" } },
          steps: 0,
        },
      }).turnEnd,
    ).toEqual({ status: "interrupted" });
    const error = run(mapper, {
      TurnEnd: {
        turn_id: "t",
        status: {
          Error: { kind: "oauth", headline: "unauthorized", details: ["HTTP 401"] },
        },
        steps: 0,
      },
    }).turnEnd;
    expect(error).toMatchObject({ status: "error", kind: "oauth" });
    expect((error as any).message).toContain("unauthorized\nHTTP 401");
  });

  it("reports a top-level Error and context usage", () => {
    const mapper = new AnteEventMapper();
    expect(run(mapper, { Error: "credential is outside the pool" }).error).toBe(
      "credential is outside the pool",
    );
    expect(
      run(mapper, {
        UsageUpdate: {
          usage: { input_tokens: 1, output_tokens: 2 },
          context: { used_tokens: 10, limit_tokens: 100 },
        },
      }).events,
    ).toEqual([
      {
        type: "turn.metrics",
        inputTokens: 1,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheHitPercent: 0,
      },
      { type: "context", used: 10, window: 100 },
    ]);
  });

  it("ignores non-JSON lines", () => {
    expect(new AnteEventMapper().parse("not json")).toBeNull();
  });
});

describe("catalog", () => {
  // Shapes from `ante auth list --json` and `ante catalog` (Ante 0.3.4).
  const credentials = parseAnteCredentials(
    JSON.stringify({
      credentials: [
        {
          reference: "oauth:anthropic/personal",
          kind: "oauth",
          name: "anthropic/personal",
          issuer: "platform.claude.com",
          account: null,
          state: "valid",
          used_by: ["anthropic-subscription"],
        },
        {
          reference: "oauth:anthropic/work",
          kind: "oauth",
          name: "anthropic/work",
          state: "valid",
          used_by: [],
        },
        {
          reference: "oauth:openai",
          kind: "oauth",
          name: "openai",
          state: "expired",
          used_by: ["openai-subscription"],
        },
      ],
    }),
  );
  const providers = parseAnteCatalog(
    JSON.stringify({
      providers: [
        {
          id: "anthropic-subscription",
          display_name: "Anthropic Subscription",
          credential: "oauth:anthropic/personal",
          preferred_models: [
            { id: "claude-haiku-5-5", context_limit: 1000000, effort: "medium" },
            {
              id: "claude-opus-5-5",
              display_name: "Claude Opus 5.5",
              supported_efforts: ["low", "medium", "high"],
              effort: "high",
            },
          ],
        },
        {
          id: "openai-subscription",
          display_name: "OpenAI Subscription",
          credential: ["oauth:openai"],
          preferred_models: [{ id: "gpt-6-astra" }],
        },
        { id: "openai-compatible", display_name: "Open AI Compatible" },
      ],
    }),
  );

  it("parses credentials", () => {
    expect(credentials[0]).toMatchObject({
      reference: "oauth:anthropic/personal",
      provider: "anthropic",
      label: "personal",
      usedBy: ["anthropic-subscription"],
    });
    expect(credentials[2].label).toBeUndefined();
  });

  it("lists only models behind a valid credential, grouped per account", () => {
    const models = buildAnteModels(providers, credentials);
    expect(models[0]).toMatchObject({ id: "ante:default", name: "Ante default" });
    const ids = models.map((m) => m.id);
    expect(ids).toContain(
      "ante:anthropic-subscription~anthropic/personal~claude-opus-5-5",
    );
    // No duplicate "auto" route next to the named account.
    expect(ids.some((id) => id.includes("~auto~"))).toBe(false);
    // The work account has used_by [], so the picker must not offer it.
    expect(ids.some((id) => id.includes("anthropic/work"))).toBe(false);
    // An expired credential contributes no models (it is a Reconnect action).
    expect(ids.some((id) => id.includes("openai-subscription"))).toBe(false);
    // Providers without preferred models add nothing.
    expect(ids.some((id) => id.includes("openai-compatible"))).toBe(false);

    const opus = models.find(
      (m) => m.id === "ante:anthropic-subscription~anthropic/personal~claude-opus-5-5",
    )!;
    expect(opus.provider).toEqual({
      id: "anthropic-subscription~anthropic/personal",
      name: "Anthropic subscription · personal",
    });
    expect(opus.nativeId).toBe("claude-opus-5-5");
    expect(opus.settings?.[0]).toMatchObject({ id: "effort", value: "high" });
  });

  it("labels an unlabeled credential with the provider alone", () => {
    const models = buildAnteModels(providers, [
      {
        reference: "oauth:openai",
        kind: "oauth",
        name: "openai",
        provider: "openai",
        state: "valid",
        usedBy: ["openai-subscription"],
      },
    ]);
    const gpt = models.find((m) => m.nativeId === "gpt-6-astra")!;
    expect(gpt.provider?.name).toBe("OpenAI subscription");
  });

  it.each([
    ["openai-subscription", "OpenAI Subscription", "OpenAI subscription"],
    ["anthropic-subscription", "Anthropic Subscription", "Anthropic subscription"],
    ["openai", "OpenAI Response API", "OpenAI API"],
    ["anthropic", "Anthropic", "Anthropic API"],
    ["anthropic", "My custom endpoint", "My custom endpoint"],
    ["other", "Other API", "Other API"],
  ])("labels %s without requiring a second connection (%s)", (id, displayName, label) => {
    expect(anteProviderDisplayName({ id, displayName })).toBe(label);
  });

  it("distinguishes subscriptions and API keys for the exact same model", () => {
    const providers = parseAnteCatalog(JSON.stringify({ providers: [
      { id: "anthropic-subscription", display_name: "Anthropic Subscription", preferred_models: [{ id: "same" }] },
      { id: "anthropic", display_name: "Anthropic", preferred_models: [{ id: "same" }] },
    ] }));
    const credentials = parseAnteCredentials(JSON.stringify({ credentials: [
      { reference: "oauth:anthropic/work", state: "valid", used_by: ["anthropic-subscription"] },
      { reference: "secret:anthropic/team", state: "saved", used_by: ["anthropic"] },
    ] }));
    const choices = buildAnteModels(providers, credentials).filter((m) => m.nativeId === "same");
    expect(choices.map((m) => [m.id, m.provider?.name])).toEqual([
      ["ante:anthropic-subscription~anthropic/work~same", "Anthropic subscription · work"],
      ["ante:anthropic~anthropic/team~same", "Anthropic API · team"],
    ]);
  });

  it("shortens provider display names and keeps real distinctions", () => {
    const all = [
      { id: "openai-subscription", displayName: "OpenAI Subscription" },
      { id: "openai", displayName: "OpenAI Response API" },
      { id: "a-sub", displayName: "Foo Subscription" },
      { id: "a", displayName: "Foo" },
    ];
    expect(anteProviderDisplayName(all[0], all)).toBe("OpenAI subscription");
    expect(anteProviderDisplayName(all[1], all)).toBe("OpenAI API");
    expect(anteProviderDisplayName(all[2], all)).toBe("Foo (subscription)");
    expect(anteProviderDisplayName(all[3], all)).toBe("Foo");
    expect(anteAccountHeading("Antix", "antix/work")).toBe("Antix · work");
  });
});

describe("a sign-in and an API key with the same name", () => {
  afterEach(() => setAnteCredentialReferences([]));

  const catalog = (...ids: string[]) =>
    parseAnteCatalog(JSON.stringify({
      providers: ids.map((id) => ({ id, display_name: id === "antix" ? "Antix" : "OpenAI", preferred_models: [{ id: "same" }] })),
    }));
  const listed = (...credentials: Array<[reference: string, usedBy: string[], state?: string]>) => {
    const parsed = parseAnteCredentials(JSON.stringify({
      credentials: credentials.map(([reference, used_by, state = "valid"]) => ({ reference, used_by, state })),
    }));
    setAnteCredentialReferences(parsed);
    return parsed;
  };
  const rows = (providers: ReturnType<typeof catalog>, credentials: ReturnType<typeof listed>) =>
    buildAnteModels(providers, credentials)
      .filter((m) => m.nativeId === "same")
      .map((m) => [m.id, m.provider?.id, m.provider?.name, anteTargetFor(m.id).credential]);

  const login: [string, string[]] = ["oauth:openai", ["openai-subscription"]];
  const key: [string, string[]] = ["secret:openai", ["openai"]];

  it.each([
    { order: "sign-in first", credentials: [login, key] },
    { order: "key first", credentials: [key, login] },
  ])("each provider's row requests its own credential, under the ids already saved ($order)", ({ credentials }) => {
    expect(rows(catalog("openai-subscription", "openai"), listed(...credentials))).toEqual([
      ["ante:openai-subscription~openai~same", "openai-subscription~openai", "OpenAI subscription", "oauth:openai"],
      ["ante:openai~openai~same", "openai~openai", "OpenAI API", "secret:openai"],
    ]);
  });

  it("the confirmation refuses a session that runs on the other credential", () => {
    listed(login, key);
    const target = anteTargetFor("ante:openai~openai~same");
    const info = { sessionId: "s", providerId: "openai", modelId: "same" };
    expect(verifyAnteSession({ ...info, credential: "secret:openai" }, target)).toBeNull();
    expect(verifyAnteSession({ ...info, credential: "oauth:openai" }, target)).toBe(ANTE_ACCOUNT_UNCONFIRMED);
  });

  it.each([
    { order: "sign-in first", references: ["oauth:antix", "secret:antix"] },
    { order: "key first", references: ["secret:antix", "oauth:antix"] },
  ])("one provider that accepts both offers both, each named by its access method ($order)", ({ references }) => {
    const credentials = listed(...references.map((reference): [string, string[]] => [reference, ["antix"]]));
    expect(rows(catalog("antix"), credentials).sort()).toEqual([
      ["ante:antix~antix~same", "antix~antix", "Antix (sign-in)", "oauth:antix"],
      ["ante:antix~secret:antix~same", "antix~secret:antix", "Antix (API key)", "secret:antix"],
    ]);
  });

  it("an expired sign-in keeps its id, so the key is never offered under it", () => {
    const credentials = listed(["oauth:antix", ["antix"], "expired"], ["secret:antix", ["antix"]]);
    expect(rows(catalog("antix"), credentials)).toEqual([
      ["ante:antix~secret:antix~same", "antix~secret:antix", "Antix (API key)", "secret:antix"],
    ]);
    expect(anteTargetFor("ante:antix~antix~same").credential).toBe("oauth:antix");
  });

  it("keeps the plain id and label for a key that shares its name with nothing", () => {
    expect(rows(catalog("antix"), listed(["secret:antix", ["antix"]]))).toEqual([
      ["ante:antix~antix~same", "antix~antix", "Antix", "secret:antix"],
    ]);
  });

  it("reads a qualified id before the credentials are listed, and after its twin is gone", () => {
    const id = "ante:antix~secret:antix~same";
    expect(decodeAnteModelId(id)).toEqual({ providerId: "antix", credentialName: "secret:antix", modelId: "same" });
    expect(anteTargetFor(id).credential).toBe("secret:antix");
    listed(["secret:antix", ["antix"]]);
    expect(anteTargetFor(id).credential).toBe("secret:antix");
  });

  it("prefers an unassigned credential to one that serves another provider", () => {
    listed(login, ["secret:openai", []]);
    expect(anteTargetFor("ante:openai~openai~same").credential).toBe("secret:openai");
  });
});

describe("owner credential set", () => {
  const credentials = parseAnteCredentials(
    JSON.stringify({
      credentials: [
        { reference: "oauth:anthropic/personal", kind: "oauth", name: "anthropic/personal", state: "valid", used_by: ["anthropic-subscription"] },
        { reference: "oauth:anthropic/work", kind: "oauth", name: "anthropic/work", state: "valid", used_by: [] },
        { reference: "oauth:antix", kind: "oauth", name: "antix", state: "expired", used_by: ["antix"] },
        { reference: "oauth:antix/work", kind: "oauth", name: "antix/work", state: "expired", used_by: ["antix"] },
        { reference: "oauth:openai", kind: "oauth", name: "openai", state: "valid", used_by: ["openai-subscription"] },
      ],
    }),
  );
  const providers = parseAnteCatalog(
    JSON.stringify({
      providers: [
        { id: "antix", display_name: "Antix", credential: ["oauth:antix", "env:ANTIX_API_KEY"], preferred_models: [{ id: "glm-5.3" }, { id: "deepseek-flash" }] },
        { id: "deepseek", display_name: "DeepSeek", credential: ["env:DEEPSEEK_API_KEY"], preferred_models: [{ id: "deepseek-flash" }] },
        { id: "openai-subscription", display_name: "OpenAI Subscription", credential: "oauth:openai", preferred_models: [{ id: "gpt-6-astra" }] },
        { id: "openai", display_name: "OpenAI Response API", credential: ["env:OPENAI_API_KEY"], preferred_models: [{ id: "gpt-6-astra" }] },
        { id: "anthropic-subscription", display_name: "Anthropic Subscription", credential: "oauth:anthropic/personal", preferred_models: [{ id: "claude-opus-5-5" }] },
        { id: "anthropic", display_name: "Anthropic", credential: ["env:ANTHROPIC_API_KEY"], preferred_models: [{ id: "claude-opus-5-5" }] },
      ],
    }),
  );

  it("groups per account, Anthropic first, expired Antix and API providers absent", () => {
    const models = buildAnteModels(providers, credentials);
    const headings = [
      ...new Set(models.flatMap((m) => (m.provider ? [m.provider.name] : []))),
    ];
    expect(headings).toEqual(["Anthropic subscription · personal", "OpenAI subscription"]);
    expect(models.some((m) => /glm|deepseek/.test(m.id))).toBe(false);
  });
});
