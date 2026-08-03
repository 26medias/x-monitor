// src/tests/recheck-stars.test.ts
import { describe, it, expect } from "vitest"
import { classifyRow, type ApiRepo } from "../recheck-stars.ts"

const api = (over: Partial<ApiRepo> = {}): ApiRepo => ({
    full_name: "re4/LibreCode",
    stargazers_count: 80,
    ...over,
})

describe("classifyRow", () => {
    it("reports ok when the stored count still matches", () => {
        expect(classifyRow("80", "re4/LibreCode", api())).toEqual({ kind: "ok", stored: 80, actual: 80, impossible: false })
    })

    it("reports a drift when the count has moved", () => {
        const r = classifyRow("1040442", "re4/LibreCode", api())
        expect(r).toMatchObject({ kind: "drift", stored: 1040442, actual: 80 })
    })

    it("reports impossible stored counts separately from ordinary drift", () => {
        // No real repository has ever had a million stars, so this is corruption,
        // not a repo that merely lost stars.
        expect(classifyRow("1040442", "re4/LibreCode", api()).impossible).toBe(true)
        expect(classifyRow("450", "re4/LibreCode", api()).impossible).toBe(false)
    })

    it("treats an empty stored count as fillable rather than drift", () => {
        expect(classifyRow("", "huggingface/trl", api({ full_name: "huggingface/trl", stargazers_count: 9000 }))).toEqual({
            kind: "missing-value",
            stored: 0,
            actual: 9000,
            impossible: false,
        })
    })

    it("reports a rename when the API redirects to a different full name", () => {
        const r = classifyRow("100", "old/name", api({ full_name: "new/name", stargazers_count: 100 }))
        expect(r).toMatchObject({ kind: "renamed", actual: 100, renamedTo: "new/name" })
    })

    it("reports a gone repo when the API has nothing", () => {
        expect(classifyRow("100", "dead/repo", null)).toMatchObject({ kind: "gone", stored: 100 })
    })
})
