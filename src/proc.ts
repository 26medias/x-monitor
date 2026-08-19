// src/proc.ts
//
// Liveness of another process, by pid.
//
// Used wherever a leftover file has to be told apart from one a running process still
// owns. An age heuristic cannot make that distinction: it calls a five-second-old orphan
// "live" and a six-minute-old live writer "stale", and both errors bite in practice — the
// first when an operator re-runs a crashed deploy immediately, which is the single most
// likely moment for an orphan to exist.

/**
 * True when a process with this pid exists and we may signal it.
 *
 * `kill(pid, 0)` performs the permission and existence checks and delivers nothing.
 * `EPERM` means the process exists but belongs to someone else — still alive, so still
 * not ours to clean up after.
 *
 * ⚠ Pids are recycled, so a `true` here is "probably alive"; callers must not rely on it
 * alone for anything destructive. Pair it with an age check so a recycled pid delays a
 * cleanup rather than preventing it forever.
 */
export function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
        process.kill(pid, 0)
        return true
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM"
    }
}
