import { describe, expect, it } from 'vitest';
import { AIRCRAFT_PROFILES } from '../../physics/aircraft';
import {
  PhysicsExperimentEngine, parsePhysicsLabVoiceCommand, projectExperimentParams,
} from '../physics-lab';
import { campaignProtocol, EvidenceWindowTracker } from '../physics-lab-validity';

describe('Physics Lab voice commands', () => {
  it('recognizes short standalone switch commands', () => {
    expect(parsePhysicsLabVoiceCommand('Switch physics.')).toBe('toggle-physics');
    expect(parsePhysicsLabVoiceCommand('next drone')).toBe('next-aircraft');
    expect(parsePhysicsLabVoiceCommand('SWITCH AIRCRAFT!')).toBe('next-aircraft');
    expect(parsePhysicsLabVoiceCommand('undo last decision')).toBe('undo-decision');
  });

  it('does not treat ordinary flight notes as commands', () => {
    expect(parsePhysicsLabVoiceCommand('I want to switch physics after this turn')).toBeNull();
    expect(parsePhysicsLabVoiceCommand('The next drone might carry momentum better')).toBeNull();
    expect(parsePhysicsLabVoiceCommand('B feels better in the propwash')).toBeNull();
  });
});

describe('PhysicsExperimentEngine', () => {
  const baseline = AIRCRAFT_PROFILES['justin-5'].params;

  it('creates a sealed symmetric bracket with randomized labels', () => {
    const engine = new PhysicsExperimentEngine('momentum', 'justin-5', baseline, 42);
    const pair = engine.currentPair;
    expect(pair.round).toBe(1);
    expect(pair.changed).toEqual(['lateral rotor drag']);
    const values = [pair.candidates.A, pair.candidates.B]
      .sort((a, b) => a.polarity - b.polarity)
      .map((candidate) => candidate.params.rotorDragCoeff[0]);
    expect(values[0]).toBeLessThan(baseline.rotorDragCoeff[0]);
    expect(values[1]).toBeGreaterThan(baseline.rotorDragCoeff[0]);
    expect(values[0] * values[1]).toBeCloseTo(baseline.rotorDragCoeff[0] ** 2, 10);
  });

  it('moves the center toward the preferred hidden polarity', () => {
    const engine = new PhysicsExperimentEngine('momentum', 'justin-5', baseline, 7);
    const pair = engine.currentPair;
    const preferred = pair.candidates.A.polarity === 1 ? 'A' : 'B';
    engine.decide(preferred, 'strong');
    expect(engine.journal.center.rotorDragCoeff[0]).toBeGreaterThan(baseline.rotorDragCoeff[0]);
  });

  it('shrinks a bracket after an indistinguishable result', () => {
    const engine = new PhysicsExperimentEngine('momentum', 'justin-5', baseline, 9);
    engine.decide('tie', 'slight');
    engine.decide('tie', 'slight');
    engine.decide('tie', 'slight');
    const pair = engine.currentPair;
    const a = pair.candidates.A.params.rotorDragCoeff[0];
    const b = pair.candidates.B.params.rotorDragCoeff[0];
    expect(Math.abs(Math.log(a / b))).toBeLessThan(0.28);
  });

  it('inserts a hidden repeat every sixth round and checks polarity consistency', () => {
    const engine = new PhysicsExperimentEngine('powertrain', 'justin-5', baseline, 123);
    for (let round = 1; round <= 5; round++) engine.decide('A', 'slight');
    expect(engine.currentPair.round).toBe(6);
    expect(engine.currentPair.repeatOfRound).not.toBeNull();
    const original = engine.journal.decisions.find(
      (decision) => decision.pair.round === engine.currentPair.repeatOfRound,
    )!;
    const originalPolarity = original.pair.candidates[original.preference as 'A' | 'B'].polarity;
    const matching = engine.currentPair.candidates.A.polarity === originalPolarity ? 'A' : 'B';
    engine.decide(matching, 'slight');
    expect(engine.journal.decisions.at(-1)?.consistency).toBe('consistent');
  });

  it('keeps every generated value within physical experiment bounds', () => {
    const engine = new PhysicsExperimentEngine('propwash', 'justin-5', baseline, 99);
    for (let round = 0; round < 40; round++) {
      const pair = engine.currentPair;
      for (const candidate of Object.values(pair.candidates)) {
        expect(candidate.params.propwashOnset).toBeGreaterThanOrEqual(0.45);
        expect(candidate.params.propwashOnset).toBeLessThanOrEqual(1.35);
        expect(candidate.params.propwashGain).toBeGreaterThanOrEqual(0.025);
        expect(candidate.params.propwashGain).toBeLessThanOrEqual(0.45);
      }
      engine.decide(round % 2 ? 'A' : 'B', 'strong');
    }
  });

  it('projects experiment deltas without replacing the target aircraft loadout', () => {
    const target = AIRCRAFT_PROFILES['aer-elite-11'].params;
    const candidate = structuredClone(baseline);
    candidate.rotorDragCoeff[0] *= 0.8;
    candidate.cellR0 *= 1.25;
    candidate.inertia[0] *= 0.9;
    const projected = projectExperimentParams(baseline, candidate, target);
    expect(projected.rotorDragCoeff[0]).toBeCloseTo(target.rotorDragCoeff[0] * 0.8, 12);
    expect(projected.cellR0).toBeCloseTo(target.cellR0 * 1.25, 12);
    expect(projected.inertia[0]).toBeCloseTo(target.inertia[0] * 0.9, 12);
    expect(projected.mass).toBe(target.mass);
    expect(projected.propRadius).toBe(target.propRadius);
    expect(projected.motorKvRpmPerVolt).toBe(target.motorKvRpmPerVolt);
    expect(projected.batteryCells).toBe(target.batteryCells);
  });

  it('runs a concealed A/A sham without moving the center', () => {
    const engine = new PhysicsExperimentEngine('momentum', 'justin-5', baseline, 77, undefined, {
      mode: 'evidence', shamFirst: true, startingCandidate: 'B',
    });
    const pair = engine.currentPair;
    expect(pair.trialKind).toBe('sham');
    expect(pair.recommendedStart).toBe('B');
    expect(pair.candidates.A.params).toEqual(pair.candidates.B.params);
    engine.decide('A', 'slight');
    expect(engine.journal.center).toEqual(baseline);
    expect(engine.journal.decisions[0].validity).toBe('sham-false-preference');
    expect(engine.currentPair.trialKind).toBe('comparison');
  });

  it('restores an engine checkpoint exactly for one-step undo', () => {
    const engine = new PhysicsExperimentEngine('rotation', 'justin-5', baseline, 78);
    const before = engine.checkpoint();
    engine.decide('A', 'strong');
    engine.restore(before);
    expect(engine.currentPair).toEqual(before.currentPair);
    expect(engine.journal).toEqual(before.journal);
    expect(engine.decide('B', 'slight')).toEqual(
      new PhysicsExperimentEngine('rotation', 'justin-5', baseline, 78).decide('B', 'slight'),
    );
  });
});

describe('controlled evidence protocol', () => {
  it('counterbalances starts and assigns exactly one sham family', () => {
    const protocols = Array.from({ length: 5 }, (_, index) => campaignProtocol(2, index));
    expect(protocols.map((item) => item.startingCandidate)).toEqual(['A', 'B', 'A', 'B', 'A']);
    expect(protocols.filter((item) => item.shamFirst)).toHaveLength(1);
    expect(protocols[1].shamFirst).toBe(true);
  });

  it('excludes switch transients and pairs only matched maneuvers', () => {
    const tracker = new EvidenceWindowTracker(1_500);
    tracker.switchTo('A', 0);
    expect(tracker.record({ sectorId: 'slalom', sectorUs: 10 }, 1_000)).toBeNull();
    expect(tracker.record({ sectorId: 'slalom', sectorUs: 9 }, 1_600)?.candidate).toBe('A');
    tracker.switchTo('B', 2_000);
    expect(tracker.record({ sectorId: 'slalom', sectorUs: 8 }, 3_600)?.candidate).toBe('B');
    expect(tracker.matchedPairs()).toHaveLength(1);
    expect(tracker.matchedPairs()[0].key).toBe('sector:slalom');
  });
});
