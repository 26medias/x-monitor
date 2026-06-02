// src/media.ts
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

export function postMediaName(tweetId: string, n: number, ext: string): string {
    return `${tweetId}_${n}.${ext}`
}

export function commentMediaName(tweetId: string, commentId: string, n: number, ext: string): string {
    return `${tweetId}_${commentId}_${n}.${ext}`
}

export function extFromUrl(url: string, fallback = "bin"): string {
    try {
        const u = new URL(url)
        const fmt = u.searchParams.get("format")
        if (fmt) return fmt.toLowerCase()
        const path = u.pathname
        const dot = path.lastIndexOf(".")
        if (dot === -1 || dot === path.length - 1) return fallback
        return path.slice(dot + 1).toLowerCase()
    } catch {
        return fallback
    }
}

export interface DownloadOptions {
    url: string
    mediaDir: string
    filename: string
    fetchImpl?: typeof fetch
}

export async function downloadMedia(opts: DownloadOptions): Promise<string> {
    const fetchImpl = opts.fetchImpl ?? fetch
    const res = await fetchImpl(opts.url)
    if (!res.ok) {
        throw new Error(`download failed: ${res.status} ${opts.url}`)
    }
    const buf = Buffer.from(await res.arrayBuffer())
    await mkdir(opts.mediaDir, { recursive: true })
    await writeFile(join(opts.mediaDir, opts.filename), buf)
    return `media/${opts.filename}`
}
