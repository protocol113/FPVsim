import type { IncomingMessage, ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Plugin } from 'vite';
import { LAB_GROUPS, LAB_KNOBS } from './src/lab/catalog';
import {
  extractJsonObject, planFromStrategist, validateStrategistOutput,
  MAX_TRIALS_PER_ROUND, type LabStrategistOutput,
} from './src/lab/plan-validate';
import type { LabRoundJournal, LabRoundPlan } from './src/lab/engine';
import { enrichJournalWithBlackbox } from './lab-blackbox';

/**
 * Physics Lab dev-server bridge. Everything runs locally: MacWhisper
 * transcribes voice notes on this machine, and the strategist is a local CLI
 * (Claude Code `claude`, falling back to Codex `codex`) authenticated with
 * the user's own account. Storage lives in tuning/lab/.
 */

const MAX_AUDIO_BYTES = 25_000_000;
const MAX_JSON_BYTES = 8_000_000;
const STRATEGIST_TIMEOUT_MS = 600_000;

interface ProcessResult {
  stdout: string;
  stderr: string;
}

function runProcess(
  command: string,
  args: string[],
  input = '',
  timeoutMs = 180_000,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new Error(`${path.basename(command)} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    const cap = (current: string, chunk: Buffer): string =>
      current.length > 4_000_000 ? current : current + chunk.toString('utf8');
    child.stdout.on('data', (chunk: Buffer) => { stdout = cap(stdout, chunk); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = cap(stderr, chunk); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true; clearTimeout(timer); reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr.trim().slice(0, 800) || `${path.basename(command)} exited ${code}`));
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
        reject(new Error('request too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function firstExisting(candidates: Array<string | undefined>): string | null {
  return candidates.find((c): c is string => Boolean(c) && fs.existsSync(c as string)) ?? null;
}

const findMacWhisper = (): string | null => firstExisting([
  process.env.FPVSIM_MACWHISPER_CLI, '/usr/local/bin/mw', '/Applications/MacWhisper.app/Contents/MacOS/mw',
]);
const findFFmpeg = (): string | null => firstExisting([
  process.env.FPVSIM_FFMPEG, '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg',
]);
const findClaude = (): string | null => firstExisting([
  process.env.FPVSIM_CLAUDE_CLI, '/opt/homebrew/bin/claude', '/usr/local/bin/claude',
  `${process.env.HOME}/.local/bin/claude`, `${process.env.HOME}/.claude/local/claude`,
]);
const findCodex = (): string | null => firstExisting([
  process.env.FPVSIM_CODEX_CLI, '/Applications/ChatGPT.app/Contents/Resources/codex',
  '/opt/homebrew/bin/codex', '/usr/local/bin/codex',
]);

interface StrategistProvider {
  kind: 'claude' | 'codex';
  binary: string;
  model: string;
}

function pickStrategist(): StrategistProvider | null {
  const preference = process.env.FPVSIM_LAB_STRATEGIST ?? '';
  if (preference === 'off') return null;
  const claude = findClaude();
  const codex = findCodex();
  if (preference !== 'codex' && claude) {
    return { kind: 'claude', binary: claude, model: process.env.FPVSIM_LAB_STRATEGIST_MODEL ?? 'claude-fable-5' };
  }
  if (codex) {
    return { kind: 'codex', binary: codex, model: process.env.FPVSIM_LAB_STRATEGIST_MODEL ?? 'gpt-5.6-sol' };
  }
  return null;
}

function safeId(value: unknown, prefix: string): string {
  const text = typeof value === 'string' ? value : '';
  const safe = text.replace(/[^a-z0-9_-]+/gi, '-').slice(0, 120);
  return safe || `${prefix}-${randomBytes(4).toString('hex')}`;
}

function assertLoopback(req: IncomingMessage): void {
  const address = req.socket.remoteAddress ?? '';
  const local = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
  if (!local && process.env.FPVSIM_LAB_ALLOW_LAN !== '1') {
    throw new Error('Physics Lab endpoints accept loopback requests only');
  }
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin && host && new URL(origin).host !== host) {
    throw new Error('cross-origin Physics Lab request rejected');
  }
}

// ---- persistent state (tuning/lab/state.json) ----

interface AcceptedEntry {
  round: number;
  updatedAt: string;
  source: 'composite' | 'baseline';
  params: unknown;
}

interface PilotAnswer {
  at: string;
  round: number;
  question: string;
  answer: string;
}

interface LabState {
  version: 1;
  /** Per-model accepted physics; absent model = stock defaults. */
  accepted: Record<string, AcceptedEntry>;
  /** Dictated answers to strategist questions; fed into every plan prompt. */
  pilotAnswers: PilotAnswer[];
  /** Latest strategist plan awaiting a round, if any. */
  nextPlan: LabRoundPlan | null;
  nextPlanMeta: { provider: string; model: string; generatedAt: string } | null;
  /** Mid-round resume checkpoint (engine snapshot), if any. */
  checkpoint: unknown | null;
  lastCompletedRound: number;
}

const EMPTY_STATE: LabState = {
  version: 1, accepted: {}, pilotAnswers: [], nextPlan: null, nextPlanMeta: null, checkpoint: null, lastCompletedRound: 0,
};

function strategistPrompt(
  journals: LabRoundJournal[],
  modelIds: string[],
  answers: PilotAnswer[],
  problems: string[],
): string {
  const catalog = LAB_KNOBS.map((knob) => ({
    id: knob.id,
    group: knob.group,
    label: knob.label,
    feel: knob.feel,
    mode: knob.mode,
    adjustmentMin: knob.adjustmentMin,
    adjustmentMax: knob.adjustmentMax,
  }));
  return `You are the physics-realism strategist for a browser FPV drone simulator.

An expert FPV pilot flies blind A/B comparisons: in each trial, one side is the current baseline physics and the
other is the baseline plus ONE minimal tweak you author. The pilot flies every trial on each drone model and gives
a per-model verdict (preferred side, "same", or "neither" = both feel wrong). At the end of a round, each model's
liked tweaks are combined and validated blind against that model's round-start baseline; winners become the model's
new accepted physics. Your job: read the journals and design the next round of trials that converges on realistic
feel as fast as possible. The pilot's feel is the only ground truth available — no real-flight data yet.

Design rules:
- Propose 2 to ${MAX_TRIALS_PER_ROUND} trials. Fewer, sharper trials beat broad coverage; rounds should be quick so you
  get feedback often. You do NOT need to touch every knob group each round.
- Each trial's tweak adjusts 1-3 knobs from the catalog below, with a falsifiable hypothesis and a plain-English
  expectedFeel the pilot could notice. Scale knobs take a multiplier ("scale"); offset knobs take an absolute delta
  ("offset"). Every adjustment must stay within [adjustmentMin, adjustmentMax].
- Use per-model evidence: notes are tagged [model-id]. If a tweak should only run on specific models, set "models".
- "neither" verdicts mean the baseline itself feels wrong in that regime — investigate, don't just re-scale.
- Do not repeat a rejected direction unless you state new evidence for it. Vary step sizes based on verdict strength
  and consistency. A liked direction can be pushed further; an unclear one probed smaller.
- If the engine seems to lack a needed physical effect, say so in devSuggestions (proposal + rationale) — those go to
  the human developer, not into trials.
- questionsForPilot: at most 2 short questions answerable purely from feel.

Return ONLY one JSON object, no markdown fences, matching:
{
  "summary": string,                     // your strategy for this round, 2-5 sentences
  "trials": [ { "hypothesis": string, "expectedFeel": string,
                "adjustments": [{"knob": string, "scale"?: number, "offset"?: number}],
                "maneuver"?: string, "models"?: string[] } ],
  "devSuggestions": [ {"proposal": string, "rationale": string} ],
  "questionsForPilot": [ string ]
}

DRONE MODELS: ${JSON.stringify(modelIds)}

KNOB CATALOG:
${JSON.stringify(catalog, null, 1)}

ROUND JOURNALS (oldest first; empty array means this is the first round):
${JSON.stringify(journals)}

PILOT ANSWERS to earlier strategist questions (newest last; direct quotes from the pilot — treat as primary evidence):
${JSON.stringify(answers)}

BLACKBOX SIGNATURES: where a verdict's telemetry carries a "blackbox" object, it was computed from the flight-controller
log recorded while that blind side was being flown. Units: angular signals deg/s, volts, amps, throttle/motors 0..1.
Fields: axes.{roll,pitch,yaw}.errRms{Low,High}Thr = gyro-minus-setpoint tracking error RMS by throttle regime;
lurch2to10Hz / mid10to30Hz / buzz30to90Hz = strongest sustained oscillation of the error signal in that band ({hz,
ampDegS, atThrottle}, null = below 3 deg/s); motorSaturationPct = share of high-throttle samples with a motor pinned;
battery = rest/min/sag/end volts and mean/peak amps; punches = detected throttle steps with motor 63% rise time and sag.
Use these to separate real dynamics from pilot impression — e.g. an oscillation's band tells you lurch vs buzz, and
matching signatures across A/B isolates what the sealed tweak physically changed. Cite signature numbers in evidence
when they support or contradict a hypothesis.
${problems.length ? `\nYOUR PREVIOUS OUTPUT WAS REJECTED. Fix these problems and return corrected JSON:\n- ${problems.join('\n- ')}` : ''}`;
}

async function runStrategist(
  provider: StrategistProvider,
  prompt: string,
  workDir: string,
): Promise<string> {
  if (provider.kind === 'claude') {
    const result = await runProcess(provider.binary, [
      '-p', '--model', provider.model, '--output-format', 'json',
      '--disallowed-tools', '*', '--max-turns', '1',
    ], prompt, STRATEGIST_TIMEOUT_MS);
    // claude -p --output-format json wraps the answer in an envelope.
    const envelope = extractJsonObject(result.stdout) as Record<string, unknown> | null;
    if (envelope && typeof envelope.result === 'string') return envelope.result;
    return result.stdout;
  }
  const outputPath = path.join(workDir, `codex-${randomBytes(4).toString('hex')}.json`);
  try {
    await runProcess(provider.binary, [
      'exec', '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check',
      '--model', provider.model, '--output-last-message', outputPath, '-C', workDir, '-',
    ], prompt, STRATEGIST_TIMEOUT_MS);
    return fs.readFileSync(outputPath, 'utf8');
  } finally {
    if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
  }
}

export function physicsLabBridge(): Plugin {
  const root = path.resolve(__dirname, '..');
  const labDir = path.join(root, 'tuning', 'lab');
  const journalsDir = path.join(labDir, 'journals');
  const plansDir = path.join(labDir, 'plans');
  const audioDir = path.join(labDir, 'audio');
  const blackboxDir = path.join(root, 'tuning', 'telemetry', 'blackbox');
  const statePath = path.join(labDir, 'state.json');

  function loadState(): LabState {
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as LabState;
      return parsed.version === 1 ? { ...structuredClone(EMPTY_STATE), ...parsed } : structuredClone(EMPTY_STATE);
    } catch {
      return structuredClone(EMPTY_STATE);
    }
  }

  function saveState(state: LabState): void {
    fs.mkdirSync(labDir, { recursive: true });
    const temporary = `${statePath}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
    fs.renameSync(temporary, statePath);
  }

  function json(res: ServerResponse, payload: unknown, status = 200): void {
    res.statusCode = status;
    res.end(JSON.stringify(payload));
  }

  return {
    name: 'fpvsim-physics-lab',
    configureServer(server) {
      fs.mkdirSync(journalsDir, { recursive: true });
      fs.mkdirSync(plansDir, { recursive: true });
      fs.mkdirSync(audioDir, { recursive: true });
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (!url.pathname.startsWith('/__lab/')) { next(); return; }
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        try {
          assertLoopback(req);

          if (url.pathname === '/__lab/status' && req.method === 'GET') {
            const strategist = pickStrategist();
            json(res, {
              transcriber: findMacWhisper() ? 'macwhisper' : null,
              audioConversion: Boolean(findFFmpeg()),
              strategist: strategist?.kind ?? null,
              strategistModel: strategist?.model ?? null,
              storageDir: path.relative(root, labDir),
            });
            return;
          }

          if (url.pathname === '/__lab/state' && req.method === 'GET') {
            const state = loadState();
            json(res, {
              accepted: state.accepted,
              pilotAnswers: state.pilotAnswers,
              nextPlan: state.nextPlan,
              nextPlanMeta: state.nextPlanMeta,
              checkpoint: state.checkpoint,
              lastCompletedRound: state.lastCompletedRound,
            });
            return;
          }

          if (url.pathname === '/__lab/checkpoint' && req.method === 'POST') {
            const body = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8')) as { checkpoint?: unknown };
            const state = loadState();
            state.checkpoint = body.checkpoint ?? null;
            saveState(state);
            json(res, { ok: true });
            return;
          }

          if (url.pathname === '/__lab/accepted/revert' && req.method === 'POST') {
            const body = JSON.parse((await readBody(req, 100_000)).toString('utf8')) as { modelId?: string };
            const state = loadState();
            if (body.modelId && state.accepted[body.modelId]) {
              delete state.accepted[body.modelId];
              saveState(state);
            }
            json(res, { ok: true, accepted: state.accepted });
            return;
          }

          if (url.pathname === '/__lab/transcribe' && req.method === 'POST') {
            const mw = findMacWhisper();
            if (!mw) throw new Error('MacWhisper CLI not found');
            const audio = await readBody(req, MAX_AUDIO_BYTES);
            if (audio.length < 100) throw new Error('voice note is empty');
            const rawExt = (url.searchParams.get('ext') ?? 'webm').toLowerCase();
            const ext = ['webm', 'wav', 'm4a', 'mp3', 'ogg', 'opus', 'mp4'].includes(rawExt) ? rawExt : 'webm';
            const stem = `note-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
            fs.mkdirSync(audioDir, { recursive: true });
            const audioPath = path.join(audioDir, `${stem}.${ext}`);
            fs.writeFileSync(audioPath, audio);
            let wavPath = audioPath;
            if (ext !== 'wav') {
              const ffmpeg = findFFmpeg();
              if (!ffmpeg) throw new Error('FFmpeg is required to convert browser audio for MacWhisper');
              wavPath = path.join(audioDir, `${stem}.wav`);
              await runProcess(ffmpeg, [
                '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
                '-i', audioPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath,
              ], '', 60_000);
            }
            const result = await runProcess(mw, ['transcribe', wavPath]);
            const transcript = result.stdout.trim();
            if (!transcript) throw new Error('MacWhisper returned an empty transcript');
            fs.writeFileSync(path.join(audioDir, `${stem}.txt`), `${transcript}\n`);
            json(res, { transcript, audioFile: path.relative(root, audioPath) });
            return;
          }

          if (url.pathname === '/__lab/journal' && req.method === 'POST') {
            const journal = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8')) as LabRoundJournal;
            if (journal?.kind !== 'lab-round' || journal.version !== 1 || !journal.completedAt) {
              throw new Error('expected a completed lab-round journal');
            }
            let enrichedSides = 0;
            try {
              enrichedSides = enrichJournalWithBlackbox(journal, blackboxDir);
            } catch (error) {
              server.config.logger.warn(`[physics-lab] blackbox enrichment skipped: ${String(error)}`);
            }
            fs.mkdirSync(journalsDir, { recursive: true });
            const file = path.join(journalsDir, `${safeId(journal.id, 'lab-round')}.json`);
            const temporary = `${file}.tmp`;
            fs.writeFileSync(temporary, `${JSON.stringify(journal, null, 2)}\n`);
            fs.renameSync(temporary, file);
            const state = loadState();
            const updatedAt = new Date().toISOString();
            for (const [modelId, accepted] of Object.entries(journal.accepted)) {
              if (accepted.source === 'composite') {
                state.accepted[modelId] = {
                  round: journal.round, updatedAt, source: accepted.source, params: accepted.params,
                };
              }
            }
            state.lastCompletedRound = Math.max(state.lastCompletedRound, journal.round);
            state.checkpoint = null;
            state.nextPlan = null; // consumed by the round that just completed
            state.nextPlanMeta = null;
            saveState(state);
            json(res, { ok: true, file: path.relative(root, file), enrichedSides });
            return;
          }

          if (url.pathname === '/__lab/answer' && req.method === 'POST') {
            const body = JSON.parse((await readBody(req, 200_000)).toString('utf8')) as {
              round?: number; question?: string; answer?: string;
            };
            const question = typeof body.question === 'string' ? body.question.trim().slice(0, 600) : '';
            const answer = typeof body.answer === 'string' ? body.answer.trim().slice(0, 2000) : '';
            if (!question || !answer) throw new Error('question and answer are required');
            const state = loadState();
            state.pilotAnswers = [...state.pilotAnswers, {
              at: new Date().toISOString(),
              round: Math.max(0, Number(body.round) || 0),
              question,
              answer,
            }].slice(-40);
            saveState(state);
            json(res, { ok: true, pilotAnswers: state.pilotAnswers });
            return;
          }

          if (url.pathname === '/__lab/plan' && req.method === 'POST') {
            const provider = pickStrategist();
            if (!provider) throw new Error('no strategist CLI found (claude or codex)');
            const body = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8')) as {
              modelIds?: string[]; round?: number;
            };
            const modelIds = Array.isArray(body.modelIds)
              ? body.modelIds.filter((id): id is string => typeof id === 'string') : [];
            if (!modelIds.length) throw new Error('modelIds is required');
            const round = Math.max(1, Number(body.round) || 1);
            fs.mkdirSync(journalsDir, { recursive: true });
            const journals = fs.readdirSync(journalsDir)
              .filter((name) => name.endsWith('.json'))
              .map((name) => {
                try {
                  return JSON.parse(fs.readFileSync(path.join(journalsDir, name), 'utf8')) as LabRoundJournal;
                } catch { return null; }
              })
              .filter((entry): entry is LabRoundJournal => entry?.kind === 'lab-round')
              .sort((a, b) => a.round - b.round)
              .slice(-6);

            const storedAnswers = loadState().pilotAnswers.slice(-12);
            let output: LabStrategistOutput | null = null;
            let problems: string[] = [];
            for (let attempt = 0; attempt < 2 && !output; attempt += 1) {
              const raw = await runStrategist(provider, strategistPrompt(journals, modelIds, storedAnswers, problems), plansDir);
              const parsed = extractJsonObject(raw);
              const validated = validateStrategistOutput(parsed, modelIds);
              output = validated.output;
              problems = validated.problems.length ? validated.problems : ['output was not parseable JSON'];
            }
            if (!output) {
              throw new Error(`strategist output failed validation twice: ${problems.join('; ')}`);
            }
            const plan = planFromStrategist(output, round);
            const generatedAt = new Date().toISOString();
            const meta = { provider: provider.kind, model: provider.model, generatedAt };
            const artifact = {
              id: `lab-plan-${generatedAt.replace(/[:.]/g, '-')}`,
              ...meta,
              round,
              basedOnRounds: journals.map((entry) => entry.round),
              output,
            };
            fs.mkdirSync(plansDir, { recursive: true });
            fs.writeFileSync(
              path.join(plansDir, `${artifact.id}.json`), `${JSON.stringify(artifact, null, 2)}\n`,
            );
            const state = loadState();
            state.nextPlan = plan;
            state.nextPlanMeta = meta;
            saveState(state);
            json(res, { plan, meta, devSuggestions: output.devSuggestions });
            return;
          }

          json(res, { error: 'lab endpoint not found' }, 404);
        } catch (error) {
          json(res, { error: error instanceof Error ? error.message : String(error) }, 400);
        }
      });
      const strategist = pickStrategist();
      server.config.logger.info(
        `[physics-lab] transcriber ${findMacWhisper() ? 'ready' : 'missing'} · ffmpeg ${findFFmpeg() ? 'ready' : 'missing'} · strategist ${strategist ? `${strategist.kind} (${strategist.model})` : 'missing'} · groups ${LAB_GROUPS.length}`,
      );
    },
  };
}
