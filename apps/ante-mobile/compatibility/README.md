# Ante Mobile compatibility

The names in `protocol-v1.json` are exact fields from existing hosts, notifications, saved phone state and older invitations. They are required for interoperability. They are never labels for the interface. The app reads this file only in `src/features/connection/anteIdentity.ts`.

Current catalogs and preferences use Ante names. An explicit empty current selection wins over an older saved selection. Conversation IDs are opaque and shared by hosts, draft keys, native snapshots and pending send receipts. Keep them stable across upgrades so a retry stays attached to its original conversation.

The tests use synthetic data. Run `node_modules/.bin/vitest run tests/anteIdentity.test.ts tests/antePreferences.test.tsx tests/legacyRoute.test.ts tests/routeFallback.test.tsx` from this app directory.
