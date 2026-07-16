import { describe, expect, it } from 'vitest';
import { defaultParams, type PhysicsParams } from '../../physics/params';
import {
  applyTweak, applyTweaks, tweakManeuver, tweakProblem, tweakTouchesBattery,
  DEFAULT_ROUND_TWEAKS, LAB_KNOBS, type LabTweak,
} from '../catalog';
import { LabEngine, type LabRoundPlan, type LabSide } from '../engine';
import { isNoteEnd, parseAnswerControl, parseLabUtterance, stripTrailingNoteEnd } from '../voice';

const baselineFor = (): PhysicsParams => structuredClone(defaultParams);

const dragTweak: LabTweak = {
  hypothesis: 'more corner bite feels more real',
  expectedFeel: 'harder braking in corners',
  adjustments: [{ knob: 'lateral-drag', scale: 1.2 }],
};

const inertiaTweak: LabTweak = {
  hypothesis: 'lazier motors feel more physical',
  expectedFeel: 'softer punch',
  adjustments: [{ knob: 'rotor-inertia', scale: 1.25 }],
};

function plan(trials: LabTweak[], round = 1): LabRoundPlan {
  return {
    round,
    source: 'default',
    trials: trials.map((tweak, index) => ({ id: `t${index + 1}`, tweak })),
  };
}

/** The blind side carrying the tweak, detected the way a cheater would. */
function tweakSide(engine: LabEngine, modelId: string): LabSide {
  const a = engine.paramsFor('A', modelId);
  return JSON.stringify(a) === JSON.stringify(defaultParams) ? 'B' : 'A';
}

function flyBoth(engine: LabEngine): void {
  engine.markFlown('A');
  engine.markFlown('B');
}

describe('catalog', () => {
  it('applies scale tweaks relative to any baseline', () => {
    const tweaked = applyTweak(defaultParams, dragTweak);
    expect(tweaked.rotorDragCoeff[0]).toBeCloseTo(defaultParams.rotorDragCoeff[0] * 1.2, 10);
    expect(tweaked.rotorDragCoeff[1]).toBeCloseTo(defaultParams.rotorDragCoeff[1] * 1.2, 10);
    expect(tweaked.rotorDragCoeff[2]).toBe(defaultParams.rotorDragCoeff[2]);
    expect(defaultParams.rotorDragCoeff[0]).toBeCloseTo(0.45, 10); // input untouched
  });

  it('applies offset tweaks for zero-default params', () => {
    const tweak: LabTweak = {
      hypothesis: 'h', expectedFeel: 'f',
      adjustments: [{ knob: 'rate-damping', offset: 0.0002 }],
    };
    const tweaked = applyTweak(defaultParams, tweak);
    expect(tweaked.rateDamping[0]).toBeCloseTo(0.0002, 12);
    expect(tweaked.rateDamping[1]).toBeCloseTo(0.0002, 12);
    expect(tweaked.rateDamping[2]).toBe(0);
  });

  it('clamps results to hard bounds', () => {
    const base = structuredClone(defaultParams);
    base.propDragScaleMax = 5;
    const tweaked = applyTweak(base, {
      hypothesis: 'h', expectedFeel: 'f',
      adjustments: [{ knob: 'throttle-braking', scale: 1.6 }],
    });
    expect(tweaked.propDragScaleMax).toBe(6); // knob max
  });

  it('rejects malformed tweaks with a reason', () => {
    expect(tweakProblem({ hypothesis: 'h', expectedFeel: 'f', adjustments: [] })).toMatch(/no adjustments/);
    expect(tweakProblem({
      hypothesis: 'h', expectedFeel: 'f', adjustments: [{ knob: 'no-such-knob', scale: 1.2 }],
    })).toMatch(/unknown knob/);
    expect(tweakProblem({
      hypothesis: 'h', expectedFeel: 'f', adjustments: [{ knob: 'lateral-drag', scale: 9 }],
    })).toMatch(/outside/);
    expect(tweakProblem({
      hypothesis: 'h', expectedFeel: 'f', adjustments: [{ knob: 'lateral-drag', scale: 1 }],
    })).toMatch(/changes nothing/);
    expect(tweakProblem({
      hypothesis: 'h', expectedFeel: 'f',
      adjustments: [{ knob: 'lateral-drag', scale: 1.2 }, { knob: 'lateral-drag', scale: 1.3 }],
    })).toMatch(/twice/);
    expect(tweakProblem({
      hypothesis: 'h', expectedFeel: 'f', adjustments: [{ knob: 'rate-damping', offset: 0 }],
    })).toMatch(/changes nothing/);
    expect(tweakProblem(dragTweak)).toBeNull();
  });

  it('ships a valid default round and knob metadata', () => {
    for (const tweak of DEFAULT_ROUND_TWEAKS) expect(tweakProblem(tweak)).toBeNull();
    expect(new Set(LAB_KNOBS.map((knob) => knob.id)).size).toBe(LAB_KNOBS.length);
    expect(tweakManeuver(dragTweak)).toMatch(/180/);
    expect(tweakTouchesBattery(dragTweak)).toBe(false);
    expect(tweakTouchesBattery({
      hypothesis: 'h', expectedFeel: 'f', adjustments: [{ knob: 'instant-sag', scale: 1.5 }],
    })).toBe(true);
  });
});

