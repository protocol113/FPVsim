# Handoff — snap-builder continuation session

Paste everything below this line into a fresh Claude Code session started in
`/Volumes/BERNIES DRIVE/Apps/FPVsim`.

---

You are continuing the **PVC snap-together structure builder** on branch
`feat/snap-builder`, worked in the git worktree
`.claude/worktrees/snap-builder` (work THERE, never on master — a parallel
Codex model commits to master; see the worktree protocol in the memory notes
and DECISIONS.md 2026-07-13/14 entries). The owner (Justin, expert FPV pilot)
is actively play-testing the builder and feeding back in short bursts;
several of his items are queued below, in order.

## Read first
1. `sim/src/map/snap/INTEGRATION_PLAN.md` — module map; all 5 plan turns are DONE.
2. `DECISIONS.md` — the six 2026-07-14 snap entries tell the whole story, including
   two foundation corrections (elbow45 inversion, structure-scoped ids) and the
   deliberate Orbit/Corridor deferral (product question, do not build unasked).
3. `HANDOFF_NEXT.md` (repo root) — older but has the environment gotchas
   (embedded-preview timer clamping, arming logic, worktree/firmware rules).

## State right now (all committed, working tree clean)
- Branch `feat/snap-builder`, 9 commits ahead of the 2026-07-14 master merge.
  **313/313 tests?** No — last full run was **309 passed + 44 snap-suite after
  the newest commit**; run the full suite first thing. Typecheck clean.
- Built and browser-verified so far: interactive build mode (ground-plant /
  socket-anchor / ghost / commit / shift-click delete), corner (junction)
  snapping with fitting upgrade, world-vertical + 45°-riser candidate lattice,
  per-joint honest IRL badges, arrow-key snap aiming (elevation rings ←→↑↓,
  +/- length, Enter/click commits), close-up build camera (auto-frames the
  work, Q/E spins about it, view restored on exit), misclick guards
  (near-pipe clicks never plant; new structures need a confirming second
  click), fabric fill (F on a planar face; rectangular faces compile to real
  border-band colliders with an open aperture), fabric gates raceable as
  directional checkpoints (route authoring accepts them; relay appends
  compiled structures), element groups (save/place with live sockets),
  structures in track packages (v8) and flying via compiled colliders in all
  application paths (editor fly, lobby install, lobby rules), flight renders
  pipes white/hubs gray/fabric orange merged into the static atlas draw call.
- Dev server for the worktree: temporarily add a `fpvsim-snap-dev` config to
  `.claude/launch.json` with absolute `--prefix .../worktrees/snap-builder/sim`
  and port 5273 — REVERT the file after starting (it is tracked, master's
  Codex must not see it). Chrome tab may still be open at localhost:5273.

## Task queue (owner-ordered; work top-down)

