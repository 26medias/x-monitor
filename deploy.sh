#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

BUCKET="gs://gh-ai.leap-forward.ca"
AWESOME_DIR="$SCRIPT_DIR/../awesome-ai-repos"

# --- 0. Export the CSV from SQLite (the source of truth) ---
# The markdown catalog and the uploaded CSV must come from identical bytes, so the export
# runs before the build, not alongside it. The SQLite snapshot in step 1b is a SEPARATE
# read of the store taken seconds later, and `discover` writes every ~15 min, so it may
# legitimately carry one batch more than the CSV and markdown do.
echo "Exporting CSV from SQLite..."
npm run export:csv -- --out data/github-repos.csv

lines=$(wc -l < data/github-repos.csv)
if [ "$lines" -lt 7000 ]; then
    echo "ERROR: exported CSV has only $lines lines — refusing to publish." >&2
    exit 1
fi

# --- 1. Rebuild the GitHub catalog from the current CSV ---
echo "Rebuilding awesome-ai-repos markdown..."
npm run --silent build:awesome -- --out "$AWESOME_DIR"

# --- 1b. Snapshot the SQLite store into the catalog repo ---
# Published alongside the markdown so the catalog carries the queryable database too.
# VACUUM INTO, never a file copy: the store is a WAL database and copying repos.sqlite
# alone would publish a stale or torn snapshot that still opens cleanly. This must run
# before the commit below, or the snapshot misses this run's push by a day.
echo "Exporting SQLite snapshot into the catalog..."
npm run --silent export:sqlite -- --out "$AWESOME_DIR/data/repos.sqlite"

# --- 2. Commit the catalog if it changed, then push ---
# build:awesome is byte-stable, so an unchanged dataset produces no diff/commit.
# The push is unconditional (and idempotent: "Everything up-to-date" when nothing
# is pending) so a commit left unpushed by an earlier failed run still gets synced.
if [ ! -d "$AWESOME_DIR/.git" ]; then
    echo "WARNING: $AWESOME_DIR is not a git repo — skipping commit/push." >&2
else
    if [ -n "$(git -C "$AWESOME_DIR" status --porcelain)" ]; then
        echo "Catalog changed — committing..."
        git -C "$AWESOME_DIR" add -A
        git -C "$AWESOME_DIR" commit -m "Rebuild catalog ($(date -u +%Y-%m-%d))"
    else
        echo "Catalog unchanged — nothing to commit."
    fi
    echo "Pushing catalog to GitHub..."
    git -C "$AWESOME_DIR" push origin HEAD
fi

# --- 3. Deploy the static site to GCS ---
echo "Uploading index.html..."
gcloud storage cp index.html "$BUCKET/index.html" \
    --cache-control="public, max-age=1800" \
    --content-type="text/html"

echo "Uploading data/github-repos.csv..."
gcloud storage cp data/github-repos.csv "$BUCKET/data/github-repos.csv" \
    --cache-control="public, max-age=1800" \
    --content-type="text/csv"

echo "Uploading og-image.png..."
gcloud storage cp og-image.png "$BUCKET/og-image.png" \
    --cache-control="public, max-age=86400" \
    --content-type="image/png"

echo "Done."
echo "  Site:    https://gh-ai.leap-forward.ca"
echo "  Catalog: https://github.com/26medias/awesome-ai-repos"
