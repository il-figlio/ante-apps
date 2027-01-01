import { expect, it, vi } from "vitest";

vi.mock("./child", () => ({ writeChild: async () => undefined }));

import { newSession } from "../../../features/sessions/model/session";
import { applyHarnessEvent } from "./apply";
import { AcpToolInputs } from "./approvalRequest";
import { JsonRpcClient } from "./jsonRpc";
import { parseJsonLine } from "../providers/claude/claudeProtocol";

/** The params of a permission request, read from the line an ACP agent writes. */
function overTheWire(rawInput: string): unknown {
  let seen: unknown;
  const rpc = new JsonRpcClient("s", { onRequest: (_id, _method, params) => void (seen = params) });
  rpc.pushLine(
    `{"jsonrpc":"2.0","id":7,"method":"session/request_permission","params":{"toolCall":{"toolCallId":"c","kind":"execute","rawInput":${rawInput}}}}`,
  );
  return seen;
}

it("an ACP command with a number that was rounded on the way is not fully stated", () => {
  const stated = (rawInput: string) => new AcpToolInputs().request(overTheWire(rawInput));
  expect(stated('{"command":"pay","amount":9007199254740993}')).toBeUndefined();
  expect(stated('{"command":"pay","amount":9007199254740991}')?.args.amount).toBe(9007199254740991);
  expect(stated('{"command":"pay","amount":0.12345678901234567890123}')).toBeUndefined();
  expect(stated('{"command":"pay","amount":-1234.5678901234567891}')).toBeUndefined();
  for (const exact of ["0.123456789012345", "-1234.56", "1e-7", "2.5e-30"])
    expect(stated(`{"command":"pay","amount":${exact}}`)?.args.amount).toBe(Number(exact));
});

it("every agent's request is checked where it reaches the conversation", () => {
  const input = (id: string) => (parseJsonLine(`{"input":{"id":${id}}}`)!.input as Record<string, unknown>);
  const shown = (id: string) =>
    applyHarnessEvent({ ...newSession("claude"), busy: true }, {
      type: "approval.requested",
      requestId: 1,
      title: "Pay",
      kind: "other",
      request: { tool: "Pay", args: input(id) },
    }).blocks.at(-1)?.approval;
  expect(shown("12")).toEqual({ requestId: 1, request: { tool: "Pay", args: { id: 12 } } });
  expect(shown("9007199254740993")).toEqual({ requestId: 1 });
});