describe('LabEngine', () => {
  const MODELS = ['justin-5', 'ozr-5x'];

  it('walks every model through every trial, then composites, then accepts per model', () => {
    const engine = new LabEngine(plan([dragTweak, inertiaTweak]), MODELS, baselineFor, 42, '2026-07-16T00:00:00.000Z');

    // Trial 1: both models like the tweak.
    for (let i = 0; i < 2; i += 1) {
      const view = engine.view();
      expect(view.phase).toBe('trial');
      expect(view.stepNumber).toBe(1);
      flyBoth(engine);
      engine.verdict(tweakSide(engine, view.modelId), '2026-07-16T00:01:00.000Z');
    }

    // Trial 2: model 1 prefers baseline, model 2 says neither.
    let view = engine.view();
    expect(view.stepNumber).toBe(2);
    flyBoth(engine);
    engine.verdict(tweakSide(engine, view.modelId) === 'A' ? 'B' : 'A');
    view = engine.view();
    flyBoth(engine);
    engine.verdict('neither');

    // Composite: both models liked something (trial 1), so both validate.
    view = engine.view();
    expect(view.phase).toBe('composite');
    expect(view.stepCount).toBe(2);
    // Model 1 composite wins…
    flyBoth(engine);
    engine.verdict(tweakSide(engine, view.modelId));
    // …model 2 keeps baseline.
    view = engine.view();
    flyBoth(engine);
    engine.verdict(tweakSide(engine, view.modelId) === 'A' ? 'B' : 'A');

    expect(engine.done).toBe(true);
    const journal = engine.journal;
    expect(journal.completedAt).not.toBeNull();
    const [m1, m2] = journal.modelIds;
    expect(journal.accepted[m1].source).toBe('composite');
    expect(journal.accepted[m1].likedTweakCount).toBe(1);
    expect(journal.accepted[m1].params.rotorDragCoeff[0]).toBeCloseTo(0.45 * 1.2, 10);
    expect(journal.accepted[m1].params.rotorInertia).toBe(defaultParams.rotorInertia);
    expect(journal.accepted[m2].source).toBe('baseline');
    expect(journal.accepted[m2].params).toEqual(defaultParams);
    // Verdict records preserve blinding data for the journal.
    expect(journal.trials[0].verdicts).toHaveLength(2);
    expect(journal.trials[0].verdicts.every((record) => record.likedTweak === true)).toBe(true);
    expect(journal.trials[1].verdicts.map((record) => record.likedTweak)).toEqual([false, null]);
  });

  it('skips straight to done when nothing is liked', () => {
    const engine = new LabEngine(plan([dragTweak]), MODELS, baselineFor, 7);
    flyBoth(engine);
    engine.verdict('same');
    flyBoth(engine);
    engine.verdict('neither');
    expect(engine.done).toBe(true);
    expect(engine.journal.composites).toHaveLength(0);
    expect(engine.journal.accepted[MODELS[0]].source).toBe('baseline');
  });

  it('requires flying both sides before a verdict', () => {
    const engine = new LabEngine(plan([dragTweak]), MODELS, baselineFor, 7);
    engine.markFlown('A');
    expect(() => engine.verdict('A')).toThrow(/fly both/);
  });

  it('re-randomizes the blind side per model with a deterministic seed', () => {
    const sidesA: string[] = [];
    const sidesB: string[] = [];
    for (const collector of [sidesA, sidesB]) {
      const engine = new LabEngine(plan([dragTweak, inertiaTweak]), MODELS, baselineFor, 1234);
      while (!engine.done) {
        collector.push(tweakSide(engine, engine.view().modelId));
        flyBoth(engine);
        engine.verdict('same');
      }
    }
    expect(sidesA).toEqual(sidesB); // deterministic
    expect(new Set(sidesA).size).toBe(2); // both sides appear across 4 comparisons
  });

  it('skipRemainingModels records skips and advances the trial', () => {
    const engine = new LabEngine(plan([dragTweak, inertiaTweak]), MODELS, baselineFor, 9);
    engine.skipRemainingModels();
    expect(engine.view().stepNumber).toBe(2);
    expect(engine.journal.trials[0].verdicts.map((record) => record.verdict)).toEqual(['skipped', 'skipped']);
    engine.skipRemainingModels();
    expect(engine.done).toBe(true);
  });

  it('hops models on request and tags notes with the active model', () => {
    const engine = new LabEngine(plan([dragTweak]), MODELS, baselineFor, 5);
    engine.addNote('A', 'feels heavy');
    engine.switchModel('ozr-5x');
    engine.addNote('comparison', 'second quad rotates freer');
    flyBoth(engine);
    engine.verdict('same');
    const verdictedModel = engine.journal.trials[0].verdicts[0].modelId;
    expect(verdictedModel).toBe('ozr-5x');
    expect(engine.journal.trials[0].verdicts[0].notes.comparison[0]).toMatch(/^\[ozr-5x\]/);
    expect(() => engine.switchModel('not-a-model')).toThrow(/not part/);
  });

  it('undo restores the previous comparison', () => {
    const engine = new LabEngine(plan([dragTweak, inertiaTweak]), MODELS, baselineFor, 11);
    const before = engine.view();
    flyBoth(engine);
    engine.verdict('same');
    expect(engine.view().modelId).not.toBe(before.modelId);
    expect(engine.undo()).toBe(true);
    expect(engine.view()).toEqual({ ...before, flown: ['A', 'B'] });
    expect(engine.journal.trials[0].verdicts).toHaveLength(0);
    expect(engine.undo()).toBe(false);
  });

  it('checkpoints and resumes mid-round with identical future behavior', () => {
    const engine = new LabEngine(plan([dragTweak, inertiaTweak]), MODELS, baselineFor, 21);
    flyBoth(engine);
    engine.verdict(tweakSide(engine, engine.view().modelId));
    const checkpoint = engine.checkpoint();
    const resumed = LabEngine.resume(checkpoint);
    expect(resumed.view()).toEqual(engine.view());
    while (!engine.done) {
      expect(tweakSide(resumed, resumed.view().modelId)).toBe(tweakSide(engine, engine.view().modelId));
      flyBoth(engine); flyBoth(resumed);
      engine.verdict('same'); resumed.verdict('same');
    }
    expect(resumed.done).toBe(true);
    expect(resumed.journal.accepted).toEqual(engine.journal.accepted);
  });

  it('honors per-trial model restrictions', () => {
    const restricted: LabRoundPlan = {
      round: 1, source: 'default',
      trials: [
        { id: 't1', tweak: dragTweak, models: ['ozr-5x'] },
        { id: 't2', tweak: inertiaTweak },
      ],
    };
    const engine = new LabEngine(restricted, MODELS, baselineFor, 3);
    expect(engine.view().modelId).toBe('ozr-5x');
    expect(engine.view().modelCount).toBe(1);
    flyBoth(engine);
    engine.verdict('same');
    expect(engine.view().stepNumber).toBe(2);
    expect(engine.view().modelCount).toBe(2);
  });

  it('composite params combine exactly the liked tweaks', () => {
    const expected = applyTweaks(defaultParams, [dragTweak, inertiaTweak]);
    const engine = new LabEngine(plan([dragTweak, inertiaTweak]), ['justin-5'], baselineFor, 77);
    flyBoth(engine);
    engine.verdict(tweakSide(engine, 'justin-5'));
    flyBoth(engine);
    engine.verdict(tweakSide(engine, 'justin-5'));
    expect(engine.view().phase).toBe('composite');
    const composite = engine.paramsFor(tweakSide(engine, 'justin-5'), 'justin-5');
    expect(composite).toEqual(expected);
  });
});

