# Multi-Facet Observatory UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild the filter UI in `index.html` to support the 7-facet schema (domain, subdomain, repo_type, language, platforms, targets, is_resource_list) introduced by the repo reclassification work.

**Architecture:** All edits land in the single self-contained `index.html` file (inline CSS + inline JS, no build step). Four sequential tasks decompose the change by responsibility: data layer (parse + counts + stats), filter UI markup + styling, filter state/popover/logic, then card rendering.

**Tech Stack:** Vanilla browser JS, inline `<style>` block, PapaParse from CDN (existing). No new dependencies.

---

## File structure

All four tasks edit a single file: `index.html`.

- **Task 1** modifies `loadCSV()`, the stats bar HTML, and the stats-population code (~3 distinct sections in the existing file).
- **Task 2** replaces the `.category-pills` div with the new filter scaffold + adds CSS for popovers, active chips, and the new card chip layout.
- **Task 3** adds the filter state object + popover/filter helper functions, rewrites `applyFilters()`, extends `clearFilters()`, removes the old `toggleCategory()` function.
- **Task 4** rewrites the card markup inside `renderGrid()` for the three-chip footer.

**Out of scope** (deferred per spec):
- URL state for sharable filters.
- Per-facet counts that reflect current filtered view.
- Sortable popover (alphabetical vs count).
- Keyboard navigation through popover values.

**Verification:** No project test infrastructure covers `index.html`. After each task, a syntax check confirms the inline JS still parses. Visual verification happens at the end via a local server.

---

## Task 1: Data layer — parse 13 columns, build facetCounts, update stats

**Files:**
- Modify: `index.html` — `loadCSV()` function (~line 740–770), stats bar HTML (~line 533–545)

- [ ] **Step 1: Replace the stats bar HTML**

Locate this block in `index.html`:

```html
    <div class="stats-bar" id="statsBar">
        <div class="stat">
            <span class="stat-value" id="totalRepos">-</span>
            <span class="stat-label">repos</span>
        </div>
        <div class="stat">
            <span class="stat-value" id="totalCategories">-</span>
            <span class="stat-label">categories</span>
        </div>
        <div class="stat">
            <span class="stat-value" id="totalStars">-</span>
            <span class="stat-label">total stars</span>
        </div>
    </div>
```

Replace with:

```html
    <div class="stats-bar" id="statsBar">
        <div class="stat">
            <span class="stat-value" id="totalRepos">-</span>
            <span class="stat-label">repos</span>
        </div>
        <div class="stat">
            <span class="stat-value" id="totalDomains">-</span>
            <span class="stat-label">domains</span>
        </div>
        <div class="stat">
            <span class="stat-value" id="totalLanguages">-</span>
            <span class="stat-label">languages</span>
        </div>
        <div class="stat">
            <span class="stat-value" id="totalStars">-</span>
            <span class="stat-label">total stars</span>
        </div>
    </div>
```

- [ ] **Step 2: Replace the module-level state variables**

Locate these lines at the top of the page script (right after `<script>` opens, ~line 584–586):

```javascript
let allRepos = [];
let activeCategories = new Set();
let categoryCounts = {};
```

Replace with:

```javascript
let allRepos = [];
let facetCounts = { domain: new Map(), subdomain: new Map(), repo_type: new Map(), language: new Map(), platforms: new Map(), targets: new Map() };
const state = {
    domain: new Set(),
    subdomain: new Set(),
    repo_type: new Set(),
    language: new Set(),
    platforms: new Set(),
    targets: new Set(),
    hideResourceLists: false,
};
```

- [ ] **Step 3: Rewrite `loadCSV()`**

Locate the existing `loadCSV()` function in the script block (~line 740 onward) and replace it entirely with:

```javascript
function loadCSV() {
    Papa.parse('data/github-repos.csv', {
        download: true,
        header: true,
        skipEmptyLines: true,
        complete(results) {
            allRepos = results.data.map(row => {
                const stars = row.stars ? parseInt(row.stars, 10) : null;
                const splitMulti = (s) => (s || '').split(';').map(v => v.trim()).filter(Boolean);
                return {
                    repo_author: (row.repo_author || '').trim(),
                    repo_name: (row.repo_name || '').trim(),
                    repo_url: (row.repo_url || '').trim(),
                    stars_num: isNaN(stars) ? null : stars,
                    postid: (row.postid || '').trim(),
                    description: (row.description || '').trim(),
                    domain: (row.domain || 'Other').trim(),
                    subdomain: (row.subdomain || 'Other').trim(),
                    repo_type: (row.repo_type || 'Library').trim(),
                    language: (row.language || '').trim(),
                    platforms: splitMulti(row.platforms),
                    targets: splitMulti(row.targets),
                    is_resource_list: (row.is_resource_list || '').trim() === 'true',
                };
            }).filter(r => r.repo_name);

            // Build facet counts
            facetCounts = { domain: new Map(), subdomain: new Map(), repo_type: new Map(), language: new Map(), platforms: new Map(), targets: new Map() };
            const bump = (m, v) => { if (v) m.set(v, (m.get(v) || 0) + 1); };
            for (const r of allRepos) {
                bump(facetCounts.domain, r.domain);
                bump(facetCounts.subdomain, r.subdomain);
                bump(facetCounts.repo_type, r.repo_type);
                bump(facetCounts.language, r.language);
                for (const p of r.platforms) bump(facetCounts.platforms, p);
                for (const t of r.targets) bump(facetCounts.targets, t);
            }

            // Stats bar
            document.getElementById('totalRepos').textContent = allRepos.length;
            document.getElementById('totalDomains').textContent = facetCounts.domain.size;
            document.getElementById('totalLanguages').textContent = facetCounts.language.size;
            const totalStars = allRepos.reduce((sum, r) => sum + (r.stars_num || 0), 0);
            document.getElementById('totalStars').textContent = formatTotalStars(totalStars);

            buildFilterBar();
            applyFilters();
        },
        error(err) {
            document.getElementById('grid').innerHTML = `<div class="empty-state"><div class="icon">/dev/null</div><p>Failed to load data: ${escapeHtml(err.message || String(err))}</p></div>`;
        },
    });
}
```

Note: `buildFilterBar()` will be defined in Task 3. For Task 1 verification, the reference will throw at runtime, but the file parses fine — that's what we check.

- [ ] **Step 4: Verify the inline script parses**

Run from the project root:

```bash
node -e '
const fs = require("fs");
const vm = require("vm");
const html = fs.readFileSync("index.html", "utf8");
const matches = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/g)];
const inline = matches.filter(m => !m[0].includes("src=")).pop();
if (!inline) { console.error("no inline script found"); process.exit(1); }
try { new vm.Script(inline[1]); console.log("script parses ok"); }
catch (e) { console.error("syntax error:", e.message); process.exit(1); }
'
```

Expected: `script parses ok`.

- [ ] **Step 5: Commit**

```bash
git add index.html
git commit -m "feat(x): parse 13-column repos and surface domains/languages stats"
```

---

## Task 2: Filter UI scaffold — HTML markup + CSS

**Files:**
- Modify: `index.html` — `.category-pills` block (~line 570), CSS additions before `</style>`

- [ ] **Step 1: Replace the `.category-pills` div with the new filter scaffold**

Locate this line (around line 570):

```html
    <div class="category-pills" id="categoryPills"></div>
```

Replace with:

```html
    <div class="facet-row" id="facetRow"></div>
    <div class="active-chips-row" id="activeChipsRow"></div>
```

- [ ] **Step 2: Replace the old `.category-pills` CSS rule**

Locate the existing `.category-pills` CSS rule (~line 214 onward) and the `.cat-pill` rule, plus the `.card-cat` rule used inside the card footer. Read the file first to find their exact line ranges, then replace them with the new ruleset below (placed in the same general region of the stylesheet — they share aesthetics).

The existing rules to remove are likely:
- `.category-pills { ... }`
- `.cat-pill { ... }`, `.cat-pill:hover { ... }`, `.cat-pill.active { ... }`, `.cat-pill .count { ... }`
- `.card-cat { ... }` and any `.card-cat[data-cat=...]` color rules

Replace them with the following block. Place after the existing `.filters` rule:

```css
/* --- FACET FILTERS --- */
.facet-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    padding-top: 16px;
}
.facet-button {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    color: var(--text-secondary);
    padding: 6px 12px;
    border-radius: 999px;
    font-family: inherit;
    font-size: 12px;
    cursor: pointer;
    transition: all 0.15s ease;
    position: relative;
}
.facet-button:hover {
    background: var(--bg-card-hover);
    border-color: var(--border-hover);
    color: var(--text-primary);
}
.facet-button.has-selection {
    border-color: var(--accent);
    color: var(--accent);
    background: var(--accent-glow);
}
.facet-button .chevron {
    font-size: 10px;
    opacity: 0.7;
}
.facet-button .badge {
    background: var(--accent);
    color: var(--bg-deep);
    font-size: 10px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 999px;
    margin-left: 2px;
}
.facet-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-secondary);
    font-size: 12px;
    cursor: pointer;
    padding: 6px 12px;
    border-radius: 999px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    user-select: none;
}
.facet-toggle:hover {
    background: var(--bg-card-hover);
    color: var(--text-primary);
}
.facet-toggle input {
    accent-color: var(--accent);
    cursor: pointer;
}
.facet-toggle.checked {
    border-color: var(--accent);
    color: var(--accent);
    background: var(--accent-glow);
}

.facet-popover {
    position: absolute;
    top: calc(100% + 8px);
    left: 0;
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    width: 260px;
    max-height: 360px;
    overflow-y: auto;
    z-index: 100;
    padding: 6px 0;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
    font-size: 12px;
}
.popover-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    cursor: pointer;
    color: var(--text-primary);
}
.popover-row:hover {
    background: var(--bg-card-hover);
}
.popover-row input {
    accent-color: var(--accent);
    cursor: pointer;
}
.popover-row .label {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.popover-row .count {
    color: var(--text-muted);
    font-size: 11px;
}
.popover-group-header {
    padding: 8px 12px 4px;
    color: var(--text-muted);
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    font-weight: 600;
}

.active-chips-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding-top: 12px;
    min-height: 0;
}
.active-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: var(--accent-glow);
    border: 1px solid var(--accent);
    color: var(--accent);
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 11px;
    font-family: inherit;
}
.active-chip .facet-name {
    color: var(--text-muted);
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
}
.active-chip button {
    background: none;
    border: none;
    color: var(--text-muted);
    cursor: pointer;
    font-size: 14px;
    line-height: 1;
    padding: 0;
    transition: color 0.15s ease;
}
.active-chip button:hover {
    color: var(--danger);
}
.clear-all-link {
    margin-left: auto;
    color: var(--text-muted);
    background: none;
    border: none;
    font-family: inherit;
    font-size: 11px;
    cursor: pointer;
    text-decoration: underline;
    align-self: center;
}
.clear-all-link:hover {
    color: var(--text-primary);
}

/* --- CARD TAGS (replaces single .card-cat) --- */
.card-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    flex: 1;
}
.card-tag {
    background: var(--bg-card-hover);
    border: 1px solid var(--border);
    color: var(--text-secondary);
    padding: 2px 8px;
    border-radius: var(--radius-sm);
    font-size: 10px;
    font-family: inherit;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    white-space: nowrap;
}
.card-tag.domain {
    color: var(--accent);
    border-color: var(--accent);
    background: var(--accent-glow);
}
```

- [ ] **Step 3: Adjust responsive section for mobile**

Locate the `@media (max-width: 768px)` rule (~line 516–525). Update it to include:

```css
@media (max-width: 768px) {
    .header { padding: 32px 20px 0; }
    .header h1 { font-size: 28px; }
    .filters { padding: 20px; }
    .grid-container { padding: 8px 20px 60px; }
    .grid { grid-template-columns: 1fr; }
    .stats-bar { gap: 16px; flex-wrap: wrap; }
    .filter-row { flex-direction: column; align-items: stretch; }
    .search-box { max-width: none; }
    .facet-popover { width: calc(100vw - 40px); max-width: 320px; }
}
```

- [ ] **Step 4: Verify the inline script still parses**

```bash
node -e '
const fs = require("fs");
const vm = require("vm");
const html = fs.readFileSync("index.html", "utf8");
const matches = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/g)];
const inline = matches.filter(m => !m[0].includes("src=")).pop();
if (!inline) { console.error("no inline script found"); process.exit(1); }
try { new vm.Script(inline[1]); console.log("script parses ok"); }
catch (e) { console.error("syntax error:", e.message); process.exit(1); }
'
```

