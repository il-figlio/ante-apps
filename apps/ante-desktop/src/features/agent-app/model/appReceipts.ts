/**
 * Request-id receipts for app CLI calls. A call retried with the same
 * `--request-id` (the CLI's advice after a busy/timeout reply) joins the
 * first call while it runs and gets its result once it succeeded, so an
 * action the user already allowed is never asked about or run twice. A
 * failed call is forgotten, so a retry after a refusal asks again.
 */
export type AppReceipts = {
  /** The earlier call's promise, or undefined when this id is new. */
  lookup(key: string, signature: string): Promise<unknown> | undefined;
  remember(key: string, signature: string, promise: Promise<unknown>): void;
};

export function createAppReceipts(limit = 256): AppReceipts {
  const receipts = new Map<string, { signature: string; promise: Promise<unknown> }>();
  return {
    lookup(key, signature) {
      const previous = receipts.get(key);
      if (!previous) return undefined;
      if (previous.signature !== signature)
        throw new Error("Request ID was already used with different input");
      return previous.promise;
    },
    remember(key, signature, promise) {
      receipts.set(key, { signature, promise });
      void promise.catch(() => {
        if (receipts.get(key)?.promise === promise) receipts.delete(key);
      });
      if (receipts.size > limit) {
        const first = receipts.keys().next().value;
        if (first !== undefined) receipts.delete(first);
      }
    },
  };
}
