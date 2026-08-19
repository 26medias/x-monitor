// src/tests/lock.test.ts
import { describe, it, expect } from "vitest"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LockHeldError, acquireLock } from "../lock.ts"

const lockPath = () => join(mkdtempSync(join(tmpdir(), "lock-")), "run.lock")

describe("acquireLock", () => {
    it("takes the lock and records the owning pid", () => {
        const p = lockPath()
        const release = acquireLock(p)
        expect(existsSync(p)).toBe(true)
        expect(readFileSync(p, "utf8")).toBe(String(process.pid))
        release()
        expect(existsSync(p)).toBe(false)
    })

    it("refuses while a live process holds it", () => {
        const p = lockPath()
        writeFileSync(p, String(process.pid))
        expect(() => acquireLock(p)).toThrow(LockHeldError)
    })

    it("reclaims a lock whose owner is gone", () => {
        // A crash must not wedge every future run — that is how a lock turns a small
        // outage into a permanent one, which is the failure this codebase keeps hitting.
        const p = lockPath()
        writeFileSync(p, "4194305") // above pid_max: cannot exist
        const release = acquireLock(p)
        expect(readFileSync(p, "utf8")).toBe(String(process.pid))
        release()
    })

    it("reclaims a malformed lock rather than blocking forever", () => {
        // A truncated write must not lock the box out of its own store.
        const p = lockPath()
        writeFileSync(p, "")
        acquireLock(p)()
        writeFileSync(p, "not-a-pid")
        acquireLock(p)()
    })

    it("survives a double release without stealing a later holder's lock", () => {
        const p = lockPath()
        const release = acquireLock(p)
        release()
        const second = acquireLock(p)
        release() // stale handle, must be inert
        expect(existsSync(p)).toBe(true)
        second()
    })
})
