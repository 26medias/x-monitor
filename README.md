# 🛰️ AI Repos Observatory

**The best new AI tooling rarely lands on a press release — it drops in a tweet.** This project watches X for the repositories developers are *actually* shipping and sharing, classifies every one with an LLM into a real taxonomy, and turns the firehose into something you can browse.

It powers two living catalogs of **3,400+ AI & agent repositories**:

[![Live site](https://img.shields.io/badge/live-gh--ai.leap--forward.ca-ff4088)](https://gh-ai.leap-forward.ca/)
[![Awesome list](https://img.shields.io/badge/GitHub-awesome--ai--repos-blue)](https://github.com/26medias/awesome-ai-repos)
[![Built with](https://img.shields.io/badge/TypeScript-Playwright-3178c6)](#tech-stack)
[![Classified by](https://img.shields.io/badge/Gemini%202.5%20Flash-or%20Mercury%202-8e75ff)](#how-it-works)

- 🌐 **Interactive site** — [gh-ai.leap-forward.ca](https://gh-ai.leap-forward.ca/) — filter, search, and explore by domain, type, language, and target tool.
- 📚 **Awesome list** — [github.com/26medias/awesome-ai-repos](https://github.com/26medias/awesome-ai-repos) — a cross-linked Markdown catalog, auto-generated from the same data.

---

## What it does

Most "awesome AI" lists are hand-curated, go stale in a month, and bury the gems. This is the opposite: a self-updating pipeline that mines the signal straight from where it breaks.

- **Scrapes your X feed** through a real Chrome session (no fragile API keys, no rate-limit roulette), with human-like scrolling and typing so it behaves like a person, not a bot.
- **Classifies every post** with an LLM — Google Gemini 2.5 Flash or InceptionLabs Mercury 2, your choice — to keep only what's actually about AI.
- **Follows the links**, resolves shortened URLs, hits the GitHub API, and pulls real metadata (stars, language, description).
- **Categorizes each repo** into a rich taxonomy — **19 domains**, **125 subdomains**, **16 types**, plus platform and target-tool tags — and filters to repos with real traction.
- **Publishes** the result two ways: a static interactive website and a fully cross-linked GitHub "awesome list" — both regenerated from one CSV, with **zero LLM tokens spent at publish time**.

## How it works

```
X feed  ──▶  classify (LLM)  ──▶  follow links  ──▶  resolve → GitHub API
  │                                                            │
  │                                                            ▼
  │                                              classify repo (domain / subdomain /
  │                                              type / language / platforms / targets)
  ▼                                                            │
data/YYYY-MM-DD/*.json  (post scraper)                         ▼
                                                  data/github-repos.csv  (single source of truth)
                                                               │
                                          ┌────────────────────┴────────────────────┐
                                          ▼                                          ▼
                              npm run build:awesome                         ./deploy.sh
                              → ../awesome-ai-repos/*.md                     → static site on GCS
                                (GitHub awesome list)                        (gh-ai.leap-forward.ca)
```

Everything downstream of the CSV is a **pure, deterministic transform** — regenerate the catalogs any time without re-classifying anything.

## Requirements

- **Node.js 20+**
- **Google Chrome** (driven over the DevTools Protocol)
- An API key for **one** LLM provider — Google Gemini (default) or InceptionLabs Mercury 2 (both have free tiers)
- *Optional:* a **GitHub token** (raises the API limit from 60 → 5,000 req/hr)

## Setup

```bash
npm install
cp .env.example .env
#   LLM_PROVIDER           (optional — gemini by default)
#   GEMINI_API_KEY         (required when LLM_PROVIDER=gemini)
#   INCEPTIONLABS_API_KEY  (required when LLM_PROVIDER=inception)
#   GITHUB_TOKEN           (optional — higher GitHub rate limit)
```

Start Chrome with remote debugging (leave the window open):

```bash
./start-chrome.sh
```

Log into X manually in that Chrome window, then persist the session:

```bash
npm run login
```

The session lives in the Chrome profile, so later runs don't re-authenticate.

## Usage

### `npm run discover` — find & classify GitHub repos *(the main event)*

Scrolls the feed, keeps AI-related posts, follows every link in those posts and their top comments, resolves anything that lands on GitHub, classifies it, and appends to `data/github-repos.csv` (deduplicated — re-runs never add the same repo twice).

```bash
npm run discover -- --max-posts 20 --top-comments 5 --like --timer 60 --timer-variation 15
```

| Flag | Default | Description |
|------|---------|-------------|
| `--subject` | `AI` | Topic to filter posts by |
| `--max-posts` | `10` | Posts to scan from the feed |
| `--top-comments` | `20` | Max comments to scan per post |
| `--like` | off | Like posts containing a GitHub link |
| `--timer` | `0` | Re-run interval in minutes (`0` = run once) |
| `--timer-variation` | `0` | Randomize the interval by ± this many minutes |

### `npm run build:awesome` — generate the Markdown catalog

Reads the CSV and writes a cross-linked "awesome list" (README + per-domain, per-type, by-language, by-target, top-starred, and resource-list pages) — emoji, badges, stat tables, collapsible sections, and a hand-written-quality intro for every category. Pure templates, no LLM calls, **byte-stable** output.

```bash
npm run build:awesome            # writes to ../awesome-ai-repos
npm run build:awesome -- --out /path/to/repo
```

### `npm run scrape` — archive matched posts

Same scrape-and-classify front end, but instead of chasing links it saves each matched post (with comments and media) as JSON under `data/YYYY-MM-DD/`.

```bash
npm run scrape -- --subject AI --max-posts 10 --top-comments 20
```

### `npm run reclassify` — one-shot legacy CSV migration

⚠️ **Not a general re-classifier.** This is a single-use migration from the original 7-column CSV
schema to the current one: it expects a legacy `category` column that no longer exists, refuses to
run once `data/github-repos.legacy.csv` is present, and writes `data/github-repos.v2.csv` for you to
move into place by hand. It is kept for historical reference. Re-running classification over an
existing catalog — after editing `schema.ts`, or after switching providers — is **not currently
supported**.

### Develop

```bash
npm test           # run the vitest suite
npm run test:watch # watch mode
npm run typecheck  # tsc --noEmit
```

## Output: `data/github-repos.csv`

The single source of truth. 13 columns:

| Column | Description |
|--------|-------------|
| `repo_author` | GitHub username / org |
| `repo_name` | Repository name |
| `repo_url` | Full GitHub URL |
| `stars` | Star count at discovery time |
| `postid` | ID of the X post the link came from |
| `description` | LLM-generated summary of what the repo does |
| `domain` | Top-level category (one of 19 — e.g. `Code`, `Video`, `Security`) |
| `subdomain` | Focused sub-category (one of 125 — e.g. `CLI Coding Agent`, `RAG`) |
| `repo_type` | Shape of the project (one of 16 — e.g. `Agent Framework`, `MCP Server`) |
| `language` | Primary language |
| `platforms` | `;`-separated platforms (e.g. `Web;CLI`) |
| `targets` | `;`-separated target tools (e.g. `Claude Code;Cursor`) |
| `is_resource_list` | `true` if the repo is itself an awesome-list/meta-resource |

The full taxonomy (every domain, its subdomains, the type/platform/target enums) lives in [`src/schema.ts`](src/schema.ts) — the single source used by both the classifier prompts and the TypeScript types.

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `LLM_PROVIDER` | no | `gemini` (default) or `inception` |
| `GEMINI_API_KEY` | if provider=gemini | Google Gemini API key |
| `INCEPTIONLABS_API_KEY` | if provider=inception | InceptionLabs API key (`INCEPTION_API_KEY` also accepted) |
| `GEMINI_MODEL` | no | Override the Gemini model (default `gemini-2.5-flash`) |
| `INCEPTION_MODEL` | no | Override the Inception model (default `mercury-2`) |
| `CDP_URL` | no | Chrome DevTools Protocol URL (default `http://localhost:9222`) |
| `GITHUB_TOKEN` | no | GitHub token — raises the API rate limit from 60 to 5,000 req/hr |
| `X_USERNAME` / `X_PASSWORD` | no | Used only by `npm run login` |

Configure the provider through `.env` only. `dotenv` never overwrites a variable that is already
set in the environment, so a `systemd` `Environment=` line would silently win over `.env`; and it
resolves `.env` relative to the working directory, so services must run with the repo root as their
`WorkingDirectory`.

### Choosing a provider

Both are supported first-class and produce the same CSV. Measured on this project's own prompts
(2026-08-02, 40 repos in two batches of 20):

| | Gemini 2.5 Flash | Mercury 2 |
|---|---|---|
| `LLM_PROVIDER` | `gemini` (default) | `inception` |
| Repo batch of 20 | 26–31 s | 5.5–8.2 s |
| Feed of 10 posts | ~8.5 s | ~1.7 s |
| Price (in / out per 1M) | free tier available | $0.25 / $0.75 |
| Structured output | `responseMimeType: application/json` | `json_schema`, array root, enums enforced |

Mercury is the faster of the two by roughly 4–5× on the repo prompt. Gemini remains the default so
that existing checkouts keep working untouched.

One caveat before switching a populated catalog: the two models classify slightly differently, so
rows added before and after a switch will not be perfectly consistent — and there is currently no
supported way to re-classify an existing CSV (see `npm run reclassify` above).

## Project structure

```
src/
  main.ts            Post-scraper orchestrator      (npm run scrape)
  discover-repos.ts  Repo-discovery orchestrator     (npm run discover)
  reclassify.ts      One-shot legacy CSV migration   (npm run reclassify)
  scrape-feed.ts     Scrolls the X feed, extracts posts
  scrape-post.ts     Scrapes a single post page + comments
  dom-extract.ts     Browser-side DOM extraction (injected into Chrome)
  llm.ts             Provider transport — Gemini and Inception clients
  parse-json.ts      Coerces an LLM response into a JSON array
  classify.ts        Post classification (batched)
  classify-repo.ts   Repo classification (taxonomy) + batching
  resolve-links.ts   URL redirect resolution + GitHub API
  schema.ts          Taxonomy: domains, subdomains, types, platforms, targets
  csv.ts             CSV read/write + RepoRecord schema
  storage.ts         JSON file I/O + date helpers
  media.ts           Media download
  browser.ts         Playwright CDP connection + human-like helpers
  auth.ts            Session validation
  login.ts           Manual login flow
  log.ts             Logging + run summaries
  types.ts           Shared TypeScript interfaces
  awesome/           Markdown catalog generator       (npm run build:awesome)
    data.ts            Load CSV, filter, group, sort
    content.ts         All authored copy (intros, per-category blurbs, emoji)
    templates.ts       Pure layout functions → Markdown
    build.ts           Assemble view-models, render, write files
  tests/             Vitest suites (src/tests/**/*.test.ts)
```

## Deploy

`./deploy.sh` uploads the static site to a Google Cloud Storage bucket:

- `index.html` and `data/github-repos.csv` → `public, max-age=1800` (30 min — the data that changes)
- `og-image.png` → `public, max-age=86400` (24 h)

To refresh the GitHub awesome list, run `npm run build:awesome` and push `../awesome-ai-repos`.

## Tech stack
<a name="tech-stack"></a>

- **TypeScript** (ESM, run directly with `tsx`)
- **Playwright** over the Chrome DevTools Protocol — drives a real, logged-in browser
- **Gemini 2.5 Flash** *or* **InceptionLabs Mercury 2** — post and repo classification, switchable via `LLM_PROVIDER`
- **Vitest** — tests
- **Google Cloud Storage** — static hosting

---

> Built to answer one question fast: *what's actually worth your stars this week?*
