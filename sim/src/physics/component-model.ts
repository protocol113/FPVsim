import { defaultParams, mergeParams, type PhysicsParams } from './params';

export type ParameterSource =
  | 'manufacturer'
  | 'measured'
  | 'derived'
  | 'velocidrone-extracted'
  | 'engineering-baseline'
  | 'pilot-tuned';

export interface Evidence {
  source: ParameterSource;
  reference: string;
  note?: string;
}

type FrameParamKey =
  | 'mass' | 'inertia' | 'armLength' | 'groundHalfExtents'
  | 'collisionCenterOffsetBody' | 'cameraOffsetBody'
  | 'bodyDragCdA' | 'aeroMomentCoeff' | 'rateDamping'
  | 'armDelaminationThreshold' | 'armDelaminationGain' | 'lensCrackThreshold'
  | 'lensCrackChance' | 'cameraDefocusChance' | 'cameraDamageCooldown';
type MotorParamKey = 'motorKvRpmPerVolt' | 'motorResistance' | 'motorRpmLimit';
type PropParamKey =
  | 'cT' | 'cQ' | 'cV' | 'propRadius' | 'rotorInertia' | 'propBladeCount'
  | 'rotorDragCoeff' | 'propDragScaleMax' | 'poweredDiskDragCdA'
  | 'propwashOnset' | 'propwashGain' | 'propwashBandLowHz' | 'propwashBandHighHz'
  | 'vibAmp1DegS' | 'vibHarm2Scale' | 'vibHarm3Scale' | 'vibNoiseDegS'
  | 'propStrikeImpulse' | 'propStrikeMinSpeed' | 'recoverablePropStrikeScale'
  | 'propBendThreshold' | 'propBendGain' | 'propThrustLossMax' | 'propArmStrikeBend'
  | 'propBindBend' | 'propDamageVibrationGain' | 'propCrumpleThreshold'
  | 'propBladeBreakThreshold' | 'propBrittleness' | 'propChunkLossGain'
  | 'propImbalanceForceScale';
type EscParamKey = 'maxPhaseCurrent';
type BatteryParamKey =
  | 'batteryCells' | 'batteryCapacityAh' | 'cellR0' | 'packWiringR' | 'cellR1'
  | 'batteryTau1S' | 'cellR2' | 'batteryTau2S' | 'lowSocRScale' | 'lowSocKnee'
  | 'cellVoltageFull' | 'cellVoltageEmpty';
type WorldParamKey =
  | 'gravity' | 'airDensity' | 'groundEffectMaxRatio' | 'groundEffectEnabled'
  | 'restitution' | 'friction' | 'groundArmCatchScale' | 'groundArmCatchGrip'
  | 'groundCatchSpacing' | 'groundCatchCooldown' | 'groundAngularDecel'
  | 'courseArmCatchScale';

export interface PhysicalProperties {
  /** Component mass only. Frame mass excludes separately selected components. */
  massKg?: number;
  /** Principal inertia about the component's own CG. */
  inertiaKgM2?: readonly [number, number, number];
  /** Axis-aligned dimensions, used to derive box inertia when explicit inertia is absent. */
  sizeM?: readonly [number, number, number];
}

export interface PhysicsComponent<K extends keyof PhysicsParams> {
  id: string;
  label: string;
  parameters: Partial<Pick<PhysicsParams, K>>;
  physical?: PhysicalProperties;
  evidence: Evidence;
}

export type FrameComponent = PhysicsComponent<FrameParamKey>;
export type MotorComponent = PhysicsComponent<MotorParamKey>;
export type PropComponent = PhysicsComponent<PropParamKey>;
export type EscComponent = PhysicsComponent<EscParamKey>;
export type BatteryComponent = PhysicsComponent<BatteryParamKey>;
export type WorldComponent = PhysicsComponent<WorldParamKey>;

export interface ComponentLibrary {
  worlds: Readonly<Record<string, WorldComponent>>;
  frames: Readonly<Record<string, FrameComponent>>;
  motors: Readonly<Record<string, MotorComponent>>;
  props: Readonly<Record<string, PropComponent>>;
  escs: Readonly<Record<string, EscComponent>>;
  batteries: Readonly<Record<string, BatteryComponent>>;
}

export interface ComponentPlacement {
  positionM: readonly [number, number, number];
}

export interface LoadoutPlacements {
  frame?: ComponentPlacement;
  motors: readonly ComponentPlacement[];
  props: readonly ComponentPlacement[];
  escs?: readonly ComponentPlacement[];
  batteries: readonly ComponentPlacement[];
}

export interface AircraftLoadoutDefinition<Id extends string = string> {
  id: Id;
  label: string;
  description: string;
  components: {
    world: string;
    frame: string;
    motor: string;
    prop: string;
    esc: string;
    battery: string;
  };
  /** Positions enable component-derived AUW/CG/inertia when all masses are known. */
  placements?: LoadoutPlacements;
  deriveMassProperties?: boolean;
  /** Cross-component interaction and measured/pilot corrections, applied after components. */
  calibration: Partial<PhysicsParams>;
  calibrationEvidence: Evidence;
  fc: {
    rpmLimit: number;
  };
}

export interface ResolvedMassProperties {
  massKg: number;
  centerOfMassM: [number, number, number];
  inertiaKgM2: [number, number, number];
}

