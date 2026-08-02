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

export async function classifyPosts(
    posts: Post[],
    subject: string,
    client: LlmClient,
): Promise<Map<string, Classification>> {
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
    for (const p of posts) {
        if (!byId.has(p.id)) {
            throw new Error(`classifier missing result for post id ${p.id}`)
        }
    }
    return byId
}
