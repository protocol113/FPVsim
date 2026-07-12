# Kickoff prompt — paste this into Claude Code

Build the MVP of a web-based FPV drone simulator, fully autonomously, in this directory.

The project is fully specified. Read these files in order before doing anything else: CLAUDE.md (your working rules), SPEC.md (the authoritative design — the physics model, SITL integration facts, and cut list are final), ROADMAP.md (build order with gates and time-boxes), DECISIONS.md (context log you will append to).

Core of the project: compile Betaflight SITL to WebAssembly with an in-memory lockstep bridge, run it against the first-principles quadrotor physics model in SPEC.md inside a Web Worker, and render a flyable acro quad in Three.js at 60 fps on integrated graphics. Real firmware in the loop is the whole point — do not substitute a reimplemented flight controller under any circumstances.

Operating instructions:
- Work through the ROADMAP phases in order. Do not skip gates. Each gate has automated checks defined in CLAUDE.md — implement those as tests.
- Phase 0 starts with reconnaissance of the SimITL project (and the pr0p write-up at blog.sigsegowl.xyz/pr0p) before you write any SITL patches. Log findings in DECISIONS.md.
- You have pre-authorized fallbacks in SPEC.md for every known risk (loop rate reduction, SimITL architecture adoption, dynamic-notch-only mode, main-thread rendering). When a time-box expires, take the fallback and log it — do not ask, do not stall.
- Verify SITL internals against the actual Betaflight source you pin, not against the spec's summary. If they conflict, source wins; update SPEC.md with a dated note.
- Commit at every working increment. Append every significant decision to DECISIONS.md.
- The owner is an expert FPV pilot who will judge the result by flying it. He tunes by feel, and after handback a Claude Code agent will do the tuning for him: he flies and reports feel in plain language, the agent edits `tuning/params.json` (hot-applied live into the running sim) and reads `tuning/telemetry/` to verify the effect. Build the agent tuning bridge exactly as specified in SPEC.md — it is a required MVP deliverable, not polish. The automated test suite plus that bridge are how your work gets validated.

Definition of done is in CLAUDE.md ("What done looks like"). When you get there — or if you hit a genuine dead end after exhausting fallbacks — write a final DECISIONS.md entry summarizing state, what passed, what's deferred, and exact instructions to run it.

Begin with Phase 0.
