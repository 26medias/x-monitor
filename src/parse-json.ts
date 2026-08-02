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
function coerce(value: unknown, allowEmpty: boolean): { value: unknown[]; unwrapped: boolean } | undefined {
    if (Array.isArray(value)) {
        if (value.length === 0) return allowEmpty ? { value, unwrapped: false } : undefined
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
        const inner = coerce(obj[key], allowEmpty)
        if (inner) return { value: inner.value, unwrapped: true }
    }
    return undefined
}

/**
 * Balanced [ ... ] spans, one per opening bracket, honouring string literals so
 * a "]" inside a description cannot end a span early.
 *
 * Anchoring the end on lastIndexOf("]") instead would be wrong in both
 * directions: `[{…}]\nNote: see [1].` would never yield the real answer, and a
 * bare result object would have its trailing `"targets": []` mined out of the
 * middle as if it were the result set.
 */
function bracketSpans(raw: string): string[] {
    const out: string[] = []
    for (let i = 0; i < raw.length && out.length < MAX_SLICES; i++) {
        if (raw[i] !== "[") continue
        let depth = 0
        let inString = false
        let escaped = false
        for (let j = i; j < raw.length; j++) {
            const ch = raw[j]
            if (inString) {
                if (escaped) escaped = false
                else if (ch === "\\") escaped = true
                else if (ch === '"') inString = false
                continue
            }
            if (ch === '"') {
                inString = true
            } else if (ch === "[" || ch === "{") {
                depth++
            } else if (ch === "]" || ch === "}") {
                depth--
                if (depth === 0) {
                    out.push(raw.slice(i, j + 1))
                    break
                }
                if (depth < 0) break
            }
        }
    }
    return out
}

/** Candidates in order of trustworthiness. */
function candidates(raw: string): Array<[Exclude<ParseVia, "unwrap">, string]> {
    const out: Array<[Exclude<ParseVia, "unwrap">, string]> = [["direct", raw.trim()]]

    const fence = /```[a-zA-Z]*\s*\n?([\s\S]*?)```/.exec(raw)
    if (fence?.[1]) out.push(["fence", fence[1].trim()])

    for (const span of bracketSpans(raw)) out.push(["slice", span])
    return out
}

export function parseJsonArray(raw: string): ParsedArray {
    let sawValidJson = false
    for (const [via, candidate] of candidates(raw)) {
        const parsed = tryParse(candidate)
        if (parsed === undefined) continue
        sawValidJson = true
        // An empty array is a legitimate whole response, but an empty array
        // carved out of the middle of some larger structure is evidence of
        // nothing — accepting it would silently turn a malformed response into
        // "zero results".
        const coerced = coerce(parsed, via !== "slice")
        if (coerced) {
            return { ok: true, value: coerced.value, via: coerced.unwrapped ? "unwrap" : via }
        }
    }
    return { ok: false, reason: sawValidJson ? "shape" : "parse", raw }
}
