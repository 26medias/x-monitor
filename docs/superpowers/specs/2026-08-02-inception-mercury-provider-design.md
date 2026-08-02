# Switchable LLM provider: InceptionLabs Mercury 2 alongside Gemini

- **Date:** 2026-08-02
- **Branch:** `feat/inception-mercury-provider`
- **Status:** revision 2 — incorporates gate-1 review + live API probes

## 1. Problem

x-monitor hard-codes Google Gemini 2.5 Flash as its only classifier. The model id lives inside
`src/classify.ts`, and all three entry points (`main.ts`, `discover-repos.ts`, `reclassify.ts`)
independently read `GEMINI_API_KEY` and call `makeGeminiClient(key)`.

We want to run InceptionLabs Mercury 2 instead — cheaper ($0.25/$0.75 per 1M in/out) and faster —
without dropping Gemini. The project is open source, so a user with only a Gemini key must keep
working with no `.env` change.

## 2. Goals and non-goals

**Goals**

- Mercury 2 usable for both classification jobs (posts and repos).
- Provider chosen by `.env`, defaulting to Gemini so existing installs are untouched.
- No new runtime dependency.
- Unit tests that make no network calls and do not depend on the host's environment.
- No new way for a bad model response to silently corrupt the published catalog.

**Non-goals**

- Streaming, tool calling, FIM/edit endpoints.
- Per-job provider selection.
- Retry/backoff on transient errors. Neither path retries today; that stays true (§8).
- Token/cost accounting.
- Fixing `src/reclassify.ts` (§8, N1).

## 3. Evidence base

Every API claim below was verified against the live API on 2026-08-02 using the project's real
prompts, not inferred from docs. Probe scripts are throwaway; results are recorded here.

**Probe 1 — post prompt, 3 posts.** No `response_format`: bare top-level array, 424 tokens, 1.0s,
correct classifications. With `response_format: {type:"json_object"}`: wrapped in `{"result": [...]}`
and 2.4× the tokens (621 reasoning vs 138). Conclusion: `json_object` is both wrong-shaped and
more expensive.

**Probe 2 — repo prompt, 20 repos, full taxonomy.** Three modes, all returning 20/20 `idx`:

| Mode | Root shape | `finish_reason` | Total tokens | Latency |
|---|---|---|---|---|
| no `response_format` | ` ```json\n[...]\n``` ` (fenced) | stop | 7778 | 5.3s |
| `json_schema`, **array root** | bare `[...]` | stop | 7937 | 7.5s |
| `json_schema`, object root | `{"results": [...]}` | stop | 6231 | 5.3s |

Three facts follow:

1. **Inception accepts an array root under `strict: true`.** OpenAI's strict mode does not; this API
   does. This is the single most important finding — it means the response shape can be a contract
   rather than a hope, *and* the contract yields exactly the bare array the existing parsers want.