Expected: `script parses ok`.

- [ ] **Step 5: Commit**

```bash
git add index.html
git commit -m "feat(x): scaffold facet filter row + popover/chip CSS"
```

---

## Task 3: Filter state, popover logic, multi-facet applyFilters

**Files:**
- Modify: `index.html` — script block: remove `toggleCategory`/`buildCategoryPills`, add filter helpers, rewrite `applyFilters`/`clearFilters`

- [ ] **Step 1: Remove the obsolete `buildCategoryPills` and `toggleCategory` functions**

Locate and delete the entire `buildCategoryPills()` function (~line 606–617) and the entire `toggleCategory(cat)` function (~line 619–641).

- [ ] **Step 2: Add the filter-bar builder, popover machinery, and multi-facet apply**

Add these new functions immediately after the `escapeHtml()` helper (i.e. before where `buildCategoryPills` used to live):

```javascript
const FACET_LABELS = {
    domain: 'Domain',
    subdomain: 'Subdomain',
    repo_type: 'Type',
    language: 'Language',
    platforms: 'Platforms',
    targets: 'Targets',
};
const FACET_ORDER = ['domain', 'subdomain', 'repo_type', 'language', 'platforms', 'targets'];

function buildFilterBar() {
    const row = document.getElementById('facetRow');
    const buttons = FACET_ORDER.map((facet) => `
        <div class="facet-wrap" style="position: relative;">
            <button class="facet-button" data-facet="${facet}" onclick="togglePopover('${facet}')">
                <span>${FACET_LABELS[facet]}</span>
                <span class="badge" style="display:none"></span>
                <span class="chevron">▾</span>
            </button>
        </div>
    `).join('');
    const toggle = `
        <label class="facet-toggle" id="resourceListToggle">
            <input type="checkbox" id="hideResourceListsInput" onchange="toggleHideResourceLists()">
            <span>Hide resource lists</span>
        </label>
    `;
    row.innerHTML = buttons + toggle;
    renderActiveChips();
}

function togglePopover(facet) {
    const existing = document.querySelector('.facet-popover');
    const sameOpen = existing && existing.dataset.facet === facet;
    closePopovers();
    if (sameOpen) return;
    const button = document.querySelector(`.facet-button[data-facet="${facet}"]`);
    if (!button) return;
    const popover = document.createElement('div');
    popover.className = 'facet-popover';
    popover.dataset.facet = facet;
    popover.innerHTML = renderPopoverBody(facet);
    button.parentElement.appendChild(popover);
}

function closePopovers() {
    document.querySelectorAll('.facet-popover').forEach((p) => p.remove());
}

function renderPopoverBody(facet) {
    const selected = state[facet];
    if (facet === 'subdomain') {
        // Group by domain, restricted to currently selected domains (or all if none selected)
        const allowedDomains = state.domain.size > 0 ? state.domain : new Set(facetCounts.domain.keys());
        // Build domain → [{value, count}] map for subdomains by walking allRepos
        const byDomain = new Map();
        for (const r of allRepos) {
            if (!allowedDomains.has(r.domain)) continue;
            if (!byDomain.has(r.domain)) byDomain.set(r.domain, new Map());
            const m = byDomain.get(r.domain);
            m.set(r.subdomain, (m.get(r.subdomain) || 0) + 1);
        }
        const groups = [...byDomain.entries()].sort((a, b) => a[0].localeCompare(b[0]));
        return groups.map(([dom, m]) => {
            const entries = [...m.entries()].sort((a, b) => b[1] - a[1]);
            const items = entries.map(([val, count]) => popoverRowHtml(facet, val, count, selected.has(val))).join('');
            return `<div class="popover-group-header">${escapeHtml(dom)}</div>${items}`;
        }).join('') || `<div class="popover-row"><span class="label" style="color:var(--text-muted)">No subdomains</span></div>`;
    }
    const entries = [...facetCounts[facet].entries()].sort((a, b) => b[1] - a[1]);
    if (entries.length === 0) {
        return `<div class="popover-row"><span class="label" style="color:var(--text-muted)">No values</span></div>`;
    }
    return entries.map(([val, count]) => popoverRowHtml(facet, val, count, selected.has(val))).join('');
}

function popoverRowHtml(facet, value, count, checked) {
    const safeVal = escapeHtml(value);
    return `<label class="popover-row" onclick="event.stopPropagation()">
        <input type="checkbox" ${checked ? 'checked' : ''} onchange="toggleFilterValue('${facet}', this.dataset.value)" data-value="${safeVal}">
        <span class="label">${safeVal}</span>
        <span class="count">${count}</span>
    </label>`;
}

function toggleFilterValue(facet, value) {
    if (state[facet].has(value)) state[facet].delete(value);
    else state[facet].add(value);

    if (facet === 'domain') {
        // Drop subdomains that are no longer reachable from any selected domain
        if (state.domain.size > 0) {
            const reachable = new Set();
            for (const r of allRepos) {
                if (state.domain.has(r.domain)) reachable.add(r.subdomain);
            }
            for (const s of [...state.subdomain]) {
                if (!reachable.has(s)) state.subdomain.delete(s);
            }
        }
        // Re-render subdomain popover if it's open
        const open = document.querySelector('.facet-popover');
        if (open && open.dataset.facet === 'subdomain') {
            open.innerHTML = renderPopoverBody('subdomain');
        }
    }

    updateFacetButtonBadges();
    renderActiveChips();
    applyFilters();
}

function toggleHideResourceLists() {
    state.hideResourceLists = document.getElementById('hideResourceListsInput').checked;
    document.getElementById('resourceListToggle').classList.toggle('checked', state.hideResourceLists);
    renderActiveChips();
    applyFilters();
}

function updateFacetButtonBadges() {
    for (const facet of FACET_ORDER) {
        const button = document.querySelector(`.facet-button[data-facet="${facet}"]`);
        if (!button) continue;
        const count = state[facet].size;
        button.classList.toggle('has-selection', count > 0);
        const badge = button.querySelector('.badge');
        if (count > 0) {
            badge.textContent = count;
            badge.style.display = 'inline-block';
        } else {
            badge.style.display = 'none';
        }
    }
}

function renderActiveChips() {
    const row = document.getElementById('activeChipsRow');
    const chips = [];
    for (const facet of FACET_ORDER) {
        for (const value of state[facet]) {
            chips.push(`<span class="active-chip">
                <span class="facet-name">${FACET_LABELS[facet]}</span>
                <span>${escapeHtml(value)}</span>
                <button onclick="toggleFilterValue('${facet}', '${escapeHtml(value).replace(/'/g, "\\'")}')">×</button>
            </span>`);
        }
    }
    if (state.hideResourceLists) {
        chips.push(`<span class="active-chip">
            <span>Hide resource lists</span>
            <button onclick="document.getElementById('hideResourceListsInput').checked=false; toggleHideResourceLists()">×</button>
        </span>`);
    }
    const hasAny = chips.length > 0;
    row.innerHTML = chips.join('') + (hasAny ? `<button class="clear-all-link" onclick="clearFilters()">Clear all</button>` : '');
    updateFacetButtonBadges();
}
```

