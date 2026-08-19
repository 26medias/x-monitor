// src/stats-patch.ts
//
// The decision half of the stats refresh, kept pure: given one repo's current state and
// one `fetchRepoStats` result, what should be written? No database, no clock, no network —
// `nowIso` is passed in so the >=24h gone-confirmation arithmetic is testable and so every
// row in a run shares one timestamp.
//
// Two rules here are load-bearing and easy to lose:
//  - anything that is not a confirmed 200 or 404 returns `null`, writing nothing at all.
//    Stamping `stats_checked_at` on a transient failure would push the row to the back of
//    the staleness ordering, so an outage would look like a flat line rather than a gap.
//  - the patch type is `Pick<>` over `GITHUB_OWNED`, so the LLM-owned columns
//    (description, domain, subdomain, repo_type, platforms, targets, is_resource_list)
//    cannot be written by this path even by accident.
import type { StatsResult } from "./gh-stats.ts"
import type { HistoryRow, RepoRow } from "./schema-sql.ts"

/** The only columns the refresher may write. Everything else is owned by discover/the LLM. */
/**
 * The refresher's own bookkeeping. Deliberately NOT part of `GITHUB_OWNED`: that list is a
 * security boundary — the LLM-owned columns are unreachable through this path even if a
 * caller smuggles extra keys past the type — and diluting it with scheduling state would
 * make the boundary mean less. Both lists are still compile-checked into `StatsPatch`.
 */
export const REFRESHER_OWNED = ["last_attempt_at"] as const

export const GITHUB_OWNED = [
    "stars",
    "forks",
    "pushed_at",
    "archived",
    "language",
    "stats_checked_at",
    "missing_since",
    "gone_at",
] as const

/**
 * A sparse update over `repos`. Absent key = leave the column alone; an explicit `null`
 * = clear it. The distinction matters: `missing_since: null` resurrects a repo, while
 * omitting the key preserves whatever is stored.
 */
export type StatsPatch = Partial<
    Pick<RepoRow, (typeof GITHUB_OWNED)[number] | (typeof REFRESHER_OWNED)[number]>
>

/** Everything about a stored row that the patch decision actually depends on. */
export interface RepoStateForPatch {
    id: number
    missing_since: string | null
    gone_at: string | null
    language: string
}

/** A 404 only confirms death when it repeats at least this long after the first one. */
const GONE_CONFIRM_MS = 24 * 60 * 60 * 1000

/**
 * True when `missingSince` is at least 24h before `nowIso`.
 *
 * An unparseable stored value returns false rather than being read as "long ago": the
 * conservative direction is to leave a live repo alone, never to declare it dead.
 */
function confirmedGone(missingSince: string, nowIso: string): boolean {
    const first = Date.parse(missingSince)
    const now = Date.parse(nowIso)
    if (!Number.isFinite(first) || !Number.isFinite(now)) return false
    return now - first >= GONE_CONFIRM_MS
}

/**
 * The update for one repo, or `null` when nothing at all should be written.
 *
 * `ok` refreshes the stats and clears `missing_since`/`gone_at` — the resurrection path,
 * reachable only because selection demotes goned repos to weekly instead of excluding
 * them. `language` is refreshed only when GitHub reports one; a repo whose sole source
 * file was deleted reports `null`, which must not wipe a classified language.
 *
 * `not-found` stamps `stats_checked_at` (so the confirmation window falls out of the
 * staleness ordering for free) and records `missing_since` the first time. `gone_at` is
 * written once, on the second 404 at least 24h later, and never rewritten afterwards.
 *
 * `blocked` — a DMCA or ToS takedown, positively identified as such — takes that identical path rather than a shortcut
 * to `gone_at`. Sharing it buys three things: no second code path that can stamp a repo
 * dead on one observation, the same 24h grace for a block lifted overnight, and the same
 * resurrection through the `ok` clause. Above all it stamps `stats_checked_at`, without
 * which a permanently blocked repo keeps a NULL check time, leads the staleness ordering
 * forever and starves everything behind it.
 */
export function patchFor(row: RepoStateForPatch, result: StatsResult, nowIso: string): StatsPatch | null {
    if (result.kind === "ok") {
        const s = result.stats
        const patch: StatsPatch = {
            stars: s.stars,
            forks: s.forks,
            pushed_at: s.pushedAt,
            // TEXT column, following is_resource_list's public 'true'/'false' convention.
            archived: s.archived ? "true" : "false",
            stats_checked_at: nowIso,
            missing_since: null,
            gone_at: null,
        }
        if (s.language !== null) patch.language = s.language
        return patch
    }

    if (result.kind === "not-found" || result.kind === "blocked") {
        const patch: StatsPatch = { stats_checked_at: nowIso }
        if (row.missing_since === null) {
            // First disappearance or block: record when, decide nothing.
            patch.missing_since = nowIso
            return patch
        }
        if (row.gone_at === null && confirmedGone(row.missing_since, nowIso)) {
            patch.gone_at = nowIso
        }
        return patch
    }

    if (result.kind === "forbidden") {
        // We reached GitHub and learned only that this token cannot read this repo — SAML
        // enforcement, an org IP allow list, a PAT without access. That is a determinate
        // answer, so it must stamp `stats_checked_at` or the row leads the staleness
        // ordering forever and starves everything behind it. It is NOT evidence of death,
        // so `missing_since` and `gone_at` are left exactly as they are: omitting the keys
        // preserves a confirmation already in progress rather than restarting or ending it.
        return { stats_checked_at: nowIso }
    }

    if (result.kind === "rate-limited" || result.kind === "transient") {
        // We asked and got no answer about the repo. Recording WHEN we asked is what stops
        // the row leading the staleness ordering forever, and it is deliberately a separate
        // column from `stats_checked_at`, which must keep meaning "the stats were read" so
        // that `coverage_checked` cannot claim a read that never happened.
        return { last_attempt_at: nowIso }
    }

    // auth-failed: nothing was learned, and the run aborts anyway.
    const exhaustive: "auth-failed" = result.kind
    void exhaustive
    return null
}

/**
 * What the history table should do about one confirmed observation.
 *
 * `id` on a `touch` is the history row's own primary key, NOT `repo_id` — an
 * `UPDATE ... WHERE id = <wrong>` is a silent `changes: 0`, so nothing downstream can
 * catch the confusion.
 */
export type HistoryAction =
    | { kind: "insert"; stars: number; forks: number }
    | { kind: "touch"; id: number }
    | { kind: "none" }

/**
 * History is stored as validity intervals: an unchanged observation widens the latest
 * interval, a changed one opens a new one. `none` is the caller's business — it is what a
 * failed or 404 fetch produces, since there is nothing confirmed to record.
 */
export function historyAction(latest: HistoryRow | null, stats: { stars: number; forks: number }): HistoryAction {
    if (latest !== null && latest.stars === stats.stars && latest.forks === stats.forks) {
        return { kind: "touch", id: latest.id }
    }
    return { kind: "insert", stars: stats.stars, forks: stats.forks }
}
