// src/tests/proc.test.ts
import { describe, it, expect } from "vitest"
import { isProcessAlive } from "../proc.ts"

describe("isProcessAlive", () => {
    it("sees this very process", () => {
        expect(isProcessAlive(process.pid)).toBe(true)
    })

    it("reports a pid that cannot exist as dead", () => {
        // Above the default pid_max on Linux, so it can never have been allocated.
        expect(isProcessAlive(4_194_305)).toBe(false)
    })

    it("treats a process owned by someone else as alive, not as absent", () => {
        // pid 1 is init/systemd, owned by root: kill(1, 0) raises EPERM for a normal user.
        // Reading EPERM as "gone" would let a cleanup delete a live process's files.
        expect(isProcessAlive(1)).toBe(true)
    })

    it("rejects nonsense rather than throwing", () => {
        for (const pid of [0, -1, 1.5, Number.NaN]) expect(isProcessAlive(pid)).toBe(false)
    })
})
