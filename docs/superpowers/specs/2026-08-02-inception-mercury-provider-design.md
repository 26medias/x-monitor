# Switchable LLM provider: InceptionLabs Mercury 2 alongside Gemini

- **Date:** 2026-08-02
- **Branch:** `feat/inception-mercury-provider`
- **Status:** design approved, pending review

## 1. Problem

x-monitor hard-codes Google Gemini 2.5 Flash as its only classifier. The model id lives inside
`src/classify.ts`, and all three entry points (`main.ts`, `discover-repos.ts`, `reclassify.ts`)
independently read `GEMINI_API_KEY` and call `makeGeminiClient(key)`.

We want to run InceptionLabs Mercury 2 instead — it is cheaper ($0.25/$0.75 per 1M in/out) and
markedly faster — without dropping Gemini support. The project is open source, so users who have a
Gemini key and no Inception key must keep working with no change to their `.env`.

## 2. Goals and non-goals

**Goals**

- Mercury 2 usable as a drop-in replacement for both classification jobs (post classification and
  repo classification).
- Provider chosen by `.env`, defaulting to Gemini so existing installs are untouched.
- No new runtime dependency.
- Unit tests that make no network calls.

**Non-goals**

- Streaming, tool calling, or the FIM/edit endpoints.
- Per-job provider selection (e.g. posts on Gemini, repos on Mercury).
- Adding retry/backoff. Neither provider path retries today; that stays true. See §7.
- Token/cost accounting.

## 3. Current state

`src/classify.ts` mixes two responsibilities: it owns the Gemini transport (lines 1–21) and it
builds/parses the post-classification prompt (lines 23–74).

```ts
export interface GeminiClient {
    classify(prompt: string): Promise<string>
}
```

That one-method interface is already the right seam. `classify-repo.ts` imports the *type* only and
never constructs a client; both test files mock it with a plain object. So the work is a provider
factory swap, not a refactor of the classification logic.

Call sites:

| File | Line | Today |
|---|---|---|
| `src/main.ts` | 88–92, 117 | reads `GEMINI_API_KEY`, builds client inside `try` |
| `src/discover-repos.ts` | 272–273, 113 | reads key in `main()`, threads `geminiKey: string` through `RunContext`, builds client per `runOnce()` iteration |
| `src/reclassify.ts` | 78–79, 117 | reads key, builds client |

## 4. Design

### 4.1 Module boundary

Create **`src/llm.ts`** holding everything provider-related; leave `classify.ts` owning only prompt
construction and parsing. Flat file, consistent with the project's flat `src/*.ts` layout.

`src/llm.ts` exports:

```ts
export interface LlmClient {
    classify(prompt: string): Promise<string>
}

export type LlmProvider = "gemini" | "inception"

export const DEFAULT_MODELS: Record<LlmProvider, string> = {
    gemini: "gemini-2.5-flash",
    inception: "mercury-2",
}

export function makeGeminiClient(apiKey: string, model?: string): LlmClient
export function makeInceptionClient(apiKey: string, model?: string): LlmClient
export function makeLlmClient(env?: NodeJS.ProcessEnv): LlmClient
```

`GeminiClient` is renamed to `LlmClient` across `classify.ts`, `classify-repo.ts`, and the two test
files. It is an internal type with three consumers, so no deprecated alias is kept.

`makeGeminiClient` moves verbatim out of `classify.ts` except that the model id becomes a parameter.
`classify.ts` then imports `import type { LlmClient } from "./llm.ts"`.

### 4.2 Configuration

```bash
LLM_PROVIDER=gemini          # gemini | inception   (default: gemini)
GEMINI_API_KEY=              # required when provider=gemini
INCEPTIONLABS_API_KEY=       # required when provider=inception
LLM_MODEL=                   # optional override; defaults per DEFAULT_MODELS
```

`makeLlmClient(env)` resolution order:

1. `provider = (env.LLM_PROVIDER ?? "gemini").trim().toLowerCase()`.
   Not in `{"gemini","inception"}` → throw
   `unknown LLM_PROVIDER "<raw>" — expected "gemini" or "inception"`.
2. `model = env.LLM_MODEL?.trim() || DEFAULT_MODELS[provider]` (empty string falls through to the
   default, so a blank `LLM_MODEL=` line in `.env` is harmless).
