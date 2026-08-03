# SQLite cutover runbook (LilBeast)

One-time migration of the repo store from `data/github-repos.csv` to `data/repos.sqlite`.
After the cutover the CSV is a **derived artifact**, written only by `npm run export:csv`
and re-exported by `deploy.sh` before every publish.

> **Ship the branch whole.** The migration, the publish guards and the discover switch are
> one deployment unit. Deploying a prefix — in particular discover writing to SQLite while
> the publish still uploads a frozen CSV — fails *quietly*: no diff, no error, no signal,
> just a site that stops growing.

**Box:** `julien@192.168.2.27` (off-LAN: `ssh 100.66.252.59`). Project at
`/home/julien/x-monitor`, a **plain directory, not a git checkout** — ship with `scp`, there
is no `git pull` to run there.

Run every command below **from `/home/julien/x-monitor` on the box** unless it says
"on the laptop". `dotenv` resolves `.env` relative to the working directory, and both CLIs
resolve their paths relative to the repo root.

Budget ~20 minutes of attention plus one discover cycle (~15 min) to watch.

---

## 0. Preflight

Two variables, filled in from what steps 1 and 2 actually print. **Do not pre-fill them from
this document** — that is the whole point of steps 1 and 2.

```bash
DISCOVER_UNIT=   # e.g. x-monitor-discover.service — set in step 1
PUBLISH_TIMER=   # e.g. x-monitor-publish.timer   — set in step 2
```

`node:sqlite` needs Node ≥ 22.5. The box was verified at 22.22.1; re-check, because a Node
change is the one thing that turns every command below into `Cannot find module`:

```bash
node -v
node -e 'require("node:sqlite"); console.log("node:sqlite ok")'
```

If either line fails, **stop**. Nothing further in this runbook can work, and the fix is on
the box, not in the code. (`openDb` asserts the version too, so a wrong Node fails with a
clear message rather than a module-resolution error — but find that out now, not at step 6.)

---

## 1. Stop discover

`discover` is a **long-lived process**: `--timer 15` loops in-process, so `scp`-ing new code
changes nothing about what is currently running, and the running code is the CSV writer.
It is also the only other thing that touches the data directory.

```bash
systemctl --user list-units --type=service | grep x-monitor
DISCOVER_UNIT=x-monitor-discover.service      # ← use the name you just saw

systemctl --user stop "$DISCOVER_UNIT"
systemctl --user is-active "$DISCOVER_UNIT"   # must print: inactive
```

A run can be mid-scrape when you stop it; that is fine, it writes nothing until the end.
Re-check `is-active` a second time before moving on — a unit with `Restart=` set can come
back.

**Green:** `is-active` prints `inactive`, twice.

---

## 2. Mask the publish timer — by its real name

`deploy.sh` `git push`es the generated catalog to a **public** GitHub repo and overwrites the
only off-box copy of the CSV in GCS, and `cleanGeneratedDir` deletes the markdown before
rewriting it. A publish fired against a half-migrated box would therefore delete the public
catalog, commit that deletion and push it.

```bash
systemctl --user list-timers --all
PUBLISH_TIMER=x-monitor-publish.timer         # ← use the name you just saw

systemctl --user cat "$PUBLISH_TIMER" > /dev/null && echo "unit exists"
systemctl --user mask "$PUBLISH_TIMER"
systemctl --user is-enabled "$PUBLISH_TIMER"  # must print: masked
systemctl --user list-timers --all | grep -i publish
```

> **The trap this guards:** `systemctl --user mask` on a unit that does not exist **succeeds
> silently** (exit 0). A hardcoded or mistyped name gives you a green check while the 10:00
> job still fires. `systemctl --user cat` exits 1 on a nonexistent unit and `is-enabled`
> prints `not-found` (exit 4) — that is why both bracket the `mask`.

Masking, not `stop`/`disable`: a masked unit cannot be started by the timer, by
`Persistent=true` catch-up, or by hand.

**Green:** `is-enabled` prints `masked`, and the timer no longer shows a NEXT time.

---

## 3. Confirm nothing holds `data/`

```bash
pgrep -af 'tsx src/|npm run discover|deploy.sh'    # expect: no output
ls -la data/*.sqlite* 2>/dev/null                  # expect: no such file (pre-migration)
lsof +D /home/julien/x-monitor/data 2>/dev/null    # expect: no output (lsof may be absent)
```

A leftover manual `npm run discover` in a terminal or a `tmux` session is the realistic
failure here, and it is invisible to `systemctl`.

**Green:** no process output, and no `data/repos.sqlite*` yet.

---

## 4. Freeze the pre-migration CSV, off-box

```bash
cp data/github-repos.csv data/github-repos.pre-sqlite.csv
wc -l data/github-repos.csv data/github-repos.pre-sqlite.csv   # record both numbers
md5sum data/github-repos.pre-sqlite.csv
```

Then, **on the laptop**:

```bash
scp julien@192.168.2.27:/home/julien/x-monitor/data/github-repos.pre-sqlite.csv ~/
```