### 1. Finish the delete-artifact fixes (partially done, committed as cb0eadb)
Owner report: "shift click various points → non-selectable short lengths of
pipe that don't get deleted."
- DONE: `ops.ts` removePipe now dissolves junctions left with <2 sockets
  (they made the survivor's socket invisible to `openSockets` — not snappable).
- TODO (a): defensive `openSockets` — treat sockets sitting in a 1-socket
  junction as open anyway (covers packages saved with artifacts before the fix).
- TODO (b): `pickPipe` tie-breaking — overlapping/short stubs lose the pick to
  longer coincident pipes; prefer the SHORTER pipe when ray distances are
  within ~2 cm so stubs are deletable.
- TODO (c): tests for both + a regression test: build an L, shift-delete the
  beam, assert the post's top socket is a marker again and anchorable.

### 2. Verify undo/redo inside build mode (owner thinks it's missing)
It SHOULD already work: history snapshots carry serialized structures
(editor-state.ts), `captureHistory()` runs before every mutating apply, and
cmd-Z / shift-cmd-Z restored structures in an earlier browser check. But the
owner asked for it after real use, so something is off — likely candidates:
(i) undo during an active anchor/keyboardAim leaves stale ghost/highlight
state; (ii) the keydown INPUT/SELECT guard swallowing it when focus sits on a
control after clicking buttons; (iii) he expects the on-screen undo/redo
buttons to work while build mode is on. Reproduce in the browser first
(scripted PointerEvent/KeyboardEvent dispatch on `#te-canvas` + reading
`#te-status` / `#te-build-info` works well — see session pattern), fix, and
make the build-mode hint line advertise ⌘Z.

### 3. Leg-length matching (owner ask, designed, not started)
"Easier to quickly match the length of a leg."
- `session.siblingLengths()`: unique sorted lengths of pipes in the anchored
  structure.
- Mouse ghost: after computing raw length, magnet to the nearest sibling
  length within ~0.18 m (takes precedence over the 0.25 m quantize); add
  `matched?: boolean` to `GhostPipe`; viewport tints a matched ghost green.
- Keyboard: `M` cycles the aim length through sibling lengths (extend
  `keyboardAim3D`); status line shows "matched leg · 1.50 m".
- Tests: magnet within tolerance, no magnet outside, M cycling.

### 4. MGP preset structures (owner ask; reference data ALREADY FETCHED)
"Drop pre-made 5×5 opening FPV gates… use multigp.com/multigp-drone-race-course-obstacles
as reference, build composable and snappable versions."
Dimensions from the page (ft→m ×0.3048): **7×6 gate** = championship standard
(7 ft wide × 6 ft high opening); **tower** = 7×6 gate elevated 6 ft;
**double-gate tower** = two stacked; **ladder** = three stacked;
**dive gate** = elevated 15 ft, slightly angled; **launch gate** = same, not
angled, panels facing down; **hurdle** = 5 ft tall × 10 ft wide;
**gate+flag (2023 GQ)** = 5×5 opening with a third side panel ≥5 ft tall ×
≥1 ft wide on top of a 5 ft pole; **h-hurdle** = hurdle + 5 ft pole + 90° +
1 ft pipe. Classic gate = 5×5 opening, floor to 1.52 m (matches the
VelociDrone-measured gate in DECISIONS).
Design already agreed in-session:
- New fabric pattern **'open'** (`FabricFace.pattern`): compiles to a
  **phantom** type-`gate` item — full-interior aperture, no collision, not
  drawn in flight (reuses the v7 phantom mechanism) → presets are raceable
  with the TRUE 5×5 / 7×6 opening, no fabric band shrinking it. Give the
  phantom item one nominal thin box collider (validCourse requires ≥1;
  physics skips phantom). Editor build preview should draw a translucent
  green panel for it (click target for route authoring — renderBuildItems
  currently draws colliders only).
- F key cycles: none → 'gate' fabric band → 'open' checkpoint → none
  (update `planFabric` + editor status strings).
- `snap/presets.ts`: build templates via `applyOps` + directly-authored
  FabricFace records, exported as built-in groups. Start with: 5×5 gate,
  7×6 gate, 7×6 tower, hurdle (leg panels as solid fabric faces, 1 ft wide;
  opening gets an 'open' face). Editor group list shows presets (e.g. '★ '
  prefix) above user groups; place path identical; delete disabled for them.
- Composability = just leave open sockets/corners everywhere (automatic).
- Tests: each preset passes `validStructures([template])`, compiles to
  `validCourse` items, is grounded+IRL, opening aperture within 1 cm of spec,
  and `instantiateGroup` places it intact.

### 5. Then: fly-and-tune with the owner
He reports feel/UX in short bursts — expect more queue items. Known cosmetic
gaps already logged: route markers on snap gates, fabric color/checkered in
flight (atlas orange today), ghost/socket visibility at long camera distance.

## Environment gotchas for THIS work (hard-won this session)
- The embedded preview pane throttles hidden-tab timers: `computer` scroll
  actions often "time out" but DID take effect — screenshot to confirm, and
  prefer scripted `javascript_exec` (dispatch PointerEvent/KeyboardEvent,
  read `#te-status`, `#te-build-info`, `#te-hint`) over pixel clicking.
- The pane emits stray pointermove noise — that's why keyboard aim has the
  25 px steal-guard (`keyboardAimClient`). Don't weaken it.
- The full vitest suite has a pre-existing ~1-in-4 flake under CPU load in a
  timing-based gate (never reproduced standalone ×4; a spawn-task chip exists
  for it). Re-run standalone before believing a red.
- GitNexus MCP `detect_changes`/`impact` are broken here (kuzu/lbug version
  mismatch; `npx -y gitnexus analyze` works, `.gitnexus/run.cjs` silently
  fails — chip open). Use grep for blast radius; note it in commits.
- Commit per working increment with a DECISIONS.md entry (append-only, keep
  both sides on merge conflicts). Update `tuning/README.md` only if you add
  feel-relevant knobs.
- Do not merge to master; the owner fly-tests first. Never touch
  `~/.fpvsim-work/betaflight` (parallel model's firmware clone).

Start with task 1 (finish + test the delete fixes), browser-verify, commit,
then task 2, and so on. Surface only product decisions to the owner.
