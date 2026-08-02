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

    it("does NOT mine the empty targets array out of a SCHEMA-CONFORMANT bare object", () => {
        // Every object REPO_SCHEMA requires carries `targets: []`. An earlier
        // implementation sliced that empty array out and reported {ok:true,
        // value:[]} — a false accept on the single most realistic bad input.
        const r = parseJsonArray(
            '{"idx":0,"description":"d","domain":"Other","subdomain":"Other","repo_type":"Library","platforms":["Web"],"targets":[],"is_resource_list":false}',
        )
        expect(r.ok).toBe(false)
        if (!r.ok) expect(r.reason).toBe("shape")
    })

    it("finds the answer even when later prose contains a bracket", () => {
        // Anchoring the slice on lastIndexOf("]") made this unrecoverable.
        expect(ok(parseJsonArray('[{"id":"1"}]\nNote: see [1].'))).toEqual([{ id: "1" }])
    })

    it("is not confused by a closing bracket inside a string value", () => {
        expect(ok(parseJsonArray('Here:\n[{"description":"an array [like this]"}]'))).toEqual([
            { description: "an array [like this]" },
        ])
    })

    it("accepts an empty array as a whole response but never as a slice", () => {
        expect(parseJsonArray("[]").ok).toBe(true)
        expect(parseJsonArray('{"results":[]}').ok).toBe(true)
        expect(parseJsonArray('prose {"targets":[]} more prose').ok).toBe(false)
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