3. Read only the key that provider needs. Missing or blank → throw
   `<VAR> required in .env when LLM_PROVIDER=<provider>`.
4. Return the corresponding client.

Note the env var is `INCEPTIONLABS_API_KEY`, not the `INCEPTION_API_KEY` the vendor docs use — the
user's `.env` already has the former set, and we pass the key explicitly rather than relying on
ambient SDK pickup, so the name is ours to choose.

### 4.3 Mercury transport

Grounded on `https://docs.inceptionlabs.ai/api-reference/chat/create-a-chat-completion.md`:

- `POST https://api.inceptionlabs.ai/v1/chat/completions`
- `Authorization: Bearer <key>`, `Content-Type: application/json`
- Body: `{ model, messages: [{ role: "user", content: prompt }], temperature: 0.5 }`
- Response: `choices[0].message.content`

`temperature: 0.5` is the API minimum (documented range 0.5–1.0, default 0.75) — as close to
deterministic as the API allows, which is what a classifier wants.

`reasoning_effort` is deliberately not sent; the API default is `medium`. Dropping to `low` or
`instant` is a cost/latency lever to pull after we have seen output quality, not a launch decision.

`max_tokens` is not sent either; the API default of 16384 comfortably covers a 20-post batch
response and leaving it unset means one less thing to keep in sync.

The request carries `signal: AbortSignal.timeout(120_000)`. The discover loop runs unattended every
15 minutes on the mini-PC; a hung `fetch` with no timeout would wedge it indefinitely.

Error handling:

- non-2xx → `throw new Error("inception <status>: <body, first 300 chars>")`
- `choices[0].message.content` missing or not a string → throw with the truncated raw body
- the `AbortError` from the timeout propagates as-is

### 4.4 The JSON-array-root problem

Both prompts demand a **top-level JSON array** (`classify.ts:33`, and the repo equivalent). Gemini
gets `responseMimeType: "application/json"`, which permits an array root.

OpenAI-compatible `response_format: {"type": "json_object"}` cannot express an array root — it
biases the model toward `{"results": [...]}`, which the existing `Array.isArray(parsed)` guard
(`classify.ts:61`) rejects outright.

Therefore: **do not send `response_format` on the Mercury path.** The prompt already says "Return
ONLY a JSON array", and `stripFences()` already tolerates markdown fences.

As a belt-and-braces measure, add an unwrap tolerance: if the parsed value is a non-array object
whose values contain **exactly one** array, treat that array as the result. Zero or multiple arrays
stays a failure. This is strictly more permissive, changes nothing for well-formed responses, and
benefits the Gemini path too.

There is no "shared parse path" to add it to. `stripFences()` is **duplicated verbatim** in
`classify.ts:41` and `classify-repo.ts:77`, both private, and the two callers then diverge in a way
that matters here:

| | on non-array response |
|---|---|
| `classifyPosts` (`classify.ts:61`) | **throws** — the run fails loudly |
| `classifyRepos` (`classify-repo.ts:114`) | `console.warn` + **returns an empty Map** — silent |

So a wrapped `{"results":[...]}` would surface as a hard error on the post path but as *silently
zero classified repos* on the discover path, which is the unattended 15-minute loop. That asymmetry
makes the tolerance more important, not less.

Introduce **`src/parse-json.ts`** with a single export:

```ts
export function parseJsonArray(raw: string): unknown[] | null
```

It strips fences, parses, returns the array, unwraps the single-array-object case, and returns
`null` on anything else. Both callers use it and **keep their existing divergent error behaviour** —
`classifyPosts` throws on `null`, `classifyRepos` warns and returns an empty Map. Deduplicating
`stripFences` is a side benefit; changing either failure mode is out of scope.

This is the one behavioural risk in the change and unit tests cannot settle it — it needs a live
call against Mercury before the branch is called done (§6.3).

### 4.5 Call-site changes

Each entry point replaces its `GEMINI_API_KEY` block with:

```ts
let client: LlmClient
try {
    client = makeLlmClient()
} catch (e) {
    logger.error("config", (e as Error).message)
    return 1
}
```

`discover-repos.ts` additionally changes `RunContext.geminiKey: string` to `RunContext.llm:
LlmClient`, built once in `main()` instead of on every `runOnce()` iteration. The clients are
stateless, so reuse across loop iterations is safe.