- [ ] **Step 3: Rewrite `applyFilters()`**

Replace the existing `applyFilters()` (~line 643–684) with:

```javascript
function applyFilters() {
    const query = document.getElementById('searchInput').value.toLowerCase().trim();
    const sortVal = document.getElementById('sortSelect').value;
    const minStars = parseInt(document.getElementById('minStars').value) || 0;
    const maxStarsVal = document.getElementById('maxStars').value;
    const maxStars = maxStarsVal ? parseInt(maxStarsVal) : Infinity;

    function matchSingle(facet, value) {
        const sel = state[facet];
        if (sel.size === 0) return true;
        return sel.has(value);
    }
    function matchMulti(facet, values) {
        const sel = state[facet];
        if (sel.size === 0) return true;
        return values.some(v => sel.has(v));
    }

    let filtered = allRepos.filter(r => {
        if (!matchSingle('domain', r.domain)) return false;
        if (!matchSingle('subdomain', r.subdomain)) return false;
        if (!matchSingle('repo_type', r.repo_type)) return false;
        if (!matchSingle('language', r.language)) return false;
        if (!matchMulti('platforms', r.platforms)) return false;
        if (!matchMulti('targets', r.targets)) return false;
        if (state.hideResourceLists && r.is_resource_list) return false;

        const stars = r.stars_num;
        if (stars !== null) {
            if (stars < minStars || stars > maxStars) return false;
        } else if (minStars > 0) {
            return false;
        }

        if (query) {
            const haystack = `${r.repo_name} ${r.repo_author} ${r.description} ${r.domain} ${r.subdomain} ${r.repo_type} ${r.language}`.toLowerCase();
            const terms = query.split(/\s+/);
            for (const t of terms) {
                if (!haystack.includes(t)) return false;
            }
        }

        return true;
    });

    filtered.sort((a, b) => {
        const sa = a.stars_num ?? -1;
        const sb = b.stars_num ?? -1;
        switch (sortVal) {
            case 'stars-desc': return sb - sa;
            case 'stars-asc': return sa - sb;
            case 'name-asc': return a.repo_name.localeCompare(b.repo_name);
            case 'name-desc': return b.repo_name.localeCompare(a.repo_name);
            default: return 0;
        }
    });

    renderGrid(filtered);
}
```

