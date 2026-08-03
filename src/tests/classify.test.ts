// src/tests/classify.test.ts
import { describe, it, expect, vi } from "vitest"
import { classifyPosts } from "../classify.ts"
import type { LlmClient } from "../llm.ts"
import type { Post } from "../types.ts"

const mkPost = (id: string, text: string): Post => ({
    id,
    url: `https://x.com/u/status/${id}`,
    scraped_at: "2026-04-26T00:00:00.000Z",
    author: { handle: "u", displayName: "U", verified: false },
    text,
    timestamp: "2026-04-26T00:00:00.000Z",
    metrics: { likes: 0, retweets: 0, replies: 0, views: 0 },
    media: [],
    links: [],
    hashtags: [],
    mentions: [],
    is_repost: false,
    category: { matched: false, reasoning: "", subject: "" },
    comments: [],
})

describe("classifyPosts", () => {
    it("calls Gemini once with batched payload and parses JSON response", async () => {
        const posts = [
            mkPost("1", "GPT-5 just dropped"),
            mkPost("2", "I had pasta for lunch"),
        ]
        const client: LlmClient = {
            provider: "gemini",
            model: "test",
            classify: vi.fn().mockResolvedValue(JSON.stringify([
                { id: "1", matched: true, reasoning: "mentions GPT-5" },
                { id: "2", matched: false, reasoning: "lunch, not AI" },
            ])),
        }
        const result = await classifyPosts(posts, "AI", client)

        expect(client.classify).toHaveBeenCalledTimes(1)
        const promptArg = (client.classify as ReturnType<typeof vi.fn>).mock.calls[0][0] as string
        expect(promptArg).toContain("AI")
        expect(promptArg).toContain("GPT-5 just dropped")
        expect(promptArg).toContain("pasta for lunch")

        expect(result.get("1")).toEqual({ matched: true, reasoning: "mentions GPT-5", subject: "AI" })
        expect(result.get("2")).toEqual({ matched: false, reasoning: "lunch, not AI", subject: "AI" })
    })

    it("strips markdown code fences from response", async () => {
        const client: LlmClient = {
            provider: "gemini",
            model: "test",
            classify: vi.fn().mockResolvedValue('```json\n[{"id":"1","matched":true,"reasoning":"yes"}]\n```'),
        }
        const result = await classifyPosts([mkPost("1", "ai")], "AI", client)
        expect(result.get("1")?.matched).toBe(true)
    })

    it("keeps the posts it did classify when the response omits one", async () => {
        const posts = [mkPost("1", "GPT-5 just dropped"), mkPost("2", "more AI news"), mkPost("3", "pasta")]
        const client: LlmClient = {
            provider: "inception",
            model: "test",
            classify: vi.fn().mockResolvedValue(JSON.stringify([
                { id: "1", matched: true, reasoning: "AI" },
                { id: "3", matched: false, reasoning: "food" },
            ])),
        }

        // Throwing here aborted the whole run — ~7% of runs on the appliance died
        // this way, discarding every post in the batch over one missing result.
        const result = await classifyPosts(posts, "AI", client)

        expect(result.get("1")?.matched).toBe(true)
        expect(result.get("3")?.matched).toBe(false)
        expect(result.has("2")).toBe(false)
    })

    it("throws when the response classifies none of the posts", async () => {
        const client: LlmClient = {
            provider: "inception",
            model: "test",
            classify: vi.fn().mockResolvedValue(JSON.stringify([{ nope: true }])),
        }

        await expect(classifyPosts([mkPost("1", "ai")], "AI", client)).rejects.toThrow(/no usable/i)
    })

    it("throws on malformed response", async () => {
        const client: LlmClient = {
            provider: "gemini",
            model: "test",
            classify: vi.fn().mockResolvedValue("not json"),
        }
        await expect(classifyPosts([mkPost("1", "x")], "AI", client)).rejects.toThrow()
    })

    it("warns naming the posts it could not classify", async () => {
        const client: LlmClient = {
            provider: "gemini",
            model: "test",
            classify: vi.fn().mockResolvedValue(JSON.stringify([
                { id: "1", matched: true, reasoning: "" },
            ])),
        }
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {})

        await classifyPosts([mkPost("1", "a"), mkPost("2", "b")], "AI", client)

        // Dropping a post silently would hide a degrading classifier.
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("2"))
        warn.mockRestore()
    })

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
})
