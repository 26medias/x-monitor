// src/types.ts

import type { Domain, RepoType, Platform, Target } from "./schema.ts"

export type MediaKind = "image" | "video" | "gif"

export interface Media {
    type: MediaKind
    url: string
    localPath: string         // relative to data/YYYY-MM-DD/, e.g. "media/123_0.jpg"
    width?: number
    height?: number
}

export interface Author {
    handle: string            // no leading @
    displayName: string
    verified: boolean
    avatarUrl?: string
}

export interface Metrics {
    likes: number
    retweets: number
    replies: number
    views: number
    bookmarks?: number
}

export interface QuotedPost {
    id: string
    url: string
    author: Author
    text: string
    timestamp: string         // ISO 8601
    media: Media[]
}

export interface Comment {
    id: string
    url: string
    author: Author
    text: string
    timestamp: string
    metrics: Metrics
    media: Media[]
    links: string[]
    hashtags: string[]
    mentions: string[]
    is_repost: boolean
    original_author?: string
    quoted_post?: QuotedPost
    _errors?: string[]
}

export interface Classification {
    matched: boolean
    reasoning: string
    subject: string
}

export interface RepoClassification {
    domain: Domain
    subdomain: string
    repo_type: RepoType
    platforms: Platform[]
    targets: Target[]
    is_resource_list: boolean
    description: string         // Gemini-rewritten 1-2 sentence summary
}

export interface Post {
    id: string
    url: string
    scraped_at: string
    author: Author
    text: string
    timestamp: string
    metrics: Metrics
    media: Media[]
    links: string[]
    hashtags: string[]
    mentions: string[]
    is_repost: boolean
    original_author?: string
    quoted_post?: QuotedPost
    category: Classification
    comments: Comment[]
    _errors?: string[]
}

export interface RunError {
    id?: string
    phase: string
    message: string
}

export interface RunSummary {
    date: string              // YYYY-MM-DD
    subject: string
    scanned: number
    matched: number
    written: number
    errors: RunError[]
}

export interface CliOptions {
    subject: string
    maxPosts: number
    topComments: number
    threshold: number
}
