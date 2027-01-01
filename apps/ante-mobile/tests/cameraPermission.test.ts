import { expect, it } from "vitest";
import { cameraDeniedNotice, cameraPermissionStep } from "@/features/connection/cameraPermission";

const state = (status: string, canAskAgain: boolean) => ({ status, granted: status === "granted", canAskAgain });

it("scans when granted, requests when undetermined or still loading", () => {
  expect(cameraPermissionStep(state("granted", true))).toBe("scan");
  expect(cameraPermissionStep(state("undetermined", true))).toBe("request");
  expect(cameraPermissionStep(null)).toBe("request");
});

it("asks again when denied but askable, and sends a permanent denial to Settings", () => {
  expect(cameraPermissionStep(state("denied", true))).toBe("request");
  expect(cameraPermissionStep(state("denied", false))).toBe("settings");
});

it("explains each denial and offers both camera-free alternatives", () => {
  const permanent = cameraDeniedNotice(state("denied", false));
  expect(permanent.openSettings).toBe(true);
  expect(permanent.message).toMatch(/Settings/);
  expect(permanent.message).toMatch(/Box name and code.*paste a Desktop invitation/);
  const askable = cameraDeniedNotice(state("denied", true));
  expect(askable.openSettings).toBe(false);
  expect(askable.message).toMatch(/try again/);
  expect(askable.message).toMatch(/Box name and code.*paste a Desktop invitation/);
});
