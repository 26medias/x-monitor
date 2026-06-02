# Repo Reclassification Design

**Status:** Draft
**Date:** 2026-05-10

## Problem

`data/github-repos.csv` has grown to ~1,086 repos across 13 flat categories. The single-axis classification has collapsed: filtering by `Agent` (333 repos) returns autonomous agents, agent frameworks, MCP servers, Claude Code skill packs, awesome-lists, UI kits, and domain-specific apps all in one bucket. `Other` (177) is similarly heterogeneous. There is no way to filter by language, platform, or repo type. Finding anything is hard.

## Goals

- Replace the single `category` column with a multi-facet classification.
- Each facet has a closed, predictable vocabulary so filter UIs can show fixed dropdowns.
- Re-classify all existing 1,086 repos under the new schema.
- Keep CSV as the storage format (current pipeline + `index.html` both read it).
- Update `index.html` to filter by facet AND-of-conjunctions.

## Non-goals

- No change to the X-scrape or post-classification pipeline.
- No introduction of free-form tags. Closed vocab only — open-ended tags would re-create the current "everything in one bucket" failure mode.
- No migration to a database. CSV stays.

## Schema

Each repo gets values across **seven facets**:

| Facet | Cardinality | Source | Notes |
|---|---|---|---|
| `domain` | single, closed | Gemini | Top-level area, ~19 values |
| `subdomain` | single, closed (per-domain) | Gemini | Sub-list keyed by `domain` |
| `repo_type` | single, closed | Gemini | Form factor, 16 values |
| `language` | single, open | GitHub API | Dominant language, no Gemini call |
| `platforms` | multi, closed | Gemini | OS / runtime targets, often empty |
| `targets` | multi, closed | Gemini | AI tool the repo plugs into, usually empty |
| `is_resource_list` | bool | Gemini | True for awesome-lists / link dumps |

### `domain` (19 values)

```
Video, Image, Audio, Text, Code, Browser, Robotics, 3D,
Data, Training, Models, Infrastructure, Multimodal,
Security, Productivity, Finance, Science, Gaming, Other
```

Notable changes from the current 13:

- `Agent` is removed as a domain. Agent-ness is a `repo_type`, not a domain — an "AI agent for video editing" is `domain=Video, repo_type=AI Agent`.
- Splits added: `Security`, `Productivity`, `Finance`, `Science`, `Gaming`, `Robotics`, `3D` — each had ≥10 repos hidden in `Agent`/`Other`.

### `subdomain` (per-domain closed lists)

Every list ends with `Other` as escape hatch.

```
Video         Editor · Generation · Motion Capture · Streaming · Analysis ·
              VFX · Game Engine · Avatar/Talking Head · Other

Image         Generation · Editing · Restoration · Segmentation ·
              Style Transfer · Diffusion Tools · Other

Audio         Speech · Music · Voice Cloning · Source Separation ·
              Effects · Transcription · Other

Text          LLM Core · RAG · Translation · Summarization · Search ·
              Embeddings · NLP Tools · Prompt Engineering · Other

Code          Generation · Review · Completion · Refactoring · IDE Plugin ·
              CLI Coding Agent · Coding Agent Framework · Documentation ·
              Testing · Debugging · Other

Browser       Automation · Scraping · Extension · Web Agent ·
              Anti-detect · Other

Robotics      VLA Models · Simulation · Control · Manipulation ·
              Locomotion · Other

3D            Mesh Generation · NeRF/Gaussian Splatting · Scene Understanding ·
              Modeling Tools · Rendering · Other

Data          ETL/Pipelines · Synthetic Data · Annotation · Quality/Validation ·
              Web Crawling · Other

Training      Fine-tuning · RL/RLHF · Distributed Training · Distillation ·
              Quantization · Pretraining · Other

Models        LLM Weights · Vision Models · Audio Models ·
              Multimodal Models · Specialized Models · Other

Infrastructure  Inference Server · GPU/Hardware · Vector DB · Model Routing ·
                Observability · Cost Optimization · Other

Multimodal    VLM · World Models · Document Understanding ·
              Multimodal Generation · Other

Security      Red Team · Blue Team · AI Safety/Jailbreaks · Bug Bounty ·
              Forensics · Privacy · Other

Productivity  Notes · Tasks · Email/Calendar · Writing · Personal Assistant ·
              Files · Communication · Other

Finance       Algorithmic Trading · Quant Research · DeFi ·
              Analysis/Reporting · Other

Science       Computational Biology · Drug Discovery · Physics · Chemistry ·
              Math · Research Tools · Other

Gaming        Game AI · Procedural Generation · Game Engines ·
              Modding · Other

Other         Other
```

### `repo_type` (16 values)

```
Application           — end-user app (DocuSeal, Nextcloud Talk)
Library               — imported as a dep
Framework             — opinionated scaffolding (LangChain, Langflow)
CLI Tool              — terminal-first
AI Agent              — autonomous agent (AutoGPT, super-agent-party)
Agent Framework       — harness for building agents (deer-flow, pyflue)
MCP Server            — Model Context Protocol server
Plugin/Extension      — extends another app (VS Code ext, Chrome ext)
Skill Pack            — skills for Claude Code / Codex / Cursor
Awesome List          — curated link collection
Tutorial/Course       — learning material
Paper Code            — research repo
Dataset               — data only
Model Weights         — weights only
Self-hosted Service   — server-style deployment
Boilerplate/Template  — starter project
```

### `platforms` (multi-select, closed)

```
Web · CLI · macOS · Windows · Linux · iOS · Android · Browser Extension · Server-only
```

A library has no platforms (empty). Electron desktop app: `[macOS, Windows, Linux]`. Mac-only utility: `[macOS]`. Chrome extension: `[Browser Extension]`.

