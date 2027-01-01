/** The slice of expo-camera's PermissionResponse that decides what to do. */
export type CameraPermissionState = {
  status: "granted" | "denied" | "undetermined" | string;
  granted: boolean;
  canAskAgain: boolean;
};

export type CameraPermissionStep = "scan" | "request" | "settings";

/**
 * What tapping either QR button should do for a permission state:
 * granted scans; undetermined (or still loading) asks; denied but askable
 * (Android's first denial) asks again; denied for good (iOS after one denial,
 * or "Don't ask again") can only be fixed in the phone's Settings.
 */
export function cameraPermissionStep(
  permission: CameraPermissionState | null | undefined,
): CameraPermissionStep {
  if (!permission) return "request";
  if (permission.granted) return "scan";
  if (permission.status === "denied" && !permission.canAskAgain) return "settings";
  return "request";
}

export type CameraNotice = { message: string; openSettings: boolean };

/** The note under the buttons after a request that did not grant access. Manual pairing stays offered. */
export function cameraDeniedNotice(permission: CameraPermissionState): CameraNotice {
  if (cameraPermissionStep(permission) === "settings")
    return {
      message:
        "Camera access is off for Ante Mobile, so it can’t scan the code. Turn it on in Settings, enter your Box name and code, or paste a Desktop invitation.",
      openSettings: true,
    };
  return {
    message:
      "Ante Mobile needs the camera to scan the pairing code. You can try again, enter your Box name and code, or paste a Desktop invitation.",
    openSettings: false,
  };
}
