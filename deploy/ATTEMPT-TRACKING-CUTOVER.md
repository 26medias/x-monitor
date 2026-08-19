# Cutover: schema v2 → v3 (`last_attempt_at`) + the rolling death budget

Appliance: LilBeast (`ssh julien@100.66.252.59`, LAN `192.168.2.27`). All commands run from
`~/x-monitor` on the box unless marked *(laptop)*. Budget ~30 min, plus a supervised
catch-up window that spans about 72h of ordinary hourly runs.

Design and the reasoning behind every threshold: `deploy/ATTEMPT-TRACKING-DESIGN.md`.

⚠ **One refresher at a time.** `refresh:stats` now takes `data/repos.sqlite.refresh.lock`.
A held lock exits **1** with `{"skipped":"lock-held"}`, which trips `OnFailure` and writes to
`~/x-monitor-alerts.log`. Never hand-run a refresh with the timer armed.

⚠ **`openDb` asserts `user_version` EXACTLY**, and `discover` re-opens the store every ~15
min. Migrating under running code used to be an infinite *silent* failure loop; `discover`
now exits non-zero on an unopenable store, and its unit has the start limit that makes that
exit reach `failed` — but stopping it first is still the procedure, not a fallback.

---

## 0. Preflight

```bash
node -v                                                  # >= 22.5
node -e 'const{DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(":memory:");
         console.log(d.prepare("select sqlite_version() v").get())'   # >= 3.35 for DROP COLUMN
df -h .                                                  # > 200 MB free
systemctl --user list-units --failed                     # expect none
```
*(laptop)* `git status --porcelain` must be empty — deployment is `scp` of the **working
tree**, so whatever is on disk is what runs the appliance.

## 1. Stop discover FIRST (the only silent consumer)

```bash
systemctl --user stop x-monitor-discover.service
systemctl --user is-active x-monitor-discover.service    # inactive
pgrep -af 'discover-repos'                               # no output
```

## 2. Stop the refresh timer AND any in-flight run

Stopping a timer does not kill a running `oneshot`.

```bash
systemctl --user stop x-monitor-refresh.timer
systemctl --user stop x-monitor-refresh.service
pgrep -af refresh-stats                                  # no output
ls data/*.refresh.lock 2>/dev/null                       # none; if present and no pid is
                                                         # alive, it is safe to delete
```
A SIGTERM'd slice is safe to discard: every fetch completes before the single `apply`
transaction, so there is no partial write.

## 3. Publish stand-down — only if the window can reach 10:00 America/Toronto

```bash
systemctl --user stop x-monitor-publish.timer
systemctl --user disable x-monitor-publish.timer         # stop+disable, NOT mask
```

## 4. Snapshot, non-rotating, and get it off the box

```bash
node -e '
const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync("data/repos.sqlite")
const out = "data/backups/pre-attempts-" + new Date().toISOString().replace(/[:.]/g,"-") + ".sqlite"
db.prepare("VACUUM INTO ?").run(out)
console.log(out, db.prepare("SELECT count(*) c FROM repos").get(),
  db.prepare("PRAGMA user_version").get()); db.close()'
```
`VACUUM INTO` only — never `cp`/`rsync`/`tar` a WAL store. The `pre-` prefix exempts it from
`dailyBackup`'s rotation. **Write down the row count.**

*(laptop)* `scp julien@100.66.252.59:'~/x-monitor/data/backups/pre-attempts-*.sqlite' ~/x-monitor-backups/`

## 5. Ship the code (one deployment unit: new code + migration together)

```bash
tar czf ~/x-monitor/src-bak-$(date +%Y%m%d-%H%M%S).tar.gz -C ~/x-monitor src package.json
```
*(laptop)* `scp -r src package.json deploy julien@100.66.252.59:~/x-monitor/`
Then on the box: `npm run` lists `migrate:attempts`.

## 6. Migrate

```bash
npm run migrate:attempts ; echo "exit: $?"
```

| field | must be | else |
|---|---|---|
| `result` | `migrated` (`already-current`/`repaired` on a re-run are fine) | stop |
| `userVersion` | `3` | stop |
| `hasColumn` | `true` | **stop** — this is the check that a version stamp cannot fake |
| `repos` | exactly the step-4 count | stop |

`database is locked` means a writer is still running → back to steps 1–2. The store is
untouched.

## 7. Verify the post-condition, not the version

