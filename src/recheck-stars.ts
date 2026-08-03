// src/recheck-stars.ts
//
// Re-check every repo in data/github-repos.csv against the GitHub API.
//
//   npm run recheck -- --limit 5             dry run over the first 5 rows
//   npm run recheck -- --offset 100 --limit 50
//   npm run recheck -- --apply               rewrite the CSV with fresh counts
//
// Stars are captured once at discovery and never refreshed, so the column drifts
// stale. This also surfaces corrupt values (a repo recorded at 1,040,442 stars
// whose real count is 80) and rows whose repo was renamed or deleted.
import "dotenv/config"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { readFile, writeFile } from "node:fs/promises"
import { CSV_COLUMNS, CSV_HEADER, parseCsvLine, recordToCsvLine, type RepoRecord } from "./csv.ts"

export interface ApiRepo {
    full_name: string
    stargazers_count: number
}

// The most-starred repository on GitHub is around 400k; a million is corruption.
const IMPOSSIBLE_STARS = 500_000

export interface RowOutcome {
    kind: "ok" | "drift" | "missing-value" | "renamed" | "gone"
    stored: number
    actual: number
    impossible: boolean
    renamedTo?: string
}

export function classifyRow(storedStars: string, storedFullName: string, api: ApiRepo | null): RowOutcome {
    const stored = /^\d+$/.test(storedStars.trim()) ? parseInt(storedStars.trim(), 10) : 0
    const impossible = stored > IMPOSSIBLE_STARS
    if (!api) return { kind: "gone", stored, actual: 0, impossible }

    const actual = api.stargazers_count
    if (api.full_name.toLowerCase() !== storedFullName.toLowerCase()) {
        return { kind: "renamed", stored, actual, impossible, renamedTo: api.full_name }
    }
    if (storedStars.trim() === "") return { kind: "missing-value", stored, actual, impossible }
    if (stored !== actual) return { kind: "drift", stored, actual, impossible }
    return { kind: "ok", stored, actual, impossible }
}

/* ── GitHub fetch with rate-limit awareness ─────────────────────── */

export interface FetchResult {
    repo: ApiRepo | null
    remaining: number
    resetAt: number
}

async function fetchRepo(fullName: string, token?: string): Promise<FetchResult> {
    const headers: Record<string, string> = {
        Accept: "application/vnd.github.v3+json",
        "User-Agent": "x-scraper-recheck/1.0",
    }
    if (token) headers.Authorization = `Bearer ${token}`
    const resp = await fetch(`https://api.github.com/repos/${fullName}`, {
        headers,
        signal: AbortSignal.timeout(15_000),
    })
    const remaining = parseInt(resp.headers.get("x-ratelimit-remaining") ?? "-1", 10)
    const resetAt = parseInt(resp.headers.get("x-ratelimit-reset") ?? "0", 10) * 1000
    if (!resp.ok) return { repo: null, remaining, resetAt }
    const d = (await resp.json()) as Record<string, unknown>
    return {
        repo: { full_name: String(d.full_name ?? fullName), stargazers_count: Number(d.stargazers_count ?? 0) },
        remaining,
        resetAt,
    }
}

/* ── CLI ─────────────────────────────────────────────────────────── */

interface Options {
    limit: number
    offset: number
    apply: boolean
    waitOnLimit: boolean
}

function parseArgs(argv: string[]): Options {
    const o: Options = { limit: Infinity, offset: 0, apply: false, waitOnLimit: true }
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]
        if (a === "--limit") o.limit = parseInt(argv[++i], 10)
        else if (a === "--offset") o.offset = parseInt(argv[++i], 10)
        else if (a === "--apply") o.apply = true
        else if (a === "--no-wait") o.waitOnLimit = false
    }
    return o
}

function rowsFromCsv(text: string): RepoRecord[] {
    const lines = text.trim().split("\n")
    const out: RepoRecord[] = []
    for (let i = 1; i < lines.length; i++) {
        if (!lines[i].trim()) continue
        const f = parseCsvLine(lines[i])
        const rec = {} as Record<string, string>
        CSV_COLUMNS.forEach((c, idx) => (rec[c] = f[idx] ?? ""))
        out.push(rec as unknown as RepoRecord)
    }
    return out
}

async function main(): Promise<number> {
    const opts = parseArgs(process.argv.slice(2))
    const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")
    const csvPath = join(rootDir, "data", "github-repos.csv")
    const token = process.env.GITHUB_TOKEN

    if (!token) console.warn("no GITHUB_TOKEN — limited to 60 requests/hour")

    const all = rowsFromCsv(await readFile(csvPath, "utf8"))
    const slice = all.slice(opts.offset, opts.offset === 0 && opts.limit === Infinity ? undefined : opts.offset + opts.limit)
    console.log(`checking ${slice.length} of ${all.length} rows${opts.apply ? " (WILL REWRITE CSV)" : " (dry run)"}`)

    const counts: Record<string, number> = { ok: 0, drift: 0, "missing-value": 0, renamed: 0, gone: 0 }
    const notable: string[] = []

    for (let i = 0; i < slice.length; i++) {
        const r = slice[i]
        const fullName = `${r.repo_author}/${r.repo_name}`
        let res: FetchResult
        try {
            res = await fetchRepo(fullName, token)
        } catch (e) {
            console.warn(`  ${fullName}: request failed (${(e as Error).message}) — left unchanged`)
            continue
        }
        const outcome = classifyRow(r.stars, fullName, res.repo)
        counts[outcome.kind]++

        if (outcome.kind !== "ok") {
            const tag = outcome.impossible ? " IMPOSSIBLE" : ""
            const detail =
                outcome.kind === "gone"
                    ? `stored ${outcome.stored} — repo not found`
                    : outcome.kind === "renamed"
                      ? `now ${outcome.renamedTo} (${outcome.actual} stars)`
                      : `${outcome.stored} -> ${outcome.actual}`
            notable.push(`${outcome.kind}${tag}: ${fullName} — ${detail}`)
        }
        // Only stars are refreshed; a rename or deletion is reported, not rewritten.
        if (opts.apply && (outcome.kind === "drift" || outcome.kind === "missing-value")) {
            r.stars = String(outcome.actual)
        }

        if (res.remaining === 0) {
            const waitMs = Math.max(0, res.resetAt - Date.now()) + 1000
            if (!opts.waitOnLimit) {
                console.warn(`rate limit exhausted after ${i + 1} rows — stopping (resets in ${Math.round(waitMs / 1000)}s)`)
                break
            }
            console.log(`rate limit exhausted — waiting ${Math.round(waitMs / 1000)}s for reset`)
            await new Promise((r) => setTimeout(r, waitMs))
        }
        if ((i + 1) % 100 === 0) console.log(`  ...${i + 1}/${slice.length} (${res.remaining} requests left this hour)`)
    }

    for (const line of notable) console.log(`  ${line}`)
    console.log(JSON.stringify(counts))

    if (opts.apply) {
        const body = [CSV_HEADER, ...all.map(recordToCsvLine)].join("\n") + "\n"
        await writeFile(csvPath, body, "utf8")
        console.log(`rewrote ${csvPath}`)
    }
    return 0
}

if (import.meta.url === `file://${process.argv[1]}`) {
    main().then((c) => process.exit(c)).catch((e) => {
        console.error(e)
        process.exit(1)
    })
}