2. **Unconstrained output is not reliably bare.** The long repo prompt came back markdown-fenced
   while the short post prompt did not. `stripFences` happens to handle that exact shape, but the
   model is demonstrably willing to add framing, and a `Here is the JSON:` preamble would defeat
   both `stripFences` copies (they only fire on `startsWith("```")`).
3. **Reasoning tokens are not inline.** `message.content` contained no `<think>` block in any run;
   `reasoning_tokens` is a separate billing field. `message` keys are
   `["role","content","tool_calls","tool_call_id"]`.

**Probe 3 — the live verification gate (§7.4), 2026-08-02, run against the finished implementation.**
Real data: 10 posts from `data/2026-04-30/`, 40 rows from `data/github-repos.csv` (two batches).

| Provider | Job | Runs | Result | `via` | Latency |
|---|---|---|---|---|---|
| Mercury 2 | posts ×10 | 3/3 | 10/10 ids | `direct` | 1.6–1.8s |
| Mercury 2 | repos ×40 | 3/3 | 40/40 idx, 2 calls | `direct` | 5.5–8.2s per call |
| Gemini 2.5 Flash | posts ×10 | 1/1 | 10/10 ids | `direct` | 8.5s |
| Gemini 2.5 Flash | repos ×40 | 1/1 | 40/40 idx, 2 calls | `direct` | 26–31s per call |

No throws, no `finish_reason=length`, every `domain`/`repo_type` inside the `schema.ts` enums, and
`via === "direct"` on every single call — the array-root contract held on all 16 requests.

**The second batch came back numbered 0–19, not 20–39**, on every run and for both providers. That
settles the question §5.6 rule 1 was written against: the model echoes exactly the indices it is
given. The renumber-and-map-back step is therefore load-bearing — without the map-back, batch 2's
results would land on keys 0–19 and overwrite batch 1's correct classifications.

Incidental: Mercury is roughly 4–5× faster than Gemini on the repo prompt (5.5–8.2s vs 26–31s).

The browser-driven leg of the Gemini regression (`npm run discover`) was **not** run — Chrome was not
listening on the CDP port. The classification path it exercises is covered above; the scraping path
is untouched by this change.

Observed but not acted on: the same repo classified differently across the three runs
(langgraph → `Text/Other` twice, `Code/Coding Agent Framework` once). That is ordinary LLM variance
at `temperature: 0.5`, not a defect in this design. See §8.

## 4. Current state

`src/classify.ts` mixes two responsibilities: the Gemini transport (lines 1–21) and the
post-classification prompt build/parse (lines 23–74). The one-method `GeminiClient` interface is
already the right seam — `classify-repo.ts` imports only the type, and both test files mock it with
a plain object.

`stripFences()` is **duplicated verbatim** in `classify.ts:41` and `classify-repo.ts:77`, both
private. The two callers then diverge on an unusable response:

| | behaviour |
|---|---|
| `classifyPosts` (`classify.ts:61`) | **throws** — run fails loudly |
| `classifyRepos` (`classify-repo.ts:114`) | `console.warn` + **empty Map** — silent |

That silence is load-bearing. `discover-repos.ts:215-237` warns about the short count and then
**writes the rows anyway** with `domain:"Other"`, `subdomain:"Other"`, `repo_type:"Library"`, and
the raw GitHub description. `loadExistingUrls` then treats those URLs as already-tracked on every
later run, so one bad response permanently pins wrong rows into `data/github-repos.csv` — the
published artifact. Fixed in §5.6.

Call sites (verified by grep across `src/`; there is no fourth importer):

| File | Line | Today |
|---|---|---|
| `src/main.ts` | 88–92, 117 | reads key, builds client inside browser `try` |
| `src/discover-repos.ts` | 272–273, 113 | threads `geminiKey: string` via `RunContext`, rebuilds client per `runOnce()` |
| `src/reclassify.ts` | 78–79, 117 | reads key, builds client |

Batch sizes differ: `reclassify.ts` chunks at `BATCH_SIZE = 20`; `discover-repos.ts` passes **every**
post (line 115) and **every** resolved repo (line 214) in one unchunked call.

## 5. Design

### 5.1 Module boundary

Two new flat modules, consistent with the existing `src/*.ts` layout:

- **`src/llm.ts`** — provider transport only.
- **`src/parse-json.ts`** — response-to-array coercion, replacing both `stripFences` copies.

`classify.ts` keeps only prompt construction and result mapping.

```ts
// src/llm.ts
export type LlmProvider = "gemini" | "inception"

export interface LlmClient {
    readonly provider: LlmProvider
    readonly model: string
    classify(prompt: string, schema?: JsonSchema): Promise<string>
}

export const DEFAULT_MODELS: Record<LlmProvider, string> = {
    gemini: "gemini-2.5-flash",
    inception: "mercury-2",
}

export function makeGeminiClient(apiKey: string, model: string): LlmClient
export function makeInceptionClient(apiKey: string, model: string): LlmClient
export function makeLlmClient(env: NodeJS.ProcessEnv): LlmClient
```

`provider` and `model` are readonly fields, not just constructor arguments. Without them the factory
is unobservable from a test: `LlmClient` exposes one method, `@google/generative-ai` does its own
transport, and a stubbed `globalThis.fetch` sees nothing — so an implementation that returned the
Mercury client for *both* providers would pass every factory assertion. They also improve log lines.

`model` is a **required** parameter on both factories. `makeLlmClient` always resolves one, so an
optional parameter would only create a second, ambiguous source of truth.

`GeminiClient` is renamed to `LlmClient` across `classify.ts`, `classify-repo.ts`, and both test
files. No deprecated alias.

### 5.2 Configuration

```bash
LLM_PROVIDER=gemini          # gemini | inception   (default: gemini)
GEMINI_API_KEY=              # required when provider=gemini
INCEPTIONLABS_API_KEY=       # required when provider=inception
GEMINI_MODEL=                # optional, default gemini-2.5-flash
INCEPTION_MODEL=             # optional, default mercury-2
```

Resolution inside `makeLlmClient(env)`:

1. `const provider = (env.LLM_PROVIDER ?? "").trim().toLowerCase() || "gemini"`.
   **`||`, not `??`** — a blank `LLM_PROVIDER=` line copied from `.env.example` must fall back to the
   default. With `??` it yields `""`, which fails validation and exits 1 on all three entry points;
   on the mini-PC that is a systemd restart loop, not a degraded run.
2. Unknown value → throw ``unknown LLM_PROVIDER "<v>" — expected "gemini" or "inception"``, where
   `<v>` is the **normalized** value **truncated to 32 chars**. Never echo the raw untruncated value:
   a user who pastes an API key into the wrong variable would otherwise put it in journald.
3. Model: `env.GEMINI_MODEL` / `env.INCEPTION_MODEL` per provider, `.trim()`, empty falls through to
   `DEFAULT_MODELS[provider]`. **Per-provider, not a shared `LLM_MODEL`** — a shared variable means
   an existing `.env` carrying `LLM_MODEL=gemini-2.5-pro` starts sending that model id to Inception
   the moment §9's runbook is followed, failing every 15 minutes with an opaque `inception 404`.
4. Key: for `inception`, `INCEPTIONLABS_API_KEY`, falling back to **`INCEPTION_API_KEY`** if unset
   (the name the vendor docs use, so a new open-source user following those docs works); if both are
   set, `INCEPTIONLABS_API_KEY` wins. Keys are `.trim()`-ed before use, so `KEY=" abc "` is a
   malformed-key error at the API rather than a corrupt `Authorization` header.
5. Blank/missing key → throw ``<VAR> required in .env when LLM_PROVIDER=<provider>``.

Two constraints on the module:

- **No module-level env reads.** All resolution happens inside `makeLlmClient` at call time.
- **`llm.ts` must not `import "dotenv/config"`.** That import stays in the three entry points, where
  it is already the first import, so ESM evaluation order guarantees it runs before any
  `makeLlmClient()` call inside `main()`.

### 5.3 Mercury transport

- `POST https://api.inceptionlabs.ai/v1/chat/completions`
- `Authorization: Bearer <key>`, `Content-Type: application/json`, `Accept: application/json`
- Body: `{ model, messages: [{role:"user", content: prompt}], temperature: 0.5, response_format }`
- `signal: AbortSignal.timeout(180_000)`

`temperature: 0.5` is the documented minimum (range 0.5–1.0, default 0.75) — as deterministic as the
API allows. 180s, not 120s: probe 2 took 7.5s for 20 repos, and the timeout must tolerate a cold
start plus a larger batch without tripping.

`reasoning_effort` is not sent; the default is `medium`. Probe 2 shows 3075 reasoning tokens per
20-repo call, so `low` is a real cost lever — but it is a tuning decision to make after quality is
observed, not at integration time.

`max_tokens` is not sent. Probe 2's completions were ~1700 tokens against a 16384 default. That
headroom is only meaningful because of the truncation guard below.

Response handling, in order:

1. Read the body **once as text** (`await res.text()`), then `JSON.parse` it. Reading as `.json()`
   makes the promised "throw with the truncated raw body" impossible and turns an HTML error page
   from a proxy into a bare `SyntaxError` with the body already consumed.
2. Non-2xx → `throw new Error("inception <status>: <body, first 300 chars>")`.
3. `choices[0].finish_reason === "length"` → **throw**. A truncated array is cut mid-element and is
   otherwise indistinguishable from a malformed response, which on the repo path means silent
   fallback rows (§4). Truncation must be loud.
4. `choices[0].message.content` missing, not a string, or **empty/whitespace-only** → throw with the
   truncated raw body. Empty content would otherwise reach `JSON.parse` and fail as a shape error.
5. The timeout rejection is caught and rethrown as
   `inception request timed out after 180s (model=<model>)`. A bare
   `DOMException [TimeoutError]: The operation was aborted due to timeout` surfaces through
   `runOnce`'s catch as `fatal: The operation was aborted due to timeout` — at 2am on the appliance
   that is indistinguishable from a Playwright abort.

The Gemini path keeps having **no** timeout. That asymmetry is deliberate: the Gemini SDK is the
untouched default and adding a timeout to it is a separate change with its own risk.

### 5.4 Structured output: `json_schema` with an array root

Mercury requests send:

```jsonc
response_format: {
    type: "json_schema",
    json_schema: { name: "<Name>", strict: true, schema: { type: "array", items: { /* ... */ } } }
}
```

Verified working (§3, probe 2 mode B). This is chosen over the two alternatives:

- **No `response_format`** — leaves shape to prompt adherence, and probe 2 showed the model adding
  markdown fences on the repo prompt. Prose framing would defeat `stripFences`.
- **`json_object`** — cannot express an array root, so it wraps (`{"result":…}` / `{"results":…}`),
  breaking the existing `Array.isArray` guard, and probe 1 measured it as materially more expensive.

The array root means the *existing* parsers keep working unchanged, and the item schema makes the
taxonomy enums unforgeable rather than defensively coerced.

Two schemas are needed, colocated with the prompts that they describe:

- `classify.ts` — items `{id: string, matched: boolean, reasoning: string}`.
- `classify-repo.ts` — items mirroring `RawClassification`, with `domain`, `repo_type`,
  `platforms[]`, and `targets[]` carrying `enum` drawn **from `schema.ts`**, which is already the
  single source of truth. `subdomain` stays a plain string (it is domain-dependent and cannot be
  expressed as a flat enum). All properties `required`, `additionalProperties: false`.

The `schema` parameter on `LlmClient.classify` is **optional and advisory**. The Gemini client
ignores it and keeps `generationConfig: { responseMimeType: "application/json" }` exactly as today —
constraining Gemini too is out of scope, and the default provider's behaviour must not change in
the same commit that introduces a new one.

### 5.5 `src/parse-json.ts` — defence in depth

Even with a schema contract, the parse path is hardened, because the schema is enforced by a vendor
we have one day of experience with and because it is shared with the unconstrained Gemini path.

```ts
export type ParseVia = "direct" | "fence" | "slice" | "unwrap"

export type ParsedArray =
    | { ok: true; value: unknown[]; via: ParseVia }
    | { ok: false; reason: "parse" | "shape"; raw: string }

export function parseJsonArray(raw: string): ParsedArray
```

`via` records which recovery step succeeded. Callers log a warning whenever it is not `"direct"`:
that is the cheapest available early warning for the day the structured-output contract stops
holding, and it makes the live gate's "the response was already a bare array" criterion observable
rather than a matter of inspection.

Only the array's **first** element is type-checked, so callers must guard each element before use —
otherwise a `null` element reaches `item.idx` and throws a raw `TypeError` out of `classifyRepos`,
breaking its never-throws contract.

A discriminated result, not `unknown[] | null`. `null` would collapse `classifier returned non-JSON`
and `classifier response is not an array` into one message — exactly the distinction needed while
validating a new provider — and the existing bare `.rejects.toThrow()` in `classify.test.ts:55-58`
would not catch the regression.

Extraction order:

1. Try `JSON.parse` on the trimmed string.
2. Else, extract the **first fenced code block anywhere** in the string (not only at position 0) and
   parse that. Handles `Here is the JSON:\n```json\n[...]\n``` `.
3. Else, slice from the first `[` to the last `]` and parse that.
4. A candidate is accepted **only** if it is an array that is empty or whose first element is a
   non-null, non-array object. This rule applies at **every** acceptance point, including the
   bracket slice — not just inside the unwrap branch below.
5. A non-array object is unwrapped only via the allowlist
   `["results","result","data","items","classifications"]`, and the unwrapped value must itself
   satisfy rule 4.
6. Otherwise `{ok:false, reason:"shape"}`; unparseable input is `reason:"parse"`.

Rule 4 is what makes the bracket-slice fallback safe. Without it, step 3 would slice `["Web"]` out of
a bare result object and hand it back as the result set — re-introducing the exact bug the allowlist
was added to prevent. It also means a wrapper under a *non*-allowlisted key can still be recovered by
step 3, which is desirable: the array-of-objects check, not the key name, is doing the real work.

The allowlist plus the element-type check exist because "the object's only array value" is not a
safe signal. A single-item batch answered as a bare object —
`{"idx":0,"description":"…","domain":"Other","platforms":["Web"]}` with `targets` omitted — has
exactly one array value, and unwrapping yields `["Web"]`. On the repo path
`classify-repo.ts:124`'s `typeof item.idx !== "number"` guard then drops it to an empty Map,
silently. On the post path it produces `classifier missing result for post id 1`, an error naming
the wrong problem.

An **empty array is a success**, not a falsy failure — implementations that test truthiness instead
of `ok` will regress here.

Both callers keep their current divergent behaviour: `classifyPosts` throws (with `reason` selecting
which of its two existing messages), `classifyRepos` warns and returns an empty Map. Callers add
per-item guards rather than blind-casting `unknown[]`; `classifyRepos` already has one at line 124,
`classifyPosts` needs one for `id`.

### 5.6 Stop silent catalog poisoning

Batching and the abort rule live in one exported, testable function in `classify-repo.ts`:

```ts
export async function classifyReposBatched(
    repos: RepoForClassification[], client: LlmClient, logger: BatchLogger,
): Promise<Map<number, RepoClassification> | null>   // null = abort, write nothing
```

not as a loop inside `runOnce` — a 170-line browser-I/O function cannot be tested, and this is the
code that decides whether a bad response reaches the published CSV.

It enforces three rules:

1. **Each batch is renumbered 0..k-1 and mapped back by offset.** `forClassifier` carries a *global*
   `idx`, so a second batch would arrive labelled 20–39; a model that renumbers from 0 would then
   overwrite batch 1's correct rows via `classMap.set`. Renumbering also keeps every prompt
   identical in shape to what §3 probed.
2. **Out-of-range indices are dropped**, so renumbering can only ever cause a visible short count.
3. **Any batch returning an empty Map aborts the run** (`null` → caller returns 1). A global
   `size === 0` check is not sufficient once there is more than one call: 40 repos where only the
   second batch fails still leaves `size === 20`, and those 20 rows get written as permanent
   fallbacks.

Total classification failure now writes nothing. The resolved repos are not yet in the CSV, so the
next 15-minute run simply re-resolves and re-classifies them — nothing is lost, and the alternative
is permanent `Other`/`Other`/`Library` rows in the published catalog that no later run revisits.

A *partial* result is still written, with the existing short-count warning (which moves from
`discover-repos.ts:215` into `classifyReposBatched`): most rows are correct, and discarding the
whole run over one missing entry would be worse than the fallbacks for that row.

Batching at 20 is itself a deliberate scope addition — today `discover-repos.ts` sends every resolved
repo in one call. Combined with the `finish_reason` guard it removes truncation as a corruption
route, and it bounds latency per call. Only the *constant* is shared: `REPO_BATCH_SIZE` is exported
from `classify-repo.ts` and imported by `reclassify.ts` in place of its local `BATCH_SIZE`, so the
two cannot drift. The `chunked()` helper itself is not shared — its `Promise<U[]>` signature fits
accumulate-into-a-Map badly.

Post classification (`classifyPosts`, line 115) stays unchunked — it fails loudly, so a truncated
response cannot corrupt anything.

### 5.7 Call-site migration

Each entry point replaces its `GEMINI_API_KEY` block with:

```ts
let client: LlmClient
try {
    client = makeLlmClient(process.env)
} catch (e) {
    logger.error("config", (e as Error).message)
    return 1
}
logger.info(`classifier: ${client.provider} (${client.model})`)
```

`discover-repos.ts`: `RunContext.geminiKey: string` → `RunContext.llm: LlmClient`, built once in
`main()` rather than per `runOnce()` iteration (clients are stateless). `main.ts`: client
construction moves out of the browser `try` so a bad `.env` fails before Chrome is touched.

Two mechanical items: the stale comment `// 6. Classify with Gemini (multi-facet)`
(`discover-repos.ts:203`), and — because `tsconfig.json` sets neither `noUnusedLocals` nor
`noUnusedParameters` — a manual check that no orphaned `geminiKey` survives in the `RunContext` type
or `runOnce`'s destructure. `npm run typecheck` will not catch it.

## 6. Files touched

| File | Change |
|---|---|
| `src/llm.ts` | **new** — interface, both clients, factory |
| `src/parse-json.ts` | **new** — `parseJsonArray`, replacing both `stripFences` copies |
| `src/classify.ts` | drop transport; item schema; `parseJsonArray`; still throws |
| `src/classify-repo.ts` | type rename; item schema from `schema.ts`; `parseJsonArray`; still warns + empty Map |
| `src/main.ts` | `makeLlmClient`; validation before browser connect |
| `src/discover-repos.ts` | `makeLlmClient`; `RunContext.llm`; zero-result guard; batch chunking; stale comment |
| `src/reclassify.ts` | `makeLlmClient` only; keeps its private `chunked()` |
| `src/tests/llm.test.ts` | **new** |
| `src/tests/parse-json.test.ts` | **new** |
| `src/tests/classify.test.ts`, `src/tests/classify-repo.test.ts` | type rename; failure-mode + unwrap cases |
| `docs/inceptionlabs-chat-completions.md` | **new** — mirrored vendor reference (§8, N9) |
| `.env.example`, `README.md`, `CLAUDE.md` | config + prose |
| `package.json` | add `"engines": {"node": ">=18"}` |

## 7. Testing

### 7.1 `src/tests/llm.test.ts` (new)

No network. `globalThis.fetch` stubbed with `vi.fn()`, restored in `afterEach`. **Every case passes
an explicit `env` object literal** — never `process.env`, never `vi.stubEnv`, never mutation — so
the suite is identical on the maintainer's laptop and on the mini-PC whose `.env` will eventually
say `LLM_PROVIDER=inception`.

Factory, asserted via `client.provider` / `client.model`:
- `{}` → `provider === "gemini"`, default model
- `{LLM_PROVIDER:"inception"}` → `provider === "inception"`, `model === "mercury-2"`
- **`{LLM_PROVIDER:""}` → gemini** (the B1 regression guard)
- `" Inception "` → normalized
- unknown → throws, message contains the value, truncated to 32 chars
- selected provider's key missing/blank → throws naming that key and provider
- the other provider's key being absent is not an error
- `GEMINI_MODEL` / `INCEPTION_MODEL` respected; blank falls back; `GEMINI_MODEL` has no effect when
  provider is inception
- `INCEPTION_API_KEY` fallback works; `INCEPTIONLABS_API_KEY` wins when both set
- keys are trimmed

Mercury client: URL, `Authorization: Bearer`, method, headers, `model`, single user message,
`temperature: 0.5`, and `response_format.json_schema.schema.type === "array"` when a schema is
passed; returns `choices[0].message.content`; throws on 401/500 with the status; throws on
`finish_reason: "length"`; throws on `{}`, `{choices:[]}`, non-string content, and `""` content;
timeout rejection is rewrapped with provider and model in the message.

Gemini client: `vi.mock("@google/generative-ai")` asserting `getGenerativeModel` receives the
resolved model id **and** `generationConfig: { responseMimeType: "application/json" }`. Nothing else
pins that config surviving the relocation of `makeGeminiClient`, and silently dropping it degrades
the default provider.

### 7.2 `src/tests/parse-json.test.ts` (new)

Bare array; fenced array with and without the `json` tag; uppercase fence tag; fence preceded by
prose; trailing prose after the fence; prose containing a stray `[` before the real payload;
`{"results":[…]}` unwrapped; `{"idx":0,…,"platforms":["Web"]}` **not** unwrapped (B4); array whose
head is a string or an array → `reason:"shape"`; object with no array → `reason:"shape"`; malformed
→ `reason:"parse"`; `[]` → `{ok:true, value:[]}`.

Note there is deliberately **no** "non-allowlisted wrapper key is rejected" case. Rule 4 above means
the bracket slice can recover `{"repos":[{…}]}`, and that is the intended behaviour — the
array-of-objects check, not the key name, is what makes it safe.

### 7.3 Existing tests

Type rename, plus one case each proving the divergent failure modes are **preserved** —
`classifyPosts` throws, `classifyRepos` returns an empty Map — and one case each showing a fenced
response now parses end to end.

### 7.4 Live gate before merge

`npm test` and `npm run typecheck` pass, plus a recorded live run:

- **Both** prompts, not just posts. The repo prompt is the one that fails silently, carries the full
  taxonomy, and produces nested arrays that interact with §5.5.
- Repo batch of **20** (the `BATCH_SIZE`), posts batch of 10.
- **3 consecutive runs each.** Batch classification is all-or-nothing per call, so 2-of-3 is a
  failure, not a pass.
- Pass criterion: every `idx`/`id` returned, `finish_reason: "stop"`, `Array.isArray` true before any
  unwrap fires, and all `domain`/`repo_type` values inside the `schema.ts` enums.
- Results appended to this spec.

§3 is the first execution of this gate (1 run of each, before chunking existed) and it passed.

## 8. Risks and rejected scope

- **Rate limits.** No retry/backoff is being added, so a 429 fails a run the way a Gemini error does
  today. Out of scope; worth a follow-up issue given the loop is unattended.
- **Classification drift.** Mercury classifies differently from Gemini — and, per §3, differently
  from itself run to run. Rows added before and after a switch will not be perfectly consistent.
  **There is no existing remedy for this.** An earlier draft claimed `npm run reclassify` could
  re-run the catalog under one model; that is false. `src/reclassify.ts` is a one-shot legacy
  7-column→v2 migration: it reads a `category` column that no longer exists, hard-fails at
  `copyFile(..., COPYFILE_EXCL)` once `data/github-repos.legacy.csv` exists, and writes
  `github-repos.v2.csv` for a manual `mv`. `CLAUDE.md` describes it misleadingly as "reclassify
  existing repos with updated prompts". Fixing it is out of scope here; the `CLAUDE.md` line gets a
  one-word correction and a real reclassifier is a follow-up.
- **Vendor doc drift.** §5.3's constants come from a URL. `docs/inceptionlabs-chat-completions.md`
  mirrors the reference page into the repo so the spec is auditable later.
- **Gemini has no timeout** (§5.3), deliberately.

## 9. Deployment

Default stays Gemini, so LilBeast (discover loop every 15 min, daily 10:00 ET publish) and every
existing clone keep working after a `git pull` with no `.env` edit.

Switching that host: add `LLM_PROVIDER=inception` and `INCEPTIONLABS_API_KEY` to `.env`, **and
remove any `LLM_MODEL` line** left from an older revision of this design, then restart the user
services.

One caveat for the runbook: `dotenv` never overwrites an already-set `process.env` variable, so if a
systemd unit ever gains `Environment=LLM_PROVIDER=…` it silently wins over `.env`. `dotenv` also
resolves `.env` from `process.cwd()`, which works today only because the units' `WorkingDirectory`
is the repo root. Pick one mechanism — `.env` — and say so in the README.