```bash
node -e '
const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync("data/repos.sqlite")
console.log(db.prepare("PRAGMA table_info(repos)").all().map(c=>c.name).includes("last_attempt_at"))
console.log(db.prepare("SELECT count(*) rows, count(*) FILTER (WHERE last_attempt_at IS NULL) nulls FROM repos").get())
console.log(db.prepare("PRAGMA user_version").get(), db.prepare("PRAGMA integrity_check").get()); db.close()'
```
Green: column present, `nulls === rows === step 4 count`, `user_version 3`, `integrity ok`.

## 8. Restart discover, watch one full cycle

```bash
systemctl --user start x-monitor-discover.service
journalctl --user -u x-monitor-discover.service -f
```
Green: `── run started at …`, **no** `user_version` line, and an `inserted N of M` line
(`0 of 0` is legitimate and still proves the read path).

## 9. Hand-run the refresh, dry then real (timer still down — one refresher at a time)

```bash
npm run refresh:stats -- --dry-run --limit 20 ; echo "exit: $?"
npm run refresh:stats -- --limit 20           ; echo "exit: $?"
```
Green: both exit 0, `stopped_reason: null`, `guards: []`, and `thresholds` echoing the
defaults (`maxLethalRate 0.1`, `refuseRate 0.03`).

## 10. Supervised backlog catch-up

The 15-day outage left ~110 repos mid-confirmation. They land in id-order clumps, so a
single slice can exceed the per-run 10% guard even though the global density is ~1.5%.

**Snapshot first — this is the step most likely to write something wrong:**
```bash
node -e '
const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync("data/repos.sqlite")
db.prepare("VACUUM INTO ?").run("data/backups/pre-catchup-" + new Date().toISOString().replace(/[:.]/g,"-") + ".sqlite")
db.close()'
date -Is    # ← WRITE THIS DOWN. It is the cutoff for the un-death statement in R0.
```

Then re-arm the timer with the guards loosened **for this window only**, via env override —
never by editing constants, or the running tree diverges from the committed revision and no
journal line records that a run used a loosened guard:

First check whether the cumulative tiers need loosening at all — usually they do not, and
leaving them armed is the difference between a supervised catch-up and an unguarded one:

```bash
node --experimental-sqlite -e '
const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync("data/repos.sqlite", { readOnly: true })
const r = db.prepare("SELECT count(*) t, sum(missing_since IS NOT NULL) pending FROM repos").get()
console.log({ pending: r.pending, warnAt: Math.max(150, Math.round(0.02*r.t)), refuseAt: Math.max(200, Math.round(0.03*r.t)) })
db.close()'
```
If `pending` is below `warnAt`, the whole backlog fits inside the ordinary budget and only
the per-run guard needs relaxing. (Measured at the real cutover: 112 pending against a warn
line of 190 and a refuse budget of 284 — so only `STATS_MAX_LETHAL_RATE` was set.)

```bash
systemctl --user set-environment STATS_MAX_LETHAL_RATE=0.35
# ONLY if pending exceeds warnAt / refuseAt respectively:
# systemctl --user set-environment STATS_CUMULATIVE_WARN_FLOOR=<above pending>
# systemctl --user set-environment STATS_CUMULATIVE_REFUSE_FLOOR=<3x pending>
systemctl --user start x-monitor-refresh.timer
```
Confirm the next summary's `thresholds` echoes exactly what you set, and nothing else.

**Watch for 72h / 3 sweeps.** Each hour:
```bash
journalctl --user -u x-monitor-refresh.service -o cat | grep '^{' | tail -1 | \
  jq -c '{checked,ok,errors,gone,deaths_written,deaths_capped,deaths_7d,death_budget,guards,thresholds}'
```

**The acceptance test — the one query that tells "working" from "quietly erasing".** Real
death skews hard to low-star, old repos; a middlebox or token fault kills uniformly:
```sql
SELECT CASE WHEN stars>=1000 THEN 'a_1000+' WHEN stars>=100 THEN 'b_100+'
            WHEN stars>=10 THEN 'c_10+' ELSE 'd_lt10' END AS bucket,
       count(*) FILTER (WHERE gone_at IS NOT NULL) AS dead, count(*) AS total,
       round(100.0*count(*) FILTER (WHERE gone_at IS NOT NULL)/count(*),2) AS pct
FROM repos GROUP BY 1 ORDER BY 1;
```
⚠ **The ratio is meaningless below ~30 deaths.** With six deaths the `a_1000+` bucket holds
three, and Poisson noise on three is larger than the effect being measured — the first real
run of this produced `a_1000+ 0.084%` vs `d_lt10 0.093%`, which "fails" a one-third rule
while every single death was independently verified as genuine. Under ~30 deaths, ignore the
ratio and hand-verify instead. Over it, accept only if `a_1000+` is under a third of
`d_lt10`.

