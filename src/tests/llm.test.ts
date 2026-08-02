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

    it("actually round-trips a response through classify()", async () => {
        // The default provider's transport had no behavioural coverage at all —
        // only the constructor arguments were asserted.
        const client = makeLlmClient({ ...GEM })
        await expect(client.classify("P")).resolves.toBe("[]")
        expect(client.provider).toBe("gemini")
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
        expect(init.headers["content-type"]).toBe("application/json")
        expect(init.headers.accept).toBe("application/json")
    })

    it("arms an abort signal on every request", async () => {
        // Without this, deleting `signal: AbortSignal.timeout(...)` leaves the
        // whole suite green — the timeout test synthesizes its own error.
        fetchMock.mockResolvedValue(reply("[]"))
        await makeInceptionClient("k", "mercury-2").classify("P")
        expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
    })

    it("rewraps a timeout that fires while the body is streaming", async () => {
        const err = new Error("The operation was aborted due to timeout")
        err.name = "TimeoutError"
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            text: () => Promise.reject(err),
        })
        await expect(makeInceptionClient("k", "mercury-2").classify("P")).rejects.toThrow(/timed out.*reading the response/)
    })

    it("rewraps a plain network failure", async () => {
        fetchMock.mockRejectedValue(new TypeError("fetch failed"))
        await expect(makeInceptionClient("k", "mercury-2").classify("P")).rejects.toThrow(/inception request failed.*mercury-2/)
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
