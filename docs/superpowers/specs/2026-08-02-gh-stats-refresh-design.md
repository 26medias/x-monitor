# Daily GitHub stats refresh — design

Date: 2026-08-02
Status: reviewed (spec gate passed, findings incorporated)

## Problem

`data/github-repos.csv` records `stars` once, at discovery, and never refreshes it. Measured on
LilBeast 2026-08-02:

- 8 of 8 consecutive sampled rows had drifted (`jbhuang0604/awesome-computer-vision` 23402 →
  23472, `Gheat1/NaviTui` 9 → 33).
- 1 row of 7,449 is corrupt: `re4/LibreCode` stored at 1,040,442, actual 80.
- 8 legacy rows have an empty `stars` value. Note these are excluded for **two** independent
  reasons: the `MIN_STARS = 10` filter *and* `awesome/data.ts:37` dropping short rows. Fixing
  stars alone will not admit them.

The published site ranks and filters by stars, so drift degrades the product directly.

## Goal

An unattended job on LilBeast refreshing GitHub-owned fields for every tracked repo roughly
daily, spreading API load and staying well clear of the 5,000 req/hour limit — without ever
losing a row of the only copy of this data.

## Context and constraints

| Fact | Value |
|---|---|
| Rows today | 7,451, growing tens/day |
| Rate limit (authenticated) | 5,000 req/hour; token shared with the discover loop |
| Discover cadence | every ~15 min, rewrites the **entire** CSV to append |
| Publish | daily 10:00 America/Toronto, rebuilds site + awesome lists |
| Site parser | PapaParse `header: true` (`index.html:1129`) |
| Awesome build | `awesome/data.ts`, `MIN_STARS = 10` |
| Box | `/home/julien/x-monitor`, plain dir, systemd --user units, fanless (hard power cuts observed) |

### Column ownership

| Owner | Columns |
|---|---|
| GitHub API | `stars`, `language`, `forks`, `pushed_at`, `archived` |
| LLM classifier | `description`, `domain`, `subdomain`, `repo_type`, `platforms`, `targets`, `is_resource_list` |
| Provenance | `postid`, `repo_author`, `repo_name`, `repo_url` |

