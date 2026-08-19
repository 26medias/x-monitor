// src/tests/discover-exit.test.ts
import { describe, it, expect } from "vitest"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Logger } from "../log.ts"
import { UNRECOVERABLE_EXIT, runOnce, type RunContext } from "../discover-repos.ts"

/**
 * `runOnce` opens the store before it touches the browser, so a store it cannot open
 * fails without any of the rest of the context being exercised.
 */
function ctxWithDb(dbPath: string): RunContext {
    return {
        opts: { subject: "AI", maxPosts: 1, topComments: 1, like: false, timer: 15, timerVariation: 0 },
        dbPath,
        logger: new Logger(),
        cdpUrl: "http://127.0.0.1:1",
        llm: { provider: "stub", model: "stub", complete: async () => "" },
        ghToken: undefined,
    } as unknown as RunContext
}

describe("discover: unrecoverable faults end the process", () => {
    it("returns UNRECOVERABLE_EXIT for a store it cannot open", async () => {
        // The 10-day silent outage: the --timer loop discarded this code, so a schema
        // mismatch looped forever with the unit `active` and nothing in --failed.
        const dir = mkdtempSync(join(tmpdir(), "discover-exit-"))
        const dbPath = join(dir, "repos.sqlite")
        writeFileSync(dbPath, "not a database")
        expect(await runOnce(ctxWithDb(dbPath))).toBe(UNRECOVERABLE_EXIT)
    })

    it("distinguishes it from an ordinary failure code", async () => {
        // A failed scrape may succeed in 15 minutes and must NOT end the process; only a
        // fault that waiting cannot fix may. If these collapse to one code, either every
        // transient blip kills the loop or the loop never dies.
        expect(UNRECOVERABLE_EXIT).not.toBe(0)
        expect(UNRECOVERABLE_EXIT).not.toBe(1)
    })
})
