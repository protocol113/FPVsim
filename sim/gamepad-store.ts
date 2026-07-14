/**
 * Dev-server persistence for controller calibration (vite.config.ts
 * `gamepadSync()`). Dev servers run on many ports/worktrees, and the
 * browser's localStorage is per-origin — so a pilot's stick calibration
 * would otherwise restart from zero on every new port. This file-backed
 * store (default `~/.fpvsim-work/gamepad-profiles.json`, same home as the
 * community catalog and leaderboard) is the shared source every dev server
 * syncs against. Server-side only; the browser talks to it over
 * `/__gamepad/profiles`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface GamepadStore {
  /** Keyed by gamepad id; values are DeviceProfile objects (opaque here). */
  profiles: Record<string, unknown>;
  selected: string;
  updatedAt: string | null;
}

const MAX_BYTES = 256_000;
const MAX_PROFILES = 64;

export function gamepadStorePath(): string {
  return process.env.FPVSIM_GAMEPAD_PATH
    ?? path.join(os.homedir(), '.fpvsim-work', 'gamepad-profiles.json');
}

const EMPTY: GamepadStore = { profiles: {}, selected: 'auto', updatedAt: null };

/** Normalize untrusted JSON into a bounded store shape, or null. */
export function normalizeGamepadStore(value: unknown): GamepadStore | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<GamepadStore>;
  if (!raw.profiles || typeof raw.profiles !== 'object' || Array.isArray(raw.profiles)) return null;
  const entries = Object.entries(raw.profiles)
    .filter(([id, profile]) => id.length <= 200 && profile && typeof profile === 'object')
    .slice(0, MAX_PROFILES);
  const selected = typeof raw.selected === 'string' ? raw.selected.slice(0, 200) : 'auto';
  const store: GamepadStore = {
    profiles: Object.fromEntries(entries),
    selected,
    updatedAt: typeof raw.updatedAt === 'string' && Number.isFinite(Date.parse(raw.updatedAt))
      ? raw.updatedAt : null,
  };
  return JSON.stringify(store).length <= MAX_BYTES ? store : null;
}

export function loadGamepadStore(file = gamepadStorePath()): GamepadStore {
  try {
    return normalizeGamepadStore(JSON.parse(fs.readFileSync(file, 'utf8'))) ?? { ...EMPTY };
  } catch {
    return { ...EMPTY };
  }
}

/** Validate and atomically persist; returns the stored form or null if invalid. */
export function saveGamepadStore(value: unknown, file = gamepadStorePath()): GamepadStore | null {
  const store = normalizeGamepadStore(value);
  if (!store) return null;
  store.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(store));
  fs.renameSync(temporary, file);
  return store;
}
