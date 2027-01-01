import { describe, expect, it } from "vitest";
import { escapeCurrencyDollars } from "./markdownMath";

describe("escapeCurrencyDollars", () => {
  it("escapes money so it is not parsed as math", () => {
    expect(escapeCurrencyDollars("It costs $5 and $10.")).toBe(
      "It costs \\$5 and \\$10.",
    );
    expect(escapeCurrencyDollars("Pay $ 5 now")).toBe("Pay \\$ 5 now");
  });

  it("leaves real inline and display math alone", () => {
    expect(escapeCurrencyDollars("Euler: $e^{i\\pi}+1=0$ and $x$")).toBe(
      "Euler: $e^{i\\pi}+1=0$ and $x$",
    );
    expect(escapeCurrencyDollars("$$\nx^2\n$$")).toBe("$$\nx^2\n$$");
  });

  it("does not touch code spans or fences", () => {
    const text = "run `echo $5 and $10`\n```sh\necho $5 $10\n```";
    expect(escapeCurrencyDollars(text)).toBe(text);
  });
});
