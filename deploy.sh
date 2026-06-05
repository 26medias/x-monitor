#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

BUCKET="gs://gh-ai.leap-forward.ca"
AWESOME_DIR="$SCRIPT_DIR/../awesome-ai-repos"

# --- 1. Rebuild the GitHub catalog from the current CSV ---
echo "Rebuilding awesome-ai-repos markdown..."
npm run --silent build:awesome -- --out "$AWESOME_DIR"

# --- 2. Commit & push the catalog, but only if it actually changed ---
# (build:awesome is byte-stable, so an unchanged dataset produces no diff)
if [ ! -d "$AWESOME_DIR/.git" ]; then
    echo "WARNING: $AWESOME_DIR is not a git repo — skipping commit/push." >&2
elif [ -z "$(git -C "$AWESOME_DIR" status --porcelain)" ]; then
    echo "Catalog unchanged — nothing to commit."
else
    echo "Catalog changed — committing & pushing to GitHub..."
    git -C "$AWESOME_DIR" add -A
    git -C "$AWESOME_DIR" commit -m "Rebuild catalog ($(date -u +%Y-%m-%d))"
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
