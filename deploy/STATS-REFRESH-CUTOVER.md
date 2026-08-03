# Stats refresh cutover runbook (LilBeast)

Schema v1 → v2 (`repo_stats_history`) plus the hourly `x-monitor-refresh` timer that
refreshes about 1/24th of the corpus every hour and records a graphable history of every
star/fork change.

> **Ship the branch whole.** The migration, the new `openDb` and the refresh CLI are one
> deployment unit, and each half breaks the other on its own:
>
> - migration without the code → the running `discover` (SCHEMA_VERSION 1) rejects the v2
>   database on every cycle;
> - code without the migration → the new `discover` (SCHEMA_VERSION 2) rejects the v1
>   database on every cycle.
>
> Both failures are **silent at the systemd level** — see step 1.

**Box:** `julien@192.168.2.27` (off-LAN: `ssh 100.66.252.59`). Project at
`/home/julien/x-monitor`, a **plain directory, not a git checkout** — ship with `scp`,
there is no `git pull` to run there.

Run every command below **from `/home/julien/x-monitor` on the box** unless it says "on
the laptop". `dotenv` resolves `.env` relative to the working directory, and both CLIs
resolve `data/repos.sqlite` relative to the repo root.

Budget ~20 minutes of attention, plus one discover cycle (~15 min) and one refresh run
(~5 min) to watch.

---

## 0. Preflight

```bash
node -v                                     # must be >= 22.5 (box was 22.22.1)
node -e 'require("node:sqlite"); console.log("node:sqlite ok")'

grep -c '^GITHUB_TOKEN=.\+' .env            # must print 1
```

The token matters more here than anywhere else in the project. Unauthenticated GitHub
allows **60 requests/hour**; one slice is ~311. Without a token the run would hit
`rate-limited` after ~60 fetches, the 50% breaker would trip, **nothing would be
written**, and the unit would fail every hour while the corpus never refreshed. With the
token the ceiling is 5,000/hour, so a slice spends ~6% of the quota and leaves the rest
for `discover`'s own repo lookups.

**Green:** Node ≥ 22.5, `node:sqlite ok`, `GITHUB_TOKEN` present.

---

## 1. Stop discover — before anything touches the database

```bash
systemctl --user stop x-monitor-discover.service
systemctl --user is-active x-monitor-discover.service    # must print: inactive
pgrep -af 'tsx src/|npm run discover'                    # expect: no output
```

**Why this is not optional, and why skipping it is invisible:** `openDb` asserts
`PRAGMA user_version` *exactly*, `discover` re-opens the store inside `runOnce` on every
~15-minute cycle, and `main()`'s `--timer` loop **ignores `runOnce`'s return code** and
loops forever. Migrating under running code therefore produces an infinite silent failure
loop:

```
systemctl --user list-units --failed      → empty
systemctl --user is-active x-monitor-discover.service → active
```

…while discovery is simply dead. The only evidence is one journal line per cycle:

```
db  database at /home/julien/x-monitor/data/repos.sqlite has user_version 2, expected 1 — run npm run migrate:sqlite
```

Re-check `is-active` a second time before moving on — a unit with `Restart=` set can come
back.

**Green:** `inactive`, twice, and no stray `tsx`/`npm run discover` process (a manual run
in a `tmux` session is invisible to `systemctl`).

---

## 2. If the window spans 10:00, stand the publish timer down

Only needed when the cutover could overlap the daily 10:00 America/Toronto publish.
`deploy.sh` exports the CSV from the store, rebuilds the catalog and pushes it to a
**public** repo; a publish against a half-migrated box would fail its export and could
push a truncated catalog.

```bash
systemctl --user stop x-monitor-publish.timer
systemctl --user disable x-monitor-publish.timer
systemctl --user list-timers --all | grep -i publish     # must show no NEXT time
```

**Use `stop` + `disable`, not `mask`.** `mask` fails on this box — a real unit file exists
in `~/.config/systemd/user/`, and `systemctl --user mask` refuses with
`File ... already exists`. Do not "fix" that by deleting the unit file.

Write down that you disabled it. Step 10 puts it back, and a forgotten timer means the
site quietly stops updating.

**Green:** no NEXT time for the publish timer.

---

## 3. Snapshot the database before touching it

`VACUUM INTO` is the only safe snapshot — the live store is a WAL database, i.e. **three**
files, and `cp`/`scp`/`rsync`/`tar` all produce a stale or torn copy.

