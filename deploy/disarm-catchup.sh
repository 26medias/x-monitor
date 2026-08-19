#!/usr/bin/env bash
#
# Removes the supervised-catch-up threshold override once the backlog it exists for has
# drained, then takes itself out of the picture.
#
# The override (STATS_MAX_LETHAL_RATE) loosens the per-run death guard so the outage
# backlog's id-clumped confirmations are not refused and re-refused every sweep cycle. It
# is meant to last about 72h. Leaving it armed indefinitely would quietly weaken the guard
# on every future run, and "someone remembers to unset it" is precisely the dependency that
# produced this appliance's two multi-day silent outages.
#
# Exits 0 on "not yet" — a non-zero exit here would trip OnFailure and write a false alarm.
set -euo pipefail

cd "$(dirname "$0")/.."

VAR=STATS_MAX_LETHAL_RATE
LOG="$HOME/x-monitor-alerts.log"

note() { printf '%s %s\n' "$(date -Is)" "$1" >>"$LOG"; }

if ! systemctl --user show-environment | grep -q "^${VAR}="; then
    # Already gone — by a reboot, by hand, or by an earlier run of this script.
    systemctl --user disable --now x-monitor-disarm.timer >/dev/null 2>&1 || true
    exit 0
fi

# Two independent ways to be done, because the first one alone can never fire.
#
# (1) Drained: nothing has sat in the confirmation window longer than it takes to get an
#     answer. A death needs a second sighting >=24h after the first and a full sweep takes
#     ~24h, so 72h is three chances. But a single repo stuck mid-confirmation — one that
#     answers `transient` on every recheck, say — would hold this above zero forever, and
#     the override would never come off. A condition that can be blocked by one row is not
#     a condition, it is a wish.
#
# (2) Deadline: the override is meant to last ~72h. Past a week it is doing harm rather
#     than good whatever the backlog looks like, so it comes off regardless. The arming
#     timestamp is the same one the R0 un-death statement uses.
#
# strftime, never datetime(): datetime() renders "2026-08-17 12:00:00", and because 'T'
# sorts after ' ' every ISO timestamp on that date compares greater — the check would read
# as drained a day early. This trap is documented in src/db.ts and has bitten twice.
STALE=$(node --experimental-sqlite -e '
const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync("data/repos.sqlite", { readOnly: true })
const r = db.prepare(`
    SELECT count(*) c FROM repos
    WHERE missing_since IS NOT NULL
      AND gone_at IS NULL
      AND missing_since < strftime(:fmt, :now, :off)
`).get({ fmt: "%Y-%m-%dT%H:%M:%fZ", now: "now", off: "-72 hours" })
process.stdout.write(String(r.c))
db.close()' 2>/dev/null)

CUTOFF_FILE="$HOME/x-monitor-catchup-cutoff.txt"
EXPIRED=0
if [ -r "$CUTOFF_FILE" ]; then
    armed=$(date -d "$(cat "$CUTOFF_FILE")" +%s 2>/dev/null || echo 0)
    if [ "$armed" -gt 0 ] && [ $(( $(date +%s) - armed )) -gt 604800 ]; then EXPIRED=1; fi
else
    # No arming record at all: we cannot tell how long this has been on, and an override of
    # unknown age is exactly what should not be left running.
    EXPIRED=1
fi

if [ "${STALE:-1}" != "0" ] && [ "$EXPIRED" = "0" ]; then
    exit 0
fi
REASON=$([ "${STALE:-1}" = "0" ] && echo "backlog drained" || echo "7-day deadline reached with ${STALE} still pending")

systemctl --user unset-environment "$VAR"
systemctl --user restart x-monitor-refresh.timer
note "x-monitor: ${REASON} — ${VAR} unset, refresh timer restarted at default thresholds"
systemctl --user disable --now x-monitor-disarm.timer >/dev/null 2>&1 || true
