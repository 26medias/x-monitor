# Multi-Facet Observatory UI Design

**Status:** Draft
**Date:** 2026-05-10

## Problem

The existing `index.html` was built around the old single-axis `category` column. After the repo reclassification, `data/github-repos.csv` now has seven facets (`domain`, `subdomain`, `repo_type`, `language`, `platforms`, `targets`, `is_resource_list`) — none of which the UI knows about. Loading the page today shows every card as `Other` and the pill filter is useless. The user wants to browse 1086 repos filtered along the new axes.

## Goals

- Surface all seven facets as interactive filters.
- AND-of-facets, OR-within-facet semantics.
- Subdomain options cascade off currently-selected domain(s).
- Display the most-scannable facet info on each card without overwhelming it.
- Keep the existing visual aesthetic (dark theme, mint accent, Syne + IBM Plex Mono fonts).
- No new build step, no new dependencies — direct edit to `index.html`.

## Non-goals

- URL state for sharable filters.
- Server-side rendering or pagination.
- Saved filter presets.
- Light/dark theme toggle.
- Re-pricing or re-fetching CSV — single load on mount, in-memory filtering only.

## Architecture

All changes live in `index.html`. The file remains self-contained (single HTML + inline CSS + inline JS, loaded via PapaParse from CDN). No new files, no module split — the existing structure already keeps state, render, and filter logic in distinct functions and that pattern continues.

### Filter bar layout

Top row (unchanged): search input, sort `<select>`, star min/max inputs.

Second row (new): seven facet controls.

- Six popover buttons, each rendering `[Domain ▾]`, `[Subdomain ▾]`, `[Type ▾]`, `[Language ▾]`, `[Platforms ▾]`, `[Targets ▾]`.
- One inline checkbox: `[✓ Hide resource lists]`.

A popover opens on click and contains a vertical list of `<label>` rows, each `<input type="checkbox"> Value <span class="count">N</span>`. Values are sorted by descending count (most popular first). Clicking outside the popover closes it. Clicking the same button again toggles it. Only one popover open at a time.

Third row (new): active chip row. Each selected value renders as a chip `Code × Python × AI Agent ×`. Clicking the `×` removes that value. A `Clear all` link on the far right clears every facet at once.

### Subdomain cascade

When no domains are selected, the Subdomain popover lists every subdomain value across all domains, grouped under a domain header (`<div class="popover-group-header">Code</div>` then its subdomain options). When one or more domains are selected, the popover renders only the subdomains belonging to those domains (still grouped if multiple). Subdomain selections that no longer match the active domain set are auto-cleared when the user changes the domain filter.

### Card content

Replace the single `.card-cat` chip in `.card-footer` with three chips: `domain / repo_type / language`. Use small monospaced tags styled like the existing category chip but more compact. If `language` is empty, omit that chip. Layout:

```
┌──────────────────────────────────────┐
│  acme/foo                       ★ 1k │
│  Self-hosted video editing app...    │
│  [Code]  [Application]  [Python]  ↗  │
└──────────────────────────────────────┘
```

Skip `subdomain`, `platforms`, `targets`, `is_resource_list` from the card surface — they're filterable.

### Stats bar

Three stats currently: `repos`, `categories`, `total stars`. Update to:

- `repos` — total row count (unchanged).
- `domains` — count of unique non-empty domains (was `categories`).
- `languages` — count of unique non-empty languages (new).
- `total stars` — sum of `stars_num` (unchanged).

Four stats total.

### Filter logic

Apply filters in `applyFilters()`:

1. AND across facets (domain AND subdomain AND repo_type AND language AND platforms AND targets AND is_resource_list).
2. OR within a facet (selecting `Python OR TypeScript` matches either).
3. Empty selection = wildcard (no constraint from that facet).
4. `Hide resource lists` toggle: when checked, filter out `is_resource_list === true`.
5. Multi-value cells (`platforms`, `targets` — `;`-separated): a repo matches if any of its values intersects the selected set.

Search box (text) and star range stay AND-combined with the facet filter result, same as today.

## Data model

The `loadCSV` mapper reads all 13 columns into the repo objects. Multi-value strings (`platforms`, `targets`) are split on `;` into arrays. `is_resource_list` is parsed `"true" → true`.

```javascript
{
    repo_author, repo_name, repo_url, stars_num, postid, description,
    domain, subdomain, repo_type, language,
    platforms: string[],
    targets: string[],
    is_resource_list: boolean,
}
```

A precomputed `facetCounts` object holds `{ domain: Map, subdomain: Map, repo_type: Map, language: Map, platforms: Map, targets: Map }` for sorting popover entries. Built once after CSV load.

## State

Single state object replaces the existing `activeCategories: Set`:

```javascript
const state = {
    domain: new Set(),
    subdomain: new Set(),
    repo_type: new Set(),
    language: new Set(),
    platforms: new Set(),
    targets: new Set(),
    hideResourceLists: false,
}
```

Plus the existing search/sort/star inputs, read from the DOM at filter time as today.

## Components / functions

- `loadCSV()` — extended to read all 13 columns and build `facetCounts`.
- `buildFilterBar()` — generates the popover buttons and active-chip row scaffolding.
- `openPopover(facet)` / `closePopovers()` — popover visibility helpers; outside-click and `Esc` close all.
- `renderPopover(facet)` — populates the popover content from `facetCounts[facet]`, applying the subdomain cascade rule when `facet === "subdomain"`.
- `toggleFilterValue(facet, value)` — adds/removes a value from `state[facet]`; for `domain`, additionally drops any `subdomain` selections that are no longer reachable.
- `renderActiveChips()` — re-renders the chip row from current state.
- `applyFilters()` — replaces the existing single-axis filter check with the multi-facet logic above; everything else (sort, render) stays.
- `renderGrid(repos)` — card markup updated to render the three new chips.
- `clearFilters()` — clears every facet plus search/star inputs (extends the existing function).

## Styling

Match the existing aesthetic:

- Popover button: same shape as `.cat-pill` but with a chevron `▾`. Active state when the facet has at least one selected value.
- Popover panel: `var(--bg-card)` background, `var(--border)` outline, `var(--radius)` corners. Width ~240px. Max-height ~360px with internal scroll.
- Checkbox rows: hover background `var(--bg-card-hover)`. Count uses `var(--text-muted)`.
- Active chip row: chips use `var(--accent-glow)` background with `var(--accent)` border. `×` is the dim text color and brightens on hover.
- Card chips (the three new per-card tags): same compact shape, slightly smaller font, share styling with `.card-cat`.

Mobile: filter row wraps; popover panels render full-width when viewport ≤ 768px (already handled by responsive section in the existing CSS).

## Out of scope (deferred)

- URL state — encode current filter selections as `#hash` params, allow shareable links.
- Sortable popover (alphabetical vs count).
- Per-facet counts that reflect the current filter set (currently they reflect the full unfiltered dataset).
- Keyboard navigation through popover values.

## Risks

- **Popover stacking with many facets selected** — chip row could wrap to multiple lines. Acceptable; chip row is allowed to grow vertically.
- **Subdomain cascade UX confusion** — if a user selects a subdomain then clears the domain, what happens? Decision: selecting/unselecting a domain auto-clears any subdomain selections not reachable from the new domain set. The chip row reflects this. No modal warning.
- **Counts mismatch UX** — popover shows facet counts against the *full* dataset, not the currently-filtered view. This is the standard ecommerce pattern and is fine here; documented as deferred.