```bash
mkdir -p data/backups
node -e '
const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync("data/repos.sqlite")
const out = "data/backups/pre-history-" + new Date().toISOString().replace(/[:.]/g,"-") + ".sqlite"
db.prepare("VACUUM INTO ?").run(out)
console.log(out, db.prepare("SELECT count(*) c FROM repos").get())
db.close()'
```

Record the row count it prints — step 5 must report the same number. The `pre-history-`
prefix is deliberate: `dailyBackup` only prunes files matching `repos-YYYY-MM-DD.sqlite`,
so this snapshot is never rotated away.

Copy it off the box, on the laptop:

```bash
scp julien@192.168.2.27:/home/julien/x-monitor/data/backups/pre-history-*.sqlite ~/x-monitor-backups/
```

**Green:** the snapshot exists on the box and on the laptop, and you have the row count
written down.

---

## 4. Ship the code

On the box first, keeping the rollback-tarball convention:

```bash
tar czf ~/x-monitor/src-bak-$(date +%Y%m%d-%H%M%S).tar.gz -C ~/x-monitor src package.json
```

From the laptop:

```bash
scp -r src package.json deploy julien@192.168.2.27:/home/julien/x-monitor/
```

`scp` overwrites and never deletes, so the box's other unit files under `deploy/systemd/`
survive this copy untouched. No `npm install` is needed — nothing but `scripts` changed,
and `node:sqlite` is a builtin.

**Green:** on the box, `npm run` lists both `migrate:history` and `refresh:stats`, and
`ls deploy/systemd/x-monitor-refresh.*` shows the two new units.

---

## 5. Migrate

```bash
npm run migrate:history
echo "exit: $?"     # must be 0
```

One JSON line (the `ExperimentalWarning` on stderr is expected and harmless):

```json
{"result":"migrated","userVersion":2,"repos":7460,"historyRows":0,
 "db":"/home/julien/x-monitor/data/repos.sqlite"}
```

| Field | Must be | If it is not |
|---|---|---|
| `result` | `"migrated"` | `"already-current"` means the store was migrated before — fine, continue. Anything else: **stop** |
| `userVersion` | `2` | **stop** — the bump did not stick |
| `repos` | exactly the count from step 3 | **stop** — the migration is additive and must not move this number |
| `historyRows` | `0` | **stop** unless you already ran a refresh; there is deliberately **no seeding step** |
| `db` | the path under `/home/julien/x-monitor` | you are in the wrong working directory |

`historyRows: 0` is correct and intended. Seeding history from `repos.stars` would stamp
counts captured months ago at discovery with today's timestamp — for `re4/LibreCode` that
would record 1,040,442 stars *as of today*, then 80 a day later: a fabricated cliff in the
one table whose entire purpose is graphing. Every repo earns an honest origin row on its
first confirmed 200, within one sweep.

The migration is all-or-nothing: SQLite makes DDL *and* the `user_version` bump
transactional, so a failure leaves a database that is still a valid v1.

**Green:** exit 0, `userVersion: 2`, `repos` unchanged.

---

## 6. Restart discover and watch one full cycle

Do this **before** arming anything. It is the cheapest proof that the v2 schema and the
new, stricter `openDb` accept the live database on the real box.

```bash
systemctl --user start x-monitor-discover.service
journalctl --user -u x-monitor-discover.service -f
```

Watch for, in order:

- `classifier: inception (mercury-2)` and `── run started at …`
- **no** `db  database at … has user_version …` line — that is the version assertion, and
  it means the migration and the shipped code disagree
- `inserted N of M new repos into /home/julien/x-monitor/data/repos.sqlite`

`inserted 0 of 0` is a legitimate outcome (the feed had nothing new) and proves the read
path only. Under WAL a reader never blocks the writer, so it is safe to check the store
directly mid-cycle:

```bash
node -e '
const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync("data/repos.sqlite")
console.log(db.prepare("SELECT count(*) rows, max(created_at) newest FROM repos").get())
db.close()'
```

**Green:** one completed cycle with no `db`/`fatal` line.

---

## 7. Dry run the refresh and read the summary

`--dry-run` **touches nothing** — it calls neither `apply` nor `backup` — so it is safe to
run as often as you like, including while discover is mid-cycle.

```bash
npm run refresh:stats -- --dry-run --limit 20
echo "exit: $?"     # must be 0
```

One JSON line, snake_case throughout:

```json
{"checked":20,"updated":20,"history_rows":20,"unchanged":0,"gone":0,"resurrected":0,
 "renamed":0,"errors":0,"rate_remaining":4980,"duration_ms":9600,"slice_requested":20,
 "slice_capped":false,"stopped_reason":null,"dry_run":true,"history_rows_total":0,
 "coverage_checked":0,"coverage_total":7460}
```

