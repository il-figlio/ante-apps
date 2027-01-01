// Per-test-file in-memory localStorage/sessionStorage.
//
// Node's built-in Web Storage (enabled by --localstorage-file) is a single
// file-backed store shared by every vitest worker, so state leaked between
// test files and made full runs order-dependent. Setup files run once per
// test file in a fresh worker context, so each file gets private storage and
// no NODE_OPTIONS flag is needed.

class MemoryStorage implements Storage {
  private map = new Map<string, string>();

  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(String(key)) ? (this.map.get(String(key)) as string) : null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(String(key));
  }
  setItem(key: string, value: string): void {
    this.map.set(String(key), String(value));
  }
  [name: string]: unknown;
}

function install(target: object, name: "localStorage" | "sessionStorage") {
  Object.defineProperty(target, name, {
    value: new MemoryStorage(),
    configurable: true,
    writable: true,
    enumerable: true,
  });
}

for (const name of ["localStorage", "sessionStorage"] as const) {
  install(globalThis, name);
  const win = (globalThis as { window?: object }).window;
  if (win && win !== globalThis) install(win, name);
}
