# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# One-time setup
npm install
cp .env.example .env   # fill in GEMINI_API_KEY (required), GITHUB_TOKEN (optional)

# Start Chrome with remote debugging (must be running before any script)
./start-chrome.sh

# Save X session (run once after logging in manually in the Chrome window)
npm run login

# Scrape X feed and save posts as JSON
npm run scrape -- --subject AI --max-posts 10 --top-comments 20

# Discover GitHub repos from X posts and append to CSV
npm run discover -- --max-posts 20 --top-comments 5 --like --timer 60 --timer-variation 15

# Reclassify existing repos in the CSV with updated Gemini prompts
npm run reclassify

# Tests, type-check, watch mode
npm test
npm run typecheck
npm run test:watch
```

Tests live in `src/tests/**/*.test.ts`.

## Architecture

The project scrapes X (Twitter) via Playwright connected to a Chrome DevTools Protocol (CDP) endpoint, classifies posts with Gemini 2.5 Flash, and optionally resolves linked URLs to GitHub repos via the GitHub API.

**Two entry points:**
- `src/main.ts` (`npm run scrape`) — scrape feed → classify → scrape full post pages → download media → write `data/YYYY-MM-DD/{postId}.json`
- `src/discover-repos.ts` (`npm run discover`) — same pipeline, but follow links → resolve redirects → call GitHub API → classify repos → append to `data/github-repos.csv`

**Key modules:**
- `browser.ts` — Playwright CDP connection; human-like helpers (`humanType`, `humanScroll`, `mouseJitter`, `delay`)
- `scrape-feed.ts` / `scrape-post.ts` — DOM scraping; `dom-extract.ts` runs inside the browser context (injected via Playwright `evaluate`)
- `classify.ts` — Gemini client wrapper; batches posts into a single prompt and parses the JSON array response
- `classify-repo.ts` — Separate Gemini prompt for repo classification using the taxonomy in `schema.ts`
- `resolve-links.ts` — Follows short-link redirects and calls `api.github.com/repos/:owner/:repo`
- `storage.ts` — JSON file I/O and date helpers; `csv.ts` — CSV read/write for `data/github-repos.csv`
- `schema.ts` — Single source of truth for `Domain`, `RepoType`, `Platform`, `Target` enums used in Gemini prompts and TypeScript types
- `auth.ts` — Validates that the current browser page is a logged-in X session; `login.ts` — interactive login flow that saves cookies

**Data flow note:** `dom-extract.ts` is serialised and injected into the browser page via `page.evaluate()`; it must not import any Node.js modules.

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `GEMINI_API_KEY` | yes | Google Gemini API key |
| `CDP_URL` | no | Chrome DevTools Protocol URL (default `http://localhost:9222`) |
| `GITHUB_TOKEN` | no | GitHub PAT — raises rate limit from 60 to 5000 req/hr |
| `X_USERNAME` / `X_PASSWORD` | no | Used only by `npm run login` |
