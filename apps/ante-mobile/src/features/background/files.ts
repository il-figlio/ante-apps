import { Directory, File, Paths } from "expo-file-system";

import { backgroundFolders } from "@/features/connection/nativeLink";

/** Where picked photos are kept, cropped and scaled for the screen. */
export const BACKGROUNDS = new Directory(Paths.document, "backgrounds");
/** Their dithered renders, which can be redrawn whenever they go missing. */
const RENDERS = new Directory(Paths.cache, "background-dither");

/**
 * One desktop's photos and renders, in a folder named for its fingerprint, so forgetting that desktop
 * removes them and nothing of another's. Photos and renders at the top of BACKGROUNDS and RENDERS are
 * older, unscoped ones: nothing proves which desktop they belong to, so they are quarantined (never read
 * or shown) and only counted.
 */
export const hostBackgrounds = (fingerprint: string) => new Directory(BACKGROUNDS, fingerprint);
export const hostRenders = (fingerprint: string) => new Directory(RENDERS, fingerprint);

/** Forgets every render of `key` in `directory`, as its image changed or was removed. */
export function forgetRenders(key: string, directory: Directory) {
  if (!directory.exists) return;
  for (const render of directory.list())
    if (render instanceof File && render.name.startsWith(`${key}.`)) render.delete();
}

/**
 * The real files behind "Forget this desktop" (BackgroundFiles in forgetDesktop.ts): erased and checked
 * natively, as `Directory.exists` can't tell a missing folder from one it can't read.
 */
export const backgroundFiles = {
  erase: (fingerprint: string) => backgroundFolders.erase(fingerprint),
};
