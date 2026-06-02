// src/storage.ts
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Post } from "./types.ts"

export function postPath(root: string, date: string, tweetId: string): string {
    return join(root, "data", date, `${tweetId}.json`)
}

export function mediaDir(root: string, date: string): string {
    return join(root, "data", date, "media")
}

export function todayDate(): string {
    const d = new Date()
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, "0")
    const day = String(d.getDate()).padStart(2, "0")
    return `${y}-${m}-${day}`
}

export async function writePost(root: string, date: string, post: Post): Promise<string> {
    const dir = join(root, "data", date)
    await mkdir(dir, { recursive: true })
    const path = postPath(root, date, post.id)
    await writeFile(path, JSON.stringify(post, null, 2), "utf8")
    return path
}
