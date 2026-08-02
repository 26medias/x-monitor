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
