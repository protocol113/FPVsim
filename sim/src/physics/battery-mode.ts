/** Selectable pack behavior. All modes still feed real VBAT/IBAT into Betaflight. */
export type BatteryMode = 'realistic' | 'ideal' | 'lap-two';

export const DEFAULT_BATTERY_MODE: BatteryMode = 'realistic';

/**
 * Infinite race pack: a recovered ~4.05 V/cell resting level with healthy
 * race-pack resistance. State of charge is held here, while both Thevenin
 * branches remain live so long pulls droop and throttle relief rebounds.
 */
export const LAP_TWO_BATTERY_SOC = 0.9;
export const LAP_TWO_SAG_SCALE = 0.9;

export function sanitizeBatteryMode(value: unknown): BatteryMode {
  return value === 'ideal' || value === 'lap-two' || value === 'realistic'
    ? value : DEFAULT_BATTERY_MODE;
}
