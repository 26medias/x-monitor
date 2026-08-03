# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# One-time setup
npm install
cp .env.example .env   # fill in the key for your LLM_PROVIDER (GEMINI_API_KEY by default), GITHUB_TOKEN (optional)

# Start Chrome with remote debugging (must be running before any script)
./start-chrome.sh

# Save X session (run once after logging in manually in the Chrome window)
npm run login

# Scrape X feed and save posts as JSON
npm run scrape -- --subject AI --max-posts 10 --top-comments 20

# Discover GitHub repos from X posts and insert them into the SQLite store
npm run discover -- --max-posts 20 --top-comments 5 --like --timer 60 --timer-variation 15

# One-shot CSV -> SQLite migration (dry run by default; --apply writes data/repos.sqlite)
npm run migrate:sqlite
npm run migrate:sqlite -- --apply

# Export the CSV from SQLite (the ONLY writer of data/github-repos.csv)
npm run export:csv -- --out data/github-repos.csv

# Tests, type-check, watch mode
npm test
npm run typecheck
npm run test:watch
```

Tests live in `src/tests/**/*.test.ts`.

## Architecture

The project scrapes X (Twitter) via Playwright connected to a Chrome DevTools Protocol (CDP) endpoint, classifies posts with Gemini 2.5 Flash or InceptionLabs Mercury 2 (selected by `LLM_PROVIDER`), and optionally resolves linked URLs to GitHub repos via the GitHub API.

**Two entry points:**
- `src/main.ts` (`npm run scrape`) — scrape feed → classify → scrape full post pages → download media → write `data/YYYY-MM-DD/{postId}.json`
- `src/discover-repos.ts` (`npm run discover`) — same pipeline, but follow links → resolve redirects → call GitHub API → classify repos → append to `data/github-repos.csv`

**Key modules:**
- `browser.ts` — Playwright CDP connection; human-like helpers (`humanType`, `humanScroll`, `mouseJitter`, `delay`)
- `scrape-feed.ts` / `scrape-post.ts` — DOM scraping; `dom-extract.ts` runs inside the browser context (injected via Playwright `evaluate`)
- `classify.ts` — Provider-agnostic prompt building and parsing; transport lives in `llm.ts`
- `llm.ts` — Provider transport: `LlmClient` interface, Gemini and Inception clients, and `makeLlmClient(env)` which picks one from `LLM_PROVIDER`
- `parse-json.ts` — Coerces an LLM response into a JSON array, tolerating fences and prose
- `classify-repo.ts` — Separate prompt for repo classification using the taxonomy in `schema.ts`; also owns `classifyReposBatched` (chunks at `REPO_BATCH_SIZE`, renumbers each batch 0..k-1 and maps results back, returns `null` to mean "abort, write nothing")
- `resolve-links.ts` — Follows short-link redirects and calls `api.github.com/repos/:owner/:repo`
- `like.ts` — `likeFocalPost` for `discover --like`; scopes every locator to the focal post's article and confirms the like registered
- `storage.ts` — JSON file I/O and date helpers
- `csv.ts` — the **CSV export contract**, not the store: `RepoRecord`, the 13 `CSV_COLUMNS`/`CSV_HEADER`, and the escape/parse helpers. SQLite is the source of truth; `data/github-repos.csv` is a derived artifact and **only `export-csv.ts` may write it**
- `schema.ts` — Single source of truth for `Domain`, `RepoType`, `Platform`, `Target` enums used in the classifier prompts, the Inception JSON schema, and TypeScript types
- `auth.ts` — Validates that the current browser page is a logged-in X session; `login.ts` — interactive login flow that saves cookies

**Data flow note:** `dom-extract.ts` is serialised and injected into the browser page via `page.evaluate()`; it must not import any Node.js modules.

**Classifier invariants** — these are load-bearing and easy to break:
- `classifyPosts` **throws** only when the response is unparseable or classifies *none* of the posts; individual omissions are warned about and left out of the Map, so callers must treat a missing id as `matched: false` (both entry points already do). It used to throw on any missing id, which discarded the whole batch over one dropped result. `classifyRepos` **warns and returns an empty Map**, never throws. `classifyReposBatched` turns that empty Map into an abort so `discover-repos.ts` writes nothing rather than persisting `Other`/`Other`/`Library` fallback rows — which `loadExistingUrls` would then treat as tracked forever.
- `parseJsonArray` type-checks only the array's **first** element, so callers must guard each element before use.

**X DOM invariant** — a status page renders many `<article>` elements (thread ancestors above the focal post, replies below), each with its own action bar, and X flips the like button's testid from `like` to `unlike` once liked. So an unscoped `article [data-testid="like"]` walks past an already-liked focal post into the replies, whose compact action bar puts the views/analytics link ~100px right of the like button. Always scope to the focal post's own article — it is the only one linking to its own status id.
- Adding a provider means implementing `LlmClient` in `llm.ts` and nothing else; prompts and parsing are provider-agnostic.

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `LLM_PROVIDER` | no | `gemini` (default) or `inception` |
| `GEMINI_API_KEY` | if provider=gemini | Google Gemini API key |
| `INCEPTIONLABS_API_KEY` | if provider=inception | InceptionLabs API key (`INCEPTION_API_KEY` also accepted) |
| `GEMINI_MODEL` | no | Override the Gemini model (default `gemini-2.5-flash`) |
| `INCEPTION_MODEL` | no | Override the Inception model (default `mercury-2`) |
| `CDP_URL` | no | Chrome DevTools Protocol URL (default `http://localhost:9222`) |
| `GITHUB_TOKEN` | no | GitHub PAT — raises rate limit from 60 to 5000 req/hr |
| `X_USERNAME` / `X_PASSWORD` | no | Used only by `npm run login` |

Configure the provider through `.env` only. `dotenv` never overwrites a variable that is already
set in the environment, so a `systemd` `Environment=` line would silently win over `.env`; and it
resolves `.env` relative to the working directory, so services must run with the repo root as their
`WorkingDirectory`.