- [ ] **Step 4: Rewrite `clearFilters()`**

Replace the existing `clearFilters()` function with:

```javascript
function clearFilters() {
    document.getElementById('searchInput').value = '';
    document.getElementById('minStars').value = '';
    document.getElementById('maxStars').value = '';
    for (const facet of FACET_ORDER) state[facet].clear();
    state.hideResourceLists = false;
    const hideInput = document.getElementById('hideResourceListsInput');
    if (hideInput) hideInput.checked = false;
    document.getElementById('resourceListToggle')?.classList.remove('checked');
    closePopovers();
    renderActiveChips();
    applyFilters();
}
```

- [ ] **Step 5: Wire outside-click and Esc to close popovers**

At the end of the script block (before `loadCSV()` is called at the very bottom — typically inside a DOM ready handler or just before `</script>`), add:

```javascript
document.addEventListener('click', (e) => {
    if (e.target.closest('.facet-popover') || e.target.closest('.facet-button')) return;
    closePopovers();
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePopovers();
});
```

Place this immediately before the `loadCSV();` call.

- [ ] **Step 6: Verify the inline script parses**

```bash
node -e '
const fs = require("fs");
const vm = require("vm");
const html = fs.readFileSync("index.html", "utf8");
const matches = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/g)];
const inline = matches.filter(m => !m[0].includes("src=")).pop();
if (!inline) { console.error("no inline script found"); process.exit(1); }
try { new vm.Script(inline[1]); console.log("script parses ok"); }
catch (e) { console.error("syntax error:", e.message); process.exit(1); }
'
```

Expected: `script parses ok`.

- [ ] **Step 7: Commit**

```bash
git add index.html
git commit -m "feat(x): multi-facet filter state, popovers, and apply logic"
```

---

## Task 4: Card rendering — three chips instead of one

**Files:**
- Modify: `index.html` — `renderGrid()` function (~line 686–727)

- [ ] **Step 1: Rewrite the card markup in `renderGrid()`**

Locate the existing `renderGrid()` function. The card template uses `<div class="card-cat" ...>`. Replace the entire card-template HTML inside the `repos.map(...).join('')` with:

```javascript
function renderGrid(repos) {
    const grid = document.getElementById('grid');
    const info = document.getElementById('resultsInfo');

    info.innerHTML = `Showing <span>${repos.length}</span> of ${allRepos.length} repositories`;

    if (repos.length === 0) {
        grid.innerHTML = `
            <div class="empty-state">
                <div class="icon">/dev/null</div>
                <p>No repositories match your filters</p>
                <button class="clear-btn" onclick="clearFilters()">Clear all filters</button>
            </div>`;
        return;
    }

    const staggerLimit = 40;
    grid.innerHTML = repos.map((r, i) => {
        const delay = i < staggerLimit ? `animation-delay: ${i * 25}ms` : '';
        const starsHtml = r.stars_num !== null
            ? `<div class="card-stars"><svg viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87L18.18 22 12 18.56 5.82 22 7 14.14l-5-4.87 6.91-1.01z"/></svg>${formatStars(r.stars_num)}</div>`
            : '';
        const tags = [
            `<span class="card-tag domain">${escapeHtml(r.domain)}</span>`,
            `<span class="card-tag">${escapeHtml(r.repo_type)}</span>`,
        ];
        if (r.language) tags.push(`<span class="card-tag">${escapeHtml(r.language)}</span>`);
        return `
        <a class="card" href="${escapeHtml(r.repo_url)}" target="_blank" rel="noopener" style="${delay}">
            <div class="card-top">
                <div class="card-identity">
                    <div class="card-author">${escapeHtml(r.repo_author)}</div>
                    <div class="card-name">${escapeHtml(r.repo_name)}</div>
                </div>
                ${starsHtml}
            </div>
            <div class="card-desc">${escapeHtml(r.description)}</div>
            <div class="card-footer">
                <div class="card-tags">${tags.join('')}</div>
                <div class="card-link">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
                    GitHub
                </div>
            </div>
        </a>`;
    }).join('');
}
```

- [ ] **Step 2: Verify the inline script parses**

```bash
node -e '
const fs = require("fs");
const vm = require("vm");
const html = fs.readFileSync("index.html", "utf8");
const matches = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/g)];
const inline = matches.filter(m => !m[0].includes("src=")).pop();
if (!inline) { console.error("no inline script found"); process.exit(1); }
try { new vm.Script(inline[1]); console.log("script parses ok"); }
catch (e) { console.error("syntax error:", e.message); process.exit(1); }
'
```

Expected: `script parses ok`.

- [ ] **Step 3: Commit**

```bash
git add index.html
git commit -m "feat(x): render domain/type/language chips on repo cards"
```

---

## Self-Review

**Spec coverage:**

| Spec section | Tasks |
|---|---|
| Filter bar with 6 popover buttons + Hide resource lists toggle | Task 2 (markup + CSS), Task 3 (logic) |
| Multi-select within facets, AND across facets | Task 3 (`applyFilters` + `matchSingle`/`matchMulti`) |
| Subdomain cascade off selected domains | Task 3 (`renderPopoverBody` for `subdomain`, `toggleFilterValue` cleanup, popover re-render on domain change) |
| Active chip row with click-× to remove + Clear all link | Task 2 (CSS), Task 3 (`renderActiveChips`, `clearFilters`) |
| Card shows domain/repo_type/language chips, language hidden if empty | Task 4 |
| Stats bar shows repos/domains/languages/total stars (4 stats) | Task 1 |
| Multi-value cells split on `;` | Task 1 (`splitMulti`) |
| `is_resource_list` parsed as boolean | Task 1 |
| Outside-click + Esc close popovers | Task 3 step 5 |
| Existing aesthetic preserved (mint accent, Syne/IBM Plex Mono, dark theme) | Task 2 (CSS reuses `var(--accent)`, `var(--bg-card)`, etc.) |
| Mobile responsive: popover full-width below 768px | Task 2 step 3 |

No spec gaps.

**Placeholder scan:** Reviewed each task. No TBD/TODO/vague phrases. Every step shows actual code. Every verification command has expected output.

**Type / name consistency:**
- `state` keys match `FACET_ORDER` (`domain`, `subdomain`, `repo_type`, `language`, `platforms`, `targets`) ✓
- `state.hideResourceLists` matches the toggle's `onchange` handler `toggleHideResourceLists` ✓
- `facetCounts` keys match the FACET_ORDER values + are the same 6 keys ✓
- `RepoRecord`-derived JS object keys (`r.domain`, `r.subdomain`, `r.repo_type`, `r.language`, `r.platforms`, `r.targets`, `r.is_resource_list`) used consistently in `applyFilters` and `renderGrid` ✓
- `buildFilterBar()` is called from `loadCSV()` (Task 1) and defined in Task 3 — order works because `loadCSV` only runs after the DOM is parsed and all script defined ✓
- DOM IDs are consistent: `facetRow`, `activeChipsRow`, `hideResourceListsInput`, `resourceListToggle`, `totalDomains`, `totalLanguages` ✓
- CSS class names match between markup and stylesheet: `.facet-row`, `.facet-button`, `.facet-toggle`, `.facet-popover`, `.popover-row`, `.popover-group-header`, `.active-chips-row`, `.active-chip`, `.clear-all-link`, `.card-tags`, `.card-tag`, `.card-tag.domain` ✓

No drift.
