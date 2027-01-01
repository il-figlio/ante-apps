import { describe, expect, it, vi } from "vitest";

import UnmatchedRoute from "@/app/+not-found";
import versionOne from "../compatibility/protocol-v1.json";

const route = vi.hoisted(() => ({ path: "", query: {} }));
vi.mock("expo-router", () => ({
  Redirect: "Redirect",
  Unmatched: "Unmatched",
  usePathname: () => route.path,
  useLocalSearchParams: () => route.query,
}));

describe("in-app links from prior builds", () => {
  it("keeps the original conversation on a previous alert", () => {
    route.path = `/${versionOne.route}/a`;
    route.query = { conversationId: "s" };
    const result = UnmatchedRoute();
    expect(result.type).toBe("Redirect");
    expect(result.props.href).toEqual({
      pathname: "/ante/[anteId]",
      params: { anteId: "a", conversationId: "s" },
    });
  });

  it.each(["/unknown/a", `/${versionOne.route}`, `/${versionOne.route}/a/nested`])(
    "leaves an unrelated path to the normal unmatched screen (%s)",
    path => {
      route.path = path;
      route.query = {};
      expect(UnmatchedRoute().type).toBe("Unmatched");
    },
  );
});
