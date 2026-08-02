# Switchable LLM Provider (Mercury 2 + Gemini) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let x-monitor classify with either Google Gemini 2.5 Flash or InceptionLabs Mercury 2, chosen by a `.env` variable, defaulting to Gemini so existing installs are unaffected.

**Architecture:** A new `src/llm.ts` owns all provider transport behind a `LlmClient` interface (`provider`, `model`, `classify(prompt, schema?)`). A new `src/parse-json.ts` owns response→array coercion, replacing two duplicated private `stripFences()` copies. `classify.ts` and `classify-repo.ts` keep only prompt building and result mapping, and each ships a JSON Schema describing its expected array. The three entry points call `makeLlmClient(process.env)` instead of reading `GEMINI_API_KEY` themselves.

**Tech Stack:** TypeScript (ESM, `.ts` import specifiers), Node 24 via `tsx` (no build step), Vitest, `@google/generative-ai` for Gemini, raw `fetch` for Inception.

**Spec:** `docs/superpowers/specs/2026-08-02-inception-mercury-provider-design.md` (rev 2)

## Global Constraints

- **Indentation: 1 tab = 4 spaces.** Every file in this repo.
- **Import specifiers include the `.ts` extension** (`from "./llm.ts"`), matching every existing import.
- **No new runtime dependencies.** `package.json` `dependencies` must be unchanged at the end.
- **`src/llm.ts` must never `import "dotenv/config"`** and must perform **no module-level env reads**. All env resolution happens inside `makeLlmClient` at call time.
- **Tests never read or mutate `process.env`** and never use `vi.stubEnv`. Every test passes an explicit `env` object literal.
- **Tests make no network calls.** `globalThis.fetch` is stubbed and restored.
- Default provider is **gemini**. A missing *or blank* `LLM_PROVIDER` resolves to gemini.
- Existing public behaviour that must not change: `classifyPosts` **throws** on an unusable response; `classifyRepos` **warns and returns an empty Map** — it must never throw.
- **Every task ends with a green tree.** Run these as *two separate commands* before each commit, so a failure is unambiguous:
  ```bash
  npm test
  npm run typecheck
  ```

**Task ordering is load-bearing.** Tasks are sequenced so `tsc` is green at every commit. This works because `LlmClient` is structurally assignable to the old `GeminiClient`: extra `provider`/`model` fields are fine on a non-fresh value, and `classify(prompt, schema?)` is assignable to `classify(prompt)` because the added parameter is optional. So the entry points can be migrated *before* `classify.ts` and `classify-repo.ts` change at all. Do not reorder.

---

### Task 1: `src/parse-json.ts` — response→array coercion

**Files:**
- Create: `src/parse-json.ts`
- Test: `src/tests/parse-json.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces, relied on by Tasks 7 and 8:
  - `export type ParseVia = "direct" | "fence" | "slice" | "unwrap"`
  - `export type ParsedArray = { ok: true; value: unknown[]; via: ParseVia } | { ok: false; reason: "parse" | "shape"; raw: string }`
  - `export function parseJsonArray(raw: string): ParsedArray`

**Why a discriminated result and not `unknown[] | null`:** `classifyPosts` today emits two distinct messages — `classifier returned non-JSON` and `classifier response is not an array`. Collapsing them loses exactly the signal needed while validating a new provider.

**Why `via`:** it makes "the model still emits a bare array" mechanically checkable in Task 10, and gives production an early warning the day the schema contract stops holding. Callers log a warning whenever it is not `"direct"`.

**The trap this task exists to avoid:** an array is accepted only when empty or when its **first element** is a non-null, non-array object — applied at *every* acceptance point, including the bracket slice. Without that, a single-repo response answered as a bare object (`{"idx":0,…,"platforms":["Web"]}`) gets mined for its `platforms` array and returns `["Web"]`.

- [ ] **Step 1: Write the failing test**

Create `src/tests/parse-json.test.ts`:

```ts
// src/tests/parse-json.test.ts
import { describe, it, expect } from "vitest"
import { parseJsonArray } from "../parse-json.ts"

const ok = (r: ReturnType<typeof parseJsonArray>) => {
    if (!r.ok) throw new Error(`expected ok, got ${r.reason}`)
    return r.value
}

