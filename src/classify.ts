// src/classify.ts
import { GoogleGenerativeAI } from "@google/generative-ai"
import type { Classification, Post } from "./types.ts"

export interface GeminiClient {
    classify(prompt: string): Promise<string>
}

export function makeGeminiClient(apiKey: string): GeminiClient {
    const genAI = new GoogleGenerativeAI(apiKey)
    const model = genAI.getGenerativeModel({
        model: "gemini-2.5-flash",
        generationConfig: { responseMimeType: "application/json" },
    })
    return {
        async classify(prompt: string): Promise<string> {
            const result = await model.generateContent(prompt)
            return result.response.text()
        },
    }
}

interface ClassifyResponseItem {
    id: string
    matched: boolean
    reasoning: string
}

function buildPrompt(posts: Post[], subject: string): string {
    const items = posts.map((p) => ({ id: p.id, text: p.text }))
    return [
        `You are a binary classifier. For each post below, decide whether it is meaningfully related to the subject: "${subject}".`,
        `Return ONLY a JSON array. Each element must have keys: id (string), matched (boolean), reasoning (string, one short sentence).`,
        `Include exactly one element per input post, preserving the same ids.`,
        ``,
        `Posts:`,
        JSON.stringify(items, null, 2),
    ].join("\n")
}

function stripFences(s: string): string {
    const trimmed = s.trim()
    if (trimmed.startsWith("```")) {
        return trimmed.replace(/^```(?:json)?\n?/, "").replace(/```$/, "").trim()
    }
    return trimmed
}

export async function classifyPosts(
    posts: Post[],
    subject: string,
    client: GeminiClient,
): Promise<Map<string, Classification>> {
    const raw = await client.classify(buildPrompt(posts, subject))
    let parsed: ClassifyResponseItem[]
    try {
        parsed = JSON.parse(stripFences(raw))
    } catch (e) {
        throw new Error(`classifier returned non-JSON: ${(e as Error).message}: ${raw.slice(0, 200)}`)
    }
    if (!Array.isArray(parsed)) {
        throw new Error(`classifier response is not an array: ${raw.slice(0, 200)}`)
    }
    const byId = new Map<string, Classification>()
    for (const item of parsed) {
        byId.set(item.id, { matched: !!item.matched, reasoning: String(item.reasoning ?? ""), subject })
    }
    for (const p of posts) {
        if (!byId.has(p.id)) {
            throw new Error(`classifier missing result for post id ${p.id}`)
        }
    }
    return byId
}