### `targets` (multi-select, closed)

```
Claude Code · Claude.ai · Codex CLI · Cursor · GitHub Copilot ·
Gemini CLI · ChatGPT · Anthropic API · OpenAI API · Generic LLM
```

Set only when the repo is *for* a specific tool. Most repos leave this empty.

### `is_resource_list` (bool)

True for awesome-lists, curated prompt collections, link dumps. Redundant with `repo_type=Awesome List` but kept as a separate boolean so the filter UI gets a single "hide resource lists" checkbox.

### `language` (single, from GitHub API)

`resolve-links.ts` already calls `GET /repos/{owner}/{name}`. The response includes `language` — the dominant language as detected by Linguist. Persist that string verbatim. No Gemini call. Will be `null` for empty repos and a small set of edge cases — fine to leave blank.

## Storage

Append to `data/github-repos.csv`. New columns:

```
repo_author, repo_name, repo_url, stars, postid, description,
domain, subdomain, repo_type, language, platforms, targets, is_resource_list
```

The legacy `category` column is **removed**. Multi-value fields (`platforms`, `targets`) are encoded as `;`-separated strings inside a quoted CSV cell:

```
…,Code,CLI Coding Agent,AI Agent,TypeScript,CLI;macOS;Linux,Claude Code;Codex CLI,false
```

Empty multi-values render as the empty string. `is_resource_list` is `true` / `false`.

CSV stays because (a) `index.html` already uses PapaParse, (b) the dedup logic in `discover-repos.ts` is row-based, (c) JSONL would be cleaner but the migration cost isn't worth it at this size.

## Classification flow

`classify.ts` already calls Gemini for the existing single `category`. Replace that one call with one call that emits a structured JSON object covering all six Gemini-sourced facets at once.

**One Gemini call per repo.** The prompt embeds the full domain → subdomain map as a JSON literal, and Gemini picks `domain` and `subdomain` in the same response. The model is instructed that `subdomain` must come from the list under the chosen `domain`. A two-step approach (call once for `domain`, again for `subdomain`) was considered but rejected — doubles cost and latency for no quality benefit. Total prompt length stays well under 2K tokens.

Prompt skeleton:

```
You are classifying an open-source repository. Read the description and
return a JSON object with the following fields:

{
  "domain": one of [Video, Image, Audio, Text, Code, Browser, Robotics,
                    3D, Data, Training, Models, Infrastructure, Multimodal,
                    Security, Productivity, Finance, Science, Gaming, Other],
  "subdomain": one value drawn from the list keyed by `domain` in the
               SUBDOMAINS map below,
  "repo_type": one of [Application, Library, Framework, CLI Tool, AI Agent,
                       Agent Framework, MCP Server, Plugin/Extension, Skill Pack,
                       Awesome List, Tutorial/Course, Paper Code, Dataset,
                       Model Weights, Self-hosted Service, Boilerplate/Template],
  "platforms": array (possibly empty) of [Web, CLI, macOS, Windows, Linux,
                                          iOS, Android, Browser Extension, Server-only],
  "targets": array (possibly empty) of [Claude Code, Claude.ai, Codex CLI, Cursor,
                                        GitHub Copilot, Gemini CLI, ChatGPT,
                                        Anthropic API, OpenAI API, Generic LLM],
  "is_resource_list": boolean
}

SUBDOMAINS = {
  "Video": [...],
  "Image": [...],
  ... full map from the schema section ...
}

Repository: <author>/<name>
Description: <description>
```

`language` is set separately from the GitHub API response in `resolve-links.ts`, never from Gemini.

## Backfill

Re-classify all 1,086 existing repos under the new schema. One-shot script `src/reclassify.ts`:

1. Read `data/github-repos.csv` row by row.
2. For each row, run the new classifier on the existing `description`.
3. Fetch missing `language` via the GitHub API (rate limit aware — use existing token).
4. Write to `data/github-repos.v2.csv`. Don't overwrite the original until verified.
5. After spot-check, swap files.

Cost estimate: ~750k tokens total, ~$0.65 on Gemini 2.5 Flash. Cheap enough to just run.

The original `data/github-repos.csv` is preserved as `data/github-repos.legacy.csv` for rollback.

## UI changes (`index.html`)

Replace the current single category filter with a row of facet filters:

- `domain` dropdown (single)
- `subdomain` dropdown (single, options cascade off `domain`)
- `repo_type` dropdown (single)
- `language` dropdown (single, populated from observed values)
- `platforms` multi-select chips
- `targets` multi-select chips
- `is_resource_list` checkbox: "include resource lists"

Filter logic is AND across facets. Any unset facet is a wildcard.

Detailed UI layout is out of scope for this spec — covered in a follow-up.

## Out of scope / follow-ups

- Detailed `index.html` redesign for the new filter UI.
- Migrating other CSVs (`data/YYYY-MM-DD/*.json` post files) — not affected.
- Auto-extracting language from monorepo subpaths — `language` from GitHub root is good enough.
- Reclassification triggered when a repo's description changes upstream — current pipeline doesn't refresh stored descriptions, leaving as-is.

## Risks

- **Subdomain vocab drift over time.** New domains emerge (e.g. some new modality). Mitigation: each subdomain list ends in `Other`, and the schema is centralized in one TypeScript module so adding values is a single edit.
- **Gemini misclassification on edge cases.** Hard to fully prevent. Mitigation: log all classifier outputs to allow manual correction; the design lets a human override any field by editing the CSV row directly.
- **Multi-value CSV cell encoding fragility.** If a value ever contains a `;` we break. Mitigation: closed vocabulary — none of the proposed values contain `;`.