The frozen copy deliberately does **not** use the export path. If it kept the name
`data/github-repos.csv`, the first post-cutover export would overwrite the rollback artifact
— the file you would need precisely when the export is the thing that went wrong.

**Green:** the frozen file exists on the box *and* on the laptop, with the same line count as
the live CSV (7,455 data rows + 1 header ≈ 7,456 lines as of 2026-08-02).

---

## 5. Ship the code

From the laptop. Keep the box's rollback-tarball convention:

```bash
# on the box, first:
tar czf ~/x-monitor/src-bak-$(date +%Y%m%d-%H%M%S).tar.gz -C ~/x-monitor src package.json deploy.sh

# from the laptop:
scp -r src package.json deploy.sh julien@192.168.2.27:/home/julien/x-monitor/
```

> **`scp` overwrites, it never deletes.** This branch removes `src/reclassify.ts`,
> `src/recheck-stars.ts` and `src/tests/recheck-stars.test.ts`; their `package.json` scripts
> are gone, but the files would linger on the box and both of them write
> `data/github-repos.csv` directly — a write that now looks successful and is silently
> discarded by the next export. Delete them explicitly:

```bash
rm -f src/reclassify.ts src/recheck-stars.ts src/tests/recheck-stars.test.ts
```

No `npm install` is needed: `node:sqlite` is a builtin and no dependency changed. Only
`engines` (now `>=22.5`) and the `scripts` block did.

**Green:** `npm run` lists `migrate:sqlite` and `export:csv`, and no longer lists
`reclassify` or `recheck`; the three deleted files are gone from `src/`.

---

## 6. Migrate: dry run, inspect, then apply

The dry run does the **entire** import and verification into an in-memory database and
throws it away. It writes nothing, so run it as many times as you like.

```bash
npm run migrate:sqlite
```

It prints one JSON line (the `ExperimentalWarning` on stderr is expected and harmless):

```json
{"rows":7455,"verified":true,"mismatches":[],"integrity":"ok","dryRun":true,
 "csv":"/home/julien/x-monitor/data/github-repos.csv","db":":memory:","targetExists":false}
```

Read every field before continuing:

| Field | Must be | If it is not |
|---|---|---|
| `rows` | the count from step 4 | the CSV changed under you — go back to step 3 |
| `verified` | `true` | **stop.** `mismatches` names the row and column |
| `mismatches` | `[]` (first 20 shown) | **stop** |
| `integrity` | `"ok"` | **stop** |
| `targetExists` | `false` | a `data/repos.sqlite` already exists — see below |

Then, only if all of the above is green:

```bash
npm run migrate:sqlite -- --apply
echo "exit: $?"      # must be 0
ls -la data/repos.sqlite*
```

`importCsv` refuses a table that already holds rows, so a second `--apply`, or a database
that a stray `discover` created first, fails loudly instead of duplicating 7,455 rows. If
that happens, do **not** improvise: delete `data/repos.sqlite`, `data/repos.sqlite-wal` and
`data/repos.sqlite-shm` together (all three, never just the first) and re-run.

**Green:** exit 0, `verified: true`, `integrity: "ok"`, `dryRun: false`, and
`data/repos.sqlite` on disk.

---

## 7. Export and diff against the frozen CSV

```bash
npm run export:csv -- --out /tmp/check.csv
echo "exit: $?"                                        # must be 0

diff /tmp/check.csv data/github-repos.pre-sqlite.csv
diff /tmp/check.csv data/github-repos.pre-sqlite.csv | grep -c '^[<>]'   # expect: 0
wc -l /tmp/check.csv                                   # must stay above deploy.sh's 7000 floor
```

**Expected green is both of these at once:**

1. `verifyImport` reported **0 mismatches** in step 6 — it compares field *values* across all
   13 exported columns of every row; and
2. `diff` reports the files are **identical — 0 changed lines**.

Measured against the real corpus on 2026-08-03: all 7,455 rows carry the full 13 fields, so
the round-trip is byte-for-byte identical. An earlier draft of this runbook predicted "8
changed lines" from the 8 rows with an **empty `stars` value** — those rows are *not* short,
and that expectation was wrong. Verified end-to-end on a copy of the live CSV before cutover:
migrate → export → `diff` → `Files are identical`.

Both checks are still needed and neither substitutes for the other. A byte comparison alone
can go red for benign reasons (`csvEscape` quotes only when required, so an unnecessarily
quoted source field round-trips to different bytes with the same value) — and an operator who
learns to wave a red check through is the actual risk here. If a future corpus does acquire
short rows, expect one changed line per short row and confirm each against `verifyImport`
reporting 0 mismatches.

**Anything else — a different count, a diff that touches a full-length row, a nonzero exit —
stop and roll back (case A below).** Nothing has been lost at this point:
`data/github-repos.csv` has not been touched, only `/tmp/check.csv` was written.

---

## 8. Start discover and watch one full run

