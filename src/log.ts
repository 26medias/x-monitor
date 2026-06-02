// src/log.ts
import type { RunError, RunSummary } from "./types.ts"

export class Logger {
    private errors: RunError[] = []

    info(msg: string): void {
        console.log(msg)
    }

    warn(msg: string): void {
        console.log(`WARN: ${msg}`)
    }

    error(phase: string, message: string, id?: string): void {
        const entry: RunError = { phase, message }
        if (id) entry.id = id
        this.errors.push(entry)
        console.log(`ERROR [${phase}]${id ? ` ${id}` : ""}: ${message}`)
    }

    postStatus(idx: number, total: number, handle: string, status: "ok" | "partial" | "skipped", note?: string): void {
        const tag = status.toUpperCase()
        const suffix = note ? ` — ${note}` : ""
        console.log(`[${idx}/${total}] @${handle}: ${tag}${suffix}`)
    }

    buildSummary(opts: { date: string; subject: string; scanned: number; matched: number; written: number }): RunSummary {
        return {
            date: opts.date,
            subject: opts.subject,
            scanned: opts.scanned,
            matched: opts.matched,
            written: opts.written,
            errors: this.errors,
        }
    }

    printSummary(summary: RunSummary): void {
        console.log(JSON.stringify(summary))
    }
}
