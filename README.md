# X Scraper

Scrapes posts from X (Twitter), classifies them by subject using Gemini, and saves structured data locally. A companion script discovers GitHub repositories linked in posts and tracks them in a CSV.

## Prerequisites

- Node.js 20+
- Google Chrome
- A Gemini API key

## Setup

```bash
npm install
cp .env.example .env
# Fill in GEMINI_API_KEY (required)
# GITHUB_TOKEN is optional — raises the GitHub API rate limit from 60 to 5000 req/hr
```

Start Chrome with remote debugging enabled (leave this window open):

```bash
./start-chrome.sh
```

Log into X manually in that Chrome window, then run:

```bash
npm run login
```

This saves the session so subsequent runs don't need to re-authenticate.

## Scripts

### `npm run scrape` — Post scraper

Scrolls your X feed, classifies posts by subject via Gemini, then scrapes matched posts with their comments. Downloads media and saves each post as a JSON file.

```bash
npm run scrape -- [options]
```

| Flag | Default | Description |
|------|---------|-------------|
| `--subject` | `AI` | Topic to filter posts by |
| `--max-posts` | `10` | Number of posts to scan from the feed |
| `--top-comments` | `20` | Max comments to collect per post |
| `--threshold` | `0.7` | Classification threshold (unused currently) |

**Output:** `data/YYYY-MM-DD/{postId}.json` with media in `data/YYYY-MM-DD/media/`.

### `npm run discover` — GitHub repo discovery

Same scrape-and-classify pipeline, but instead of saving posts it follows every link found in matched posts and their comments. Links that redirect to GitHub repositories are resolved via the GitHub API, categorized by Gemini, and appended to a CSV.

```bash
npm run discover -- [options]
```

All flags from `npm run scrape` apply, plus:

| Flag | Default | Description |
|------|---------|-------------|
| `--like` | off | Like posts that contain a GitHub link (from the post itself or from a comment by the same author) |
| `--timer` | `0` | Re-run interval in minutes. `0` = run once and exit |
| `--timer-variation` | `0` | Randomize the interval by +/- this many minutes |

**Output:** `data/github-repos.csv` with columns:

| Column | Description |
|--------|-------------|
| `repo_author` | GitHub username / org |
| `repo_name` | Repository name |
| `repo_url` | Full GitHub URL |
| `stars` | Star count at time of discovery |
| `postid` | ID of the X post where the link was found |
| `description` | Gemini-generated summary of what the repo does |
| `category` | One of: Video, Image, Audio, Text, Code, Browser, Agent, Data, Training, Model, Infrastructure, Multimodal, Other |

Repos are deduplicated — running the script again won't add duplicates.

**Examples:**

```bash
# First-time setup (required before any npm run command)
npm install

# One-off discovery
npm run discover -- --max-posts 20 --top-comments 5 --like

# Continuous monitoring: check every ~10min (5-15min randomized)
npm run discover -- --max-posts 20 --top-comments 5 --like --timer 10 --timer-variation 5
```

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `GEMINI_API_KEY` | yes | Google Gemini API key |
| `CDP_URL` | no | Chrome DevTools Protocol URL (default `http://localhost:9222`) |
| `GITHUB_TOKEN` | no | GitHub personal access token for higher API rate limits |

## Project structure

```
src/
  main.ts            Scraper orchestrator (npm run scrape)
  discover-repos.ts  Repo discovery orchestrator (npm run discover)
  scrape-feed.ts     Scrolls X feed, extracts posts
  scrape-post.ts     Scrapes a single post page + comments
  dom-extract.ts     Browser-side DOM extraction (runs inside Chrome)
  classify.ts        Gemini classification client
  resolve-links.ts   URL redirect resolution + GitHub API
  browser.ts         Playwright CDP connection + human-like helpers
  auth.ts            Session validation
  login.ts           Manual login flow
  storage.ts         JSON file I/O
  media.ts           Media download
  log.ts             Logging + run summaries
  types.ts           Shared TypeScript interfaces
```