export interface ResolvedLoadout<Id extends string = string> {
  definition: AircraftLoadoutDefinition<Id>;
  params: PhysicsParams;
  fingerprint: string;
  derivedMass: ResolvedMassProperties | null;
}

const ownInertia = (physical: PhysicalProperties): readonly [number, number, number] => {
  if (physical.inertiaKgM2) return physical.inertiaKgM2;
  if (!physical.sizeM || physical.massKg === undefined) return [0, 0, 0];
  const [x, y, z] = physical.sizeM;
  const m = physical.massKg;
  return [m * (y * y + z * z) / 12, m * (x * x + z * z) / 12, m * (x * x + y * y) / 12];
};

interface PlacedPhysical {
  physical: PhysicalProperties;
  positionM: readonly [number, number, number];
}

export function deriveMassProperties(elements: readonly PlacedPhysical[]): ResolvedMassProperties | null {
  if (elements.length === 0 || elements.some((element) => element.physical.massKg === undefined)) return null;
  const massKg = elements.reduce((sum, element) => sum + element.physical.massKg!, 0);
  if (!(massKg > 0)) return null;
  const centerOfMassM: [number, number, number] = [0, 0, 0];
  for (const element of elements) {
    const mass = element.physical.massKg!;
    for (let axis = 0; axis < 3; axis++) centerOfMassM[axis] += mass * element.positionM[axis] / massKg;
  }
  const inertiaKgM2: [number, number, number] = [0, 0, 0];
  for (const element of elements) {
    const mass = element.physical.massKg!;
    const local = ownInertia(element.physical);
    const dx = element.positionM[0] - centerOfMassM[0];
    const dy = element.positionM[1] - centerOfMassM[1];
    const dz = element.positionM[2] - centerOfMassM[2];
    inertiaKgM2[0] += local[0] + mass * (dy * dy + dz * dz);
    inertiaKgM2[1] += local[1] + mass * (dx * dx + dz * dz);
    inertiaKgM2[2] += local[2] + mass * (dx * dx + dy * dy);
  }
  return { massKg, centerOfMassM, inertiaKgM2 };
}

function requireComponent<T>(collection: Readonly<Record<string, T>>, id: string, kind: string): T {
  const component = collection[id];
  if (!component) throw new Error(`Unknown ${kind} component: ${id}`);
  return component;
}

function placedPhysical(
  physical: PhysicalProperties | undefined,
  placements: readonly ComponentPlacement[],
): PlacedPhysical[] {
  if (!physical) return placements.map((placement) => ({ physical: {}, positionM: placement.positionM }));
  return placements.map((placement) => ({ physical, positionM: placement.positionM }));
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, stableValue(entry)]));
  }
  return value;
}

function fnv1a64(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < value.length; i++) {
    hash ^= BigInt(value.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

export function resolveComponentLoadout<Id extends string>(
  definition: AircraftLoadoutDefinition<Id>,
  library: ComponentLibrary,
  tuningOverrides: Partial<PhysicsParams> = {},
): ResolvedLoadout<Id> {
  const frame = requireComponent(library.frames, definition.components.frame, 'frame');
  const world = requireComponent(library.worlds, definition.components.world, 'world');
  const motor = requireComponent(library.motors, definition.components.motor, 'motor');
  const prop = requireComponent(library.props, definition.components.prop, 'prop');
  const esc = requireComponent(library.escs, definition.components.esc, 'ESC');
  const battery = requireComponent(library.batteries, definition.components.battery, 'battery');
  let params = mergeParams(defaultParams, world.parameters);
  params = mergeParams(params, frame.parameters);
  params = mergeParams(params, motor.parameters);
  params = mergeParams(params, prop.parameters);
  params = mergeParams(params, esc.parameters);
  params = mergeParams(params, battery.parameters);
  params = mergeParams(params, definition.calibration);

  let derivedMass: ResolvedMassProperties | null = null;
  if (definition.deriveMassProperties) {
    if (!definition.placements) throw new Error(`${definition.id} requests derived mass without placements`);
    const placements = definition.placements;
    const elements: PlacedPhysical[] = [];
    elements.push(...placedPhysical(frame.physical, [placements.frame ?? { positionM: [0, 0, 0] }]));
    elements.push(...placedPhysical(motor.physical, placements.motors));
    elements.push(...placedPhysical(prop.physical, placements.props));
    elements.push(...placedPhysical(esc.physical, placements.escs ?? [{ positionM: [0, 0, 0] }]));
    elements.push(...placedPhysical(battery.physical, placements.batteries));
    derivedMass = deriveMassProperties(elements);
    if (!derivedMass) throw new Error(`${definition.id} cannot derive mass: a selected component has no mass`);
    params = mergeParams(params, { mass: derivedMass.massKg, inertia: derivedMass.inertiaKgM2 });
  }
  params = mergeParams(params, tuningOverrides);

  const fingerprintSource = stableValue({
    schema: 1,
    loadoutId: definition.id,
    componentIds: definition.components,
    fc: definition.fc,
    params,
  });
  return {
    definition,
    params,
    fingerprint: `loadout-v1-${fnv1a64(JSON.stringify(fingerprintSource))}`,
    derivedMass,
  };
}
