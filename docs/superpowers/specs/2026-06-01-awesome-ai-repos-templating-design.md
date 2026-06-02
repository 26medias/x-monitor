# Design: `awesome-ai-repos` templating + copy (iteration 2)

**Date:** 2026-06-01
**Status:** Approved (engine choice + senior pre-spec review folded in)

## Goal

The generator works but the output is "boring and dry." This iteration makes it
**copy-rich and template-driven**: a persuasive intro that sells the project, an
authored description for every domain, subdomain, and type, and a polished GitHub look
(emoji, badges, stat tables, collapsible sections) — while keeping the build a pure,
deterministic, **zero-LLM-token** transform.

All prose is **authored once** and stored in the repo (`content.ts`); the build only
arranges it. Layout lives in **typed, unit-tested template functions** (not a template
engine) so markdown correctness (blank lines, anchors, escaping) stays type-checked.

## Decisions locked

- **Voice:** enthusiast / hype — emoji-forward, high-energy, "the best of AI, curated."
- **Copy depth:** full coverage — site pitch + 19 domain paragraphs + **125** subdomain
  one-liners (every entry in `SUBDOMAINS_BY_DOMAIN`, including the 19 per-domain "Other")
  + 16 type paragraphs + 4 index-page intros.
- **Visual:** emoji category icons, shields.io badges, collapsible `<details>` lists,
  stat tables.
- **Templating mechanism:** pure-TS template functions + external `content.ts`. **No Eta
  / no template engine** (senior review: `autoEscape:false` + helper-passing discards the
  escaping/anchor/blank-line safety that dominates correctness here). "Customizing the
  look" = editing `content.ts` (copy/emoji) and the focused functions in `templates.ts`.

## Architecture

```
src/awesome/
  data.ts        (unchanged) grouping/sorting
  render.ts      low-level primitives — UPDATED: escapeText also escapes `|`
  content.ts     NEW — single source of all prose (typed)
  templates.ts   NEW — typed layout functions returning markdown strings
  build.ts       UPDATED — build view-models from data+content, call templates, write
templates/        NOT created — there are no engine template files; layout is in templates.ts
```

`build.ts` builds a **view-model (VM)** per page (groups + counts + the right copy +
pre-rendered, escaped entry strings) and passes it to a `templates.ts` function. Entry
lines are still produced by the tested `entryLine()` in `render.ts`, so escaping never
leaks into layout code.

## `render.ts` change

`escapeText` currently escapes `` ` ``, `*`, `_`, `[`, `]`. **Add `|`** to the escaped
set so descriptions/names are safe inside GFM tables. New test covers it. (Anchors,
slugs, `formatStars`, `entryLine` unchanged.)

## `content.ts` — the prose (typed, authored once)

```ts
export interface CategoryCopy { emoji: string; blurb: string }   // blurb: 1–3 hype sentences
export interface PageIntro { title?: string; intro: string }

export const SITE: {
    title: string; tagline: string; pitch: string; footer: string
}

export const DOMAIN_COPY: Record<Domain, CategoryCopy>                 // 19
export const SUBDOMAIN_COPY: Record<Domain, Record<string, string>>    // nested, schema-keyed
export const TYPE_COPY: Record<RepoType, CategoryCopy>                 // 16
export const PAGE_COPY: {
    byLanguage: PageIntro; byTarget: PageIntro; topStarred: PageIntro; resourceLists: PageIntro
}
```

- **Nested keying** for subdomains (`SUBDOMAIN_COPY[domain][subdomain]`) — not a flat
  `"Domain/Subdomain"` string — because subdomain names repeat across domains and contain
  slashes (`RL/RLHF`). Keys come straight from `SUBDOMAINS_BY_DOMAIN`.
- Emoji are stored per domain/type. Subdomains have no emoji (see anchor safety).

### Completeness test = strict bijection

A test in `src/tests/awesome-content.test.ts` asserts, against `schema.ts`:
- every `Domain` has `DOMAIN_COPY[d]` with non-empty `emoji` and `blurb`, and there are
  **no extra** keys;
- for every domain, `Object.keys(SUBDOMAIN_COPY[d])` **equals** `SUBDOMAINS_BY_DOMAIN[d]`
  as a set (no missing, no dead copy);
- every `RepoType` has `TYPE_COPY[t]` with non-empty `emoji`/`blurb`, no extras;
- `PAGE_COPY` has all four intros non-empty.

This fails loudly when the taxonomy grows, and forbids orphan copy.

## `templates.ts` — layout functions

Small, composable, each returns a markdown string. GFM-structural helpers are tested in
isolation:

- `banner()` → the `<!-- generated … -->` line.
- `backLink(to)` → `[↑ Back to index](to)`.
- `badges(stats)` → a shields.io badge row (static endpoints; **no date badges** — keeps
  output byte-stable). E.g. total repos, total stars, domains, live-site link, license.
- `statTable(rows)` → a GFM table (`| … |` with the `---` separator row and surrounding
  blank lines). Cell text pre-escaped.
- `detailsBlock(summary, innerMarkdown)` → a GFM-correct collapsible:
  ```
  <details>
  <summary>summary</summary>

  innerMarkdown

  </details>
  ```
  (blank line after `</summary>` and before `</details>` so the markdown inside renders).
- `section(heading, oneLiner, body)` → `## heading\n\noneLiner\n\nbody`.
- Page builders: `readmePage(vm)`, `domainPage(vm)`, `typePage(vm)`, `sectionedPage(vm)`,
  `topStarredPage(vm)` — each composes the above + `entryLine` output.