describe("parseJsonArray", () => {
    it("parses a bare array of objects", () => {
        const r = parseJsonArray('[{"id":"1"}]')
        expect(ok(r)).toEqual([{ id: "1" }])
        if (r.ok) expect(r.via).toBe("direct")
    })

    it("treats an empty array as success", () => {
        const r = parseJsonArray("[]")
        expect(r.ok).toBe(true)
        expect(ok(r)).toEqual([])
    })

    it("parses a fenced array with a json tag", () => {
        const r = parseJsonArray('```json\n[{"id":"1"}]\n```')
        expect(ok(r)).toEqual([{ id: "1" }])
        if (r.ok) expect(r.via).toBe("fence")
    })

    it("parses a fenced array with no tag", () => {
        expect(ok(parseJsonArray('```\n[{"id":"1"}]\n```'))).toEqual([{ id: "1" }])
    })

    it("parses an uppercase JSON fence tag", () => {
        expect(ok(parseJsonArray('```JSON\n[{"id":"1"}]\n```'))).toEqual([{ id: "1" }])
    })

    it("parses a fence preceded by prose", () => {
        expect(ok(parseJsonArray('Here is the JSON array:\n\n```json\n[{"id":"1"}]\n```'))).toEqual([{ id: "1" }])
    })

    it("parses an array followed by trailing prose", () => {
        const r = parseJsonArray('[{"id":"1"}]\n\nHope this helps!')
        expect(ok(r)).toEqual([{ id: "1" }])
        if (r.ok) expect(r.via).toBe("slice")
    })

    it("finds the array when prose contains an earlier stray bracket", () => {
        expect(ok(parseJsonArray('Note: I used [Code, Video] as reference.\n[{"idx":0}]'))).toEqual([{ idx: 0 }])
    })

    it("unwraps a results wrapper", () => {
        const r = parseJsonArray('{"results":[{"id":"1"}]}')
        expect(ok(r)).toEqual([{ id: "1" }])
        if (r.ok) expect(r.via).toBe("unwrap")
    })

    it("unwraps a singular result wrapper", () => {
        expect(ok(parseJsonArray('{"result":[{"id":"1"}]}'))).toEqual([{ id: "1" }])
    })

    it("does NOT mine an incidental array out of a bare result object", () => {
        const r = parseJsonArray('{"idx":0,"description":"x","domain":"Other","platforms":["Web"]}')
        expect(r.ok).toBe(false)
        if (!r.ok) expect(r.reason).toBe("shape")
    })

    it("rejects an array whose head is not an object", () => {
        const r = parseJsonArray('["Web","CLI"]')
        expect(r.ok).toBe(false)
        if (!r.ok) expect(r.reason).toBe("shape")
    })

    it("rejects an array whose head is an array", () => {
        const r = parseJsonArray('[["a"],["b"]]')
        expect(r.ok).toBe(false)
        if (!r.ok) expect(r.reason).toBe("shape")
    })

    it("still returns arrays containing a null element (callers must guard)", () => {
        // Documents the contract Tasks 7 and 8 rely on: only the head is checked,
        // so per-element guards live in the callers.
        const r = parseJsonArray('[{"id":"1"},null,"x"]')
        expect(r.ok).toBe(true)
        expect(ok(r)).toHaveLength(3)
    })

    it("reports shape for an object with no usable array", () => {
        const r = parseJsonArray('{"error":"nope"}')
        expect(r.ok).toBe(false)
        if (!r.ok) expect(r.reason).toBe("shape")
    })

    it("reports parse for unparseable input", () => {
        const r = parseJsonArray("not json")
        expect(r.ok).toBe(false)
        if (!r.ok) expect(r.reason).toBe("parse")
    })

    it("carries the raw text on failure", () => {
        const r = parseJsonArray("not json")
        if (!r.ok) expect(r.raw).toBe("not json")
    })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- src/tests/parse-json.test.ts`
Expected: FAIL — `Cannot find module '../parse-json.ts'`

- [ ] **Step 3: Write the implementation**

Create `src/parse-json.ts`:

```ts
// src/parse-json.ts
//
// Coerces an LLM response into a JSON array of objects. Replaces the two
// private stripFences() copies that used to live in classify.ts and
// classify-repo.ts.
//
// Only the FIRST element is type-checked. Callers must guard each element
// before use — see classify.ts and classify-repo.ts.

export type ParseVia = "direct" | "fence" | "slice" | "unwrap"

export type ParsedArray =
    | { ok: true; value: unknown[]; via: ParseVia }
    | { ok: false; reason: "parse" | "shape"; raw: string }

/** Wrapper keys a model might use when it declines to emit a bare array. */
const UNWRAP_KEYS = ["results", "result", "data", "items", "classifications"]

/** Cap on bracket-slice attempts, so pathological input stays linear-ish. */
const MAX_SLICES = 5

function tryParse(s: string): unknown | undefined {
    try {
        return JSON.parse(s)
    } catch {
        return undefined
    }
}

/**
 * Accepts a value only if it is an array of objects (or empty), or an object
 * holding one under a known wrapper key. The array-of-objects rule is what
 * stops an incidental field array (e.g. "platforms": ["Web"]) from being
 * mistaken for the result set.
 */
function coerce(value: unknown): { value: unknown[]; unwrapped: boolean } | undefined {
    if (Array.isArray(value)) {
        if (value.length === 0) return { value, unwrapped: false }
        const head = value[0]
        if (typeof head === "object" && head !== null && !Array.isArray(head)) {
            return { value, unwrapped: false }
        }
        return undefined
    }
    if (typeof value !== "object" || value === null) return undefined
    const obj = value as Record<string, unknown>
    for (const key of UNWRAP_KEYS) {
        if (!(key in obj)) continue
        const inner = coerce(obj[key])
        if (inner) return { value: inner.value, unwrapped: true }
    }
    return undefined
}

/**
 * Candidates in order of trustworthiness: the whole response, then the first
 * fenced block anywhere in it, then [ ... ] slices anchored at each opening
 * bracket. Slicing from every "[" (not just the first) survives prose that
 * happens to contain a bracket before the real payload.
 */
function candidates(raw: string): Array<[Exclude<ParseVia, "unwrap">, string]> {
    const out: Array<[Exclude<ParseVia, "unwrap">, string]> = [["direct", raw.trim()]]

    const fence = /```[a-zA-Z]*\s*\n?([\s\S]*?)```/.exec(raw)
    if (fence?.[1]) out.push(["fence", fence[1].trim()])

    const last = raw.lastIndexOf("]")
    if (last !== -1) {
        let taken = 0
        for (let i = 0; i < last && taken < MAX_SLICES; i++) {
            if (raw[i] !== "[") continue
            taken++
            out.push(["slice", raw.slice(i, last + 1)])
        }
    }
    return out
}

export function parseJsonArray(raw: string): ParsedArray {
    let sawValidJson = false
    for (const [via, candidate] of candidates(raw)) {
        const parsed = tryParse(candidate)
        if (parsed === undefined) continue
        sawValidJson = true
        const coerced = coerce(parsed)
        if (coerced) {
            return { ok: true, value: coerced.value, via: coerced.unwrapped ? "unwrap" : via }
        }
    }
    return { ok: false, reason: sawValidJson ? "shape" : "parse", raw }
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npm test -- src/tests/parse-json.test.ts`
Expected: PASS, 17 tests.

- [ ] **Step 5: Verify and commit**

```bash
npm test
npm run typecheck
git add src/parse-json.ts src/tests/parse-json.test.ts
git commit -m "feat(llm): add parseJsonArray for tolerant response coercion"
```

---

### Task 2: `src/llm.ts` — provider interface, both clients, factory

**Files:**
- Create: `src/llm.ts`
- Test: `src/tests/llm.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces, relied on by Tasks 3–8:
  - `export type LlmProvider = "gemini" | "inception"`
  - `export interface JsonSchema { name: string; schema: Record<string, unknown> }`
  - `export interface LlmClient { readonly provider: LlmProvider; readonly model: string; classify(prompt: string, schema?: JsonSchema): Promise<string> }`
  - `export const DEFAULT_MODELS: Record<LlmProvider, string>`
  - `export function makeGeminiClient(apiKey: string, model: string): LlmClient`
  - `export function makeInceptionClient(apiKey: string, model: string): LlmClient`
  - `export function makeLlmClient(env: NodeJS.ProcessEnv): LlmClient`

**Why `provider` and `model` are on the interface:** `LlmClient` otherwise exposes one method, `@google/generative-ai` does its own transport, and a stubbed `fetch` observes nothing — so a factory test could not tell the providers apart, and an implementation returning the Mercury client for *both* would pass every assertion.

**Why `||` and not `??` in the resolver:** a blank `LLM_PROVIDER=` line copied from `.env.example` yields `""`. With `??` that reaches validation and throws, exiting 1 on all three entry points — on the mini-PC that is a systemd restart loop, not a degraded run.

- [ ] **Step 1: Write the failing test**

Create `src/tests/llm.test.ts`:

```ts
// src/tests/llm.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { makeLlmClient, makeInceptionClient, DEFAULT_MODELS } from "../llm.ts"

// vi.hoisted keeps the spy addressable without re-importing the mocked module.
// NOTE: afterEach uses clearAllMocks, not resetAllMocks — the latter would wipe
// this factory's return value and break every later test in the file.
const { getGenerativeModel } = vi.hoisted(() => ({
    getGenerativeModel: vi.fn(() => ({
        generateContent: vi.fn().mockResolvedValue({ response: { text: () => "[]" } }),
    })),
}))
vi.mock("@google/generative-ai", () => ({
    GoogleGenerativeAI: vi.fn(() => ({ getGenerativeModel })),
}))

const GEM = { GEMINI_API_KEY: "gem-key" }
const INC = { LLM_PROVIDER: "inception", INCEPTIONLABS_API_KEY: "inc-key" }

const reply = (content: string) =>
    new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }), { status: 200 })

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
})
afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
})

describe("makeLlmClient", () => {
    it("defaults to gemini when LLM_PROVIDER is absent", () => {
        const c = makeLlmClient({ ...GEM })
        expect(c.provider).toBe("gemini")
        expect(c.model).toBe(DEFAULT_MODELS.gemini)
    })

    it("defaults to gemini when LLM_PROVIDER is blank", () => {
        expect(makeLlmClient({ ...GEM, LLM_PROVIDER: "" }).provider).toBe("gemini")
    })

    it("defaults to gemini when LLM_PROVIDER is whitespace", () => {
        expect(makeLlmClient({ ...GEM, LLM_PROVIDER: "   " }).provider).toBe("gemini")
    })

    it("selects inception", () => {
        const c = makeLlmClient({ ...INC })
        expect(c.provider).toBe("inception")
        expect(c.model).toBe("mercury-2")
    })

    it("normalizes case and surrounding whitespace", () => {
        expect(makeLlmClient({ ...INC, LLM_PROVIDER: "  Inception  " }).provider).toBe("inception")
    })

    it("throws on an unknown provider, naming it", () => {
        expect(() => makeLlmClient({ LLM_PROVIDER: "openai" })).toThrow(/openai/)
    })

    it("echoes exactly 32 chars of an over-long provider value", () => {
        const long = "x".repeat(200)
        try {
            makeLlmClient({ LLM_PROVIDER: long })
            throw new Error("should have thrown")
        } catch (e) {
            const msg = (e as Error).message
            expect(msg).toContain("x".repeat(32))
            expect(msg).not.toContain("x".repeat(33))
        }
    })

    it("throws when the gemini key is missing", () => {
        expect(() => makeLlmClient({})).toThrow(/GEMINI_API_KEY.*LLM_PROVIDER=gemini/)
    })

    it("throws when the gemini key is blank", () => {
        expect(() => makeLlmClient({ GEMINI_API_KEY: "   " })).toThrow(/GEMINI_API_KEY/)
    })

    it("throws when the inception key is missing", () => {
        expect(() => makeLlmClient({ LLM_PROVIDER: "inception" })).toThrow(/INCEPTIONLABS_API_KEY.*LLM_PROVIDER=inception/)
    })

    it("does not require the other provider's key", () => {
        expect(() => makeLlmClient({ ...INC })).not.toThrow()
        expect(() => makeLlmClient({ ...GEM })).not.toThrow()
    })

    it("accepts INCEPTION_API_KEY as a fallback", () => {
        expect(makeLlmClient({ LLM_PROVIDER: "inception", INCEPTION_API_KEY: "alt" }).provider).toBe("inception")
    })

    it("prefers INCEPTIONLABS_API_KEY when both are set", async () => {
        fetchMock.mockResolvedValue(reply("[]"))
        await makeLlmClient({
            LLM_PROVIDER: "inception",
            INCEPTIONLABS_API_KEY: "primary",
            INCEPTION_API_KEY: "fallback",
        }).classify("P")
        expect(fetchMock.mock.calls[0][1].headers.authorization).toBe("Bearer primary")
    })

    it("trims the api key", async () => {
        fetchMock.mockResolvedValue(reply("[]"))
        await makeLlmClient({ LLM_PROVIDER: "inception", INCEPTIONLABS_API_KEY: "  k  " }).classify("P")
        expect(fetchMock.mock.calls[0][1].headers.authorization).toBe("Bearer k")
    })

    it("honours GEMINI_MODEL", () => {
        expect(makeLlmClient({ ...GEM, GEMINI_MODEL: "gemini-2.5-pro" }).model).toBe("gemini-2.5-pro")
    })

    it("falls back to the default when GEMINI_MODEL is blank", () => {
        expect(makeLlmClient({ ...GEM, GEMINI_MODEL: "  " }).model).toBe(DEFAULT_MODELS.gemini)
    })

    it("honours INCEPTION_MODEL", () => {
        expect(makeLlmClient({ ...INC, INCEPTION_MODEL: "mercury-2-mini" }).model).toBe("mercury-2-mini")
    })

    it("ignores GEMINI_MODEL when the provider is inception", () => {
        expect(makeLlmClient({ ...INC, GEMINI_MODEL: "gemini-2.5-pro" }).model).toBe("mercury-2")
    })
})

describe("gemini client construction", () => {
    it("passes the model and the JSON response mime type through", () => {
        makeLlmClient({ ...GEM, GEMINI_MODEL: "gemini-2.5-pro" })
        expect(getGenerativeModel).toHaveBeenCalledWith({
            model: "gemini-2.5-pro",
            generationConfig: { responseMimeType: "application/json" },
        })
    })
})

describe("inception client", () => {
    it("posts the documented request shape", async () => {
        fetchMock.mockResolvedValue(reply("[]"))
        await makeInceptionClient("k", "mercury-2").classify("PROMPT")

        const [url, init] = fetchMock.mock.calls[0]
        expect(url).toBe("https://api.inceptionlabs.ai/v1/chat/completions")
        expect(init.method).toBe("POST")
        expect(init.headers.authorization).toBe("Bearer k")
        const body = JSON.parse(init.body)
        expect(body.model).toBe("mercury-2")
        expect(body.messages).toEqual([{ role: "user", content: "PROMPT" }])
        expect(body.temperature).toBe(0.5)
        expect(body.response_format).toBeUndefined()
    })

    it("sends an array-rooted json_schema when one is supplied", async () => {
        fetchMock.mockResolvedValue(reply("[]"))
        await makeInceptionClient("k", "mercury-2").classify("P", {
            name: "Thing",
            schema: { type: "array", items: { type: "object" } },
        })
        const body = JSON.parse(fetchMock.mock.calls[0][1].body)
        expect(body.response_format.type).toBe("json_schema")
        expect(body.response_format.json_schema.name).toBe("Thing")
        expect(body.response_format.json_schema.strict).toBe(true)
        expect(body.response_format.json_schema.schema.type).toBe("array")
    })

    it("returns the message content", async () => {
        fetchMock.mockResolvedValue(reply('[{"id":"1"}]'))
        await expect(makeInceptionClient("k", "m").classify("P")).resolves.toBe('[{"id":"1"}]')
    })

    it("throws with the status on a 401", async () => {
        fetchMock.mockResolvedValue(new Response('{"error":"bad key"}', { status: 401 }))
        await expect(makeInceptionClient("k", "m").classify("P")).rejects.toThrow(/401/)
    })

    it("throws with the status on a 500", async () => {
        fetchMock.mockResolvedValue(new Response("boom", { status: 500 }))
        await expect(makeInceptionClient("k", "m").classify("P")).rejects.toThrow(/500/)
    })

    it("throws when the response is truncated", async () => {
        fetchMock.mockResolvedValue(
            new Response(JSON.stringify({ choices: [{ message: { content: '[{"id"' }, finish_reason: "length" }] }), { status: 200 }),
        )
        await expect(makeInceptionClient("k", "m").classify("P")).rejects.toThrow(/truncated/)
    })

    it("throws when there are no choices", async () => {
        fetchMock.mockResolvedValue(new Response(JSON.stringify({ choices: [] }), { status: 200 }))
        await expect(makeInceptionClient("k", "m").classify("P")).rejects.toThrow(/no content/)
    })

    it("throws on an empty body object", async () => {
        fetchMock.mockResolvedValue(new Response("{}", { status: 200 }))
        await expect(makeInceptionClient("k", "m").classify("P")).rejects.toThrow(/no content/)
    })

    it("throws when content is empty", async () => {
        fetchMock.mockResolvedValue(reply("   "))
        await expect(makeInceptionClient("k", "m").classify("P")).rejects.toThrow(/no content/)
    })

    it("throws when the body is not JSON", async () => {
        fetchMock.mockResolvedValue(new Response("<html>502</html>", { status: 200 }))
        await expect(makeInceptionClient("k", "m").classify("P")).rejects.toThrow(/non-JSON/)
    })

    it("rewraps a timeout with the provider and model", async () => {
        const err = new Error("The operation was aborted due to timeout")
        err.name = "TimeoutError"
        fetchMock.mockRejectedValue(err)
        await expect(makeInceptionClient("k", "mercury-2").classify("P")).rejects.toThrow(/inception request timed out.*mercury-2/)
    })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- src/tests/llm.test.ts`
Expected: FAIL — `Cannot find module '../llm.ts'`

- [ ] **Step 3: Write the implementation**

Create `src/llm.ts`:

```ts
// src/llm.ts
//
// All LLM provider transport. Two providers behind one interface, selected by
// LLM_PROVIDER in .env. Deliberately dependency-free for Inception: the API is
// OpenAI-compatible and we need exactly one POST.
//
// This module must never import "dotenv/config" and must never read env at
// module scope — entry points load dotenv, and makeLlmClient reads env when
// called so tests can inject their own.
import { GoogleGenerativeAI } from "@google/generative-ai"

export type LlmProvider = "gemini" | "inception"

/** Minimal JSON Schema envelope for providers that support structured output. */
export interface JsonSchema {
    name: string
    schema: Record<string, unknown>
}

export interface LlmClient {
    readonly provider: LlmProvider
    readonly model: string
    /** `schema` is advisory — providers that cannot use it ignore it. */
    classify(prompt: string, schema?: JsonSchema): Promise<string>
}

export const DEFAULT_MODELS: Record<LlmProvider, string> = {
    gemini: "gemini-2.5-flash",
    inception: "mercury-2",
}

const INCEPTION_URL = "https://api.inceptionlabs.ai/v1/chat/completions"
const INCEPTION_TIMEOUT_MS = 180_000

export function makeGeminiClient(apiKey: string, model: string): LlmClient {
    const genAI = new GoogleGenerativeAI(apiKey)
    const generative = genAI.getGenerativeModel({
        model,
        generationConfig: { responseMimeType: "application/json" },
    })
    return {
        provider: "gemini",
        model,
        async classify(prompt: string): Promise<string> {
            const result = await generative.generateContent(prompt)
            return result.response.text()
        },
    }
}

export function makeInceptionClient(apiKey: string, model: string): LlmClient {
    return {
        provider: "inception",
        model,
        async classify(prompt: string, schema?: JsonSchema): Promise<string> {
            let res: Response
            try {
                res = await fetch(INCEPTION_URL, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        accept: "application/json",
                        authorization: `Bearer ${apiKey}`,
                    },
                    body: JSON.stringify({
                        model,
                        messages: [{ role: "user", content: prompt }],
                        temperature: 0.5,
                        ...(schema
                            ? {
                                response_format: {
                                    type: "json_schema",
                                    json_schema: { name: schema.name, strict: true, schema: schema.schema },
                                },
                            }
                            : {}),
                    }),
                    signal: AbortSignal.timeout(INCEPTION_TIMEOUT_MS),
                })
            } catch (e) {
                const err = e as Error
                if (err.name === "TimeoutError" || err.name === "AbortError") {
                    throw new Error(
                        `inception request timed out after ${INCEPTION_TIMEOUT_MS / 1000}s (model=${model})`,
                    )
                }
                throw new Error(`inception request failed (model=${model}): ${err.message}`)
            }

            // Read once as text: a proxy can return HTML with a 200, and the
            // error messages below need the raw body.
            const text = await res.text()
            if (!res.ok) throw new Error(`inception ${res.status}: ${text.slice(0, 300)}`)

            let body: unknown
            try {
                body = JSON.parse(text)
            } catch {
                throw new Error(`inception returned a non-JSON body: ${text.slice(0, 300)}`)
            }

            const choice = (body as { choices?: Array<Record<string, unknown>> })?.choices?.[0]
            if (choice?.finish_reason === "length") {
                throw new Error(
                    `inception response truncated (finish_reason=length, model=${model}) — reduce the batch size`,
                )
            }
            const content = (choice?.message as { content?: unknown } | undefined)?.content
            if (typeof content !== "string" || content.trim() === "") {
                throw new Error(`inception returned no content: ${text.slice(0, 300)}`)
            }
            return content
        },
    }
}

/** First non-blank value among `names`, trimmed. */
function pick(env: NodeJS.ProcessEnv, ...names: string[]): string | undefined {
    for (const name of names) {
        const value = env[name]?.trim()
        if (value) return value
    }
    return undefined
}

export function makeLlmClient(env: NodeJS.ProcessEnv): LlmClient {
    // `||` not `??`: a blank LLM_PROVIDER= line must fall back to the default,
    // otherwise every entry point exits 1 and systemd restart-loops.
    const name = (env.LLM_PROVIDER ?? "").trim().toLowerCase() || "gemini"
    if (name !== "gemini" && name !== "inception") {
        // Truncated: a key pasted into the wrong variable must not reach journald.
        throw new Error(`unknown LLM_PROVIDER "${name.slice(0, 32)}" — expected "gemini" or "inception"`)
    }

    if (name === "gemini") {
        const key = pick(env, "GEMINI_API_KEY")
        if (!key) throw new Error("GEMINI_API_KEY required in .env when LLM_PROVIDER=gemini")
        return makeGeminiClient(key, pick(env, "GEMINI_MODEL") ?? DEFAULT_MODELS.gemini)
    }

    // INCEPTION_API_KEY is the name the vendor docs use; accept it as a fallback
    // so a new user following those docs works out of the box.
    const key = pick(env, "INCEPTIONLABS_API_KEY", "INCEPTION_API_KEY")
    if (!key) throw new Error("INCEPTIONLABS_API_KEY required in .env when LLM_PROVIDER=inception")
    return makeInceptionClient(key, pick(env, "INCEPTION_MODEL") ?? DEFAULT_MODELS.inception)
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npm test -- src/tests/llm.test.ts`
Expected: PASS, 29 tests.

- [ ] **Step 5: Verify and commit**

```bash
npm test
npm run typecheck
git add src/llm.ts src/tests/llm.test.ts
git commit -m "feat(llm): add LlmClient with gemini and inception providers"
```

---

### Task 3: `classifyReposBatched` — batching, index safety, and the abort rule

**Files:**
- Modify: `src/classify-repo.ts` (add exports at the end; do **not** touch `classifyRepos` yet)
- Test: `src/tests/classify-repo-batched.test.ts`

**Interfaces:**
- Consumes: `LlmClient` (Task 2); the existing `classifyRepos`, `RepoForClassification`.
- Produces, relied on by Tasks 5 and 6:
  - `export const REPO_BATCH_SIZE = 20`
  - `export interface BatchLogger { warn(message: string): void; error(scope: string, message: string): void }`
  - `export async function classifyReposBatched(repos, client: LlmClient, logger: BatchLogger): Promise<Map<number, RepoClassification> | null>` — **`null` means abort: the caller must not write anything.**

**This is the highest-stakes code in the change.** It exists as a separate exported function precisely so it can be tested; `runOnce` is a 170-line browser-I/O function and is not testable.

Three rules it enforces, each guarding the published catalog:

1. **Batches are renumbered.** `forClassifier` in `discover-repos.ts` carries a *global* `idx` (`resolved.map((r, i) => ({ idx: i, … }))`). Sending a second batch labelled 20–39 invites the model to renumber from 0, and `classMap.set(0…19)` would then silently **overwrite batch 1's correct rows**. Each batch is therefore renumbered 0..k-1 before the call — identical in shape to what was probed — and mapped back by offset afterwards.
2. **Out-of-range indices are dropped**, so a renumbering model can only ever cause a visible short count, never a cross-batch overwrite.
3. **A wholly-failed batch aborts the whole run** (`null`). After chunking, a global `size === 0` check is no longer sufficient: 40 repos where batch 2 fails entirely still yields `size === 20`, and the other 20 rows get written as permanent `Other`/`Other`/`Library`. Discard-and-retry is correct because nothing has been written yet — the next 15-minute run re-resolves.

- [ ] **Step 1: Write the failing test**

Create `src/tests/classify-repo-batched.test.ts`:

```ts
// src/tests/classify-repo-batched.test.ts
import { describe, it, expect, vi } from "vitest"
import { classifyReposBatched, REPO_BATCH_SIZE, type BatchLogger } from "../classify-repo.ts"
import type { LlmClient } from "../llm.ts"
import type { RepoForClassification } from "../classify-repo.ts"

const mkRepos = (n: number, from = 0): RepoForClassification[] =>
    Array.from({ length: n }, (_, i) => ({
        idx: from + i,
        owner: "acme",
        name: `repo-${from + i}`,
        ghDescription: "d",
        language: "Python",
        topics: [],
        tweetText: "",
    }))

const row = (idx: number) => ({
    idx,
    description: "d",
    domain: "Other",
    subdomain: "Other",
    repo_type: "Library",
    platforms: [],
    targets: [],
    is_resource_list: false,
})

/** Answers every batch with locally-numbered rows 0..k-1, like a real model. */
const localNumbering = (): LlmClient => ({
    provider: "inception",
    model: "mercury-2",
    classify: vi.fn(async (prompt: string) => {
        const count = (prompt.match(/"idx":/g) ?? []).length
        return JSON.stringify(Array.from({ length: count }, (_, i) => row(i)))
    }),
})

const mkLogger = (): BatchLogger & { warns: string[]; errors: string[] } => {
    const warns: string[] = []
    const errors: string[] = []
    return { warns, errors, warn: (m) => warns.push(m), error: (_s, m) => errors.push(m) }
}

describe("classifyReposBatched", () => {
    it("splits into batches of REPO_BATCH_SIZE", async () => {
        const client = localNumbering()
        await classifyReposBatched(mkRepos(25), client, mkLogger())
        expect(client.classify).toHaveBeenCalledTimes(2)
    })

    it("maps a locally-numbered second batch back onto global indices", async () => {
        const out = await classifyReposBatched(mkRepos(25), localNumbering(), mkLogger())
        expect(out).not.toBeNull()
        expect(out!.size).toBe(25)
        // The failure this guards: without remapping, 20-24 would be missing and
        // 0-4 would have been overwritten by the second batch.
        for (let i = 0; i < 25; i++) expect(out!.has(i)).toBe(true)
    })

    it("preserves non-zero starting indices", async () => {
        const out = await classifyReposBatched(mkRepos(5, 100), localNumbering(), mkLogger())
        expect([...out!.keys()].sort((a, b) => a - b)).toEqual([100, 101, 102, 103, 104])
    })

    it("drops out-of-range indices instead of trusting them", async () => {
        const client: LlmClient = {
            provider: "inception",
            model: "mercury-2",
            classify: vi.fn().mockResolvedValue(JSON.stringify([row(0), row(999)])),
        }
        const out = await classifyReposBatched(mkRepos(2), client, mkLogger())
        expect([...out!.keys()]).toEqual([0])
    })

    it("aborts with null when a batch returns nothing", async () => {
        const client: LlmClient = {
            provider: "inception",
            model: "mercury-2",
            classify: vi.fn()
                .mockResolvedValueOnce(JSON.stringify(Array.from({ length: 20 }, (_, i) => row(i))))
                .mockResolvedValueOnce("not json"),
        }
        const logger = mkLogger()
        const out = await classifyReposBatched(mkRepos(25), client, logger)
        expect(out).toBeNull()
        expect(logger.errors.join(" ")).toMatch(/0\/5/)
    })

    it("warns but returns a map on a partial batch", async () => {
        const client: LlmClient = {
            provider: "inception",
            model: "mercury-2",
            classify: vi.fn().mockResolvedValue(JSON.stringify([row(0)])),
        }
        const logger = mkLogger()
        const out = await classifyReposBatched(mkRepos(3), client, logger)
        expect(out!.size).toBe(1)
        expect(logger.warns.join(" ")).toMatch(/1\/3/)
    })

    it("returns an empty map without calling the model for an empty input", async () => {
        const client = localNumbering()
        const out = await classifyReposBatched([], client, mkLogger())
        expect(out).toEqual(new Map())
        expect(client.classify).not.toHaveBeenCalled()
    })

    it("exports a batch size matching reclassify's", () => {
        expect(REPO_BATCH_SIZE).toBe(20)
    })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- src/tests/classify-repo-batched.test.ts`
Expected: FAIL — `classifyReposBatched` is not exported from `../classify-repo.ts`.

- [ ] **Step 3: Append the implementation to `src/classify-repo.ts`**

Add at the top of the file, next to the other imports:

```ts
import type { LlmClient } from "./llm.ts"
```

Add at the end of the file:

```ts
/** Shared by discover-repos.ts and reclassify.ts — these must not drift. */
export const REPO_BATCH_SIZE = 20

/** Structural subset of Logger, so this module stays independent of log.ts. */
export interface BatchLogger {
    warn(message: string): void
    error(scope: string, message: string): void
}

/**
 * Classifies repos in batches, renumbering each batch 0..k-1 so the model never
 * sees indices it might "helpfully" renormalise, then mapping results back onto
 * the caller's global indices.
 *
 * Returns null when any batch comes back completely empty — the caller MUST NOT
 * write anything in that case. Nothing has been persisted yet, so the next run
 * simply re-resolves; writing fallback rows instead would pin them permanently
 * via loadExistingUrls.
 */
export async function classifyReposBatched(
    repos: RepoForClassification[],
    client: LlmClient,
    logger: BatchLogger,
): Promise<Map<number, RepoClassification> | null> {
    const out = new Map<number, RepoClassification>()
    for (let start = 0; start < repos.length; start += REPO_BATCH_SIZE) {
        const batch = repos.slice(start, start + REPO_BATCH_SIZE)
        const local = batch.map((repo, i) => ({ ...repo, idx: i }))
        const partial = await classifyRepos(local, client)
        if (partial.size === 0) {
            logger.error(
                "classify",
                `classifier returned 0/${batch.length} for the batch at offset ${start}; skipping CSV write so the next run can retry`,
            )
            return null
        }
        for (const [localIdx, classification] of partial) {
            if (localIdx < 0 || localIdx >= batch.length) continue
            out.set(batch[localIdx].idx, classification)
        }
    }
    if (out.size < repos.length) {
        logger.warn(`classifier returned ${out.size}/${repos.length} entries; using fallbacks for missing rows`)
    }
    return out
}
```

- [ ] **Step 4: Run the tests**

```bash
npm test -- src/tests/classify-repo-batched.test.ts
```
Expected: PASS, 8 tests.

- [ ] **Step 5: Verify and commit**

```bash
npm test
npm run typecheck
git add src/classify-repo.ts src/tests/classify-repo-batched.test.ts
git commit -m "feat(classify-repo): add batched classification with index remapping and abort-on-empty"
```

---

### Task 4: Migrate `src/main.ts`

**Files:**
- Modify: `src/main.ts` (line 7 import; lines 88–92 key check; line 117 client construction)

**Interfaces:**
- Consumes: `makeLlmClient`, `LlmClient` (Task 2).
- Produces: nothing new.

`classifyPosts` still declares `client: GeminiClient` at this point. An `LlmClient` is structurally assignable to it, so this compiles.

- [ ] **Step 1: Change the import on line 7**

```ts
import { classifyPosts } from "./classify.ts"
import { makeLlmClient, type LlmClient } from "./llm.ts"
```

- [ ] **Step 2: Replace the key check at lines 88–92**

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

Keep it exactly where the old `GEMINI_API_KEY` check was — before `connectBrowser` — so a bad `.env` fails before Chrome is touched.

- [ ] **Step 3: Delete the old construction at line 117**

Remove `const client = makeGeminiClient(geminiKey)`. The `classifyPosts(feedPosts, opts.subject, client)` call below now uses the client from Step 2.

- [ ] **Step 4: Verify**

```bash
npm test
npm run typecheck
grep -n "geminiKey\|makeGeminiClient" src/main.ts
```
Expected: both green; no grep output.

- [ ] **Step 5: Commit**

```bash
git add src/main.ts
git commit -m "refactor(main): select the classifier via makeLlmClient"
```

---

### Task 5: Migrate `src/reclassify.ts`

**Files:**
- Modify: `src/reclassify.ts` (line 15 import; line 38 `BATCH_SIZE`; lines 78–79 key check; lines 116–118)

**Interfaces:**
- Consumes: `makeLlmClient`, `LlmClient` (Task 2); `REPO_BATCH_SIZE` (Task 3).
- Produces: nothing new.

`reclassify.ts` is a one-shot legacy migration script that currently hard-fails on its own backup guard. It is migrated for consistency and to keep the tree green — do **not** fix or modernise it here.

- [ ] **Step 1: Change the import on line 15**

```ts
import { makeLlmClient, type LlmClient } from "./llm.ts"
```

and extend the existing `classify-repo.ts` import to pull in the shared constant:

```ts
import { classifyRepos, REPO_BATCH_SIZE, type RepoForClassification } from "./classify-repo.ts"
```

- [ ] **Step 2: Delete the local `BATCH_SIZE` on line 38**

Remove `const BATCH_SIZE = 20` and replace every use of `BATCH_SIZE` in this file with `REPO_BATCH_SIZE`. The two must not drift.

- [ ] **Step 3: Replace the key check at lines 78–79**

```ts
    let client: LlmClient
    try {
        client = makeLlmClient(process.env)
    } catch (e) {
        logger.error("config", (e as Error).message)
        return 1
    }
```

- [ ] **Step 4: Delete the old construction at line 117 and update the log line**

Remove `const client = makeGeminiClient(geminiKey)`, and change the line after it to:

```ts
    logger.info(`classifying in batches of ${REPO_BATCH_SIZE} via ${client.provider} (${client.model})`)
```

- [ ] **Step 5: Verify and commit**

```bash
npm test
npm run typecheck
grep -n "geminiKey\|makeGeminiClient\|BATCH_SIZE" src/reclassify.ts
```
Expected: both green; grep shows only `REPO_BATCH_SIZE` uses.

```bash
git add src/reclassify.ts
git commit -m "refactor(reclassify): select the classifier via makeLlmClient"
```

---

### Task 6: Migrate `discover-repos.ts` and stop silent catalog poisoning

**Files:**
- Modify: `src/discover-repos.ts` (line 8 import; line 15 import; line 89 `RunContext`; line 94 destructure; lines 112–115; lines 203–217; lines 272–277)

**Interfaces:**
- Consumes: `makeLlmClient`, `LlmClient` (Task 2); `classifyReposBatched` (Task 3).
- Produces: nothing new.

- [ ] **Step 1: Update imports (lines 8 and 15)**

```ts
import { classifyPosts } from "./classify.ts"
import { makeLlmClient, type LlmClient } from "./llm.ts"
```

```ts
import { classifyReposBatched, type RepoForClassification } from "./classify-repo.ts"
```

(`classifyRepos` is no longer imported here — the batched wrapper calls it.)

- [ ] **Step 2: Change `RunContext` (line 89) and the destructure (line 94)**

Replace `geminiKey: string` with `llm: LlmClient` in the interface, and `geminiKey` with `llm` in the destructure on line 94.

- [ ] **Step 3: Use the injected client for post classification (lines 112–115)**

```ts
        // 2. Classify
        logger.info(`classifying against "${opts.subject}" via ${llm.provider} (${llm.model})`)
        const classifications = await classifyPosts(feedPosts, opts.subject, llm)
```

Delete the `const client = makeGeminiClient(geminiKey)` line.

- [ ] **Step 4: Replace lines 203–217 (comment, classify call, and the old warning)**

The existing block is the `// 6. Classify with Gemini (multi-facet)` comment, the `forClassifier` construction, the `classifyRepos` call, and the `if (classMap.size < forClassifier.length)` warning. Keep the `forClassifier` construction exactly as-is; replace the comment, the call, and the warning with:

```ts
        // 6. Classify repos (multi-facet, batched)
```

```ts
        const classMap = await classifyReposBatched(forClassifier, llm, logger)
        if (classMap === null) return 1
```

The short-count warning now lives inside `classifyReposBatched`, so it must **not** be restated here — leaving the old `if (classMap.size < …)` block would duplicate it.

- [ ] **Step 5: Build the client once in `main()` (lines 272–277)**

```ts
    let llm: LlmClient
    try {
        llm = makeLlmClient(process.env)
    } catch (e) {
        logger.error("config", (e as Error).message)
        return 1
    }
    logger.info(`classifier: ${llm.provider} (${llm.model})`)

    const cdpUrl = process.env.CDP_URL ?? "http://localhost:9222"
    const ghToken = process.env.GITHUB_TOKEN
    const ctx: RunContext = { opts, rootDir, csvPath, logger, cdpUrl, llm, ghToken }
```

Built once outside the `while (true)` loop — the clients are stateless.

- [ ] **Step 6: Verify**

`tsconfig.json` sets neither `noUnusedLocals` nor `noUnusedParameters`, so a leftover `geminiKey` will **not** fail typecheck. Check by hand:

```bash
npm test
npm run typecheck
grep -n "geminiKey\|makeGeminiClient" src/discover-repos.ts
```
Expected: both green; no grep output.

- [ ] **Step 7: Commit**

```bash
git add src/discover-repos.ts
git commit -m "fix(discover): switchable classifier, batched repo classification, no CSV write on total failure"
```

---

### Task 7: Move `classify-repo.ts` onto `LlmClient` + `parseJsonArray`

**Files:**
- Modify: `src/classify-repo.ts` (line 2 import; delete `stripFences` at 77–81; rewrite the parse block at 110–127)
- Modify: `src/tests/classify-repo.test.ts`

**Interfaces:**
- Consumes: `LlmClient`, `JsonSchema` (Task 2); `parseJsonArray` (Task 1); `DOMAINS`, `REPO_TYPES`, `PLATFORMS`, `TARGETS` (existing `src/schema.ts`).
- Produces: `classifyRepos(repos, client: LlmClient)`.

**Critical:** `classifyRepos` must keep warning and returning an **empty Map** rather than throwing. Task 3's `classifyReposBatched` converts an empty Map into the abort signal; if this function throws instead, the abort path is bypassed and the error escapes to `runOnce`'s catch.

- [ ] **Step 1: Update the test file**

In `src/tests/classify-repo.test.ts`, replace the `GeminiClient` import on line 4 with:

```ts
import type { LlmClient } from "../llm.ts"
```

Change every `const client: GeminiClient = {` to `const client: LlmClient = {` and give each mock `provider: "gemini", model: "test",`. Then append (note `mkRepo` takes `idx` first, and the existing tests all use `0`):

```ts
it("builds an array-rooted schema carrying the taxonomy enums", async () => {
    const client: LlmClient = { provider: "inception", model: "mercury-2", classify: vi.fn().mockResolvedValue("[]") }
    await classifyRepos([mkRepo(0, "a", "b")], client)
    const schema = (client.classify as ReturnType<typeof vi.fn>).mock.calls[0][1]
    expect(schema.schema.type).toBe("array")
    expect(schema.schema.items.properties.domain.enum).toContain("Other")
    expect(schema.schema.items.properties.platforms.items.enum.length).toBeGreaterThan(0)
})

it("recovers a prose-prefixed fenced array", async () => {
    const client: LlmClient = {
        provider: "inception",
        model: "mercury-2",
        classify: vi.fn().mockResolvedValue(
            'Sure, here you go:\n```json\n[{"idx":0,"description":"d","domain":"Other","subdomain":"Other","repo_type":"Library","platforms":[],"targets":[],"is_resource_list":false}]\n```',
        ),
    }
    const out = await classifyRepos([mkRepo(0, "a", "b")], client)
    expect(out.get(0)?.domain).toBe("Other")
})

it("skips a null element instead of throwing", async () => {
    const client: LlmClient = {
        provider: "inception",
        model: "mercury-2",
        classify: vi.fn().mockResolvedValue(
            '[{"idx":0,"description":"d","domain":"Other","subdomain":"Other","repo_type":"Library","platforms":[],"targets":[],"is_resource_list":false},null]',
        ),
    }
    const out = await classifyRepos([mkRepo(0, "a", "b")], client)
    expect(out.size).toBe(1)
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- src/tests/classify-repo.test.ts`
Expected: FAIL — the schema assertion (`calls[0][1]` is `undefined`) and the null-element case (`TypeError: Cannot read properties of null`).

- [ ] **Step 3: Edit `src/classify-repo.ts`**

Replace the `import type { GeminiClient } from "./classify.ts"` on line 2 with:

```ts
import type { JsonSchema, LlmClient } from "./llm.ts"
import { parseJsonArray } from "./parse-json.ts"
```

(The `import type { LlmClient } from "./llm.ts"` added in Task 3 is now redundant — merge them into the single line above.)

After the `const TARGET_SET = ...` line, add:

```ts
const REPO_SCHEMA: JsonSchema = {
    name: "RepoClassifications",
    schema: {
        type: "array",
        items: {
            type: "object",
            properties: {
                idx: { type: "number" },
                description: { type: "string" },
                domain: { type: "string", enum: [...DOMAINS] },
                // subdomain is domain-dependent, so it cannot be a flat enum;
                // coerce() validates it against SUBDOMAINS_BY_DOMAIN.
                subdomain: { type: "string" },
                repo_type: { type: "string", enum: [...REPO_TYPES] },
                platforms: { type: "array", items: { type: "string", enum: [...PLATFORMS] } },
                targets: { type: "array", items: { type: "string", enum: [...TARGETS] } },
                is_resource_list: { type: "boolean" },
            },
            required: [
                "idx", "description", "domain", "subdomain",
                "repo_type", "platforms", "targets", "is_resource_list",
            ],
            additionalProperties: false,
        },
    },
}
```

Delete `stripFences` (lines 77–81). Change the `client: GeminiClient` parameter to `client: LlmClient`. Replace lines 110–127 with:

```ts
    const raw = await client.classify(buildPrompt(repos), REPO_SCHEMA)
    const parsed = parseJsonArray(raw)
    if (!parsed.ok) {
        const what = parsed.reason === "parse" ? "failed to parse response" : "response was not an array"
        console.warn(`classifyRepos: ${what}: ${raw.slice(0, 200)}`)
        return new Map()
    }
    if (parsed.via !== "direct") {
        // Early warning that the structured-output contract has stopped holding.
        console.warn(`classifyRepos: recovered the array via "${parsed.via}" rather than a bare response`)
    }
    const out = new Map<number, RepoClassification>()
    for (const entry of parsed.value) {
        // parseJsonArray only type-checks the head, so guard every element.
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue
        const item = entry as Partial<RawClassification>
        if (typeof item.idx !== "number") continue
        out.set(item.idx, coerce(item as RawClassification))
    }
    return out
```

- [ ] **Step 4: Verify and commit**

```bash
npm test
npm run typecheck
git add src/classify-repo.ts src/tests/classify-repo.test.ts
git commit -m "refactor(classify-repo): move onto LlmClient with an enum-typed schema"
```

---

### Task 8: Move `classify.ts` onto `LlmClient` + `parseJsonArray`

**Files:**
- Modify: `src/classify.ts` (delete lines 1–21 transport and 41–47 `stripFences`; rewrite the parse block at 54–67)
- Modify: `src/tests/classify.test.ts`

**Interfaces:**
- Consumes: `LlmClient`, `JsonSchema` (Task 2); `parseJsonArray` (Task 1).
- Produces: `classify.ts` no longer exports `GeminiClient` or `makeGeminiClient`. This is the last task that can remove them — every other consumer is already migrated.

- [ ] **Step 1: Update `src/tests/classify.test.ts`**

Change line 3 to:

```ts
import { classifyPosts } from "../classify.ts"
import type { LlmClient } from "../llm.ts"
```

Change every `const client: GeminiClient = {` to `const client: LlmClient = {` and give each mock `provider: "gemini", model: "test",`. Then append:

```ts
it("passes an array-rooted schema to the client", async () => {
    const client: LlmClient = {
        provider: "inception",
        model: "mercury-2",
        classify: vi.fn().mockResolvedValue('[{"id":"1","matched":true,"reasoning":"y"}]'),
    }
    await classifyPosts([mkPost("1", "ai")], "AI", client)
    const schema = (client.classify as ReturnType<typeof vi.fn>).mock.calls[0][1]
    expect(schema.schema.type).toBe("array")
    expect(schema.schema.items.required).toContain("matched")
})

it("recovers an array wrapped in prose and a fence", async () => {
    const client: LlmClient = {
        provider: "inception",
        model: "mercury-2",
        classify: vi.fn().mockResolvedValue('Sure!\n```json\n[{"id":"1","matched":true,"reasoning":"y"}]\n```'),
    }
    const result = await classifyPosts([mkPost("1", "ai")], "AI", client)
    expect(result.get("1")?.matched).toBe(true)
})

it("skips a null element rather than throwing a TypeError", async () => {
    const client: LlmClient = {
        provider: "inception",
        model: "mercury-2",
        classify: vi.fn().mockResolvedValue('[{"id":"1","matched":true,"reasoning":"y"},null]'),
    }
    const result = await classifyPosts([mkPost("1", "ai")], "AI", client)
    expect(result.get("1")?.matched).toBe(true)
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- src/tests/classify.test.ts`
Expected: FAIL — the schema assertion, and the null case throwing `TypeError`.

- [ ] **Step 3: Rewrite `src/classify.ts`**

Replace lines 1–21 (imports, `GeminiClient`, `makeGeminiClient`) with:

```ts
// src/classify.ts
import type { JsonSchema, LlmClient } from "./llm.ts"
import { parseJsonArray } from "./parse-json.ts"
import type { Classification, Post } from "./types.ts"

const POST_SCHEMA: JsonSchema = {
    name: "PostClassifications",
    schema: {
        type: "array",
        items: {
            type: "object",
            properties: {
                id: { type: "string" },
                matched: { type: "boolean" },
                reasoning: { type: "string" },
            },
            required: ["id", "matched", "reasoning"],
            additionalProperties: false,
        },
    },
}
```

Delete `stripFences` (old lines 41–47). Change the `client: GeminiClient` parameter to `client: LlmClient`. Replace the body from `const raw = ...` through the end of the `for (const item of parsed)` loop with:

```ts
    const raw = await client.classify(buildPrompt(posts, subject), POST_SCHEMA)
    const parsed = parseJsonArray(raw)
    if (!parsed.ok) {
        throw new Error(
            parsed.reason === "parse"
                ? `classifier returned non-JSON: ${raw.slice(0, 200)}`
                : `classifier response is not an array: ${raw.slice(0, 200)}`,
        )
    }
    if (parsed.via !== "direct") {
        console.warn(`classifyPosts: recovered the array via "${parsed.via}" rather than a bare response`)
    }
    const byId = new Map<string, Classification>()
    for (const entry of parsed.value) {
        // parseJsonArray only type-checks the head, so guard every element.
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue
        const item = entry as Partial<ClassifyResponseItem>
        if (typeof item.id !== "string") continue
        byId.set(item.id, { matched: !!item.matched, reasoning: String(item.reasoning ?? ""), subject })
    }
```

Leave the trailing `for (const p of posts)` missing-id check exactly as it is.

- [ ] **Step 4: Verify the whole surface is gone**

```bash
npm test
npm run typecheck
grep -rn "geminiKey\|makeGeminiClient\|GeminiClient" src/
```
Expected: both green, and **no grep output at all** — those three identifiers should no longer exist anywhere in `src/`.

- [ ] **Step 5: Commit**

```bash
git add src/classify.ts src/tests/classify.test.ts
git commit -m "refactor(classify): move post classification onto LlmClient"
```

---

### Task 9: Configuration, docs, and the mirrored vendor reference

**Files:**
- Modify: `.env.example`, `README.md`, `CLAUDE.md`, `package.json`
- Create: `docs/inceptionlabs-chat-completions.md`

**Read each file before editing it** and apply these as targeted edits, not wholesale rewrites — an undocumented variable must not be silently dropped.

- [ ] **Step 1: Add to `.env.example`**

Current contents are `X_USERNAME`, `X_PASSWORD`, `GEMINI_API_KEY`, `CDP_URL`, `GITHUB_TOKEN`. Insert above the `GEMINI_API_KEY=` line:

```bash
# Which LLM classifies posts and repos: gemini | inception  (default: gemini)
LLM_PROVIDER=gemini
```

and below it:

```bash
# Required when LLM_PROVIDER=inception
INCEPTIONLABS_API_KEY=

# Optional model overrides (defaults: gemini-2.5-flash / mercury-2)
GEMINI_MODEL=
INCEPTION_MODEL=
```

- [ ] **Step 2: Update the `README.md` environment table**

Replace the `| `GEMINI_API_KEY` | yes | Google Gemini API key |` row with:

```markdown
| `LLM_PROVIDER` | no | `gemini` (default) or `inception` |
| `GEMINI_API_KEY` | if provider=gemini | Google Gemini API key |
| `INCEPTIONLABS_API_KEY` | if provider=inception | InceptionLabs API key (`INCEPTION_API_KEY` also accepted) |
| `GEMINI_MODEL` | no | Override the Gemini model (default `gemini-2.5-flash`) |
| `INCEPTION_MODEL` | no | Override the Inception model (default `mercury-2`) |
```

Add directly beneath the table:

```markdown
Configure the provider through `.env` only. `dotenv` never overwrites a variable that is already
set in the environment, so a `systemd` `Environment=` line would silently win over `.env`; and it
resolves `.env` relative to the working directory, so services must run with the repo root as their
`WorkingDirectory`.
```

In the sentence above the table, change "the single source used by both the Gemini prompts and the TypeScript types" to "…used by both the classifier prompts and the TypeScript types".

- [ ] **Step 3: Update `CLAUDE.md`**

Apply the same table rows as Step 2. In the Architecture paragraph, change "classifies posts with Gemini 2.5 Flash" to "classifies posts with Gemini 2.5 Flash or InceptionLabs Mercury 2 (selected by `LLM_PROVIDER`)". Change the `classify.ts` bullet to "Provider-agnostic prompt building and parsing; transport lives in `llm.ts`", and add:

```markdown
- `llm.ts` — Provider transport: `LlmClient` interface, Gemini and Inception clients, and `makeLlmClient(env)` which picks one from `LLM_PROVIDER`
- `parse-json.ts` — Coerces an LLM response into a JSON array, tolerating fences and prose
```

Correct the `npm run reclassify` comment, which currently oversells it:

```markdown
# One-shot legacy CSV migration (NOT a general re-classifier — it reads the old 7-column schema)
npm run reclassify
```

- [ ] **Step 4: Add the Node floor to `package.json`**

`AbortSignal.timeout` is now load-bearing in an open-source project with no stated floor. Add as a sibling of `"scripts"`:

```json
"engines": { "node": ">=20" },
```

`>=20` rather than `>=18`: Node 18 is end-of-life, and 20 is the oldest release this has any chance of having been exercised on. Do not touch `dependencies`.

- [ ] **Step 5: Mirror the vendor reference**

Fetch `https://docs.inceptionlabs.ai/api-reference/chat/create-a-chat-completion.md` and save it to `docs/inceptionlabs-chat-completions.md`, prefixed with a line giving the source URL and retrieval date (2026-08-02). Every constant in `llm.ts` — the endpoint path, the 0.5–1.0 temperature range, the 16384 `max_tokens` default — currently rests on an unarchived URL.

- [ ] **Step 6: Verify and commit**

```bash
npm test
npm run typecheck
git add .env.example README.md CLAUDE.md package.json docs/inceptionlabs-chat-completions.md
git commit -m "docs: document LLM_PROVIDER switching and mirror the Inception API reference"
```

---

### Task 10: Live verification gate

**Files:**
- Modify: `docs/superpowers/specs/2026-08-02-inception-mercury-provider-design.md` (append results to §3)

Unit tests cannot settle whether Mercury honours the array-rooted schema under real load, and **they cannot settle whether it echoes global indices** — the question B1's remapping defends against. This gate is required before the branch is done.

**If any check fails: stop and report.** Do not relax the criterion, and do not merge. The default provider is Gemini, so a failed gate costs nothing except the Inception path staying unverified.

- [ ] **Step 1: Confirm the default path is untouched**

```bash
npm test
npm run typecheck
```
Expected: full suite green.

- [ ] **Step 2: Verify Gemini still works end to end**

With the existing `.env` (no `LLM_PROVIDER` line, or `LLM_PROVIDER=gemini`):

```bash
npm run discover -- --max-posts 10 --top-comments 3 --timer 0
```

Expected: the log line `classifier: gemini (gemini-2.5-flash)`, and **at least one repo classified** — `--max-posts 3` may resolve zero repos and never exercise the repo path at all. If zero repos resolve, re-run with a larger `--max-posts` until at least one does. This backward-compatibility check matters more than the new provider working.

- [ ] **Step 3: Run the Mercury gate**

Write a throwaway script in the scratchpad directory that imports `makeLlmClient`, `classifyPosts`, and `classifyReposBatched` directly. It needs `import "dotenv/config"` at the top to source the key, and it must build a **fresh client per call** if it reuses `Response` fixtures anywhere.

Run, **three consecutive times each**:

- `classifyPosts` over 10 real posts from a recent `data/YYYY-MM-DD/*.json`
- `classifyReposBatched` over **40** real rows from `data/github-repos.csv` — 40, not 20, so it crosses a batch boundary. This is the only check that exercises the index remapping.

with `env` = `{ LLM_PROVIDER: "inception", INCEPTIONLABS_API_KEY: <key> }`.

Pass criterion, **all three runs of both** (batch classification is all-or-nothing per call, so 2-of-3 is a failure):

- every input `id` / `idx` present in the output — for the 40-repo run that means all of 0–39, which is exactly what a renumbering bug would break
- no thrown error, in particular nothing matching `truncated` / `finish_reason=length`
- every `domain` and `repo_type` inside the `schema.ts` enums
- `parsed.via === "direct"` on every call — i.e. the raw response was already a bare array

Separately, log whether the model echoed local indices 0–19 for the second batch or global 20–39. That answers the open question behind B1 and belongs in the record either way.

- [ ] **Step 4: Record the outcome**

Append a dated results block to spec §3 (where the other probe results live), giving per run: token usage, latency, `finish_reason`, `via`, the count returned, and the second-batch numbering observation.

- [ ] **Step 5: Commit**

```bash
git add docs/superpowers/specs/2026-08-02-inception-mercury-provider-design.md
git commit -m "docs: record live Mercury verification results"
```

---

## Self-Review

**Spec coverage.** §5.1 → Tasks 1, 2, 7, 8. §5.2 → Task 2. §5.3 → Task 2. §5.4 → Tasks 2, 7, 8. §5.5 → Task 1. §5.6 → Tasks 3, 6. §5.7 → Tasks 4, 5, 6. §7.1–7.3 → Tasks 1, 2, 3, 7, 8. §7.4 → Task 10. §9 → Task 9 Step 2.

**Deviations from spec rev 2, all deliberate:**

1. **`src/chunk.ts` dropped.** `chunked`'s `Promise<U[]>` signature fits accumulate-into-a-Map badly. `reclassify.ts` keeps its private copy; only the *constant* is shared, exported from `classify-repo.ts` as `REPO_BATCH_SIZE` so the two batch sizes cannot drift.
2. **Batching lives in `classifyReposBatched`, not inline in `runOnce`.** The spec described a local loop. A loop inside a 170-line browser-I/O function cannot be tested, and this is the code that decides whether a bad response reaches the published CSV. Extracting it costs one exported function and buys 8 tests.
3. **The zero-result guard is per batch, not global.** `classMap.size === 0` was only a valid "classifier is broken" proxy while there was a single call.
4. **`parse-json`'s allowlist is narrower than §5.5 describes.** The bracket-slice candidate can recover a non-allowlisted wrapper, which is desirable and safe only because the array-of-objects rule applies at every acceptance point. Spec §5.5 was updated; **spec §7.2 still lists a contradicting test case and must be corrected** — see the outstanding item below.
5. **`parseJsonArray` reports `via`.** Not in the spec. It makes Task 10's "was it a bare array" criterion observable, and gives production an early warning when the contract lapses.
6. **`engines` is `>=20`, not `>=18`.** Node 18 is EOL.

**Outstanding spec correction (do before executing):** spec §7.2 requires a test asserting "object with a non-allowlisted single array key not unwrapped". Under this implementation `{"repos":[{"idx":0}]}` **is** accepted via the bracket slice. Delete that bullet from §7.2 so an executor does not write a test that must fail.

**Placeholder scan:** none — every code step carries literal code, every run step a literal command and expected result.

**Type consistency:** `LlmClient`, `JsonSchema`, `LlmProvider`, `DEFAULT_MODELS`, `makeLlmClient`, `makeGeminiClient`, `makeInceptionClient`, `ParsedArray`, `ParseVia`, `parseJsonArray`, `REPO_BATCH_SIZE`, `BatchLogger`, `classifyReposBatched` — each defined once and referenced identically. Every mock carries the `provider`/`model` fields Task 2 adds.

**Ordering.** 1 and 2 are independent. 3 needs 2. 4, 5, 6 need 2 (and 3 for 5 and 6). 7 needs 1 and 2. 8 needs 1, 2, and every other code task, since it removes `GeminiClient`. 9 is independent. 10 is last. **Every task ends with `npm test` and `npm run typecheck` green** — Tasks 4–6 rely on `LlmClient` being structurally assignable to the not-yet-removed `GeminiClient`.
