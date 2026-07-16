import { tweakProblem, type LabAdjustment, type LabTweak } from './catalog';
import type { LabRoundPlan, LabTrial } from './engine';

/**
 * Strategist output contract. The strategist (an LLM behind a CLI) returns one
 * JSON object; everything here is defensive because that output crosses a
 * trust boundary — malformed plans must produce actionable error strings the
 * server can feed back for one retry, never a broken round.
 */

export interface LabDevSuggestion {
  proposal: string;
  rationale: string;
}

export interface LabStrategistOutput {
  summary: string;
  trials: LabTrial[];
  devSuggestions: LabDevSuggestion[];
  questionsForPilot: string[];
}

export const MAX_TRIALS_PER_ROUND = 5;

function asTrimmedString(value: unknown, maximum: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maximum) : '';
}

/** Pull the outermost JSON object out of possibly-chatty CLI text. */
export function extractJsonObject(text: string): unknown | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  for (let end = text.length; end > start; end -= 1) {
    if (text[end - 1] !== '}') continue;
    try {
      return JSON.parse(text.slice(start, end));
    } catch {
      /* keep shrinking */
    }
  }
  return null;
}

function validateAdjustment(raw: unknown, problems: string[], where: string): LabAdjustment | null {
  if (!raw || typeof raw !== 'object') {
    problems.push(`${where}: adjustment must be an object`);
    return null;
  }
  const record = raw as Record<string, unknown>;
  const knob = asTrimmedString(record.knob, 60);
  if (!knob) {
    problems.push(`${where}: adjustment is missing "knob"`);
    return null;
  }
  const adjustment: LabAdjustment = { knob };
  if (typeof record.scale === 'number') adjustment.scale = record.scale;
  if (typeof record.offset === 'number') adjustment.offset = record.offset;
  return adjustment;
}

function validateTrial(
  raw: unknown,
  index: number,
  modelIds: readonly string[],
  problems: string[],
): LabTrial | null {
  const where = `trials[${index}]`;
  if (!raw || typeof raw !== 'object') {
    problems.push(`${where}: must be an object`);
    return null;
  }
  const record = raw as Record<string, unknown>;
  const hypothesis = asTrimmedString(record.hypothesis, 600);
  const expectedFeel = asTrimmedString(record.expectedFeel, 400);
  if (!hypothesis) problems.push(`${where}: "hypothesis" is required`);
  if (!expectedFeel) problems.push(`${where}: "expectedFeel" is required`);
  const rawAdjustments = Array.isArray(record.adjustments) ? record.adjustments : [];
  const adjustments = rawAdjustments
    .map((entry, i) => validateAdjustment(entry, problems, `${where}.adjustments[${i}]`))
    .filter((entry): entry is LabAdjustment => entry !== null);
  const tweak: LabTweak = {
    hypothesis,
    expectedFeel,
    adjustments,
    maneuver: asTrimmedString(record.maneuver, 300) || undefined,
  };
  const tweakIssue = tweakProblem(tweak);
  if (tweakIssue) problems.push(`${where}: ${tweakIssue}`);

  let models: string[] | undefined;
  if (Array.isArray(record.models) && record.models.length) {
    models = record.models.filter((id): id is string => typeof id === 'string');
    const unknown = models.filter((id) => !modelIds.includes(id));
    if (unknown.length) problems.push(`${where}: unknown model ids ${unknown.join(', ')}`);
    if (!models.length) models = undefined;
  }
  return { id: `t${index + 1}`, tweak, ...(models ? { models } : {}) };
}

/**
 * Validate a raw strategist payload. Returns the typed output or a list of
 * problems suitable for feeding back to the strategist verbatim.
 */
export function validateStrategistOutput(
  raw: unknown,
  modelIds: readonly string[],
): { output: LabStrategistOutput | null; problems: string[] } {
  const problems: string[] = [];
  if (!raw || typeof raw !== 'object') {
    return { output: null, problems: ['output must be a single JSON object'] };
  }
  const record = raw as Record<string, unknown>;
  const summary = asTrimmedString(record.summary, 1200);
  if (!summary) problems.push('"summary" is required');
  const rawTrials = Array.isArray(record.trials) ? record.trials : [];
  if (!rawTrials.length) problems.push('"trials" must contain at least one trial');
  if (rawTrials.length > MAX_TRIALS_PER_ROUND) {
    problems.push(`"trials" has ${rawTrials.length} entries; maximum is ${MAX_TRIALS_PER_ROUND} — keep rounds fast`);
  }
  const trials = rawTrials
    .slice(0, MAX_TRIALS_PER_ROUND)
    .map((entry, index) => validateTrial(entry, index, modelIds, problems))
    .filter((entry): entry is LabTrial => entry !== null);

  const devSuggestions = (Array.isArray(record.devSuggestions) ? record.devSuggestions : [])
    .slice(0, 8)
    .map((entry) => ({
      proposal: asTrimmedString((entry as Record<string, unknown>)?.proposal, 500),
      rationale: asTrimmedString((entry as Record<string, unknown>)?.rationale, 500),
    }))
    .filter((entry) => entry.proposal);

  const questionsForPilot = (Array.isArray(record.questionsForPilot) ? record.questionsForPilot : [])
    .slice(0, 5)
    .map((entry) => asTrimmedString(entry, 300))
    .filter(Boolean);

  if (problems.length) return { output: null, problems };
  return { output: { summary, trials, devSuggestions, questionsForPilot }, problems: [] };
}

export function planFromStrategist(output: LabStrategistOutput, round: number): LabRoundPlan {
  return {
    round,
    source: 'strategist',
    summary: output.summary,
    questionsForPilot: output.questionsForPilot,
    trials: output.trials,
  };
}
