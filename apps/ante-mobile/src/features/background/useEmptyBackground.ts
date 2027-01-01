import { File, Paths } from "expo-file-system";
import { launchImageLibraryAsync } from "expo-image-picker";
import Storage from "expo-sqlite/kv-store";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ImageSourcePropType } from "react-native";

import { useConnection } from "@/features/connection/ConnectionProvider";
import { backgroundKey } from "@/features/connection/hostKeys";
import { hostWrite, leaseFor } from "@/features/connection/hostWrites";

import { forgetRenders, hostBackgrounds, hostRenders, prepareImage, renderDither } from "./render";

/** A project's empty-session background, as set on this phone for one desktop. */
export type BackgroundSettings = {
  /** The picked photo's file name in BACKGROUNDS; none until one is picked. */
  image: string | null;
  /** 0.05–0.65, the desktop's range. */
  opacity: number;
};

export const OPACITY_RANGE = { min: 0.05, max: 0.65 } as const;

const DEFAULTS: BackgroundSettings = { image: null, opacity: 0.45 };

/** How the empty session shows it. */
export type EmptyBackground = {
  source: ImageSourcePropType;
  opacity: number;
};

/** Every screen showing a project's background, told when it is changed
 *  elsewhere: in settings, say, for the empty session under it. By desktop and project. */
const watchers = new Map<string, Set<() => void>>();
const watchKey = (host: string, projectId: string) => `${host}\n${projectId}`;
/** The latest pick or removal of each project's photo, by desktop and project: one that
 *  finishes after a newer one changes nothing. */
const operations = new Map<string, number>();
const begin = (scope: string) => {
  const next = (operations.get(scope) ?? 0) + 1;
  operations.set(scope, next);
  return next;
};
/** Each project's settings as last changed, by storage key, until written: a change made meanwhile
 *  builds on them rather than on what storage still holds. */
const unwritten = new Map<string, BackgroundSettings>();
/** Names a photo's render, so a new photo never reuses an old one's. */
const renderKey = (projectId: string, image: string) => `${encodeURIComponent(projectId)}.${image}`;

// Settings, photos and renders are kept per desktop (its fingerprint), so the same project id on another
// desktop never shows this one's photo, and "Forget this desktop" erases them. Without a paired desktop
// nothing is read or kept. Older settings under `background:<project>` are no longer read (forgetDesktop.ts).
function load(host: string | null, projectId: string): BackgroundSettings {
  if (!host) return DEFAULTS;
  try {
    const raw = Storage.getItemSync(backgroundKey(host, projectId));
    if (!raw) return DEFAULTS;
    const { image, opacity } = { ...DEFAULTS, ...JSON.parse(raw) };
    return { image, opacity };
  } catch {
    return DEFAULTS;
  }
}

/**
 * A project's empty-session background: its settings, which persist on this
 * phone, the photo to show, dithered as the desktop's effect draws it, and
 * the controls the background sheet changes them with.
 */
