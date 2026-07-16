import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AIRCRAFT_PROFILES } from '../../physics/aircraft';
import {
  readLatestRoundWithActiveStrategy, validateExperimentJournal,
} from '../../../physics-experiment-storage';

const temporary: string[] = [];
const params = AIRCRAFT_PROFILES['justin-5'].params;

function directory(): string {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), 'fpvsim-experiments-'));
  temporary.push(value);
  return value;
}

function strategy(summary: string) {
  return {
    strategyMode: 'collect-evidence-first', strategySummary: summary,
    nextRound: ['momentum', 'powertrain', 'rotation', 'battery', 'propwash'].map((familyId) => ({
      familyId, knobId: 'bounded-knob', stepMultiplier: 0.25,
    })),
  };
}

function round(id = 'physics-campaign-round-1-test') {
  return {
    id, version: 1, kind: 'physics-campaign-round', round: 1, aircraftId: 'justin-5',
    startedAt: new Date().toISOString(), completedAt: new Date().toISOString(),
    previousPhysics: params, combinedPreferences: params, acceptedPhysics: params,
    familyJournals: Array.from({ length: 5 }, () => ({})), finalValidation: {}, strategy: null,
  };
}

afterEach(() => {
  for (const item of temporary.splice(0)) fs.rmSync(item, { recursive: true, force: true });
});

describe('experiment storage boundary', () => {
  it('activates the newest strategy explicitly linked to the latest round', () => {
    const dir = directory();
    const savedRound = round();
    fs.writeFileSync(path.join(dir, `${savedRound.id}.json`), JSON.stringify(savedRound));
    fs.writeFileSync(path.join(dir, 'strategy-linked.json'), JSON.stringify({
      id: 'strategy-linked', sourceRoundId: savedRound.id, model: 'snapshot',
      promptVersion: 'v5', generatedAt: new Date().toISOString(), strategy: strategy('active evidence gate'),
    }));
    const result = readLatestRoundWithActiveStrategy(dir);
    expect((result.round?.strategy as { strategySummary: string }).strategySummary).toBe('active evidence gate');
    expect(result.strategyArtifact?.sourceRoundId).toBe(savedRound.id);
  });

  it('does not apply a strategy linked to another round', () => {
    const dir = directory();
    const savedRound = round();
    fs.writeFileSync(path.join(dir, `${savedRound.id}.json`), JSON.stringify(savedRound));
    fs.writeFileSync(path.join(dir, 'strategy-stale.json'), JSON.stringify({
      id: 'strategy-stale', sourceRoundId: 'physics-campaign-round-0-old', strategy: strategy('stale'),
    }));
    expect(readLatestRoundWithActiveStrategy(dir).round?.strategy).toBeNull();
  });

  it('activates a newer legacy replay only for the newest saved round', async () => {
    const dir = directory();
    const savedRound = round();
    fs.writeFileSync(path.join(dir, `${savedRound.id}.json`), JSON.stringify(savedRound));
    await new Promise((resolve) => setTimeout(resolve, 5));
    fs.writeFileSync(path.join(dir, 'strategy-legacy.json'), JSON.stringify({
      id: 'strategy-legacy', model: 'gpt-5.6-sol', promptVersion: 'reality-convergence-v5',
      strategy: strategy('legacy replay evidence gate'),
    }));
    const result = readLatestRoundWithActiveStrategy(dir);
    expect((result.round?.strategy as { strategySummary: string }).strategySummary).toBe('legacy replay evidence gate');
    expect(result.strategyArtifact?.sourceRoundId).toBe(savedRound.id);
  });

  it('rejects arbitrary JSON at the journal persistence boundary', () => {
    expect(() => validateExperimentJournal({ id: '../../oops', version: 1, payload: 'anything' }))
      .toThrow(/journal/);
  });
});