```bash
systemctl --user start "$DISCOVER_UNIT"
journalctl --user -u "$DISCOVER_UNIT" -f
```

Watch for, in order:

- `classifier: <provider> (<model>)` and `── run started at …`
- **no** `db  database not found at … — run npm run migrate:sqlite` (that means step 6 wrote
  the database somewhere else, or discover is running with a different working directory)
- `inserted N of M new repos into /home/julien/x-monitor/data/repos.sqlite`

`inserted 0 of 0` is a legitimate result — the feed simply had nothing new — so it proves the
read path but not the write path. Confirm the store directly:

```bash
node -e '
const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync("data/repos.sqlite")
console.log(db.prepare("SELECT count(*) rows, max(created_at) newest FROM repos").get())
db.close()'
```

Let it run until you see one `inserted N of M` with `N > 0`, or until the row count moves.
Under WAL a reader never blocks the writer, so this is safe to run mid-cycle.

**Green:** at least one completed run with no `fatal`/`db` error, and a row count ≥ the
migrated 7,455.

---

## 9. Unmask the publish timer and watch one publish

```bash
systemctl --user unmask "$PUBLISH_TIMER"
systemctl --user daemon-reload
systemctl --user is-enabled "$PUBLISH_TIMER"           # must NOT print masked
systemctl --user list-timers --all | grep -i publish   # must show a NEXT time again
```

To watch one publish now rather than waiting for 10:00 America/Toronto — **only after step 7
was green**, because this pushes to the public catalog repo and overwrites the only off-box
CSV:

```bash
systemctl --user start x-monitor-publish.service       # the .service, not the .timer
journalctl --user -u x-monitor-publish.service -f
```

Expect, in order: `Exporting CSV from SQLite...`, no `refusing to publish` line (the guard
trips below 7000 lines), the catalog rebuild, `Pushing catalog to GitHub...`, three
`gcloud storage cp` uploads, `Done.`

**Green:** exit 0, `https://gh-ai.leap-forward.ca/` serves a CSV whose row count matches the
store, and the catalog repo shows the new commit.

The cutover is complete. `data/github-repos.csv` on the box is now regenerated on every
publish; treat it as output.

---

## Standing rules

### Never file-copy the database

A WAL database is **three** files — `repos.sqlite`, `repos.sqlite-wal`, `repos.sqlite-shm`.
Copying the main file alone yields a stale or outright corrupt database; copying all three
under a live writer yields a torn set. `cp`, `scp`, `rsync` and `tar` are all wrong here.

`VACUUM INTO` is the only safe snapshot — SQLite writes a fresh, fully checkpointed database
from a consistent read, with a live writer running:

```bash
node -e '
const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync("data/repos.sqlite")
db.prepare("VACUUM INTO ?").run("data/backups/repos-" + new Date().toISOString().slice(0,10) + ".sqlite")
db.close()'
```

(`mkdir -p data/backups` first; `VACUUM INTO` refuses to overwrite an existing file, which is
deliberate — see below.)

`src/backup-db.ts` implements exactly this as `backupDb(db, dir, todayIso, keep)`: one
snapshot per day, **skipped when today's file already exists**, keeping the newest 14. The
skip is the policy that matters — a backup taken unconditionally before every write run
overwrites a known-good snapshot with a corrupted one within minutes of the corruption
appearing. **No scheduled caller is wired up yet**, so until one is, take the snapshot by
hand with the one-liner above before anything risky.

The daily plain-text CSV in GCS remains the other half of the backup story: it is the copy
that survives the box, and it is readable without SQLite.

### `data/github-repos.csv` has exactly one writer

`npm run export:csv`. Never edit it by hand, never let a script append to it — the next
publish regenerates it from the store and silently discards anything else.

### Rollback

**Case A — before discover has restarted (steps 1-7).** The CSV is still the source of truth
and nothing has written to it. Delete the store and unwind:

```bash
rm -f data/repos.sqlite data/repos.sqlite-wal data/repos.sqlite-shm
tar xzf src-bak-<stamp>.tar.gz                 # restores src/, package.json, deploy.sh
systemctl --user unmask "$PUBLISH_TIMER"
systemctl --user start "$DISCOVER_UNIT"
```

**Case B — after discover has been writing to SQLite.** The store now holds rows the frozen
CSV does not, so do not restore the frozen file — **export**, which is one command precisely
so this is not an improvisation at 2am:

```bash
systemctl --user stop "$DISCOVER_UNIT"
systemctl --user mask "$PUBLISH_TIMER"

npm run export:csv -- --out data/github-repos.csv    # includes everything discover added

tar xzf src-bak-<stamp>.tar.gz
systemctl --user unmask "$PUBLISH_TIMER"
systemctl --user start "$DISCOVER_UNIT"
```

The export's shrink guard passes at a ratio of ≈ 1.0 (the store is a superset of the file it
replaces), and the reverted CSV-era code picks that file up unchanged. Keep
`data/repos.sqlite` on disk afterwards — it costs nothing and it is the record of what
happened.
