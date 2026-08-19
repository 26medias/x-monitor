// src/lock.ts
//
// A single-holder lock, so two refreshers cannot run against one store.
//
// The runbook tells an operator to hand-run `refresh:stats` during a cutover, and the
// hourly timer is not aware of that. Overlapping runs are not merely wasteful: the sweep
// reads a slice, spends minutes on HTTP, then writes back values derived from what it read
// at the start. Two overlapping runs are a lost update — the slower one's write silently
// reverts the faster one's, with no error anywhere.
import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs"
import { isProcessAlive } from "./proc.ts"

/** Thrown when another live process holds the lock. Distinct so callers can exit quietly. */
export class LockHeldError extends Error {
    constructor(readonly path: string, readonly pid: number) {
        super(`another run is already in progress (pid ${pid}); lock at ${path}`)
        this.name = "LockHeldError"
    }
}

/**
 * Takes the lock, returning the function that releases it.
 *
 * `wx` is the whole mechanism: the create-if-absent test and the create itself are one
 * syscall, so two processes racing cannot both win. A lock file whose owner is gone is
 * reclaimed — a crash must not wedge every future run, which is the classic way a lock
 * turns a small outage into a permanent one.
 */
export function acquireLock(path: string): () => void {
    for (let attempt = 0; attempt < 2; attempt++) {
        let fd: number
        try {
            fd = openSync(path, "wx")
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
            const owner = readOwner(path)
            // An unreadable or malformed lock is treated as stale rather than as a
            // permanent blocker: the alternative is a truncated write locking the box out
            // of its own store forever.
            if (owner !== null && isProcessAlive(owner)) throw new LockHeldError(path, owner)
            rmSync(path, { force: true })
            continue
        }
        try {
            writeSync(fd, String(process.pid))
        } finally {
            closeSync(fd)
        }
        let released = false
        return () => {
            // Idempotent: callers release in a `finally`, and a double release must not
            // delete a lock some later process has since taken.
            if (released) return
            released = true
            rmSync(path, { force: true })
        }
    }
    // Only reachable if a competitor took the reclaimed lock between our rm and our open.
    throw new LockHeldError(path, readOwner(path) ?? 0)
}

function readOwner(path: string): number | null {
    try {
        const pid = Number.parseInt(readFileSync(path, "utf8").trim(), 10)
        return Number.isInteger(pid) && pid > 0 ? pid : null
    } catch {
        return null
    }
}
