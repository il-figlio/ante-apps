import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root,
  // Metro supplies this React Native global when bundling the app.
  define: { __DEV__: false },
  resolve: {
    alias: {
      "@": `${root}src`,
      "@ante/identity": `${root}../../packages/ante-identity/src/index.ts`,
      react: `${root}node_modules/react`,
      "react-dom": `${root}node_modules/react-dom`,
    },
  },
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    environment: "happy-dom",
    include: ["tests/**/*.test.{js,ts,tsx}"],
    maxWorkers: 1,
  },
});
