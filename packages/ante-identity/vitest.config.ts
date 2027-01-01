// No imports on purpose: the package has no node_modules of its own, so the
// config is a plain object and the tests use vitest's globals. Run it with an
// app's vitest binary: `<app>/node_modules/.bin/vitest run --root packages/ante-identity`.
export default {
  test: { globals: true, environment: "node", include: ["src/**/*.test.ts"] },
};
