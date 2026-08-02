# Switchable LLM Provider (Mercury 2 + Gemini) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let x-monitor classify with either Google Gemini 2.5 Flash or InceptionLabs Mercury 2, chosen by a `.env` variable, defaulting to Gemini so existing installs are unaffected.

**Architecture:** A new `src/llm.ts` owns all provider transport behind a `LlmClient` interface (`provider`, `model`, `classify(prompt, schema?)`). A new `src/parse-json.ts` owns response→array coercion, replacing two duplicated private `stripFences()` copies. `classify.ts` and `classify-repo.ts` keep only prompt building and result mapping, and each now ships a JSON Schema describing its expected array. The three entry points call `makeLlmClient(process.env)` instead of reading `GEMINI_API_KEY` themselves.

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
- Existing public behaviour that must not change: `classifyPosts` **throws** on an unusable response; `classifyRepos` **warns and returns an empty Map**.
- Run `npm test` and `npm run typecheck` before every commit.

---

### Task 1: `src/parse-json.ts` — response→array coercion

**Files:**
- Create: `src/parse-json.ts`
- Test: `src/tests/parse-json.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `export type ParsedArray = { ok: true; value: unknown[] } | { ok: false; reason: "parse" | "shape"; raw: string }` and `export function parseJsonArray(raw: string): ParsedArray`. Tasks 3 and 4 depend on both.

**Why a discriminated result and not `unknown[] | null`:** `classifyPosts` today emits two distinct messages — `classifier returned non-JSON` and `classifier response is not an array`. Collapsing them loses exactly the signal needed while validating a new provider.

**The trap this task exists to avoid:** an array is only accepted when it is empty or its first element is a non-null, non-array object. Without that rule, a single-repo response answered as a bare object — `{"idx":0,"description":"…","platforms":["Web"]}` — gets mined for its `platforms` array and returns `["Web"]`, which then silently classifies nothing.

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
        expect(ok(parseJsonArray('[{"id":"1"}]'))).toEqual([{ id: "1" }])
    })

    it("treats an empty array as success", () => {
        const r = parseJsonArray("[]")
        expect(r.ok).toBe(true)
        expect(ok(r)).toEqual([])
    })

    it("parses a fenced array with a json tag", () => {
        expect(ok(parseJsonArray('```json\n[{"id":"1"}]\n```'))).toEqual([{ id: "1" }])
    })

    it("parses a fenced array with no tag", () => {
        expect(ok(parseJsonArray('```\n[{"id":"1"}]\n```'))).toEqual([{ id: "1" }])
    })

    it("parses a fence preceded by prose", () => {
        expect(ok(parseJsonArray('Here is the JSON array:\n\n```json\n[{"id":"1"}]\n```'))).toEqual([{ id: "1" }])
    })

    it("parses an array followed by trailing prose", () => {
        expect(ok(parseJsonArray('[{"id":"1"}]\n\nHope this helps!'))).toEqual([{ id: "1" }])
    })

    it("unwraps a results wrapper", () => {
        expect(ok(parseJsonArray('{"results":[{"id":"1"}]}'))).toEqual([{ id: "1" }])
    })

    it("unwraps a singular result wrapper", () => {
        expect(ok(parseJsonArray('{"result":[{"id":"1"}]}'))).toEqual([{ id: "1" }])
    })

    it("does NOT mine an incidental array out of a bare result object", () => {
        const r = parseJsonArray('{"idx":0,"description":"x","domain":"Other","platforms":["Web"]}')
        expect(r.ok).toBe(false)
        if (!r.ok) expect(r.reason).toBe("shape")
    })

    it("rejects an array of non-objects", () => {
        const r = parseJsonArray('["Web","CLI"]')
        expect(r.ok).toBe(false)
        if (!r.ok) expect(r.reason).toBe("shape")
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

export type ParsedArray =
    | { ok: true; value: unknown[] }
    | { ok: false; reason: "parse" | "shape"; raw: string }

/** Wrapper keys a model might use when it declines to emit a bare array. */
const UNWRAP_KEYS = ["results", "result", "data", "items", "classifications"]

function tryParse(s: string): unknown | undefined {
    try {
        return JSON.parse(s)
    } catch {
        return undefined
    }
}

/**
 * Accepts a value only if it is an array of objects (or an empty array), or an
 * object holding one under a known wrapper key. The array-of-objects rule is
 * what stops an incidental field array (e.g. "platforms": ["Web"]) from being
 * mistaken for the result set.
 */
function asArrayOfObjects(value: unknown): unknown[] | undefined {
    if (Array.isArray(value)) {
        if (value.length === 0) return value
        const head = value[0]
        if (typeof head === "object" && head !== null && !Array.isArray(head)) return value
        return undefined
    }
    if (typeof value !== "object" || value === null) return undefined
    const obj = value as Record<string, unknown>
    for (const key of UNWRAP_KEYS) {
        if (!(key in obj)) continue
        const inner = asArrayOfObjects(obj[key])
        if (inner) return inner
    }
    return undefined
}

/**
 * Candidates are tried in order of trustworthiness: the whole response, then
 * the first fenced block anywhere in it, then the widest [ ... ] slice.
 */
function candidates(raw: string): string[] {
    const out = [raw.trim()]
    const fence = /```(?:json)?\s*\n?([\s\S]*?)```/.exec(raw)
    if (fence?.[1]) out.push(fence[1].trim())
    const first = raw.indexOf("[")
    const last = raw.lastIndexOf("]")
    if (first !== -1 && last > first) out.push(raw.slice(first, last + 1))
    return out
}

export function parseJsonArray(raw: string): ParsedArray {
    let sawValidJson = false
    for (const candidate of candidates(raw)) {
        const parsed = tryParse(candidate)
        if (parsed === undefined) continue
        sawValidJson = true
        const arr = asArrayOfObjects(parsed)
        if (arr) return { ok: true, value: arr }
    }
    return { ok: false, reason: sawValidJson ? "shape" : "parse", raw }
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npm test -- src/tests/parse-json.test.ts`
Expected: PASS, 13 tests.

