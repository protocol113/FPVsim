# Physics Lab — session turnover (2026-07-16)

Written at the end of the session that built Physics Lab v2. Read this first,
then `tuning/README.md` (usage) and `DECISIONS.md` (rationale, dated entries
for 2026-07-16).

## Where things stand

- **master (`4e0f45d`)** has the full Physics Lab v2 and is what Justin flies:
  his own dev server, port **5173**, `--host 0.0.0.0`, from the repo root
  worktree. Lab data lives in gitignored `tuning/lab/` (state.json, journals/,
  plans/, audio/). Live state at handoff: round 1 complete, 2 pilot answers
  stored, round-2 strategist plan present; a post-answers re-plan may have
  landed or still be pending — check `GET /__lab/state`.
- **Branch `feat/lab-blackbox-evidence` (`2117ea8`, worktree
  `.claude/worktrees/lab-blackbox-evidence`) is READY BUT UNMERGED.** It adds:
  - Per-blind-side **blackbox flight signatures** attached to round journals
    at save time (tracking-error RMS by throttle regime, sustained oscillation
    per band with a two-consecutive-windows rule, motor saturation, sag,
    punch rise times), fed to the strategist prompt as citable evidence.
    New: `sim/src/lab/blackbox-signature.ts` (pure math),
    `sim/lab-blackbox.ts` (jsonl index → log windows → decode → enrich),
    span tracking in `sim/src/lab/ui.ts`, enrichment hook in
    `sim/lab-server.ts`, `sim/tools/bbl-query.ts` CLI, 7 new tests.
  - Animated strategist-thinking indicator (panel + idle HUD chip) and honest
    messaging when a round starts while the strategist is thinking.
  - Verified: 428/428 tests, typecheck, build; enrichment exercised against
    33 real logs (40 s span → 80,088 frames, exact).
  - **Merge when Justin is between rounds** (`git merge feat/lab-blackbox-evidence`
    from the repo root; his vite server restarts itself). Signatures only
    appear in journals recorded after the merge (older rounds lack side spans).
- **Worktree `physics-lab-v2` (`83ac417`)** is fully merged into master —
  safe to remove (`git worktree remove .claude/worktrees/physics-lab-v2`,
  `git branch -d feat/physics-lab-v2`) once nothing references its
  `tuning/telemetry/blackbox/` logs (round-1 analysis used them; copy first
  if you care).

## Requested next work (Justin, end of session — NOT yet built)

1. **Strategist questions UX redesign.** Today: an "ANSWER N STRATEGIST
   QUESTIONS" button in the idle panel opens a one-at-a-time flow. Justin
   wants instead: a small **dancing/animated mail icon in the upper-right
   corner** whenever unanswered strategist questions exist; clicking it opens
   a **centered modal** with the same one-question-at-a-time dictate/type/
   submit flow; when the last question is saved the modal and icon disappear
   (and the existing auto-re-plan fires). Remove the in-panel button.
2. **Known bug feeding #1:** after answering, the panel button can linger
   showing stale counts — the client caches `serverState` and doesn't refetch
   after answers are submitted out-of-band (e.g. the API-submitted AER
   answer) or after the re-plan replaces `nextPlan`. Fix: refresh
   `labApi.state()` when the answer flow ends, when the panel opens, and
   after `requestPlan` resolves. The mail icon should key off refreshed state.
3. **Thinking animation on the PHYSICS LAB tab itself** — the branch adds it
   to the panel and idle HUD; Justin also wants a pulse on the
   `#physics-lab-toggle` button ("physics lab tab") while `planPending`.

## Sharp edges the next session must know

- **Voice**: commands ride Chrome Web Speech (streaming, ~1 s); MacWhisper
  loop is the automatic fallback and handles note/answer audio archival.
  `localStorage fpvsim-lab-voice-engine='whisper'` forces fully-local;
  `fpvsim-lab-voice-local='1'` opts into Chrome's experimental on-device
  recognition — **it crashed a Chromium renderer outright**, hence opt-in.
  Note dictation: "take note" … "end note" (fuzzy: "and note", bare "note"
  accepted in note mode; trailing phrase stripped from saved text).
- **Strategist**: local `claude` CLI, model `claude-fable-5`, headless
  `-p --output-format json --disallowed-tools '*' --max-turns 1`; Codex CLI
  fallback; env `FPVSIM_LAB_STRATEGIST(=off|codex)`, `FPVSIM_LAB_STRATEGIST_MODEL`.
  A plan call costs real money and can take minutes; output is validated and
  bounds-clamped server-side with one corrective retry (`plan-validate.ts`).
  Answers to its questions persist in state and enter every future prompt;
  answering the last question auto-re-plans the pending round.
- **Round semantics**: starting a round mid-think is safe — it flies the last
  saved plan (or built-in defaults); the late plan is superseded and a fresh
  one is requested at round end. Journal save consumes `nextPlan` and clears
  the resume checkpoint.
- **AER wobble finding** (submitted as pilot answer, data-backed): slow lurch
  2–3 Hz up to ~200 deg/s during full-throttle rolls only; straight
  stick-free full throttle is clean (≤7 deg/s); motors saturated ~90% of
  high-throttle time → authority/saturation problem, not filtering. Expect
  the strategist to target powertrain knobs on the AER next round.
- **GitNexus** MCP tools don't work inside worktrees here (index engine
  fallback, no kuzu db) — blast radius was checked manually this session;
  re-run `node .gitnexus/run.cjs analyze` from whichever tree you edit.
- **Blackbox streaming perf caveat** (unresolved): the worker decodes the
  live blackbox every 250 ms while armed; if Justin reports stutter during
  rounds, consider gating streaming off during lab sessions.
- Dev-server ports: 5173 = Justin's own server (master). The
  `.claude/launch.json` entries `fpvsim-dev` (5173) and
  `fpvsim-dev-lab-worktree` (5176, points at the physics-lab-v2 worktree —
  stale after cleanup) exist for the preview tool. Never run two servers
  against different worktrees while Justin is flying; his page silently keeps
  the old origin and every `/__lab/*` call "fails to fetch".

## Quick verification commands

```sh
cd sim && npx vitest run src/lab/__tests__/   # 54+ lab tests
npx tsx tools/bbl-query.ts <log.BF>           # flight signature (branch only)
curl -s localhost:5173/__lab/status           # deps: mw / ffmpeg / strategist
curl -s localhost:5173/__lab/state            # plan / answers / checkpoint
```
