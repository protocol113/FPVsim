# AGENTS.md — FPV Sim MVP Build

You are building this autonomously. The owner (Justin) is an expert FPV pilot and embedded/firmware professional. He will fly the result and judge it by feel. He is not available mid-build; make decisions and log them.

## Read first, in order
1. SPEC.md — authoritative design. Do not re-litigate "non-negotiable" decisions or build anything in the "cut from MVP" list.
2. ROADMAP.md — phase order, gates, and time-boxes.
3. DECISIONS.md — append-only log you maintain.

For broad product goals, UX or experiment design, unfamiliar domains, milestone reviews, or work with likely prior art, also read `PRODUCT_DISCOVERY.md` and use the personal `discover-and-develop` skill.

## Ground rules
- Real Betaflight SITL or nothing. Never substitute a hand-written PID controller and present it as the product. If SITL-in-WASM fails after exhausting the fallbacks in SPEC.md, stop and write up exactly where and why in DECISIONS.md.
- Verify against source. The spec's SITL facts were checked against Betaflight source during review, but line-level details drift. When patching, read the current code (github.com/betaflight/betaflight, pin a recent stable release tag and record it). If reality contradicts SPEC.md, source wins — update SPEC.md with a dated note.
- Mine SimITL before writing SITL patches. Read its repo and the pr0p write-up (blog.sigsegowl.xyz/pr0p). Port ideas to the pinned modern Betaflight; do not build on Betaflight 4.1.0.
- Physics correctness over code elegance. The Nyquist rule in SPEC.md (vibration synthesized analytically at gyro-callback rate, never sample-and-held from the physics rate) is the kind of thing that silently produces a wrong-feeling sim. Unit-test it with FFTs.
- Every phase gate in ROADMAP.md gets an automated check where possible. Write the test harness as you go, not after.
- Time-box research and debugging per ROADMAP.md. When a box expires, take the pre-authorized fallback from SPEC.md and log it. Do not burn days on a nice-to-have.
- Keep two repos/directories: `betaflight-sitl-wasm/` (GPLv3, the fork + patches + build scripts) and `sim/` (physics, render, UI). Clean interface between them.
- Commit at every working increment with messages that say what works now.

## Product discovery

- Do not treat Justin's first proposed implementation as the edge of the design space. Identify the underlying outcome, important unknowns, and potentially better methods.
- Research automatically when meaningful uncertainty exists or relevant prior art is likely. Skip research ceremony for narrow bugs and clearly specified reversible edits.
- The flagship model owns all ideation, research topics, synthesis, and product decisions. It may spawn independent `internet-evidence-scout` agents only for explicit bounded retrieval briefs; scouts never recommend or choose.
- Normally return established, adapted, and experimental directions with a recommendation and a cheap visual or technical demo when practical.
- After a major build or consequential new pilot feedback, run a focused opportunity scan and update `PRODUCT_DISCOVERY.md`. Pause current work only if new evidence could invalidate the chosen direction.

## Engineering conventions
- TypeScript for sim code. Vite dev server with COOP/COEP headers configured from the first commit. Feature-detect crossOriginIsolated and fail loudly if false.
- Physics in plain TS first (it is cheap); only move to WASM/Rust if profiling proves it necessary (it almost certainly won't at 2 kHz).
- All physics tunables in one typed config object, serializable, exposed in a debug panel (sliders) AND backed by `tuning/params.json` with file-watch hot-apply (see SPEC.md "Agent tuning bridge"). After handback, a Codex agent will tune live while Justin flies: he reports feel in plain language, the agent edits params.json and reads `tuning/telemetry/` to verify effect. Build for that workflow — it is the primary tuning path; sliders are secondary. Maintain `tuning/README.md` mapping feel-language to params as you implement each one.
- Fixed-timestep accumulator pattern; render interpolates. Never step physics from rAF.
- SAB layout documented in one file with offsets and a seqlock helper used by all sides.
- Debug instrumentation is a feature: on-screen readouts for loop rates, motor RPM/Ω, V_batt, gyro FFT (canvas), blackbox download button (SITL virtual blackbox device).

## Testing without a pilot
You cannot feel the quad. Use these proxies:
- Hover test: closed-loop SITL+physics, throttle stepped to hover point; quad must stabilize; hover throttle ≈ 28–35%.
- Punch-out test: full throttle from hover; V_batt sags; peak RPM < Kv·V_sag; RPM step response effective τ in 15–50 ms band.
- Rate test: full roll stick; steady-state roll rate matches configured Betaflight rates within 5%.
- Spectrum test: FFT of pre-filter vs post-filter virtual blackbox gyro; motor fundamentals present pre-filter, notched post-filter (proves eRPM injection + RPM filter working).
- Drop test: cut throttle at altitude in fast descent; propwash disturbance appears in gyro trace only when V_d/v_h > 0.7.
- Determinism smoke test: same inputs twice → identical trajectories (within-browser).
- Free-fall sanity: motors off → 9.81 m/s² down, terminal dive speed 150–180 km/h.

## What done looks like (MVP)
A URL-servable static app: loads in Chrome, gamepad or keyboard flyable acro quad over a gate map at 60 fps on integrated graphics, real Betaflight SITL in the loop at ≥2 kHz (target 4–8 kHz), CLI diff paste box that changes flight behavior, debug panel, all ROADMAP gates green, README with build/run instructions and a licensing section, DECISIONS.md telling the story.

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **FPVsim** (3806 symbols, 12832 relationships, 300 execution flows). Use the GitNexus MCP tools to understand code, assess impact, and navigate safely.

> Index stale? Run `node .gitnexus/run.cjs analyze` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? `npx gitnexus analyze` (npm 11 crash → `npm i -g gitnexus`; #1939).

## Always Do

- **MUST run impact analysis before editing any symbol.** Before modifying a function, class, or method, run `impact({target: "symbolName", direction: "upstream"})` and report the blast radius (direct callers, affected processes, risk level) to the user.
- **MUST run `detect_changes()` before committing** to verify your changes only affect expected symbols and execution flows. For regression review, compare against the default branch: `detect_changes({scope: "compare", base_ref: "main"})`.
- **MUST warn the user** if impact analysis returns HIGH or CRITICAL risk before proceeding with edits.
- When exploring unfamiliar code, use `query({search_query: "concept"})` to find execution flows instead of grepping. It returns process-grouped results ranked by relevance.
- When you need full context on a specific symbol — callers, callees, which execution flows it participates in — use `context({name: "symbolName"})`.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).

## Never Do

- NEVER edit a function, class, or method without first running `impact` on it.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit changes without running `detect_changes()` to check affected scope.

## Resources

| Resource | Use for |
|----------|---------|
| `gitnexus://repo/FPVsim/context` | Codebase overview, check index freshness |
| `gitnexus://repo/FPVsim/clusters` | All functional areas |
| `gitnexus://repo/FPVsim/processes` | All execution flows |
| `gitnexus://repo/FPVsim/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
|------|---------------------|
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->
