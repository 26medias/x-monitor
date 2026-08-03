import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

// `node:sqlite` is a prefix-only builtin and therefore absent from
// `module.builtinModules`. vite-node (vitest 2.x) only special-cases `node:test`,
// so for `node:sqlite` it strips the prefix and fails looking for a package named
// "sqlite". Alias it to a createRequire-based shim for test runs only; production
// code and `tsc` keep using the real `node:sqlite`.
const nodeSqliteShim = fileURLToPath(new URL("./src/tests/node-sqlite-shim.ts", import.meta.url))

export default defineConfig({
    resolve: {
        alias: [{ find: /^node:sqlite$/, replacement: nodeSqliteShim }],
    },
    test: {
        include: ["src/tests/**/*.test.ts"],
        environment: "node",
    },
})
