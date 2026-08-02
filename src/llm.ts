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
            // error messages below need the raw body. The timeout can also fire
            // while the body is still streaming, so this needs the same rewrap
            // as the fetch itself — otherwise it escapes as a bare DOMException.
            let text: string
            try {
                text = await res.text()
            } catch (e) {
                const err = e as Error
                if (err.name === "TimeoutError" || err.name === "AbortError") {
                    throw new Error(
                        `inception request timed out after ${INCEPTION_TIMEOUT_MS / 1000}s while reading the response (model=${model})`,
                    )
                }
                throw new Error(`inception failed reading the response (model=${model}): ${err.message}`)
            }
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