`main.ts` currently builds its client at line 117, inside the browser `try` block; it moves up to
sit with the other config validation so a bad `.env` fails before Chrome is touched.

## 5. Files touched

| File | Change |
|---|---|
| `src/llm.ts` | **new** — interface, both clients, factory |
| `src/parse-json.ts` | **new** — `parseJsonArray`, replacing both private `stripFences` copies |
| `src/classify.ts` | remove transport; import `LlmClient`; use `parseJsonArray`, still throws on `null` |
| `src/classify-repo.ts` | type rename; use `parseJsonArray`, still warns + empty Map on `null` |
| `src/main.ts` | use `makeLlmClient()`, move validation before browser connect |
| `src/discover-repos.ts` | use `makeLlmClient()`; `RunContext.geminiKey` → `RunContext.llm` |
| `src/reclassify.ts` | use `makeLlmClient()` |
| `src/tests/llm.test.ts` | **new** |
| `src/tests/parse-json.test.ts` | **new** |
| `src/tests/classify.test.ts`, `src/tests/classify-repo.test.ts` | type rename; unwrap cases |
| `.env.example` | add `LLM_PROVIDER`, `INCEPTIONLABS_API_KEY`, `LLM_MODEL` |
| `README.md`, `CLAUDE.md` | env tables + "Gemini 2.5 Flash" prose |

## 6. Testing

### 6.1 New `src/tests/llm.test.ts`

No network. `globalThis.fetch` is replaced with a `vi.fn()` and restored in `afterEach`.

Factory:
- unset `LLM_PROVIDER` → Gemini client
- `LLM_PROVIDER=inception` → Mercury client
- case/whitespace insensitivity (`" Inception "`)
- unknown value → throws naming the bad value
- provider selected but its key missing or blank → throws naming that key and provider
- the *other* provider's key being absent is not an error
- `LLM_MODEL` override reaches the request; blank `LLM_MODEL` falls back to the default

Mercury client:
- request asserts: URL, `Authorization: Bearer`, method, `model`, single user message carrying the
  prompt, `temperature: 0.5`, and that no `response_format` is present
- returns `choices[0].message.content`
- 401 and 500 → throws including the status
- `{}` / `{choices:[]}` / non-string content → throws

### 6.2 Existing tests

`classify.test.ts` and `classify-repo.test.ts` need the `GeminiClient` → `LlmClient` import rename;
their mocks are already the right shape. Add one case each proving the divergent failure modes are
**preserved** — `classifyPosts` throws on an unusable response, `classifyRepos` returns an empty Map
— plus one `{"results":[...]}` case each showing the unwrap now succeeds end to end.

New `src/tests/parse-json.test.ts` covers `parseJsonArray` directly: bare array; fenced array
(with and without the `json` tag); `{"results":[...]}` unwrap; object with two arrays → `null`;
object with no array → `null`; malformed JSON → `null`; empty array is returned, not treated as
falsy (a real regression risk if the implementation tests truthiness instead of `null`).

### 6.3 Live smoke test (required before merge)

`npm test` and `npm run typecheck` must pass, and a real Mercury call must be made — a scratchpad
script that runs the actual post-classification prompt against 2–3 sample posts with
`LLM_PROVIDER=inception`, to confirm the array-root assumption in §4.4 holds. If Mercury reliably
wraps the array despite the prompt, the unwrap tolerance is what saves us, and that must be
observed rather than assumed.

## 7. Risks

- **Array-root behaviour** (§4.4) — mitigated by the unwrap tolerance, confirmed only by §6.3.
- **Rate limits.** Free-tier limits exist and no retry/backoff is being added, so a 429 fails a
  discover run the same way a Gemini error does today. Out of scope, but worth a follow-up issue
  since the mini-PC loop is unattended.
- **Classification drift.** Mercury may classify differently from Gemini, which would show up as
  taxonomy inconsistency in `data/github-repos.csv` across rows added before and after a switch.
  Not blocking — `npm run reclassify` exists precisely to re-run the whole CSV under one model.

## 8. Deployment

Default stays Gemini, so the LilBeast mini-PC (discover loop every 15 min, daily 10:00 ET publish)
and every existing clone keep working after a `git pull` with no `.env` edit. Switching that host
over is: add `LLM_PROVIDER=inception` and `INCEPTIONLABS_API_KEY` to `.env`, then restart the user
services. This is noted in the README.
