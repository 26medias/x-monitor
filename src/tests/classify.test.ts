// src/tests/classify.test.ts
import { describe, it, expect, vi } from "vitest"
import { classifyPosts, type GeminiClient } from "../classify.ts"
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
        const client: GeminiClient = {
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
        const client: GeminiClient = {
            classify: vi.fn().mockResolvedValue('```json\n[{"id":"1","matched":true,"reasoning":"yes"}]\n```'),
        }
        const result = await classifyPosts([mkPost("1", "ai")], "AI", client)
        expect(result.get("1")?.matched).toBe(true)
    })

    it("throws on malformed response", async () => {
        const client: GeminiClient = { classify: vi.fn().mockResolvedValue("not json") }
        await expect(classifyPosts([mkPost("1", "x")], "AI", client)).rejects.toThrow()
    })

    it("throws when response is missing an id", async () => {
        const client: GeminiClient = {
            classify: vi.fn().mockResolvedValue(JSON.stringify([
                { id: "1", matched: true, reasoning: "" },
            ])),
        }
        await expect(
            classifyPosts([mkPost("1", "a"), mkPost("2", "b")], "AI", client),
        ).rejects.toThrow(/missing/i)
    })
})
