// Learn more https://docs.expo.dev/guides/customizing-metro/
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// expo-sqlite on web loads wa-sqlite.wasm, so Metro must treat .wasm as an asset, and its
// worker needs SharedArrayBuffer, which the dev server allows only with these headers.
// https://docs.expo.dev/versions/v57.0.0/sdk/sqlite/#web-setup
config.resolver.assetExts.push("wasm");
config.server.enhanceMiddleware = (middleware) => (req, res, next) => {
  res.setHeader("Cross-Origin-Embedder-Policy", "credentialless");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  middleware(req, res, next);
};

// The source-only identity package shared with the desktop lives outside this
// app (packages/ante-identity), so Metro must watch it and resolve its name.
const identityRoot = path.resolve(__dirname, "../../packages/ante-identity");
const identityEntry = path.join(identityRoot, "src/index.ts");

config.watchFolders = [...(config.watchFolders ?? []), identityRoot];

const resolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === "@ante/identity") {
    return { type: "sourceFile", filePath: identityEntry };
  }
  return (resolveRequest ?? context.resolveRequest)(context, moduleName, platform);
};

module.exports = config;