`description` is **LLM-written** (`discover-repos.ts:225` prefers the classifier's). Copying
GitHub's over it destroys curated content. This is enforced in **types**, not prose:
`GITHUB_OWNED` as a const tuple, and a `mergeGithubFields(row, patch)` taking only
`Pick<RepoRecord, typeof GITHUB_OWNED[number]>` so it structurally cannot reach `description`.

## Design

### 1. Selection — staleness ordering, no cursor

Each hourly run takes the `ceil(total / 24)` rows with the oldest `stats_checked_at`
(tie-break `repo_url`); empty = epoch = maximally stale, so backfill needs no separate mode.

Self-healing after missed runs, immune to appends and reordering, no cursor state file to keep
crash-consistent, and no sweep boundary to align with the 10:00 publish. Timestamps are **UTC
ISO-8601** — the box is America/Toronto and a local timestamp is ambiguous across the November
fall-back hour.

~311 requests/hour = **6.2%** of the limit. Fetches are **sequential** with a small delay:
311 back-to-back approaches GitHub's secondary limit, and a secondary-limit 403 is dangerous
(see §3). Rejected: a single daily pass (exceeds the hourly cap, holds a ~1.5h write window
overlapping ~6 discover runs).

### 2. Transport — REST per repo

7,451 requests/day against a 120,000/day ceiling. GraphQL aliased batching and ETag conditional
requests are documented escape hatches if the corpus passes ~50k rows.

### 3. Failure classification — never mistake an outage for a deletion

`fetchRepoInfo` currently collapses 401/403/404/429/5xx/timeout/DNS into `null`
(`resolve-links.ts:61,73`). A flapping uplink or a revoked PAT would therefore stamp hundreds
of live repos as gone, and the 10:00 publish would drop them from the public site.

- A discriminated result: `ok | not-found | rate-limited | auth-failed | transient`.
- `gone_at` is set **only** on a 404 confirmed on two separate runs.
- Any non-200/non-404 leaves the row untouched **and does not stamp `stats_checked_at`**, so
  staleness ordering retries it first next hour — retry is free and self-healing.
- Per-run circuit breaker: if the 200-rate is under 50%, abort and **write nothing**, mirroring
  the `classifyReposBatched` → "write nothing" invariant already in CLAUDE.md.
- Never sleep-until-reset inside an hourly job. On `x-ratelimit-remaining: 0` or `retry-after`,
  stop the run; next hour resumes.

### 4. Concurrency — O_EXCL lock, broken only on a dead PID

`discover-repos.ts:238-245` reads the whole CSV, appends, and writes it back. Any refresher
that rewrites the file will eventually overlap and silently erase discover's appends.

- Lock file contains `{pid, startedAtIso}`.
- **Never break on age.** A refresh run can legitimately take 52 minutes (311 rows × 10s
  timeout), so any age threshold eventually unlinks a *live* lock and lets two writers run.
  Break only when `process.kill(pid, 0)` throws `ESRCH`, and break by
  `rename(lock, lock.dead.<mypid>)` so exactly one racer wins, then unlink and retry.
- **All HTTP happens outside the lock.** Inside: re-read, merge, write, rename — sub-second.
- Refresher gives up after ~10s and exits 0; skipping an hour costs nothing.
- Discover waits up to ~5 min, then spills its new rows to `data/pending-rows.csv` for the next
  run rather than discarding ~10 minutes of scraping plus LLM spend.
- `discover-repos.ts` **must** adopt the same lock. Without that, the lock is decorative.

### 5. Durability — atomic writes for both writers

`writeFile` truncates then streams ~2 MB. A power cut on a fanless box (already observed once)
leaves a truncated CSV, and the 10:00 publish can already read a half-written file today.

Both writers: write `data/.github-repos.csv.<pid>.tmp` (same filesystem — `os.tmpdir()` is
tmpfs and `rename()` would throw `EXDEV`), `fsync` the file, `rename()` into place, `fsync` the
directory. Unique temp name per process or two writers collide on the temp file itself.

Before every whole-file rewrite, snapshot to `data/backups/github-repos-YYYY-MM-DD.csv`,
keeping ~14. The first `--apply` is gated on a human-reviewed dry-run diff.

### 6. Merge — index the updates, iterate the rows

`repo_url` is **not** a unique key. Rows store GitHub's canonical casing (`d.html_url`) while
dedupe lowercases (`csv.ts:63`), and duplicates are reachable when GitHub canonicalizes a
renamed repo. So `new Map(rows.map(r => [r.repo_url, r]))` then writing `map.values()` would
**delete every duplicate row**.

Therefore: build a patch index keyed by lowercased URL, then iterate the original rows applying
patches. **Row count and row order are preserved.** Assert this as a post-condition.

Also assert no field contains `\r`/`\n` before writing: `csvEscape` quotes newlines correctly,
but every reader in the repo splits on `\n` before parsing, so one multi-line record corrupts
the whole corpus.

### 7. Schema migration — the ordering that avoids publishing an empty site

Adding `forks`, `pushed_at`, `archived`, `stats_checked_at`, `gone_at` moves
`CSV_COLUMNS.length` from 13 to 18, and `awesome/data.ts:37` gates on
`fields.length < CSV_COLUMNS.length`. Deploying new-schema code first would make the 10:00
publish skip every un-migrated row and publish a near-empty site, unattended.

Strict order:
1. Make the reader tolerant — drop the length gate, pad with `fields[i] ?? ""`.
2. One-shot migration rewriting **all** rows to the new width **and rewriting the header**.
   `discover-repos.ts` only writes `CSV_HEADER` when the file is missing, so without this the
   file keeps a 13-name header over 18-field rows and PapaParse dumps the extras into
   `__parsed_extra` — invisible on the site, forever, with no error.
3. Writers assert the on-disk header equals `CSV_HEADER` and refuse to write otherwise.
4. Only then may new-schema code write.

### 8. Renames and deletions

- Rename (API `full_name` ≠ stored): update `repo_author`/`repo_name`/`repo_url`. Safe because
  `resolveUrl` follows GitHub's 301 before the dedupe key is computed. **But** if the rename
  target already exists as its own row, do not rewrite — mark the older row superseded via
  `gone_at`, or the repo appears twice publicly.
- 404 (twice-confirmed): set `gone_at`; never delete the row.
- `IMPOSSIBLE_STARS` is advisory logging only. The corpus max is 499,288 — a 500,000 threshold
  is 712 stars from a false positive, so raise it to 1,000,000 and never build skip logic on it.

### 9. Downstream consumers — in scope

`gone_at` and `archived` must be handled in `awesome/data.ts:buildDataset` and in `index.html`,
or the new columns change nothing publicly.

### 10. Observability — for a box nobody watches

- Exit non-zero on abort so `systemctl --user list-units --failed` surfaces it.
- One JSON summary line per run: `checked/drift/gone/renamed/errors/rate_remaining/duration_ms`.
- The publish computes `max(now - stats_checked_at)` and renders "stats as of Xh ago" on the
  public site. If the refresher dies silently, that number climbs **in public**.

### 11. systemd

`OnCalendar=hourly`, `Persistent=true` (catches up after downtime; only works with
`OnCalendar=`), `RandomizedDelaySec=300` to decorrelate from discover and cut lock contention,
plus an internal run deadline (~20 min) and `TimeoutStartSec=` so a hung GitHub cannot pile up
`Type=oneshot` jobs.

### 12. `recheck-stars.ts` is a loaded gun today

It has no lock, and `--apply` rewrites **all 7,451 rows** regardless of `--limit`/`--offset`,
so `--limit 5 --apply` with discover running erases whatever discover appended. It also sleeps
until rate-limit reset by default. It must be retrofitted onto the shared lock/atomic-write
path, or deleted once the refresher lands.

## Testability

Pure and exported: `selectSlice(rows, n, now)`, `classifyRow`, `applyOutcome(row, result)`,
`mergePatches(rows, patchesByUrl)`. Network and fs stay in `main()`.

One real concurrency test: two child processes each take the lock and write; assert zero lost
rows. That is the only test that proves §4.

## Settled during review

Widen the main CSV rather than a sidecar (a sidecar trades one write race for a two-file
consistency problem across two consumers; the clobber risk is removed more cheaply by the typed
merge). Refresh `language`, but only on a confirmed 200, never clearing a value because a fetch
failed. Sweep-vs-publish alignment is a non-issue under staleness ordering.

## Off-box recovery path

Confirmed: `deploy.sh:38-39` uploads the raw full CSV to
`gs://gh-ai.leap-forward.ca/data/github-repos.csv` at each 10:00 publish. That is the off-box
recovery copy, with a worst case of ~24h of lost discoveries. It is a public URL, so it is also
the fastest way to diff the box against a known-good state after an incident.

Note this cuts both ways: a corrupted CSV is *published* within 24h and overwrites the only
off-box copy. The §3 circuit breaker and §5 dated backups are what stop a bad run from
propagating there.
