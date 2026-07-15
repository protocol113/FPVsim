import { describe, expect, it } from 'vitest';
import {
  deriveMassProperties, resolveComponentLoadout, type AircraftLoadoutDefinition,
  type ComponentLibrary,
} from '../component-model';

const evidence = { source: 'measured' as const, reference: 'test fixture' };

const library: ComponentLibrary = {
  worlds: {
    earth: { id: 'earth', label: 'Earth', parameters: { gravity: 9.81, airDensity: 1.2 }, evidence },
  },
  frames: {
    frame: { id: 'frame', label: 'Frame', parameters: { armLength: 0.1 }, physical: {
      massKg: 0.2, inertiaKgM2: [0.001, 0.001, 0.002],
    }, evidence },
  },
  motors: {
    motor: { id: 'motor', label: 'Motor', parameters: { motorKvRpmPerVolt: 2000 },
      physical: { massKg: 0.025 }, evidence },
  },
  props: {
    prop: { id: 'prop', label: 'Prop', parameters: { propRadius: 0.0635, cT: 9e-7 },
      physical: { massKg: 0.004 }, evidence },
  },
  escs: {
    esc: { id: 'esc', label: 'ESC', parameters: { maxPhaseCurrent: 55 },
      physical: { massKg: 0.012 }, evidence },
  },
  batteries: {
    battery: { id: 'battery', label: 'Battery', parameters: { batteryCells: 6, batteryCapacityAh: 1.4 },
      physical: { massKg: 0.18, sizeM: [0.08, 0.035, 0.04] }, evidence },
  },
};

const positions = [
  [0.1, 0.1, 0], [0.1, -0.1, 0], [-0.1, 0.1, 0], [-0.1, -0.1, 0],
] as const;

const loadout: AircraftLoadoutDefinition<'test-5'> = {
  id: 'test-5', label: 'Test 5', description: 'fixture',
  components: { world: 'earth', frame: 'frame', motor: 'motor', prop: 'prop', esc: 'esc', battery: 'battery' },
  placements: {
    motors: positions.map((positionM) => ({ positionM })),
    props: positions.map((positionM) => ({ positionM })),
    batteries: [{ positionM: [0, 0, 0.02] }],
  },
  deriveMassProperties: true,
  calibration: { cV: 7e-5 }, calibrationEvidence: evidence,
  fc: { rpmLimit: 0 },
};

describe('component loadout model', () => {
  it('composes component parameters, calibration, and tuning in explicit precedence order', () => {
    const resolved = resolveComponentLoadout(loadout, library, { cV: 8e-5 });
    expect(resolved.params.motorKvRpmPerVolt).toBe(2000);
    expect(resolved.params.propRadius).toBe(0.0635);
    expect(resolved.params.maxPhaseCurrent).toBe(55);
    expect(resolved.params.batteryCells).toBe(6);
    expect(resolved.params.airDensity).toBe(1.2);
    expect(resolved.params.cV).toBe(8e-5);
  });

  it('derives AUW, CG, and inertia from placed component masses', () => {
    const resolved = resolveComponentLoadout(loadout, library);
    expect(resolved.params.mass).toBeCloseTo(0.508);
    expect(resolved.derivedMass?.centerOfMassM[2]).toBeGreaterThan(0);
    expect(resolved.params.inertia[0]).toBeGreaterThan(0.002);
    expect(resolved.params.inertia[2]).toBeGreaterThan(resolved.params.inertia[0]);
  });

  it('uses the parallel-axis theorem around the derived center of mass', () => {
    const mass = deriveMassProperties([
      { physical: { massKg: 1 }, positionM: [-1, 0, 0] },
      { physical: { massKg: 1 }, positionM: [1, 0, 0] },
    ]);
    expect(mass).toEqual({ massKg: 2, centerOfMassM: [0, 0, 0], inertiaKgM2: [0, 2, 2] });
  });

  it('produces stable fingerprints that change with physical content', () => {
    const first = resolveComponentLoadout(loadout, library).fingerprint;
    const second = resolveComponentLoadout(loadout, library).fingerprint;
    const changed = resolveComponentLoadout({ ...loadout, calibration: { cV: 7.1e-5 } }, library).fingerprint;
    expect(first).toBe(second);
    expect(first).toMatch(/^loadout-v1-[0-9a-f]{16}$/);
    expect(changed).not.toBe(first);
  });

  it('fails loudly for incomplete component references and mass data', () => {
    expect(() => resolveComponentLoadout({ ...loadout, components: { ...loadout.components, prop: 'missing' } }, library))
      .toThrow('Unknown prop component');
    const missingMassLibrary = { ...library, props: { prop: { ...library.props.prop, physical: undefined } } };
    expect(() => resolveComponentLoadout(loadout, missingMassLibrary)).toThrow('cannot derive mass');
  });
});
