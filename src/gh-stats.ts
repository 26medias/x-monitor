// src/gh-stats.ts

/** The subset of the GitHub repo payload the refresh sweep actually stores. */
export interface RepoStats {
    fullName: string
    stars: number
    forks: number
    language: string | null
    pushedAt: string
    archived: boolean
}

/**
 * Failures are discriminated rather than collapsed into `null`, because the callers
 * treat them very differently: only `not-found` may ever move a repo towards
 * `gone_at`, `auth-failed` aborts the whole run, and `rate-limited` / `transient`
 * must leave the row completely untouched so it retries first on the next sweep.
 */
export type StatsResult =
    | { kind: "ok"; stats: RepoStats; remaining: number }
    | { kind: "not-found"; remaining: number }
    | { kind: "rate-limited"; remaining: number }
    | { kind: "auth-failed" }
    | { kind: "transient"; status: number | null }

/** `x-ratelimit-remaining` was absent or unparseable — the quota is unknown, not zero. */
export const REMAINING_UNKNOWN = -1

const TIMEOUT_MS = 15_000

function remainingFrom(resp: Response): number {
    const raw = resp.headers.get("x-ratelimit-remaining")
    if (raw === null) return REMAINING_UNKNOWN
    const n = Number.parseInt(raw, 10)
    return Number.isFinite(n) ? n : REMAINING_UNKNOWN
}

/**
 * Returns `null` when the body is not a repo payload — a captive-portal page or a
 * proxy interstitial served with 200 must not be persisted as a repo with 0 stars.
 */
function toStats(body: unknown, fullName: string): RepoStats | null {
    if (typeof body !== "object" || body === null) return null
    const d = body as Record<string, unknown>
    if (typeof d.stargazers_count !== "number" || typeof d.forks_count !== "number") return null
    return {
        fullName: typeof d.full_name === "string" ? d.full_name : fullName,
        stars: d.stargazers_count,
        forks: d.forks_count,
        language: typeof d.language === "string" ? d.language : null,
        pushedAt: typeof d.pushed_at === "string" ? d.pushed_at : "",
        archived: d.archived === true,
    }
}

export async function fetchRepoStats(
    fullName: string,
    token: string | undefined,
    fetchImpl: typeof fetch = fetch,
): Promise<StatsResult> {
    const headers: Record<string, string> = {
        "Accept": "application/vnd.github.v3+json",
        "User-Agent": "x-scraper-stats/1.0",
    }
    if (token) headers["Authorization"] = `Bearer ${token}`

    let resp: Response
    try {
        resp = await fetchImpl(`https://api.github.com/repos/${fullName}`, {
            headers,
            signal: AbortSignal.timeout(TIMEOUT_MS),
        })
    } catch {
        // DNS failure, reset connection or the 15s timeout: no status to report.
        return { kind: "transient", status: null }
    }

    const remaining = remainingFrom(resp)
    // Order matters: 403 is checked before 404 so an exhausted quota is never read
    // as a dead repo, which would eventually stamp gone_at on live rows.
    if (resp.status === 401) return { kind: "auth-failed" }
    if (resp.status === 403 || resp.status === 429) return { kind: "rate-limited", remaining }
    if (resp.status === 404) return { kind: "not-found", remaining }
    if (!resp.ok) return { kind: "transient", status: resp.status }

    let body: unknown
    try {
        body = await resp.json()
    } catch {
        return { kind: "transient", status: resp.status }
    }
    const stats = toStats(body, fullName)
    if (!stats) return { kind: "transient", status: resp.status }
    return { kind: "ok", stats, remaining }
}
