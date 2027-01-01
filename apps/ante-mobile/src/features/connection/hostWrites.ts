/**
 * Write leases for one paired desktop's state on this phone.
 *
 * Everything kept for a desktop (kv keys naming its fingerprint or device id, its background photos and
 * renders) is written through a lease taken when the operation or subscription that writes it starts.
 * A lease is valid only for the pairing it was taken under:
 *  - "Forget this desktop" closes the desktop first (closeHost): new writes are refused, writes already
 *    running are waited for, and only then is anything deleted and checked, so nothing written late can
 *    bring the forgotten state back;
 *  - pairing again, even with the same desktop, opens a new epoch (openHost), so a callback from the old
 *    pairing (a poll, a watch's cleanup, a photo still being prepared) is refused rather than writing
 *    into the new one.
 * A desktop this run has not seen yet is open, at its first epoch.
 */

export type HostLease = { readonly host: string; readonly epoch: number };

type HostState = { epoch: number; open: boolean; running: Set<Promise<unknown>> };

const hosts = new Map<string, HostState>();
let epochs = 0;
const closedListeners = new Set<(host: string) => void>();

/**
 * Told when a desktop is closed for erasing, so in-memory copies of its state (which a later write would
 * otherwise put back) are dropped.
 */
export function onHostClosed(listener: (host: string) => void) {
  closedListeners.add(listener);
  return () => {
    closedListeners.delete(listener);
  };
}

export const DRAFT_NOT_SAVED = "A draft could not be saved, and would be lost. Check that the iPhone has free storage, then try again.";
const unsavedChecks = new Set<(host: string) => boolean>();

/** `save` writes at once what is only in memory for the desktop, and says whether nothing is left. For Disconnect. */
export function onSaveBeforeClose(save: (host: string) => boolean) {
  unsavedChecks.add(save);
}

/** Before a desktop is closed without being erased. False when something could not be saved and would be lost. */
export const savedBeforeClose = (host: string) => [...unsavedChecks].map((save) => save(host)).every(Boolean);

function state(host: string): HostState {
  let current = hosts.get(host);
  if (!current) {
    current = { epoch: ++epochs, open: true, running: new Set() };
    hosts.set(host, current);
  }
  return current;
}

/** A lease for the desktop's current pairing; null while it is closed for erasing, or with no desktop. */
export function leaseFor(host: string | null | undefined): HostLease | null {
  if (!host) return null;
  const current = state(host);
  return current.open ? { host, epoch: current.epoch } : null;
}

/** Whether writes under `lease` may still happen. */
export function isLive(lease: HostLease | null | undefined): lease is HostLease {
  if (!lease) return false;
  const current = hosts.get(lease.host);
  return !!current && current.open && current.epoch === lease.epoch;
}

/**
 * Runs `write` under `lease`, or refuses it (returns null, nothing runs) when the lease is no longer live.
 * The check and the registration happen together, before `write` starts, so closeHost waits for every
 * write it did not refuse.
 */
export function hostWrite<T>(lease: HostLease | null | undefined, write: () => T | Promise<T>): Promise<T> | null {
  if (!isLive(lease)) return null;
  const current = hosts.get(lease.host)!;
  let running: Promise<T>;
  try {
    running = Promise.resolve(write());
  } catch (error) {
    running = Promise.reject(error);
  }
  const tracked = running.then(
    () => undefined,
    () => undefined,
  );
  current.running.add(tracked);
  void tracked.then(() => current.running.delete(tracked));
  return running;
}

/** A synchronous write under `lease`; false (and nothing written) when the lease is no longer live. */
export function hostWriteSync(lease: HostLease | null | undefined, write: () => void): boolean {
  if (!isLive(lease)) return false;
  write();
  return true;
}

/**
 * Closes the desktop for erasing: from now on every lease taken before is dead and no new one is given,
 * and this resolves once every write already running under it has settled.
 */
export async function closeHost(host: string): Promise<void> {
  const current = state(host);
  current.open = false;
  current.epoch = ++epochs;
  closedListeners.forEach((listener) => listener(host));
  while (current.running.size) await Promise.allSettled([...current.running]);
}

/** Opens a new pairing of the desktop (restored or enrolled): a fresh epoch, so old leases stay dead. */
export function openHost(host: string): HostLease {
  const current = state(host);
  current.open = true;
  current.epoch = ++epochs;
  return { host, epoch: current.epoch };
}

/** Tests only: forgets every desktop's state. */
export function resetHostLeasesForTests() {
  hosts.clear();
}
