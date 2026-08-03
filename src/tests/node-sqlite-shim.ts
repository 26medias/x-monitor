// src/tests/node-sqlite-shim.ts
//
// Test-only shim, wired in via `resolve.alias` in vitest.config.ts.
//
// `node:sqlite` is a prefix-only builtin, so it is absent from
// `module.builtinModules`. vite-node (vitest 2.x) only special-cases `node:test`;
// for everything else it strips the `node:` prefix and tries to resolve a package
// called "sqlite", which does not exist. Loading it through `createRequire`
// bypasses Vite's static import analysis entirely.
//
// Production code (`tsx src/db.ts`) never goes through Vite and keeps using a
// plain `import ... from "node:sqlite"`. `tsc` also resolves the real
// `node:sqlite` types from @types/node, because tsc ignores Vite aliases.
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const sqlite = require("node:sqlite") as typeof import("node:sqlite")

export const { DatabaseSync, StatementSync, constants } = sqlite
export default sqlite