describe('voice parsing', () => {
  const cases: Array<[string, ReturnType<typeof parseLabUtterance>]> = [
    ['switch', { kind: 'toggle' }],
    ['Swap it.', { kind: 'toggle' }],
    ['the other one', { kind: 'toggle' }],
    ['next drone', { kind: 'next-model' }],
    ['switch model', { kind: 'next-model' }],
    ['change aircraft please', { kind: 'next-model' }],
    ['next test', { kind: 'next-test' }],
    ['skip this trial', { kind: 'next-test' }],
    ['verdict A', { kind: 'verdict', verdict: 'A' }],
    ['A better', { kind: 'verdict', verdict: 'A' }],
    ['bee felt better', { kind: 'verdict', verdict: 'B' }],
    ['keep B', { kind: 'verdict', verdict: 'B' }],
    ['same', { kind: 'verdict', verdict: 'same' }],
    ['no difference', { kind: 'verdict', verdict: 'same' }],
    ['neither', { kind: 'verdict', verdict: 'neither' }],
    ['both are worse', { kind: 'verdict', verdict: 'neither' }],
    ['take note', { kind: 'note-start' }],
    ['take a note', { kind: 'note-start' }],
    ['start a note', { kind: 'note-start' }],
    ['end note', { kind: 'note-end' }],
    ['stop the note', { kind: 'note-end' }],
    ['save note', { kind: 'note-end' }],
    ['undo', { kind: 'undo' }],
    ['take that back', { kind: 'undo' }],
    ['pause listening', { kind: 'pause' }],
    ['resume listening', { kind: 'resume' }],
    ['maneuver', { kind: 'maneuver' }],
  ];

  it.each(cases)('parses "%s"', (utterance, expected) => {
    expect(parseLabUtterance(utterance)).toEqual(expected);
  });

  it('treats long speech as a note even when it contains command words', () => {
    expect(parseLabUtterance('after the switch the second one kept swinging way past where I stopped')).toBeNull();
    expect(parseLabUtterance('I think A might be better on the entry but B holds the exit line')).toBeNull();
  });

  it('never reads an ambiguous A/B mention as a verdict', () => {
    expect(parseLabUtterance('a b better')).toBeNull();
    expect(parseLabUtterance("it'll be better")).toBeNull();
    expect(parseLabUtterance('better')).toBeNull();
  });

  it('matches note-end aggressively inside note mode, including transcriber slips', () => {
    for (const phrase of ['end note', 'And note.', 'in note', 'Note.', 'end the note', 'save note', 'done note']) {
      expect(isNoteEnd(phrase), phrase).toBe(true);
    }
    for (const phrase of ['adding another note about drag', 'the quad rotates like a notebook', 'it felt loose']) {
      expect(isNoteEnd(phrase), phrase).toBe(false);
    }
  });

  it('parses answer-flow controls without eating dictated answers', () => {
    expect(parseAnswerControl('submit')).toBe('submit');
    expect(parseAnswerControl('Submit answer.')).toBe('submit');
    expect(parseAnswerControl('next question')).toBe('submit');
    expect(parseAnswerControl('skip')).toBe('skip');
    expect(parseAnswerControl('skip this one')).toBe('skip');
    expect(parseAnswerControl('cancel')).toBe('cancel');
    expect(parseAnswerControl('it lurches slowly a few times per second when I submit full throttle')).toBeNull();
    expect(parseAnswerControl('mostly when reversing direction mid-air')).toBeNull();
  });

  it('strips a trailing end-note phrase from dictated text', () => {
    expect(stripTrailingNoteEnd('the roll feels mushy on exits, end note.')).toBe('the roll feels mushy on exits');
    expect(stripTrailingNoteEnd('too much grip and note')).toBe('too much grip');
    expect(stripTrailingNoteEnd('sag recovers fast')).toBe('sag recovers fast');
    expect(stripTrailingNoteEnd('end note')).toBe('');
  });
});
