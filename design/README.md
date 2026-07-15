# NEEDFPV design system

Single source of truth for the sim's UI styling, shared two ways:

1. **Mockup cards** (`components/**/*.html`) — standalone HTML previews reviewed on
   claude.ai/design (project "NEEDFPV UI"). Each card links `../../tokens.css` +
   `../../fonts.css` and starts with a `<!-- @dsCard group="…" -->` first-line marker
   that the Design pane uses to group cards.
2. **The app** — `sim/src/ui/styles/base.css` does `@import` of the same two files.
   Nothing is copied; changing `tokens.css` re-themes mockups and sim together.

## Rules

- **Never hard-code a color/font/spacing value** in app UI code or in a card body —
  add or use a token in `tokens.css`.
- `tokens.css` v1 encodes the sim's pre-redesign de facto palette. It will be
  re-valued once the owner picks a landing-page visual direction (PR 2); everything
  downstream re-themes automatically.
- **The display face is the drone's OSD font.** `fonts/bf-osd-default.ttf` is
  generated from the Betaflight MAX7456 font the goggles render
  (`sim/public/bf/osd_font_default.mcm`) by `sim/tools/mcm2font/mcm2font.mjs` —
  regenerate after changing the .mcm; OSD symbol glyphs are at U+E000+index.
  It has a single weight: use size and letter-spacing for hierarchy, never bold.
  Body text and inputs use vendored JetBrains Mono (OFL). All fonts are local
  because COOP/COEP isolation forbids CDN assets; every font token declares a
  system fallback stack so a missing file degrades gracefully.
- The in-flight HUD stays on `--font-mono` (per-frame text mutation; stable metrics).
- The debug `#panel` (backtick) is a developer surface: it keeps its current look and
  is only reachable from the flight screen.

## Adding a card

1. Create `components/<area>/<name>.html`, first line `<!-- @dsCard group="<Area>" -->`,
   then `<meta charset="utf-8">` and the two stylesheet links.
2. Preview locally: `python3 -m http.server 8899` from `design/` (relative links need
   a server; `file://` won't resolve them in some panes).
3. Push via DesignSync (agent workflow): `finalize_plan` with `localDir` = this
   directory, then `write_files` with `localPath` per file.

## Workflow per area (mockups-first)

Author/update cards → push → owner reviews in the Design pane → iterate → only then
implement in `sim/` (see the approved plan: tokens/screens/profile modules, per-area
PRs, CSS extracted from `sim/index.html` verbatim-first then re-tokened).
