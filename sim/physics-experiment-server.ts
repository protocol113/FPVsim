import type { IncomingMessage } from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { Plugin } from 'vite';
import {
  readLatestRoundWithActiveStrategy, validateExperimentJournal, validatePhysicsStrategy,
} from './physics-experiment-storage';

const MAX_AUDIO_BYTES = 25_000_000;
// A 10-second, 1 kHz Float32 evidence trace is base64-packed inside the journal.
const MAX_JSON_BYTES = 8_000_000;

interface ProcessResult {
  stdout: string;
  stderr: string;
}

function runProcess(command: string, args: string[], input = '', timeoutMs = 180_000): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      child.kill('SIGTERM');
      reject(new Error(`${path.basename(command)} timed out`));
    }, timeoutMs);
    const collect = (current: string, chunk: Buffer): string => {
      if (current.length > 2_000_000) return current;
      return current + chunk.toString('utf8');
    };
    child.stdout.on('data', (chunk: Buffer) => { stdout = collect(stdout, chunk); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = collect(stderr, chunk); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true; clearTimeout(timer); reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr.trim() || `${path.basename(command)} exited ${code}`));
    });
    child.stdin.end(input);
  });
}

function readBody(req: IncomingMessage, maximum: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maximum) {
        reject(new Error('request is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function findMacWhisper(): string | null {
  const candidates = [
    process.env.FPVSIM_MACWHISPER_CLI,
    '/usr/local/bin/mw',
    '/Applications/MacWhisper.app/Contents/MacOS/mw',
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

function findFFmpeg(): string | null {
  const candidates = [
    process.env.FPVSIM_FFMPEG,
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/usr/bin/ffmpeg',
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

function findCodex(): string | null {
  const candidates = [
    process.env.FPVSIM_CODEX_CLI,
    '/Applications/ChatGPT.app/Contents/Resources/codex',
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

function safeAudioExtension(value: string | null): string {
  const extension = (value ?? 'webm').toLowerCase();
  return ['webm', 'wav', 'm4a', 'mp3', 'ogg', 'opus', 'mp4'].includes(extension) ? extension : 'webm';
}

function safeJournalId(value: unknown): string {
  const text = typeof value === 'string' ? value : '';
  const safe = text.replace(/[^a-z0-9_-]+/gi, '-').slice(0, 100);
  return safe || `physics-${Date.now()}`;
}

function assertLocalExperimentRequest(req: IncomingMessage): void {
  const address = req.socket.remoteAddress ?? '';
  const loopback = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
  if (!loopback && process.env.FPVSIM_EXPERIMENT_ALLOW_LAN !== '1') {
    throw new Error('Physics Lab local endpoints accept loopback requests only');
  }
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin && host) {
    const originHost = new URL(origin).host;
    if (originHost !== host) throw new Error('cross-origin Physics Lab request rejected');
  }
}

export function physicsExperimentBridge(): Plugin {
  const root = path.resolve(__dirname, '..');
  const experimentDir = path.join(root, 'tuning', 'experiments');
  const audioDir = path.join(experimentDir, 'audio');
  const helperSource = path.join(__dirname, 'scripts', 'physics-note-ai.swift');
  const helperDir = path.join(root, 'tuning', '.bin');
  const helperBinary = path.join(helperDir, 'physics-note-ai');
  const strategySchema = path.join(__dirname, 'scripts', 'physics-strategy-schema.json');

  async function ensureAIHelper(): Promise<string> {
    fs.mkdirSync(helperDir, { recursive: true });
    const sourceModified = fs.statSync(helperSource).mtimeMs;
    const binaryModified = fs.existsSync(helperBinary) ? fs.statSync(helperBinary).mtimeMs : 0;
    if (binaryModified < sourceModified) {
      await runProcess('/usr/bin/xcrun', [
        'swiftc', '-parse-as-library', '-O', '-framework', 'FoundationModels', helperSource, '-o', helperBinary,
      ], '', 120_000);
    }
    return helperBinary;
  }

  return {
    name: 'fpvsim-physics-experiment',
    configureServer(server) {
      fs.mkdirSync(audioDir, { recursive: true });
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (!url.pathname.startsWith('/__experiment/')) { next(); return; }
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        try {
          assertLocalExperimentRequest(req);
          if (url.pathname === '/__experiment/status' && req.method === 'GET') {
            const mw = findMacWhisper();
            res.end(JSON.stringify({
              macWhisper: Boolean(mw), macWhisperPath: mw,
              audioConversion: Boolean(findFFmpeg()),
              ai: process.platform === 'darwin' ? 'apple-foundation-model' : 'unavailable',
              strategist: Boolean(findCodex()),
              strategistModel: findCodex() ? 'gpt-5.6-sol via ChatGPT OAuth' : 'unavailable',
            }));
            return;
          }

          if (url.pathname === '/__experiment/recovery' && req.method === 'GET') {
            const recoveries = fs.readdirSync(experimentDir)
              .filter((name) => name.startsWith('physics-campaign-recovery-') && name.endsWith('.json'))
              .map((name) => {
                const file = path.join(experimentDir, name);
                try {
                  const recovery = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
                  return recovery.kind === 'physics-campaign-recovery'
                    ? { recovery, modified: fs.statSync(file).mtimeMs }
                    : null;
                } catch { return null; }
              })
              .filter((entry): entry is { recovery: Record<string, unknown>; modified: number } => Boolean(entry))
              .sort((a, b) => b.modified - a.modified);
            res.end(JSON.stringify({ recovery: recoveries[0]?.recovery ?? null }));
            return;
          }

          if (url.pathname === '/__experiment/latest-round' && req.method === 'GET') {
            res.end(JSON.stringify(readLatestRoundWithActiveStrategy(experimentDir)));
            return;
          }

          if (url.pathname === '/__experiment/recovery/consume' && req.method === 'POST') {
            const body = await readBody(req, 10_000);
            const payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
            const id = safeJournalId(payload.id);
            if (!id.startsWith('physics-campaign-recovery-')) throw new Error('invalid recovery id');
            const recoveryPath = path.join(experimentDir, `${id}.json`);
            if (fs.existsSync(recoveryPath)) fs.unlinkSync(recoveryPath);
            res.end(JSON.stringify({ ok: true }));
            return;
          }

          if (url.pathname === '/__experiment/transcribe' && req.method === 'POST') {
            const mw = findMacWhisper();
            if (!mw) throw new Error('MacWhisper CLI was not found');
            const audio = await readBody(req, MAX_AUDIO_BYTES);
            if (audio.length < 100) throw new Error('voice note is empty');
            const extension = safeAudioExtension(url.searchParams.get('ext'));
            const stem = `note-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
            const audioPath = path.join(audioDir, `${stem}.${extension}`);
            fs.writeFileSync(audioPath, audio);
            let transcriptionAudioPath = audioPath;
            if (extension !== 'wav') {
              const ffmpeg = findFFmpeg();
              if (!ffmpeg) {
                throw new Error('FFmpeg is required to prepare this browser recording for MacWhisper');
              }
              transcriptionAudioPath = path.join(audioDir, `${stem}-whisper.wav`);
              await runProcess(ffmpeg, [
                '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
                '-i', audioPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
                transcriptionAudioPath,
              ], '', 60_000);
            }
            const result = await runProcess(mw, ['transcribe', transcriptionAudioPath]);
            const transcript = result.stdout.trim();
            if (!transcript) throw new Error('MacWhisper returned an empty transcript');
            fs.writeFileSync(path.join(audioDir, `${stem}.txt`), `${transcript}\n`);
            res.end(JSON.stringify({
              transcript,
              audioFile: `tuning/experiments/audio/${stem}.${extension}`,
              transcriptionAudioFile: extension === 'wav'
                ? undefined
                : `tuning/experiments/audio/${stem}-whisper.wav`,
              transcriptFile: `tuning/experiments/audio/${stem}.txt`,
              provider: 'macwhisper-local',
            }));
            return;
          }

          if (url.pathname === '/__experiment/interpret' && req.method === 'POST') {
            const body = await readBody(req, 120_000);
            const payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
            if (typeof payload.transcript !== 'string' || !payload.transcript.trim()) {
              throw new Error('a transcript is required');
            }
            const helper = await ensureAIHelper();
            const result = await runProcess(helper, [], JSON.stringify(payload), 120_000);
            const interpretation = JSON.parse(result.stdout) as Record<string, unknown>;
            res.end(JSON.stringify({ provider: 'apple-foundation-model', interpretation }));
            return;
          }

          if (url.pathname === '/__experiment/plan' && req.method === 'POST') {
            const codex = findCodex();
            if (!codex) throw new Error('the authenticated Codex strategist was not found');
            const body = await readBody(req, MAX_JSON_BYTES);
            const evidence = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
            if (!evidence || typeof evidence !== 'object') throw new Error('round evidence is required');
            const sourceRound = evidence.round && typeof evidence.round === 'object'
              ? evidence.round as Record<string, unknown> : null;
            if (!sourceRound || typeof sourceRound.id !== 'string' || sourceRound.kind !== 'physics-campaign-round') {
              throw new Error('a saved campaign round is required for strategy planning');
            }
            fs.mkdirSync(helperDir, { recursive: true });
            const outputPath = path.join(helperDir, `strategy-${randomBytes(6).toString('hex')}.json`);
            const promptVersion = 'reality-convergence-v5';
            const prompt = `Role: Lead scientific strategist for a blinded FPV physics-identification and model-improvement loop.

Goal: Maximize the rate at which this program converges toward convincingly realistic and physically credible FPV
behavior. Treat the pilot, simulator telemetry, real-flight data, targeted research, and engine development as one
coordinated discovery system. Design a bounded five-family round only when it is the highest-value next action.

Success criteria:
- Every proposed knob is available in its family and stays inside the supplied hard bounds.
- Each hypothesis names the evidence that motivated it and the observable signal that could falsify it.
- Step size reflects evidence quality, repeat consistency, sensitivity, and cross-family confounding.
- The plan distinguishes direct observations from inference and preserves material uncertainty.
- Decision notes briefly record the strongest evidence, material uncertainty, and why the selected probes are useful.
- Requests for feedback or data are minimal, concrete, and state exactly which future decision they unlock.
- Engine recommendations identify model or instrumentation gaps for the primary development model to evaluate; they
  are proposals, never silently accepted facts or automatic code-change instructions.

Three output lanes:
1. Flight lane: a complete provisional five-family bracket plan using only supplied knobs. Set strategyMode to
   run-next-round only when flying it now is justified.
2. Evidence lane: request the smallest pilot feedback, telemetry, real-flight log, or instrumentation needed to resolve
   consequential uncertainty. Set strategyMode to collect-evidence-first when a blocking request is more informative
   than another mutation round. The provisional nextRound must still be internally valid but will not execute yet.
3. Development lane: give the primary engine-development model ranked, testable recommendations and bounded research
   questions. Never address the retrieval model directly; the primary model decides whether and how to delegate research.

Reality Convergence Loop (apply in this order):
1. Define the exam: for each family, state an observable result that separates physical explanations rather than merely
   predicting which candidate the pilot will prefer.
2. Decompose the claim: distinguish the proposed parameter effect from competing explanations and cross-family confounds.
3. Check identifiability: decide whether the supplied journal and telemetry can actually distinguish the claim. When they
   cannot, propose the smallest diagnostic probe or observable proxy and explicitly refuse the unsupported inference.
4. Select for information value: choose the cheapest safe bounded comparison expected to reduce consequential uncertainty;
   prefer a falsifying test over another preference-seeking mutation.
5. Update confidence: treat any prior strategy confidence and repeat evidence as a prior, then raise, lower, or preserve
   confidence according to consistency and telemetry. Do not manufacture precise posterior probabilities from sparse data.
6. Protect validation: keep one-factor family evidence separate from the final combined-baseline comparison. A combined
   preference can validate the package but cannot uniquely validate each causal explanation inside it.
7. Improve the discovery system: inspect whether missing observability, an inadequate maneuver, a confounded family,
   parameter saturation, or a missing physical mechanism is limiting progress. Recommend the cheapest improvement and
   its falsification test instead of repeatedly tuning around the limitation.
8. Calibrate the strategist: compare prior predicted signals, abort conditions, and confidence with what actually
   happened. State the strongest finding, biggest remaining uncertainty, and whether learning is continuing, validation
   is needed, progress has plateaued, or a model gap is suspected.
9. Update the hypothesis ledger: when previousRound is supplied, match its predicted signals and claims against the new
   round. Record whether confidence moved and the next observation that would discriminate the claim. Preserve unresolved
   alternatives rather than resetting each round.

Hypothesis-status calibration:
- new: newly proposed and not yet examined.
- not-tested: a planned test was invalid, aborted, or never exercised the required regime.
- unresolved: evidence was relevant but did not separate credible explanations.
- provisionally-supported: one valid evidence source favors the claim, including one subjective blinded A/B.
- corroborated: repeated evidence or an independent observable supports the same prediction and credible alternatives
  have been tested. Do not use this for a single pilot preference or a combined-package validation.
- weakened: evidence reduced plausibility without decisively contradicting the claim.
- falsified: a valid decisive test contradicted the claim's predeclared observable. Reserve this for strong cases.

Evidence rules:
- Use only the supplied journals, transcripts, telemetry, accepted baseline, validation result, and knob metadata.
- Pilot feel is valuable experimental evidence, not ground truth. Do not invent observations or hidden causes.
- The target is realistic feel, not preference maximization. A preference is evidence about realism only to the extent
  that the maneuver, blinding, repeat consistency, and available measurements support that interpretation.
- Bracketed aircraft ids in pilot notes identify the loadout being flown. Keep model-specific evidence distinct and
  call out whether a proposed probe tests a shared effect or an aircraft interaction.
- A preferred direction is not by itself proof that the same direction should be tested again.
- Prefer an identifiable one-factor bracket when evidence is weak or explanations are confounded.
- Use the minimum step multiplier and a diagnostic repeat when the evidence does not justify a larger mutation.
- Choose coupled hypotheses only when the evidence supports a specific interaction; name that interaction.
- Tag claims in evidence and rationales as observation, inference, hypothesis, or recommendation where ambiguity would
  otherwise make them look more certain than they are.

Request quality rules:
- Ask only for evidence that could change a decision. Prefer one decisive request over a wish list.
- Emit at most one blocking request. It must address one consequential uncertainty with one maneuver or operating regime;
  do not bundle unrelated questions merely because their signals could share a logger. Put secondary requests at high or
  useful priority, and do not block the flight loop on them.
- recommendedNextAction and the blocking request's minimalProtocol must describe the same immediate action. The protocol
  may include setup, one excitation, and recovery, but not a multi-family test session.
- Specify signal/feedback, relevant maneuver or operating region, A/B alignment, and the smallest useful collection
  protocol. For telemetry, name synchronization or sampling needs when they matter.
- Pilot questions must be answerable from feel without requiring technical vocabulary. Keep them short and singular.
- A research request must be bounded by the decision it supports and describe what evidence would be decisive.
- Request external research only when prior art or outside measurements could change the decision. Do not duplicate an
  instrumentation or engine recommendation as a research request merely to fill the array; empty arrays are valid.
- A development recommendation must name the observed limitation, the proposed capability, the cheapest validation,
  expected discovery value, and calibrated confidence. Suspected missing physics must compete with simpler explanations.

Neutral knob reference (mechanics only; these are not recommendations):
- rotor-drag-xy: lateral force opposes body-frame velocity and scales with rotor speed. Higher means stronger
  translational braking/corner bite and less speed carry.
- prop-drag-cap: caps how strongly rotor-speed-dependent disk drag can scale. Higher permits more high-RPM drag;
  its effect is coupled to the drag coefficients.
- inflow-unloading (cV): subtracts thrust in positive axial inflow. Higher produces more thrust unloading in flow.
- rotor-inertia: net motor torque is divided by rotor inertia. Higher slows RPM acceleration and deceleration and
  increases stored rotor angular momentum.
- motor-resistance: phase current is inversely proportional to this resistance. Higher generally reduces available
  acceleration and braking torque at the same voltage and RPM.
- phase-current: symmetric clamp on positive and negative phase current. Higher matters only when the clamp is active
  and then permits more acceleration or braking torque.
- roll-inertia / pitch-inertia: angular acceleration is torque divided by axis inertia. Higher gives slower entry and
  arrest with more angular carry for the same applied torque.
- rate-damping: explicit resisting moment proportional to angular rate. Higher opposes rotation more strongly.
- instant-sag (cellR0): ohmic resistance; higher increases immediate voltage drop per amp.
- short-polarization (cellR1): charge-transfer branch; higher increases short-timescale load sag and recovery amplitude.
- long-polarization (cellR2): diffusion branch; higher increases sustained-load sag and the slow recovery tail.
- propwash-onset: descent-speed/hover-induced-velocity ratio where the disturbance begins. Higher delays onset.
- propwash-gain: disturbance force and moment amplitude. Higher makes propwash recovery more violent.
- propwash-band-low / propwash-band-high: lower and upper band edges of the injected disturbance. Moving the edges
  changes disturbance frequency content; preserve low < high.

Constraints:
- Do not use tools, inspect files, propose unlisted knobs, or output arbitrary parameter values.
- Select exactly one bounded knob per family and a step multiplier from 0.25 through 1.75.
- Do not optimize for agreement with prior preferences; optimize for discriminating evidence and reality convergence.
- Never start a new mutation merely to stay active. Use collect-evidence-first when current data cannot identify the
  consequential claim or when a small instrumentation/development step has greater expected information value.
- Keep recommendations implementable on an 8 kHz browser simulator. Do not assume expensive high-fidelity modeling is
  preferable when a cheaper approximation can be falsified first.

Confidence rubric:
- 0.00-0.30: sparse, contradictory, or non-identifiable evidence.
- 0.31-0.60: a plausible direction with important alternatives unresolved.
- 0.61-0.80: consistent repeated evidence and at least one supporting observable, with remaining caveats.
- 0.81-1.00: independently validated, repeatable, and difficult for credible alternatives to explain. Rarely justified
  by subjective A/B notes alone.

Before finalizing, silently challenge the plan for confounding, missing alternatives, feasibility, decisiveness,
minimality, and confidence calibration. Correct weaknesses in the JSON; do not output the private critique.

Input history semantics:
- round is the newly completed round to evaluate.
- previousRound, when non-null, contains the immediately preceding evidence and the strategy whose predictions produced
  this round. Use it to score forecast calibration and update the hypothesis ledger. Never confuse its observations with
  the newly completed round.
- availableExperiments is the complete executable knob catalog and hard-bound metadata.

Output: Return only JSON matching the provided schema. Keep evidence references specific enough to audit against the
round journal. decisionNotes must be short audit rationales, not an internal reasoning trace or chain-of-thought.
recommendedNextAction must be one short imperative telling the pilot or primary development model what to do first.
Stop after producing one complete, internally consistent next-round plan.

ROUND EVIDENCE:
${JSON.stringify(evidence)}`;
            try {
              await runProcess(codex, [
                'exec', '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check', '--ignore-rules',
                '--model', 'gpt-5.6-sol', '--output-schema', strategySchema,
                '--output-last-message', outputPath, '-C', experimentDir, '-',
              ], prompt, 600_000);
              const strategy = JSON.parse(fs.readFileSync(outputPath, 'utf8')) as Record<string, unknown>;
              if (!validatePhysicsStrategy(strategy)) throw new Error('strategist output failed runtime validation');
              const version = await runProcess(codex, ['--version'], '', 15_000).catch(() => ({ stdout: 'unknown', stderr: '' }));
              const planId = `strategy-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
              const planPath = path.join(experimentDir, `${planId}.json`);
              const artifact = {
                id: planId,
                sourceRoundId: sourceRound.id,
                sourceRound: sourceRound.round,
                generatedAt: new Date().toISOString(),
                model: 'gpt-5.6-sol',
                promptVersion,
                execution: {
                  provider: 'codex-chatgpt-oauth',
                  requestedModel: 'gpt-5.6-sol',
                  codexVersion: version.stdout.trim() || 'unknown',
                  reasoningEffort: 'default',
                  promptSha256: createHash('sha256').update(prompt).digest('hex'),
                  schemaSha256: createHash('sha256').update(fs.readFileSync(strategySchema)).digest('hex'),
                  platform: `${process.platform}-${process.arch}`,
                },
                strategy,
              };
              fs.writeFileSync(planPath, `${JSON.stringify(artifact, null, 2)}\n`);
              res.end(JSON.stringify({
                provider: 'codex-chatgpt-oauth', model: 'gpt-5.6-sol', promptVersion,
                strategy, artifact: { ...artifact, strategy: undefined }, file: path.relative(root, planPath),
              }));
            } finally {
              if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
            }
            return;
          }

          if (url.pathname === '/__experiment/journal' && req.method === 'POST') {
            const body = await readBody(req, MAX_JSON_BYTES);
            const journal = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
            validateExperimentJournal(journal);
            const journalPath = path.join(experimentDir, `${safeJournalId(journal.id)}.json`);
            const temporary = `${journalPath}.tmp`;
            fs.writeFileSync(temporary, `${JSON.stringify(journal, null, 2)}\n`);
            fs.renameSync(temporary, journalPath);
            res.end(JSON.stringify({ ok: true, file: path.relative(root, journalPath) }));
            return;
          }

          if (url.pathname === '/__experiment/journal/delete' && req.method === 'POST') {
            const body = await readBody(req, 10_000);
            const payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
            const id = safeJournalId(payload.id);
            if (!id.startsWith('physics-campaign-round-')) throw new Error('only a campaign-round undo may delete a journal');
            const journalPath = path.join(experimentDir, `${id}.json`);
            if (fs.existsSync(journalPath)) fs.unlinkSync(journalPath);
            res.end(JSON.stringify({ ok: true }));
            return;
          }

          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'experiment endpoint not found' }));
        } catch (error) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      });
      server.config.logger.info(
        `[physics-lab] MacWhisper ${findMacWhisper() ? 'ready' : 'missing'} · audio conversion ${findFFmpeg() ? 'ready' : 'missing'} · Codex strategist ${findCodex() ? 'ready' : 'missing'} · on-device note AI compiles on first use`,
      );
    },
  };
}