### Anchor safety (unchanged invariant, now tested)

- **Domain & type** headings/TOC entries carry emoji. These link to *files*
  (`domains/code.md`), so emoji never touch an anchor.
- **Subdomain `##` headings stay plain text** — the README "Browse by Subdomain" TOC
  deep-links to their GitHub anchors via `headingAnchor`, and emoji would corrupt the
  anchor. A template test asserts `domainPage` emits `## <subdomain>` with no emoji and
  that the README TOC anchor equals `headingAnchor(subdomain)`.
- README in-page section headings (e.g. `## Browse by Domain`) are not anchor targets, so
  their styling is free.

### Collapsible policy

Each subdomain section keeps its plain `## heading` + one-liner, then wraps its repo list
in `detailsBlock` **only when the list exceeds `COLLAPSE_THRESHOLD` (10) entries**;
shorter lists render inline. Same policy for the long language/target sections. Constant
lives in `build.ts`.

## README composition

1. `# SITE.title` + tagline.
2. `badges(...)` row.
3. `SITE.pitch` (multi-paragraph sell).
4. A **stat table** hook (counts per domain, or top languages) via `statTable`.
5. **Browse by Domain** — emoji + link + count per domain.
6. **Browse by Subdomain** — nested; deep-links to plain subdomain anchors.
7. **Browse by Type** — emoji + link + count.
8. **More ways to browse** — links to the four index pages.
9. `SITE.footer` CTA (link to live site, how it's generated, contribute note).

Every generated page still starts with `banner()` and (except README) a back link. **No
timestamps anywhere** — output stays byte-stable.

## Build via workflow (copy fan-out)

1. **Scaffold:** add `content.ts` types + `templates.ts` signatures + the (red)
   completeness test; update `escapeText` for `|`.
2. **Author copy (parallel):** agents are handed **schema-derived key lists** and fill
   *values only — they never invent keys*. ~5 domain-cluster agents (each: 3–4 domains
   with their exact subdomain lists → emoji + blurb + one-liner per subdomain), 1 types
   agent, 1 site-pitch agent, 1 page-intros agent. Each returns structured JSON validated
   against a schema.
3. **Voice-normalization pass:** one agent reviews all assembled copy for consistent hype
   voice and length bounds, returns normalized copy.
4. **Assemble:** write `content.ts` from the normalized JSON; completeness test goes
   green.
5. **Templates + wire:** implement `templates.ts`, refit `build.ts` to VMs, update tests.
6. **Verify:** typecheck, full suite, `npm run build:awesome`, byte-stability (run twice,
   no diff), spot-check rendered README + one domain page (emoji headings, badges, a
   `<details>` block, a slash-subdomain deep-link).

## Testing

- `awesome-content.test.ts` — the bijection completeness test (above).
- `awesome-render.test.ts` — add the `|`-escaping case.
- `awesome-templates.test.ts` — `detailsBlock` blank-line structure; `statTable` GFM
  shape; `badges` row; `domainPage` (emoji on domain heading, plain subdomain headings,
  one-liner present, collapsible past threshold, back link, banner); README TOC anchor ==
  `headingAnchor(subdomain)`.
- `awesome-build.test.ts` — updated smoke test: file set unchanged, banners present,
  README contains pitch + badges + stat table + slash-subdomain deep-link, resource lists
  still segregated, by-target still partial.
- Byte-stability check in the verify phase.

## Out of scope

- Any template-engine dependency.
- Changing the file/URL structure of the output (same 39-file layout).
- Pushing the generated repo; CSV/pipeline changes; the live website.
