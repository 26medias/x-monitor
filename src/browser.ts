// src/browser.ts
import { chromium } from "playwright"
import type { BrowserContext, Locator, Page } from "playwright"

export interface ConnectOptions {
    cdpUrl: string
}

export interface ConnectResult {
    context: BrowserContext
    page: Page
    close: () => Promise<void>
}

export async function connectBrowser(opts: ConnectOptions): Promise<ConnectResult> {
    const browser = await chromium.connectOverCDP(opts.cdpUrl)
    const contexts = browser.contexts()
    const context = contexts[0] ?? (await browser.newContext())
    const pages = context.pages()
    const page = pages.find((p) => !p.url().startsWith("chrome://")) ?? pages[0] ?? (await context.newPage())
    return {
        context,
        page,
        async close() {
            await browser.close()
        },
    }
}

export function rand(min: number, max: number): number {
    return Math.random() * (max - min) + min
}

export function delay(min: number, max: number): Promise<void> {
    return new Promise((r) => setTimeout(r, rand(min, max)))
}

export async function humanType(locator: Locator, text: string): Promise<void> {
    await locator.pressSequentially(text, { delay: rand(50, 150) })
}

export async function mouseJitter(page: Page): Promise<void> {
    const x = rand(200, 1700)
    const y = rand(150, 900)
    await page.mouse.move(x, y, { steps: Math.floor(rand(5, 15)) })
}

export async function humanScroll(page: Page): Promise<void> {
    const distance = Math.floor(rand(400, 800))
    await page.mouse.wheel(0, distance)
    await delay(1500, 3500)
}
