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
 * treat them very differently: only `not-found` and `blocked` may ever move a repo
 * towards `gone_at`, `auth-failed` aborts the whole run, and `rate-limited` /
 * `transient` must leave the row completely untouched so it retries first on the next
 * sweep.
 *
 * `forbidden` is the catch-all for a 403 that is a determinate statement about one repo
 * rather than about our quota — SAML enforcement, an org IP allow list, a fine-grained
 * PAT without access. It stamps `stats_checked_at` and nothing else: we learned that we
 * cannot read this repo, which is not evidence that it is dead. The distinction from
 * `rate-limited` is load-bearing, because `rate-limited` aborts the run: a permanent 403
 * classified as `rate-limited` at the head of the staleness queue reproduces the same
 * aborted run every hour forever, which is exactly the 15-day August 2026 outage.
 */
export type StatsResult =
    | { kind: "ok"; stats: RepoStats; remaining: number }
    | { kind: "not-found"; remaining: number }
    | { kind: "blocked"; remaining: number; reason: string }
    | { kind: "forbidden"; remaining: number }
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

/** The parsed JSON body, or `null` when it is absent, malformed or not an object. */
async function jsonBody(resp: Response): Promise<Record<string, unknown> | null> {
    let body: unknown
    try {
        body = await resp.json()
    } catch {
        return null
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return null
    return body as Record<string, unknown>
}

/**
 * The block reason from a "Repository access blocked" body, or `null` when the response
 * does not positively identify itself as one.
 *
 * Returning `null` on any doubt is the whole point. `blocked` is the only path that walks
 * a repo towards `gone_at`, so it demands positive proof the answer came from GitHub and
 * concerns this repo. Everything unrecognised falls through to a kind that cannot kill a
 * row. Note `toStats` is equally paranoid on the 200 path about a captive-portal page;
 * the path that can mark rows dead must not be laxer than the one that cannot.
 */
function blockReason(body: Record<string, unknown> | null): string | null {
    if (body === null) return null
    const block = body.block
    if (typeof block === "object" && block !== null && !Array.isArray(block)) {
        const reason = (block as Record<string, unknown>).reason
        return typeof reason === "string" && reason !== "" ? reason : "unknown"
    }
    // Older block responses carry the message without the structured `block` object.
    // Prefix-matched, not equality: a trailing period must not flip a takedown into a
    // run-aborting `rate-limited`.
    if (typeof body.message === "string" && body.message.toLowerCase().startsWith("repository access blocked")) {
        return "unknown"
    }
    return null
}

/**
 * True when a 403/429 is really about our quota rather than about this repo.
 *
 * Two signals only, and both are things a middlebox does not produce: an exhausted
 * `x-ratelimit-remaining` (run-scoped — quota is global, so it justifies stopping the
 * whole run), or GitHub naming the limit in a parseable JSON body. GitHub's primary and
 * secondary limits both do one or the other.
 *
 * A bare `Retry-After` is deliberately NOT sufficient. Any WAF, CDN or reverse proxy can
 * attach one to a single repo's path, and `rate-limited` is the one classification that
 * halts the sweep — which, since an aborted run writes nothing, leaves the row unstamped
 * at the head of the staleness queue forever. GitHub's own throttling always carries the
 * message too, so nothing real is lost.
 */
function isRateLimit(body: Record<string, unknown> | null, remaining: number): boolean {
    if (remaining === 0) return true
    const message = typeof body?.message === "string" ? body.message.toLowerCase() : ""
    return message.includes("rate limit") || message.includes("abuse detection")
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
    // 451 is only ever a legal takedown, so the status alone settles it. A 403 is
    // overloaded — quota exhaustion, secondary limits and permanent ToS/DMCA blocks all
    // share it — so it is a block only when the body says so. Reading every 403 as
    // rate-limited wedged the hourly sweep for 15 days: the run aborted on a takedown
    // that had nothing to do with quota, wrote nothing, and met the same repo next hour.
    // 429 is NOT routed through the discrimination below. Unlike 403 it is unambiguous —
    // it means "you are being throttled" whoever sent it, and backing off is the right
    // answer to that. Calling it repo-specific would stamp a row we never read *and* keep
    // hammering the thing that just asked us to stop. A permanently-429 repo would still
    // burn one slice slot per run; that is the unbounded-indeterminate-retry class, and it
    // wants a per-row attempt counter, not a misclassification here.
    if (resp.status === 429) return { kind: "rate-limited", remaining }
    if (resp.status === 403 || resp.status === 451) {
        const body = await jsonBody(resp)
        const reason = blockReason(body)
        if (reason !== null) return { kind: "blocked", remaining, reason }
        if (isRateLimit(body, remaining)) return { kind: "rate-limited", remaining }
        // Everything else here — including a 451 we cannot attribute to GitHub, and a 429
        // from some proxy — is `forbidden`: we reached something, and learned only that we
        // cannot read this repo. That is deliberately NOT `transient`. `transient` leaves
        // the row untouched, which is correct for "no answer at all" but here would leave
        // `stats_checked_at` NULL on a condition that repeats every hour, putting the row
        // back at the head of the staleness queue forever. `forbidden` stamps the check
        // and touches nothing else, so it can neither starve the sweep nor kill a row.
        return { kind: "forbidden", remaining }
    }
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