**Hand-verification is the check that actually settles it**, and at small N it is the only
one. For each high-star death:
```bash
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $TOKEN" \
  https://api.github.com/repos/<owner>/<name>
```
- `404` → genuinely deleted. Legitimate.
- `403`/`451` → a block, which should have been classified `blocked`, not `not-found`. Investigate.
- `200` → **the repo is alive. Stop and run R0.**
- `301` → renamed. Follow it with `-L`: our own fetch follows redirects too, so a 301 whose
  target 200s can never produce a death, and one whose target 404s is a legitimate death
  (renamed, then the target deleted). Seen in practice on the first run.

The confirmation curve must flatten inside 48h rather than keep climbing:
```sql
SELECT substr(gone_at,1,13) hour, count(*) FROM repos WHERE gone_at IS NOT NULL GROUP BY 1 ORDER BY 1;
```

## 11. Disarm the overrides and re-arm everything

```bash
systemctl --user unset-environment STATS_MAX_LETHAL_RATE STATS_CUMULATIVE_WARN_FLOOR STATS_CUMULATIVE_REFUSE_FLOOR
systemctl --user restart x-monitor-refresh.timer
systemctl --user enable --now x-monitor-publish.timer      # only if step 3 disabled it
systemctl --user list-timers --all | grep -E 'refresh|publish'
```
Confirm the next summary line shows `thresholds` back at the defaults. **Publish last**, and
only after a human has read the death list — it can mass-remove rows from the public catalog.

---

## Rollback

### R0 — wrongly written deaths (the likeliest failure, and `--down` does NOT cover it)

Deaths are self-healing by design: `patchFor`'s `ok` branch already clears both fields on
resurrection, so this is a state the code produces routinely.

```sql
UPDATE repos SET gone_at = NULL, missing_since = NULL, stats_checked_at = NULL
WHERE gone_at >= '<the timestamp written down in step 10>';
```
Nulling `stats_checked_at` re-queues them at the head of the staleness order. Anything
genuinely dead simply re-dies on the next confirmation cycle, so the cost is delay, not loss.
**RPO 0**, conditional on having written the timestamp down.

### R1 — new code is bad, store is fine

```bash
systemctl --user stop x-monitor-discover.service x-monitor-refresh.timer x-monitor-refresh.service
pgrep -af 'discover-repos|refresh-stats'      # no output
npm run migrate:attempts -- --down            # BEFORE restoring src — see below
tar xzf src-bak-<stamp>.tar.gz
systemctl --user start x-monitor-discover.service
```
Measured on a real copy of the production store: **DOWN in 10ms, 9,471 rows preserved,
`integrity_check ok`, `user_version` back to 2.** RPO 0.

⚠ **Order matters.** `tar` restores the old `package.json`, which has no `migrate:attempts`
script, and `tar` does not delete `src/migrate-attempts.ts`. Run `--down` first, or use
`npx tsx src/migrate-attempts.ts --down`.

⚠ R1 also reverts `discover`'s non-zero exit on an unopenable store. Know that you are
restoring the silent-failure loop along with the old code.

### R2 — the store itself is damaged (lossy, last resort)

1. Stop every writer; `pgrep -af 'discover-repos|refresh-stats'` empty.
2. **`mv`** all three files (`repos.sqlite`, `-wal`, `-shm`) aside — never delete; they are
   the only copy of everything written since the snapshot.
3. `cp data/backups/pre-attempts-<stamp>.sqlite data/repos.sqlite`
4. Verify `integrity_check ok`, `user_version`, row count against step 4.
5. Migrate forward with the migration matching the version you actually see, then re-run
   step 7's post-condition check. Never assume the version implies the shape.

**Never:** lower `SCHEMA_VERSION` (every opener then rejects the live store, and under the
`--timer` loop that used to be silent); file-copy a WAL store; run a migration on a snapshot
without checking `hasColumn`/`hasTable` afterwards.