- [ ] **Step 5: Typecheck and commit**

```bash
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
- Produces, all relied on by Tasks 3–7:
  - `export type LlmProvider = "gemini" | "inception"`
  - `export interface JsonSchema { name: string; schema: Record<string, unknown> }`
  - `export interface LlmClient { readonly provider: LlmProvider; readonly model: string; classify(prompt: string, schema?: JsonSchema): Promise<string> }`
  - `export const DEFAULT_MODELS: Record<LlmProvider, string>`
  - `export function makeGeminiClient(apiKey: string, model: string): LlmClient`
  - `export function makeInceptionClient(apiKey: string, model: string): LlmClient`
  - `export function makeLlmClient(env: NodeJS.ProcessEnv): LlmClient`

**Why `provider` and `model` are on the interface:** `LlmClient` otherwise exposes one method, `@google/generative-ai` does its own transport, and a stubbed `fetch` observes nothing — so a factory test could not tell the two providers apart, and an implementation returning the Mercury client for *both* would pass. They also give the entry points a log line.

**Why `||` and not `??` on line 1 of the resolver:** a blank `LLM_PROVIDER=` line copied from `.env.example` yields `""`. With `??` that reaches validation and throws, exiting 1 on all three entry points — on the mini-PC that is a systemd restart loop, not a degraded run.

- [ ] **Step 1: Write the failing test**

Create `src/tests/llm.test.ts`:

```ts
// src/tests/llm.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { makeLlmClient, makeInceptionClient, DEFAULT_MODELS } from "../llm.ts"

vi.mock("@google/generative-ai", () => {
    const getGenerativeModel = vi.fn(() => ({
        generateContent: vi.fn().mockResolvedValue({ response: { text: () => "[]" } }),
    }))
    return { GoogleGenerativeAI: vi.fn(() => ({ getGenerativeModel })), __getGenerativeModel: getGenerativeModel }
})

