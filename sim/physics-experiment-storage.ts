import fs from 'node:fs';
import path from 'node:path';

const FAMILY_IDS = new Set(['momentum', 'powertrain', 'rotation', 'battery', 'propwash']);
const STRATEGY_MODES = new Set(['run-next-round', 'collect-evidence-first']);

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : null;
}

function boundedString(value: unknown, maximum = 2_000): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum;
}

function params(value: unknown): value is JsonRecord {
  const candidate = record(value);
  if (!candidate || Object.keys(candidate).length < 20 || Object.keys(candidate).length > 200) return false;
  return Object.entries(candidate).every(([key, entry]) => {
    if (typeof entry === 'number') return Number.isFinite(entry);
    if (typeof entry === 'boolean') return true;
    if (key === '_comment') return typeof entry === 'string' && entry.length <= 2_000;
    return Array.isArray(entry) && entry.length <= 16
      && entry.every((item) => typeof item === 'number' && Number.isFinite(item));
  });
}

export function validatePhysicsStrategy(value: unknown): value is JsonRecord {
  const strategy = record(value);
  if (!strategy || !boundedString(strategy.strategySummary, 4_000)) return false;
  if (strategy.strategyMode !== undefined && !STRATEGY_MODES.has(String(strategy.strategyMode))) return false;
  if (!Array.isArray(strategy.nextRound) || strategy.nextRound.length !== 5) return false;
  const families = new Set<string>();
  for (const item of strategy.nextRound) {
    const plan = record(item);
    if (!plan || !FAMILY_IDS.has(String(plan.familyId)) || !boundedString(plan.knobId, 100)) return false;
    if (!Number.isFinite(plan.stepMultiplier) || Number(plan.stepMultiplier) < 0.25 || Number(plan.stepMultiplier) > 1.75) return false;
    families.add(String(plan.familyId));
  }
  return families.size === 5;
}

export function validateExperimentJournal(value: unknown): asserts value is JsonRecord {
  const journal = record(value);
  if (!journal || journal.version !== 1 || !boundedString(journal.id, 140)) {
    throw new Error('invalid experiment journal envelope');
  }
  const kind = journal.kind;
  if (kind === undefined) {
    if (!String(journal.id).startsWith('physics-') || !FAMILY_IDS.has(String(journal.familyId))
      || !params(journal.baseline) || !params(journal.center)
      || !Array.isArray(journal.decisions) || journal.decisions.length > 100) {
      throw new Error('invalid family experiment journal');
    }
    return;
  }
  if (kind === 'physics-campaign-recovery') {
    if (!String(journal.id).startsWith('physics-campaign-recovery-') || !params(journal.previousPhysics)
      || !params(journal.combinedPreferences) || !Array.isArray(journal.familyJournals)
      || journal.familyJournals.length > 5 || !['family', 'composite-validation'].includes(String(journal.nextStep))) {
      throw new Error('invalid campaign recovery journal');
    }
    return;
  }
  if (kind === 'physics-campaign-round') {
    if (!String(journal.id).startsWith('physics-campaign-round-') || !params(journal.previousPhysics)
      || !params(journal.combinedPreferences) || !params(journal.acceptedPhysics)
      || !Array.isArray(journal.familyJournals) || journal.familyJournals.length !== 5
      || (journal.strategy !== null && !validatePhysicsStrategy(journal.strategy))) {
      throw new Error('invalid campaign round journal');
    }
    return;
  }
  if (kind === 'physics-evidence-capture') {
    if (!String(journal.id).startsWith('physics-evidence-capture-') || !boundedString(journal.sourceRoundId, 140)
      || !params(journal.physics) || !record(journal.request) || !record(journal.telemetry)) {
      throw new Error('invalid evidence capture journal');
    }
    return;
  }
  throw new Error('unsupported experiment journal kind');
}

interface FileRecord {
  value: JsonRecord;
  file: string;
  modified: number;
}

function readRecords(directory: string, predicate: (name: string) => boolean): FileRecord[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(predicate).flatMap((name) => {
    const file = path.join(directory, name);
    try {
      const value = record(JSON.parse(fs.readFileSync(file, 'utf8')));
      return value ? [{ value, file, modified: fs.statSync(file).mtimeMs }] : [];
    } catch {
      return [];
    }
  });
}

export interface LatestRoundResult {
  round: JsonRecord | null;
  strategyArtifact: JsonRecord | null;
}

/** Selects an explicitly linked strategy when available. A legacy replay may
 * override only the newest round and only when it was generated afterward;
 * all newly generated artifacts carry sourceRoundId and are exact-match only. */
export function readLatestRoundWithActiveStrategy(experimentDir: string): LatestRoundResult {
  const rounds = readRecords(experimentDir, (name) => name.startsWith('physics-campaign-round-') && name.endsWith('.json'))
    .filter(({ value }) => value.kind === 'physics-campaign-round')
    .sort((a, b) => (Number(b.value.round) - Number(a.value.round)) || (b.modified - a.modified));
  const latest = rounds[0];
  if (!latest) return { round: null, strategyArtifact: null };

  const strategies = readRecords(experimentDir, (name) => name.startsWith('strategy-') && name.endsWith('.json'))
    .filter(({ value }) => validatePhysicsStrategy(value.strategy))
    .filter(({ value, modified }) => value.sourceRoundId === latest.value.id
      || (value.sourceRoundId === undefined && modified >= latest.modified))
    .sort((a, b) => b.modified - a.modified);
  const selected = strategies[0] ?? null;
  const round = structuredClone(latest.value);
  if (selected) round.strategy = structuredClone(selected.value.strategy);
  return {
    round,
    strategyArtifact: selected ? {
      id: selected.value.id,
      sourceRoundId: selected.value.sourceRoundId ?? latest.value.id,
      model: selected.value.model,
      promptVersion: selected.value.promptVersion,
      generatedAt: selected.value.generatedAt,
      execution: selected.value.execution,
      file: path.basename(selected.file),
    } : null,
  };
}