export function useEmptyBackground(projectId: string) {
  const pairing = useConnection().pairing;
  const host = pairing?.desktop.fingerprint ?? null;
  // Writes for this pairing only (hostWrites.ts): refused once it is forgotten or paired again, and
  // waited for before "Forget this desktop" deletes anything.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const lease = useMemo(() => leaseFor(host), [host, pairing]);
  const scope = host ? watchKey(host, projectId) : null;
  const [settings, setSettings] = useState(() => load(host, projectId));
  // The last photo drawn; a new one replaces it once ready.
  // Faded out to clear, so the one render suits every scheme and theme.
  // Tagged with its desktop: a view kept mounted across pairings never shows another desktop's render.
  const [drawn, setDrawn] = useState<{ host: string; image: string; uri: string | null } | null>(null);
  // Another project's (or desktop's) screen, without remounting: its own settings.
  const [shownScope, setShownScope] = useState(scope);
  if (shownScope !== scope) {
    setShownScope(scope);
    setSettings(load(host, projectId));
  }
  // This screen's ear for changes made on another.
  const listener = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!host || !scope) return;
    const reload = () => setSettings(load(host, projectId));
    listener.current = reload;
    const set = watchers.get(scope) ?? new Set<() => void>();
    watchers.set(scope, set.add(reload));
    return () => {
      set.delete(reload);
    };
  }, [host, scope, projectId]);
  const [picking, setPicking] = useState(false);
  // The project on screen now, for a change that finishes after it was switched.
  const shownRef = useRef(scope);
  useLayoutEffect(() => {
    shownRef.current = scope;
  }, [scope]);

  const update = useCallback(
    (patch: Partial<BackgroundSettings>) => {
      if (!host || !scope) return;
      // Saved here, not in a state updater: React may run one twice, or never once this screen has gone.
      const storageKey = backgroundKey(host, projectId);
      const next = { ...(unwritten.get(storageKey) ?? load(host, projectId)), ...patch };
      const saving = hostWrite(lease, () => Storage.setItem(storageKey, JSON.stringify(next)));
      if (saving) {
        unwritten.set(storageKey, next);
        const written = () => {
          if (unwritten.get(storageKey) === next) unwritten.delete(storageKey);
        };
        void saving.then(() => {
          written();
          watchers.get(scope)?.forEach((reload) => reload !== listener.current && reload());
        }, written);
      }
      // The screen shows another project now: the change is still this one's, and only its.
      if (shownRef.current === scope) setSettings(next);
    },
    [host, scope, projectId, lease],
  );

  const { image, opacity } = settings;
  useEffect(() => {
    if (!image || !host) return;
    let cancelled = false;
    const source = new File(hostBackgrounds(host), image).uri;
    const key = renderKey(projectId, image);
    // The render writes into this desktop's folder, so it runs under the lease (and is waited for by Forget).
    const rendering = hostWrite(lease, async () => {
      // Lets the spinner show before the dither takes the JS thread for a moment.
      await new Promise((resolve) => setTimeout(resolve, 16));
      return renderDither(source, key, hostRenders(host));
    }) ?? Promise.reject(new Error("forgotten"));
    rendering.then(
      (uri) => {
        if (!cancelled) setDrawn({ host, image, uri });
      },
      () => {
        if (!cancelled) setDrawn({ host, image, uri: null });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [host, projectId, image, lease]);

  /** Lets the user pick a photo, then uses it. False if they cancelled. */
  const pickImage = useCallback(async () => {
    if (!host) return false;
    const result = await launchImageLibraryAsync({ mediaTypes: "images", quality: 1 });
    const picked = result.assets?.[0];
    if (result.canceled || !picked || !scope) return false;
    const mine = begin(scope);
    setPicking(true);
    try {
      const name = `${encodeURIComponent(projectId)}-${Date.now()}.jpg`;
      // Preparing writes the photo into this desktop's folder: under the lease, so Forget waits for it.
      const preparing = hostWrite(lease, async () => {
        try {
          await prepareImage(picked.uri, new File(hostBackgrounds(host), name));
        } finally {
          removePickerCopy(picked.uri);
        }
      });
      // Refused (the desktop is being forgotten): nothing is written, and the picker's copy goes too.
      if (!preparing) {
        removePickerCopy(picked.uri);
        return false;
      }
      await preparing;
      // A newer photo or a removal came meanwhile: it stands, and this photo is not kept.
      if (operations.get(scope) !== mine) {
        void hostWrite(lease, () => removeImageFile(host, projectId, name));
        return false;
      }
      void hostWrite(lease, () => removeImageFile(host, projectId, image));
      update({ image: name });
      return true;
    } finally {
      setPicking(false);
    }
  }, [host, scope, projectId, image, update, lease]);

  const removeImage = useCallback(() => {
    if (!host || !scope) return;
    begin(scope);
    void hostWrite(lease, () => removeImageFile(host, projectId, image));
    update({ image: null });
  }, [host, scope, projectId, image, update, lease]);

  // The last photo's render stays up until this one's is ready.
  const shown = !!image && drawn?.host === host && drawn?.image === image;
  const uri = shown ? drawn.uri : null;
  return {
    settings,
    background: uri ? { source: { uri }, opacity } : null,
    /** While a photo is prepared or dithered, for the sheet's spinner. */
    busy: picking || (!!image && !shown),
    pickImage,
    removeImage,
    setOpacity: (next: number) => update({ opacity: next }),
  };
}

/**
 * The picker hands over a copy of the photo in this app's cache; once prepared it is not needed, and as
 * nothing ties it to a desktop it is deleted rather than left behind. Only a file inside the app's own
 * cache is touched, never the original in Photos.
 */
function removePickerCopy(uri: string) {
  try {
    if (!uri.startsWith(Paths.cache.uri)) return;
    const copy = new File(uri);
    if (copy.exists) copy.delete();
  } catch {
    // Only a cache file; the OS clears the cache in time anyway.
  }
}

function removeImageFile(host: string, projectId: string, image: string | null) {
  if (!image) return;
  forgetRenders(renderKey(projectId, image), hostRenders(host));
  const file = new File(hostBackgrounds(host), image);
  if (file.exists) file.delete();
}
