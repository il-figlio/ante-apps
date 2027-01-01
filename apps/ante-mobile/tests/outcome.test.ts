import { describe, expect, it } from "vitest";

import { LinkError } from "@/features/connection/linkError";
import { failureAlert, SEND_FAILED, wasRefused } from "@/features/workspace/outcome";
import { CHECK_BEFORE_SENDING, CommandIdentityError } from "@/features/workspace/pendingCommands";

describe("whether an action is known not to have happened", () => {
  it.each([
    ["the desktop's refusal", new LinkError("Invalid input", "desktop", "invalid"), true],
    ["the desktop's failure before it ran", new LinkError("Busy", "desktop", "failed"), true],
    ["nothing left the phone", new CommandIdentityError(CHECK_BEFORE_SENDING, "held"), true],
    ["a refusal for this attempt only", new LinkError("No window", "desktop", "unavailable"), false],
    ["a lost reply", new LinkError("connection lost: timed out", "link", null), false],
    ["an older desktop's uncoded error", new Error("Something went wrong"), false],
    ["a refused retry of an uncertain send", new Error("The retry was refused. The original message may have arrived."), false],
  ])("%s", (_, reason, refused) => {
    expect(wasRefused(reason)).toBe(refused);
    expect(failureAlert(reason, SEND_FAILED)[0]).toBe(refused ? "Message not sent" : "Delivery not confirmed");
  });

  it("gives a refusal's reason, in the words the owner reads", () => {
    expect(failureAlert(new LinkError("requires Tailscale", "desktop", "refused"), SEND_FAILED)[1]).toMatch(/Turn on Tailscale/);
  });
});