const GEM = { GEMINI_API_KEY: "gem-key" }
const INC = { LLM_PROVIDER: "inception", INCEPTIONLABS_API_KEY: "inc-key" }

const reply = (content: string, extra: Record<string, unknown> = {}) =>
    new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop", ...extra }] }), { status: 200 })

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

    it("truncates the echoed provider value to 32 chars", () => {
        const long = "x".repeat(200)
        try {
            makeLlmClient({ LLM_PROVIDER: long })
            throw new Error("should have thrown")
        } catch (e) {
            expect((e as Error).message).not.toContain("x".repeat(33))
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
    it("passes the model and the JSON response mime type through", async () => {
        const mod: any = await import("@google/generative-ai")
        makeLlmClient({ ...GEM, GEMINI_MODEL: "gemini-2.5-pro" })
        expect(mod.__getGenerativeModel).toHaveBeenCalledWith({
            model: "gemini-2.5-pro",
            generationConfig: { responseMimeType: "application/json" },
        })
    })
})

describe("inception client", () => {
    it("posts the documented request shape", async () => {
        fetchMock.mockResolvedValue(reply("[]"))
        const c = makeInceptionClient("k", "mercury-2")
        await c.classify("PROMPT")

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
            const content = (choice?.message as { content?: unknown })?.content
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
Expected: PASS, 27 tests.

- [ ] **Step 5: Typecheck and commit**

```bash
npm run typecheck
git add src/llm.ts src/tests/llm.test.ts
git commit -m "feat(llm): add LlmClient with gemini and inception providers"
```

---

### Task 3: Move `classify.ts` onto `LlmClient` + `parseJsonArray`

**Files:**
- Modify: `src/classify.ts` (delete lines 1–21 transport and 41–47 `stripFences`; rewrite the parse block at 54–67)
- Modify: `src/tests/classify.test.ts`

**Interfaces:**
- Consumes: `LlmClient`, `JsonSchema` (Task 2); `parseJsonArray` (Task 1).
- Produces: `classify.ts` no longer exports `GeminiClient` or `makeGeminiClient`. `classifyPosts(posts, subject, client: LlmClient)` keeps its signature otherwise. Tasks 6 and 7 rely on the removal.

- [ ] **Step 1: Update the existing test file to the new type name and add cases**

In `src/tests/classify.test.ts`, change line 3 to:

```ts
import { classifyPosts } from "../classify.ts"
import type { LlmClient } from "../llm.ts"
```

Replace every `const client: GeminiClient = {` with `const client: LlmClient = {`, and give each mock the two new readonly fields — e.g. the first one becomes:

```ts
const client: LlmClient = {
    provider: "gemini",
    model: "test",
    classify: vi.fn().mockResolvedValue(JSON.stringify([
        { id: "1", matched: true, reasoning: "mentions GPT-5" },
        { id: "2", matched: false, reasoning: "lunch, not AI" },
    ])),
}
```

Then append two cases inside the `describe`:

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
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- src/tests/classify.test.ts`
Expected: FAIL — `../llm.ts` has no effect on `classify.ts` yet, so the schema assertion fails (`calls[0][1]` is `undefined`).

- [ ] **Step 3: Rewrite `src/classify.ts`**

Replace lines 1–21 (imports + `GeminiClient` + `makeGeminiClient`) with:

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

Delete the whole `stripFences` function (old lines 41–47) — `parseJsonArray` owns that now.

Replace the body of `classifyPosts` from `const raw = ...` down to the end of the `for (const item of parsed)` loop with:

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
    const byId = new Map<string, Classification>()
    for (const entry of parsed.value) {
        const item = entry as Partial<ClassifyResponseItem>
        if (typeof item.id !== "string") continue
        byId.set(item.id, { matched: !!item.matched, reasoning: String(item.reasoning ?? ""), subject })
    }
```

Leave the trailing `for (const p of posts)` missing-id check exactly as it is, and change the `client: GeminiClient` parameter to `client: LlmClient`.

- [ ] **Step 4: Run the full suite**

Run: `npm test && npm run typecheck`
Expected: `classify.test.ts` PASSES (6 tests). `classify-repo.test.ts` and any entry point still importing `makeGeminiClient` will FAIL to typecheck — that is expected and fixed in Tasks 4, 6, and 7. Do not fix them here.

- [ ] **Step 5: Commit**

```bash
git add src/classify.ts src/tests/classify.test.ts
git commit -m "refactor(classify): move post classification onto LlmClient"
```

---

### Task 4: Move `classify-repo.ts` onto `LlmClient` + `parseJsonArray`

**Files:**
- Modify: `src/classify-repo.ts` (line 2 import; delete `stripFences` at 77–81; rewrite the parse block at 110–121)
- Modify: `src/tests/classify-repo.test.ts`

**Interfaces:**
- Consumes: `LlmClient`, `JsonSchema` (Task 2); `parseJsonArray` (Task 1); `DOMAINS`, `REPO_TYPES`, `PLATFORMS`, `TARGETS` (existing `src/schema.ts`).
- Produces: `classifyRepos(repos, client: LlmClient)`, unchanged otherwise.

**Critical:** `classifyRepos` must keep warning and returning an **empty Map** rather than throwing. `discover-repos.ts` depends on that, and Task 7 adds the guard that makes it safe.

- [ ] **Step 1: Update the test file**

In `src/tests/classify-repo.test.ts`, replace line 4 with:

```ts
import type { LlmClient } from "../llm.ts"
```

Give every `const client: LlmClient = {` mock the `provider: "gemini", model: "test",` fields. Then append:

```ts
it("builds an array-rooted schema carrying the taxonomy enums", async () => {
    const client: LlmClient = { provider: "inception", model: "mercury-2", classify: vi.fn().mockResolvedValue("[]") }
    await classifyRepos([mkRepo(1, "a", "b")], client)
    const schema = (client.classify as ReturnType<typeof vi.fn>).mock.calls[0][1]
    expect(schema.schema.type).toBe("array")
    expect(schema.schema.items.properties.domain.enum).toContain("Other")
    expect(schema.schema.items.properties.platforms.items.enum.length).toBeGreaterThan(0)
})

it("returns an empty map — not a throw — when the response is unusable", async () => {
    const client: LlmClient = { provider: "gemini", model: "test", classify: vi.fn().mockResolvedValue("not json") }
    await expect(classifyRepos([mkRepo(1, "a", "b")], client)).resolves.toEqual(new Map())
})

it("recovers a fenced array", async () => {
    const client: LlmClient = {
        provider: "inception",
        model: "mercury-2",
        classify: vi.fn().mockResolvedValue(
            '```json\n[{"idx":0,"description":"d","domain":"Other","subdomain":"Other","repo_type":"Library","platforms":[],"targets":[],"is_resource_list":false}]\n```',
        ),
    }
    const out = await classifyRepos([mkRepo(1, "a", "b")], client)
    expect(out.get(0)?.domain).toBe("Other")
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- src/tests/classify-repo.test.ts`
Expected: FAIL on the schema assertion (`calls[0][1]` is `undefined`).

- [ ] **Step 3: Edit `src/classify-repo.ts`**

Change line 2 to:

```ts
import type { JsonSchema, LlmClient } from "./llm.ts"
import { parseJsonArray } from "./parse-json.ts"
```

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
    const out = new Map<number, RepoClassification>()
    for (const entry of parsed.value) {
        const item = entry as Partial<RawClassification>
        if (typeof item.idx !== "number") continue
        out.set(item.idx, coerce(item as RawClassification))
    }
    return out
```

- [ ] **Step 4: Run the tests**

Run: `npm test -- src/tests/classify-repo.test.ts`
Expected: PASS. `npm run typecheck` still fails on the three entry points — expected until Task 7.

- [ ] **Step 5: Commit**

```bash
git add src/classify-repo.ts src/tests/classify-repo.test.ts
git commit -m "refactor(classify-repo): move onto LlmClient with an enum-typed schema"
```

---

### Task 5: Migrate `src/main.ts`

**Files:**
- Modify: `src/main.ts` (line 7 import; lines 88–92 key check; line 117 client construction)

**Interfaces:**
- Consumes: `makeLlmClient`, `LlmClient` (Task 2).
- Produces: nothing new.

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

This deliberately sits where the old `GEMINI_API_KEY` check was — before `connectBrowser` — so a bad `.env` fails before Chrome is touched.

- [ ] **Step 3: Delete the old construction at line 117**

Remove the line `const client = makeGeminiClient(geminiKey)`. The `classifyPosts(feedPosts, opts.subject, client)` call below it now uses the client built in Step 2.

- [ ] **Step 4: Verify**

Run: `npm run typecheck`
Expected: no errors from `main.ts`. Grep to confirm nothing is orphaned:

```bash
grep -n "geminiKey\|makeGeminiClient" src/main.ts
```
Expected: no output.

- [ ] **Step 5: Commit**

```bash
git add src/main.ts
git commit -m "refactor(main): select the classifier via makeLlmClient"
```

---

### Task 6: Migrate `src/reclassify.ts`

**Files:**
- Modify: `src/reclassify.ts` (line 15 import; lines 78–79 key check; line 117 client construction)

**Interfaces:**
- Consumes: `makeLlmClient`, `LlmClient` (Task 2).
- Produces: nothing new.

Note: `reclassify.ts` is a one-shot legacy migration script that currently hard-fails on its own backup guard. It is migrated for consistency and to keep `npm run typecheck` green — do **not** attempt to fix or modernise it here.

- [ ] **Step 1: Change the import on line 15**

```ts
import { makeLlmClient, type LlmClient } from "./llm.ts"
```

- [ ] **Step 2: Replace the key check at lines 78–79**

```ts
    let client: LlmClient
    try {
        client = makeLlmClient(process.env)
    } catch (e) {
        logger.error("config", (e as Error).message)
        return 1
    }
```

- [ ] **Step 3: Delete the old construction at line 117**

Remove `const client = makeGeminiClient(geminiKey)`, keeping the `logger.info(\`classifying in batches of ${BATCH_SIZE}\`)` line that follows it. Add the provider log next to it:

```ts
    logger.info(`classifying in batches of ${BATCH_SIZE} via ${client.provider} (${client.model})`)
```

- [ ] **Step 4: Verify**

Run: `npm run typecheck` then `grep -n "geminiKey\|makeGeminiClient" src/reclassify.ts`
Expected: no typecheck errors from this file; no grep output.

- [ ] **Step 5: Commit**

```bash
git add src/reclassify.ts
git commit -m "refactor(reclassify): select the classifier via makeLlmClient"
```

---

### Task 7: Migrate `discover-repos.ts` and stop silent catalog poisoning

**Files:**
- Modify: `src/discover-repos.ts` (line 8 import; line 13 type import; line 89 `RunContext`; line 94 destructure; lines 112–115; line 203 comment; line 214 classify call; new guard before line 219; line 272–277 `main()`)

**Interfaces:**
- Consumes: `makeLlmClient`, `LlmClient` (Task 2); `classifyRepos` (Task 4).
- Produces: nothing new.

This is the task that protects the published artifact. Two behaviour changes beyond the provider swap:

1. **Zero-result guard.** Today, when `classifyRepos` returns an empty Map, line 220's `resolved.map(...)` still writes every row with `domain:"Other"`, `subdomain:"Other"`, `repo_type:"Library"` — and `loadExistingUrls` then treats those URLs as tracked forever, so no later run revisits them. One bad response permanently corrupts `data/github-repos.csv`.
2. **Batch chunking at 20**, matching `reclassify.ts`. Today every resolved repo goes in one call. Combined with Task 2's `finish_reason: "length"` throw, this removes truncation as a corruption route.

- [ ] **Step 1: Update imports (lines 8 and 13)**

```ts
import { classifyPosts } from "./classify.ts"
import { makeLlmClient, type LlmClient } from "./llm.ts"
```

and extend the existing `types.ts` type import to carry `RepoClassification`:

```ts
import type { CliOptions, Post, RepoClassification } from "./types.ts"
```

- [ ] **Step 2: Change `RunContext` (line 89) and the destructure (line 94)**

Replace `geminiKey: string` with `llm: LlmClient` in the interface, and `geminiKey` with `llm` in the destructure on line 94.

- [ ] **Step 3: Use the injected client for post classification (lines 112–115)**

```ts
        // 2. Classify
        logger.info(`classifying against "${opts.subject}" via ${llm.provider} (${llm.model})`)
        const classifications = await classifyPosts(feedPosts, opts.subject, llm)
```

Delete the `const client = makeGeminiClient(geminiKey)` line.

- [ ] **Step 4: Chunk repo classification and add the guard**

Add near the other module constants at the top of the file:

```ts
/** Matches reclassify.ts — keeps prompts and responses well inside model limits. */
const REPO_BATCH_SIZE = 20
```

Replace line 203's stale comment and the classify call at line 214:

```ts
        // 6. Classify repos (multi-facet)
```

```ts
        const classMap = new Map<number, RepoClassification>()
        for (let i = 0; i < forClassifier.length; i += REPO_BATCH_SIZE) {
            const batch = forClassifier.slice(i, i + REPO_BATCH_SIZE)
            const partial = await classifyRepos(batch, llm)
            for (const [idx, classification] of partial) classMap.set(idx, classification)
        }
        if (forClassifier.length > 0 && classMap.size === 0) {
            logger.error(
                "classify",
                `classifier returned 0/${forClassifier.length} entries; skipping CSV write so the next run can retry`,
            )
            return 1
        }
        if (classMap.size < forClassifier.length) {
            logger.warn(`classifier returned ${classMap.size}/${forClassifier.length} entries; using fallbacks for missing rows`)
        }
```

The existing partial-result warning is kept: a partial result still means most rows are right, and discarding the whole batch over one missing entry would be worse.

- [ ] **Step 5: Build the client once in `main()` (lines 272–277)**

```ts
    let llm: LlmClient
    try {
        llm = makeLlmClient(process.env)
    } catch (e) {
        logger.error("config", (e as Error).message)
        return 1
    }

    const cdpUrl = process.env.CDP_URL ?? "http://localhost:9222"
    const ghToken = process.env.GITHUB_TOKEN
    const ctx: RunContext = { opts, rootDir, csvPath, logger, cdpUrl, llm, ghToken }
```

Built once outside the `while (true)` loop rather than per iteration — the clients are stateless.

- [ ] **Step 6: Verify nothing is orphaned**

`tsconfig.json` sets neither `noUnusedLocals` nor `noUnusedParameters`, so a leftover `geminiKey` will **not** fail typecheck. Check by hand:

```bash
npm test && npm run typecheck
grep -rn "geminiKey\|makeGeminiClient\|GeminiClient" src/
```
Expected: full suite green, and **no grep output at all** — those three identifiers should no longer exist anywhere in `src/`.

- [ ] **Step 7: Commit**

```bash
git add src/discover-repos.ts
git commit -m "fix(discover): switchable classifier, batch chunking, no CSV write on total failure"
```

---

### Task 8: Configuration, docs, and the mirrored vendor reference

**Files:**
- Modify: `.env.example`, `README.md`, `CLAUDE.md`, `package.json`
- Create: `docs/inceptionlabs-chat-completions.md`

**Interfaces:**
- Consumes: the env contract from Task 2.
- Produces: nothing code-facing.

- [ ] **Step 1: Rewrite `.env.example`**

```bash
X_USERNAME=your_x_handle
X_PASSWORD=your_x_password

# Which LLM classifies posts and repos: gemini | inception  (default: gemini)
LLM_PROVIDER=gemini

# Required when LLM_PROVIDER=gemini
GEMINI_API_KEY=
# Required when LLM_PROVIDER=inception
INCEPTIONLABS_API_KEY=

# Optional model overrides (defaults: gemini-2.5-flash / mercury-2)
GEMINI_MODEL=
INCEPTION_MODEL=

CDP_URL=http://localhost:9222
GITHUB_TOKEN=
```

- [ ] **Step 2: Update the `README.md` environment table**

Replace the `GEMINI_API_KEY` row with:

```markdown
| `LLM_PROVIDER` | no | `gemini` (default) or `inception` |
| `GEMINI_API_KEY` | if provider=gemini | Google Gemini API key |
| `INCEPTIONLABS_API_KEY` | if provider=inception | InceptionLabs API key (`INCEPTION_API_KEY` also accepted) |
| `GEMINI_MODEL` | no | Override the Gemini model (default `gemini-2.5-flash`) |
| `INCEPTION_MODEL` | no | Override the Inception model (default `mercury-2`) |
```

Then add this paragraph directly beneath the table:

```markdown
Configure the provider through `.env` only. `dotenv` never overwrites a variable that is already
set in the environment, so a `systemd` `Environment=` line would silently win over `.env`; and it
resolves `.env` relative to the working directory, so services must run with the repo root as their
`WorkingDirectory`.
```

Also fix the sentence above the table that says the taxonomy is "the single source used by both the
Gemini prompts and the TypeScript types" — change "the Gemini prompts" to "the classifier prompts".

- [ ] **Step 3: Update `CLAUDE.md`**

In the environment-variable table, apply the same rows as Step 2. In the Architecture section, change "classifies posts with Gemini 2.5 Flash" to "classifies posts with Gemini 2.5 Flash or InceptionLabs Mercury 2 (selected by `LLM_PROVIDER`)". Update the `classify.ts` bullet to read "Provider-agnostic prompt building and parsing; transport lives in `llm.ts`", and add two bullets:

```markdown
- `llm.ts` — Provider transport: `LlmClient` interface, Gemini and Inception clients, and `makeLlmClient(env)` which picks one from `LLM_PROVIDER`
- `parse-json.ts` — Coerces an LLM response into a JSON array, tolerating fences and prose
```

Finally, correct the misleading `npm run reclassify` comment. It is a one-shot legacy→v2 migration, not a general re-classifier:

```markdown
# One-shot legacy CSV migration (NOT a general re-classifier — see docs/superpowers/specs)
npm run reclassify
```

- [ ] **Step 4: Add the Node floor to `package.json`**

`AbortSignal.timeout` (Node ≥17.3) is now load-bearing in an open-source project with no stated
floor. Add a sibling of `"scripts"`:

```json
"engines": { "node": ">=18" },
```

Do not touch `dependencies` — this change adds none.

- [ ] **Step 5: Mirror the vendor reference**

Fetch `https://docs.inceptionlabs.ai/api-reference/chat/create-a-chat-completion.md` and save it to
`docs/inceptionlabs-chat-completions.md` with a one-line header noting the retrieval date
(2026-08-02) and source URL. Every constant in `llm.ts` — the endpoint path, the 0.5–1.0 temperature
range, the 16384 `max_tokens` default — currently rests on an unarchived URL.

- [ ] **Step 6: Verify and commit**

```bash
npm test && npm run typecheck
git add .env.example README.md CLAUDE.md package.json docs/inceptionlabs-chat-completions.md
git commit -m "docs: document LLM_PROVIDER switching and mirror the Inception API reference"
```

---

### Task 9: Live verification gate

**Files:**
- Modify: `docs/superpowers/specs/2026-08-02-inception-mercury-provider-design.md` (append results to §7.4)

**Interfaces:**
- Consumes: everything.
- Produces: a recorded pass/fail.

Unit tests cannot settle whether Mercury honours the array-rooted schema under real load. This gate
is **required before the branch is considered done**.

- [ ] **Step 1: Confirm the default path is untouched**

```bash
npm test && npm run typecheck
```
Expected: full suite green.

- [ ] **Step 2: Verify Gemini still works end to end**

With the existing `.env` (no `LLM_PROVIDER` line, or `LLM_PROVIDER=gemini`):

```bash
npm run discover -- --max-posts 3 --top-comments 2 --timer 0
```
Expected: the log line `classifier: gemini (gemini-2.5-flash)` — or the discover variant naming
gemini — and a normal run. This is the backward-compatibility check; it matters more than the new
provider working.

- [ ] **Step 3: Run the Mercury gate**

Write a throwaway script under the scratchpad directory that imports `makeLlmClient` and both
classify functions directly, and runs, **three consecutive times each**:

- `classifyPosts` over 10 real posts from a recent `data/YYYY-MM-DD/*.json` file
- `classifyRepos` over 20 real rows drawn from `data/github-repos.csv`

with `env` set to `{ LLM_PROVIDER: "inception", INCEPTIONLABS_API_KEY: <key> }`.

Pass criterion — **all three runs of both**, since batch classification is all-or-nothing per call
and 2-of-3 is a failure:

- every input `id` / `idx` present in the output
- no thrown error (in particular no `truncated` / `finish_reason=length`)
- every `domain` and `repo_type` inside the `schema.ts` enums
- `parseJsonArray` succeeded via the first candidate — i.e. the raw response was already a bare
  array and no fence-stripping or unwrapping was needed

Log the raw first response of each so the shape is on record.

- [ ] **Step 4: Record the outcome**

Append a dated results block to §7.4 of the spec: per run, the token usage, latency,
`finish_reason`, whether the root was a bare array, and the count returned. If any run fails, **stop
and report** rather than adjusting the pass criterion.

- [ ] **Step 5: Commit**

```bash
git add docs/superpowers/specs/2026-08-02-inception-mercury-provider-design.md
git commit -m "docs: record live Mercury verification results"
```

---

## Self-Review

**Spec coverage.** §5.1 → Tasks 2–4. §5.2 → Task 2. §5.3 → Task 2. §5.4 → Tasks 2–4. §5.5 → Task 1.
§5.6 → Task 7. §5.7 → Tasks 5–7. §6 files table → all tasks. §7.1–7.3 → Tasks 1–4. §7.4 → Task 9.
§9 deployment → Task 8 Step 2.

**Deviations from spec rev 2, both deliberate:**

1. **`src/chunk.ts` is dropped.** The spec proposed extracting `chunked` from `reclassify.ts` for
   reuse. `discover-repos.ts` needs a plain accumulate-into-a-Map loop, which `chunked`'s
   `Promise<U[]>` signature fits badly. A 4-line `for` loop is clearer than bending the helper, and
   `reclassify.ts` keeps its private copy. One fewer module, no behaviour change.
2. **The `parse-json` allowlist is narrower than described.** Spec §5.5 said a non-allowlisted
   wrapper key is never unwrapped. In practice the third candidate (the widest `[...]` slice) can
   still recover such a case — which is desirable, and safe **only** because the array-of-objects
   rule now applies at *every* acceptance point, not just inside the unwrap branch. Without that,
   the bracket slice would have re-introduced exactly the `{"platforms":["Web"]}` → `["Web"]` bug
   the allowlist was added to prevent. Task 1's test `"does NOT mine an incidental array out of a
   bare result object"` is the regression guard.

**Placeholder scan:** none — every code step carries literal code, every run step carries a literal
command and expected result.

**Type consistency:** `LlmClient`, `JsonSchema`, `LlmProvider`, `DEFAULT_MODELS`, `makeLlmClient`,
`makeGeminiClient`, `makeInceptionClient`, `ParsedArray`, `parseJsonArray`, `REPO_BATCH_SIZE` — each
defined once and referenced identically thereafter. Mock objects in Tasks 3, 4, and 9 all carry the
`provider` and `model` fields that Task 2 adds to the interface.

**Ordering:** Tasks 1 and 2 are independent and can run in parallel. Tasks 3 and 4 need both. Tasks
5, 6, and 7 need Task 2 (and Task 3/4 respectively for a green typecheck). Task 8 is independent of
all code tasks. Task 9 is last. `npm run typecheck` is expected to be **red** between Task 3 and
Task 7 — that is by design, and only Tasks 1, 2, 7, 8, and 9 end on a fully green tree.
