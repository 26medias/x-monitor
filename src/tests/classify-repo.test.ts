// src/tests/classify-repo.test.ts
import { describe, it, expect, vi } from "vitest"
import { classifyRepos, type RepoForClassification } from "../classify-repo.ts"
import type { GeminiClient } from "../classify.ts"

const mkRepo = (idx: number, name: string, ghDescription: string, language = "Python"): RepoForClassification => ({
    idx,
    owner: "acme",
    name,
    ghDescription,
    language,
    topics: [],
    tweetText: "",
})

describe("classifyRepos", () => {
    it("calls Gemini once with batched repos and parses structured response", async () => {
        const repos = [
            mkRepo(0, "video-tool", "Open-source video editor"),
            mkRepo(1, "claude-skills", "Curated Claude Code skill packs"),
        ]
        const client: GeminiClient = {
            classify: vi.fn().mockResolvedValue(JSON.stringify([
                {
                    idx: 0,
                    description: "Self-hosted video editing app for the desktop.",
                    domain: "Video",
                    subdomain: "Editor",
                    repo_type: "Application",
                    platforms: ["macOS", "Windows", "Linux"],
                    targets: [],
                    is_resource_list: false,
                },
                {
                    idx: 1,
                    description: "Curated set of skills for Claude Code.",
                    domain: "Code",
                    subdomain: "CLI Coding Agent",
                    repo_type: "Skill Pack",
                    platforms: [],
                    targets: ["Claude Code"],
                    is_resource_list: true,
                },
            ])),
        }

        const result = await classifyRepos(repos, client)

        expect(client.classify).toHaveBeenCalledTimes(1)
        const prompt = (client.classify as ReturnType<typeof vi.fn>).mock.calls[0][0] as string
        expect(prompt).toContain("Video")
        expect(prompt).toContain("Skill Pack")
        expect(prompt).toContain("acme/video-tool")

        expect(result.get(0)).toMatchObject({
            domain: "Video",
            subdomain: "Editor",
            repo_type: "Application",
            platforms: ["macOS", "Windows", "Linux"],
            targets: [],
            is_resource_list: false,
        })
        expect(result.get(1)).toMatchObject({
            domain: "Code",
            repo_type: "Skill Pack",
            targets: ["Claude Code"],
            is_resource_list: true,
        })
    })

    it("strips markdown code fences from response", async () => {
        const client: GeminiClient = {
            classify: vi.fn().mockResolvedValue(
                '```json\n[{"idx":0,"description":"x","domain":"Other","subdomain":"Other","repo_type":"Library","platforms":[],"targets":[],"is_resource_list":false}]\n```',
            ),
        }
        const result = await classifyRepos([mkRepo(0, "a", "b")], client)
        expect(result.get(0)?.domain).toBe("Other")
    })

    it("falls back to safe defaults for invalid enum values", async () => {
        const client: GeminiClient = {
            classify: vi.fn().mockResolvedValue(JSON.stringify([
                {
                    idx: 0,
                    description: "x",
                    domain: "Cybernetics",        // not in DOMAINS
                    subdomain: "Mainframe",       // not in any subdomain list
                    repo_type: "Spacecraft",      // not in REPO_TYPES
                    platforms: ["Quantum"],       // not in PLATFORMS
                    targets: ["Skynet"],          // not in TARGETS
                    is_resource_list: false,
                },
            ])),
        }
        const result = await classifyRepos([mkRepo(0, "a", "b")], client)
        const c = result.get(0)!
        expect(c.domain).toBe("Other")
        expect(c.subdomain).toBe("Other")
        expect(c.repo_type).toBe("Library")
        expect(c.platforms).toEqual([])
        expect(c.targets).toEqual([])
        expect(c.is_resource_list).toBe(false)
    })

    it("returns empty map when input is empty (no Gemini call)", async () => {
        const client: GeminiClient = { classify: vi.fn() }
        const result = await classifyRepos([], client)
        expect(result.size).toBe(0)
        expect(client.classify).not.toHaveBeenCalled()
    })

    it("returns empty map when response is malformed", async () => {
        const client: GeminiClient = { classify: vi.fn().mockResolvedValue("not json") }
        const result = await classifyRepos([mkRepo(0, "a", "b")], client)
        expect(result.size).toBe(0)
    })
})
