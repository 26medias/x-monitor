#!/usr/bin/env bash
set -euo pipefail

BUCKET="gs://gh-ai.leap-forward.ca"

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

echo "Done. https://gh-ai.leap-forward.ca"
