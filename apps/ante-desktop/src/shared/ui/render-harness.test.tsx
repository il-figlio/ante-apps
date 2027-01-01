// @vitest-environment happy-dom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupMounted, markupToText, mount, renderToText } from "../../../tests/support/render";
import { SecondaryButton } from "./SecondaryButton";

afterEach(cleanupMounted);

describe("render helpers", () => {
  it("renderToText strips tags and decodes entities", () => {
    expect(markupToText("<p>a &amp; <b>b</b></p>")).toBe("a & b");
    expect(renderToText(<SecondaryButton>Save &amp; close</SecondaryButton>).text).toBe(
      "Save & close",
    );
  });

  it("SecondaryButton renders a typed button and fires onClick", () => {
    const onClick = vi.fn();
    const m = mount(<SecondaryButton onClick={onClick}>Go</SecondaryButton>);
    expect(m.query("button")!.getAttribute("type")).toBe("button");
    m.click("Go");
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("SecondaryButton honours disabled", () => {
    const onClick = vi.fn();
    const m = mount(
      <SecondaryButton disabled onClick={onClick}>
        Go
      </SecondaryButton>,
    );
    m.click("button");
    expect(onClick).not.toHaveBeenCalled();
  });

  it("mount flushes state updates and unmount is idempotent", () => {
    function Toggle() {
      const [on, setOn] = useState(false);
      return <button onClick={() => setOn(!on)}>{on ? "on" : "off"}</button>;
    }
    const m = mount(<Toggle />);
    expect(m.text()).toBe("off");
    m.click("button");
    expect(m.text()).toBe("on");
    m.unmount();
    m.unmount();
    expect(document.body.contains(m.container)).toBe(false);
  });
});
