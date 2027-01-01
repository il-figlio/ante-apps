// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { CHAT_BACKGROUND_OPACITY_DEFAULT } from "../../settings/model/appearance";
import { saveProjectChatBackgroundSettings } from "../../projects/model/projectChatBackground";
import { anteBackgroundKey, anteChatBackground } from "./anteBackground";

afterEach(() => localStorage.clear());

it("always shows an Ante's background as a dimmed Haze", () => {
  expect(anteChatBackground("a")).toBeNull();
  saveProjectChatBackgroundSettings(anteBackgroundKey("a"), {
    path: "/bg/ante.png",
    emptyOpacity: 0.6,
    sessionOpacity: 0.5,
    scope: "empty",
    effect: "dither",
  });
  expect(anteChatBackground("a")).toEqual({
    path: "/bg/ante.png",
    emptyOpacity: CHAT_BACKGROUND_OPACITY_DEFAULT,
    sessionOpacity: CHAT_BACKGROUND_OPACITY_DEFAULT,
    scope: "all",
    effect: "gradient-blur",
  });
});
