# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# One-time setup
npm install
cp .env.example .env   # fill in the key for your LLM_PROVIDER (GEMINI_API_KEY by default), GITHUB_TOKEN (optional)

# Start Chrome with remote debugging (must be running before any script)
./start-chrome.sh

# Save X session (run once after logging in manually in the Chrome window)
npm run login

# Scrape X feed and save posts as JSON
npm run scrape -- --subject AI --max-posts 10 --top-comments 20

# Discover GitHub repos from X posts and insert them into the SQLite store
npm run discover -- --max-posts 20 --top-comments 5 --like --timer 60 --timer-variation 15

# One-shot CSV -> SQLite migration (dry run by default; --apply writes data/repos.sqlite)
npm run migrate:sqlite
npm run migrate:sqlite -- --apply

# Export the CSV from SQLite (the ONLY writer of data/github-repos.csv)
npm run export:csv -- --out data/github-repos.csv

# Snapshot the SQLite store itself as a publishable artifact (VACUUM INTO, never a file copy)
npm run export:sqlite -- --out ../awesome-ai-repos/data/repos.sqlite

# Tests, type-check, watch mode
npm test
npm run typecheck
npm run test:watch
```

Tests live in `src/tests/**/*.test.ts`.

## Architecture

The project scrapes X (Twitter) via Playwright connected to a Chrome DevTools Protocol (CDP) endpoint, classifies posts with Gemini 2.5 Flash or InceptionLabs Mercury 2 (selected by `LLM_PROVIDER`), and optionally resolves linked URLs to GitHub repos via the GitHub API.

**Two entry points:**
- `src/main.ts` (`npm run scrape`) — scrape feed → classify → scrape full post pages → download media → write `data/YYYY-MM-DD/{postId}.json`
- `src/discover-repos.ts` (`npm run discover`) — same pipeline, but follow links → resolve redirects → call GitHub API → classify repos → append to `data/github-repos.csv`

**Key modules:**
- `browser.ts` — Playwright CDP connection; human-like helpers (`humanType`, `humanScroll`, `mouseJitter`, `delay`)
- `scrape-feed.ts` / `scrape-post.ts` — DOM scraping; `dom-extract.ts` runs inside the browser context (injected via Playwright `evaluate`)
- `classify.ts` — Provider-agnostic prompt building and parsing; transport lives in `llm.ts`
- `llm.ts` — Provider transport: `LlmClient` interface, Gemini and Inception clients, and `makeLlmClient(env)` which picks one from `LLM_PROVIDER`
- `parse-json.ts` — Coerces an LLM response into a JSON array, tolerating fences and prose
- `classify-repo.ts` — Separate prompt for repo classification using the taxonomy in `schema.ts`; also owns `classifyReposBatched` (chunks at `REPO_BATCH_SIZE`, renumbers each batch 0..k-1 and maps results back, returns `null` to mean "abort, write nothing")
- `resolve-links.ts` — Follows short-link redirects and calls `api.github.com/repos/:owner/:repo`
- `like.ts` — `likeFocalPost` for `discover --like`; scopes every locator to the focal post's article and confirms the like registered
- `storage.ts` — JSON file I/O and date helpers
- `csv.ts` — the **CSV export contract**, not the store: `RepoRecord`, the 13 `CSV_COLUMNS`/`CSV_HEADER`, and the escape/parse helpers. SQLite is the source of truth; `data/github-repos.csv` is a derived artifact and **only `export-csv.ts` may write it**
- `export-sqlite.ts` — publishes the store itself. `deploy.sh` writes `data/repos.sqlite` into the catalog repo before `git add -A`, so each catalog push carries the database beside the markdown. Uses `VACUUM INTO` to a scratch path plus a rename: the store is WAL (three files), so a plain copy publishes a stale or torn database that still opens cleanly, and `VACUUM INTO` refuses an existing path so writing straight to the target would work once and fail every publish after
- `schema.ts` — Single source of truth for `Domain`, `RepoType`, `Platform`, `Target` enums used in the classifier prompts, the Inception JSON schema, and TypeScript types
- `auth.ts` — Validates that the current browser page is a logged-in X session; `login.ts` — interactive login flow that saves cookies

**Data flow note:** `dom-extract.ts` is serialised and injected into the browser page via `page.evaluate()`; it must not import any Node.js modules.

**GitHub stats invariants** — `gh-stats.ts` discriminates failures because the callers diverge, and the split is load-bearing in two directions:
- **Only `rate-limited` and `auth-failed` may abort the run.** A 403 is overloaded — quota exhaustion, secondary limits, permanent ToS/DMCA takedowns, SAML enforcement, org IP allow lists, and PAT-scope refusals all use it. It counts as `rate-limited` only on positive evidence about *our quota* — `x-ratelimit-remaining: 0`, or "rate limit"/"abuse detection" in a parseable JSON message. A bare `Retry-After` is deliberately **not** enough: any WAF or CDN can attach one to a single repo's path, and `rate-limited` is the one classification that halts the sweep. `429` bypasses this discrimination entirely and always backs off — unlike 403 it is unambiguous, and treating a throttle as repo-specific would stamp a row we never read while continuing to hammer. Everything else repo-specific becomes `forbidden`. Reading every 403 as `rate-limited` wedged the hourly sweep for 15 days in Aug 2026: the run aborted, the breaker discarded the slice, the untouched rows kept `stats_checked_at` NULL, led the staleness ordering again next hour, and reproduced the run identically ~360 times.
- **Only `not-found` and `blocked` may move a repo toward `gone_at`,** so `blocked` demands positive GitHub provenance: a parseable JSON body carrying `block.reason` or a "Repository access blocked" message. A bare 451 is *not* enough — any filtering middlebox can serve one — so an unidentified 451 is `forbidden`. It must **not** be `transient`: that leaves the row untouched, and the condition repeats hourly, which is the same starvation one status code over. `toStats` is equally paranoid about a captive-portal page served with 200; the path that can mark rows dead must never be laxer than the one that cannot.

⚠ **A guard may refuse a decision, but must never refuse the check.** Three separate wedges have now shipped from the same shape: a run-level condition declines to write, the unwritten rows keep `stats_checked_at` NULL, they lead the staleness ordering again next hour, and the identical run repeats forever — taking the healthy rows of the same slice with it. So the lethal-rate guard *neutralises* rather than discards: the deaths are stripped, every row is still stamped, and the run exits 1. Note that merely *dropping* the lethal rows is equally wrong in the other direction — unstamped, they lead the queue next hour, where they are a small share of a full slice and sail through. `src/tests/refresh-stats.test.ts`'s multi-run harness (`sweepRepeatedly`) is what catches this class; every one of the three wedges passed its single-run test. The harness has two blind spots worth knowing: "stamped" is not "read", so it is satisfied by a corpus that never refreshes, and its `hoursPerRun` must be raised above 24 for any assertion about `gone_at` to be reachable at all rather than vacuously true.

Only `auth-failed` still refuses the write outright, and only because a 401 lands on the first row, so there is nothing collected to discard.

**Any determinate outcome must stamp `stats_checked_at`** (`ok`, `not-found`, `blocked`, `forbidden`), or that row leads the staleness ordering forever and starves everything behind it. Conversely `rate-limited`/`transient` must leave the row *completely* untouched so it retries first. Non-`ok` outcomes stay out of `okCount`, so a mass event — a middlebox answering 403/451 for everything — trips the <50% breaker. The breaker then refuses the *decisions*, not the *checks*: the batch is written with every death neutralised and the run exits 1. It must never discard the batch, for the reason below.

**Publication vs. the store** — `gone_at IS NULL` is the publication filter in `export-csv.ts`, so confirmed-dead repos leave the CSV, the markdown catalog and the site. `export-sqlite.ts` deliberately does **not** filter: the published database is the full store, every row and column. `discover` dedupes against the database (`repos-repo.ts`), never the CSV, so a filtered row can never be rediscovered and re-inserted.

Because a false `gone_at` now actually removes a repo from the catalog — and `SELECT_STALE_SQL` demotes goned rows to a *weekly* recheck, so recovery takes up to 7 days — `runRefresh` carries a **lethal-rate guard**: a run that sentences more than `MAX_LETHAL_RATE` (10%) of its slice to death, and at least `MIN_LETHAL_COUNT` (10) rows, strips every death from the batch, writes the checks anyway, and exits 1. The 50% breaker is no substitute — it happily lets 49% of a slice be marked dead and still exits 0. Note both `readCoverage` and `countTracked` filter `gone_at IS NULL`, so a mass false-gone would shrink numerator and denominator together and leave the coverage ratio looking healthy; the guard is what catches it, not the metric.

⚠ **`stats_checked_at` means "the stats were READ".** `forbidden` stamps it (we did reach GitHub and got a determinate answer about that repo), but `rate-limited`/`transient` must never: they write `last_attempt_at` instead. Keeping them separate is what lets selection demote a failing row without `coverage_checked` claiming a read that never happened — during an outage coverage must be allowed to collapse, because that collapse is the signal.

**Selection orders by when a row was last TOUCHED**: `max(coalesce(stats_checked_at,''), coalesce(last_attempt_at,''))`. Not `COALESCE(stats_checked_at, last_attempt_at)` — for a row that was ever read successfully, a non-null `stats_checked_at` hides `last_attempt_at` completely, so a repo that succeeded once and then fails permanently sits at the head on *every* run. And not a `check_attempts >= N` partition, which is an absorbing state: the only thing that resets the counter is a determinate result, a determinate result requires selection, and the sort key is what prevents selection. A three-hour outage would orphan a whole slice permanently, cumulatively, and recovery would silently reinstate the original wedge at exit 0.

**`rate-limited` breaks the run on the SECOND occurrence**, not the first. Genuine quota exhaustion produces one on every subsequent row so the second arrives immediately; a middlebox answering for one repo path produces one and then the next row succeeds. Breaking on the first let a single repo stop the whole sweep — and since an aborted run wrote nothing, that repo did it again every hour.

**The death budget is an entitlement, not a tripwire.** Because a tripped run *caps* (writes up to the remaining budget, neutralises the excess) rather than refusing, and the 7-day window rolls, whatever `refuseRate` allows is what a runaway gets every window, forever. It is deliberately 3%, not 5%. The warn tier writes everything and only flags. Both arm **only when the run actually decided a death**, or an exhausted budget fires on every quiet run for a whole window. Thresholds are env-overridable (`STATS_*`) and echoed into the summary as `thresholds`, so a supervised run with a loosened guard is distinguishable in the journal afterwards — never edit the constants on the appliance.

**`guards: []` is the whole triage.** `stopped_reason` says why *fetching* stopped (`auth-failed`/`rate-limited`/`deadline`); write-guards report through `guards` because several can fire at once, and a single nullable field assigned only when still null made a lethal trip after a deadline invisible.

**Classifier invariants** — these are load-bearing and easy to break:
- `classifyPosts` **throws** only when the response is unparseable or classifies *none* of the posts; individual omissions are warned about and left out of the Map, so callers must treat a missing id as `matched: false` (both entry points already do). It used to throw on any missing id, which discarded the whole batch over one dropped result. `classifyRepos` **warns and returns an empty Map**, never throws. `classifyReposBatched` turns that empty Map into an abort so `discover-repos.ts` writes nothing rather than persisting `Other`/`Other`/`Library` fallback rows — which `loadExistingUrls` would then treat as tracked forever.
- `parseJsonArray` type-checks only the array's **first** element, so callers must guard each element before use.

**X DOM invariant** — a status page renders many `<article>` elements (thread ancestors above the focal post, replies below), each with its own action bar, and X flips the like button's testid from `like` to `unlike` once liked. So an unscoped `article [data-testid="like"]` walks past an already-liked focal post into the replies, whose compact action bar puts the views/analytics link ~100px right of the like button. Always scope to the focal post's own article — it is the only one linking to its own status id.
- Adding a provider means implementing `LlmClient` in `llm.ts` and nothing else; prompts and parsing are provider-agnostic.

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `LLM_PROVIDER` | no | `gemini` (default) or `inception` |
| `GEMINI_API_KEY` | if provider=gemini | Google Gemini API key |
| `INCEPTIONLABS_API_KEY` | if provider=inception | InceptionLabs API key (`INCEPTION_API_KEY` also accepted) |
| `GEMINI_MODEL` | no | Override the Gemini model (default `gemini-2.5-flash`) |
| `INCEPTION_MODEL` | no | Override the Inception model (default `mercury-2`) |
| `CDP_URL` | no | Chrome DevTools Protocol URL (default `http://localhost:9222`) |
| `GITHUB_TOKEN` | no | GitHub PAT — raises rate limit from 60 to 5000 req/hr |
| `X_USERNAME` / `X_PASSWORD` | no | Used only by `npm run login` |

Configure the provider through `.env` only. `dotenv` never overwrites a variable that is already
set in the environment, so a `systemd` `Environment=` line would silently win over `.env`; and it
resolves `.env` relative to the working directory, so services must run with the repo root as their
`WorkingDirectory`.