Read every field:

| Field | Expect on the dry run | If it is not |
|---|---|---|
| `dry_run` | `true` | you just wrote to the live store — go to step 9's verification |
| `checked` | `20` (the `--limit`) | fewer means the loop stopped early; read `stopped_reason` |
| `errors` | `0`, or a small number | a large number with `stopped_reason: null` means the network or the token is unhealthy |
| `stopped_reason` | `null` | `auth-failed` → the token is wrong or revoked, **stop and fix `.env`**; `rate-limited` → quota already spent, wait an hour; `breaker` → more than half the fetches failed, **stop**; `deadline` → impossible at `--limit 20` |
| `rate_remaining` | a few thousand | `-1` means GitHub sent no quota header; near 0 means something else is burning the token |
| `history_rows_total` | `0` | non-zero means a real run already happened |
| `coverage_total` | the row count from step 3 | a different number means a different database |
| `gone` | `0` | **stop** — nothing can be confirmed gone on a first pass; `gone_at` requires a 404 at least 24h after the first one |

`updated`/`history_rows` on a dry run are the counts it *would* have written.

Then, once — still by hand, so the first real write is watched rather than fired by a
timer at some random minute:

```bash
npm run refresh:stats -- --limit 20
echo "exit: $?"     # must be 0
```

Expect `dry_run:false`, `history_rows` equal to the number of successful fetches (every
repo's first observation inserts its origin row) and `unchanged: 0`.

**Green:** exit 0 on both, `stopped_reason: null`, `gone: 0`.

---

## 8. Install and arm the units

From the laptop:

```bash
scp deploy/systemd/x-monitor-refresh.service deploy/systemd/x-monitor-refresh.timer \
    julien@192.168.2.27:/home/julien/.config/systemd/user/
```

On the box:

```bash
systemctl --user daemon-reload
systemctl --user enable --now x-monitor-refresh.timer
systemctl --user list-timers --all | grep -i refresh    # must show a NEXT time
loginctl show-user julien -p Linger                      # must print Linger=yes
```

`enable --now` on a **timer** starts the timer, not the service — the first run happens at
the next hour boundary plus up to `RandomizedDelaySec=300`. `Linger=yes` is what lets it
fire while nobody is logged in; it is already set on this box, but check it, because
without it the whole schedule silently does nothing.

The service is intentionally `Type=oneshot` with **no `[Install]` section**: it is
triggered by the timer and by nothing else.

**Green:** the timer shows a NEXT time and lingering is on.

---

## 9. Watch one real, timer-fired run

Force one now rather than waiting for the hour — the `.service`, not the `.timer`:

```bash
systemctl --user start x-monitor-refresh.service
journalctl --user -u x-monitor-refresh.service -n 50 --no-pager
```

Expect exactly one JSON line, `dry_run:false`, `stopped_reason:null`, and
`slice_requested` ≈ `ceil(tracked / 24)` ≈ 311 for a 7,460-row corpus (`slice_capped` only
becomes `true` above 24,000 tracked repos). A full slice takes a few minutes at ~150 ms
between sequential fetches — far inside both the 15-minute internal deadline and
`TimeoutStartSec=25min`.

Then confirm the two things the whole change exists for:

```bash
node -e '
const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync("data/repos.sqlite")
console.log(db.prepare("SELECT count(*) history_rows FROM repo_stats_history").get())
console.log(db.prepare("SELECT count(*) checked FROM repos WHERE stats_checked_at IS NOT NULL").get())
console.log(db.prepare("SELECT repo_id, first_seen_at, last_seen_at, stars, forks FROM repo_stats_history ORDER BY id DESC LIMIT 5").all())
db.close()'
```

**Green:** `repo_stats_history` gained roughly one row per successful fetch,
`stats_checked_at` is filling, and the sample rows carry plausible star counts with
`first_seen_at == last_seen_at`.

**What to expect over the next day**, so a normal run is not mistaken for a fault:

- `coverage_checked` climbs towards `coverage_total` over ~24-30 hourly runs; on day one it
  is small and that is correct.
- `history_rows` per run drops once repos have origin rows — unchanged repos then only
  extend `last_seen_at` and show up in `unchanged` instead.
- `gone` stays 0 until a repo has 404'd twice at least 24h apart.
- A single failed run is not an incident: transient failures leave the row completely
  untouched, so staleness ordering retries it first next hour.

Check back the next day:

```bash
systemctl --user list-units --failed | grep -i refresh    # expect: no output
journalctl --user -u x-monitor-refresh.service --since '24 hours ago' | grep -c coverage_checked   # ~24
```

---

## 10. Re-enable the publish timer

Only if step 2 disabled it:

```bash
systemctl --user enable --now x-monitor-publish.timer
systemctl --user list-timers --all | grep -i publish      # must show a NEXT time again
```

**Green:** the publish timer has a NEXT time. The cutover is complete.

---

## Rollback

### The normal path: no data rollback exists, and none is needed

The schema change is **purely additive** — one new table, one new index, six columns that
were already reserved in v1 and are absent from the 13-column exported CSV. Nothing
rewrites or drops anything, so there is no state to unwind:

```bash
systemctl --user stop x-monitor-refresh.timer
systemctl --user disable x-monitor-refresh.timer
```

That alone stops all new behaviour. If the code must go too, revert **only**
`src/refresh-stats.ts` (and, if it is implicated, `src/stats-repo.ts` /
`src/stats-patch.ts` / `src/gh-stats.ts`) and **keep the migration and
`SCHEMA_VERSION = 2`**.

> **Setting `SCHEMA_VERSION` back to 1 is not a rollback.** The database on disk is at
> `user_version = 2`, and every opener asserts the version exactly — so lowering the
> constant makes `discover`, `export:csv` and the publish path all reject the live store,
> in the silent infinite-loop way described in step 1. The v2 database is perfectly usable
> by v1-era *behaviour*; it is only unusable by v1-era *code*.

Leave `repo_stats_history` in place. It costs a few MB and it is the record of what
happened.

### If a snapshot really must be restored

Only when the store itself is damaged. The reason this needs written steps: a
`VACUUM INTO` snapshot is **one** fully-checkpointed file, but the live store is **three**
(`repos.sqlite`, `repos.sqlite-wal`, `repos.sqlite-shm`). Copying the snapshot over a live
database leaves SQLite reconciling a WAL that belongs to a *different* database — which
can look fine for hours and then lose or resurrect rows.

1. Stop every writer:

   ```bash
   systemctl --user stop x-monitor-discover.service
   systemctl --user stop x-monitor-refresh.timer
   systemctl --user disable x-monitor-refresh.timer
   ```

2. Confirm nothing holds the store — a manual run in a terminal is invisible to systemd:

   ```bash
   pgrep -af "discover-repos|refresh-stats"      # expect: no output
   ```

3. **Move all three files aside — do not delete them.** They are the only copy of anything
   written since the snapshot:

   ```bash
   mkdir -p ~/x-monitor-broken-$(date +%Y%m%d-%H%M%S)
   mv data/repos.sqlite data/repos.sqlite-wal data/repos.sqlite-shm ~/x-monitor-broken-*/
   ```

   (`-wal` and `-shm` may legitimately not exist if the last writer closed cleanly; `mv`
   complaining about those two is fine, about the first is not.)

4. Copy the snapshot into place:

   ```bash
   cp data/backups/pre-history-<stamp>.sqlite data/repos.sqlite
   ```

5. Verify **before** re-arming anything:

   ```bash
   node -e '
   const { DatabaseSync } = require("node:sqlite")
   const db = new DatabaseSync("data/repos.sqlite")
   console.log(db.prepare("PRAGMA integrity_check").get())
   console.log(db.prepare("PRAGMA user_version").get())
   console.log(db.prepare("SELECT count(*) c FROM repos").get())
   db.close()'
   ```

   `integrity_check` must be `ok` and the row count must be the one you recorded. If the
   snapshot predates step 5, `user_version` is `1` — re-run `npm run migrate:history`
   before starting anything, or every opener will reject it.

6. Start discover, watch one full cycle insert rows, and only then re-enable the refresh
   and publish timers.

---

## Standing rules

- **Never file-copy the database.** `VACUUM INTO` only. See the same section in
  `SQLITE-CUTOVER.md`.
- **`data/github-repos.csv` has exactly one writer:** `npm run export:csv`. The refresh
  never touches it, and the exported header stays 13 columns — the new stats columns are
  deliberately not exported.
- **The refresh never writes LLM-owned columns** (`description`, `domain`, `subdomain`,
  `repo_type`, `platforms`, `targets`, `is_resource_list`). If a classification ever
  changes after a refresh run, that is a bug, not a race.
- **The write transaction contains no I/O.** Every fetch completes before the single
  `apply` call opens `BEGIN IMMEDIATE`. If that invariant is ever broken, the symptom is
  `discover` throwing `SQLITE_BUSY` after its 5s `busy_timeout` and discarding a whole
  scrape plus its LLM spend — every hour, with both units still green.
