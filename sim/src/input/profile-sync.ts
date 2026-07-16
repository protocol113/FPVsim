/**
 * Controller-calibration sync against the dev server's shared store
 * (vite.config.ts `gamepadSync()` / gamepad-store.ts). localStorage is
 * per-origin, so each dev-server port would otherwise demand a fresh stick
 * calibration; this module pulls the machine-wide store at boot, merges it
 * with local profiles, and pushes local changes back. Static builds have no
 * endpoint: pull() resolves null and the sim behaves exactly as before.
 */
import type { ArmCal, ChannelCal, DeviceProfile } from './input';

export interface GamepadProfileStore {
  profiles: Record<string, DeviceProfile>;
  selected: string;
}

const ENDPOINT = '/__gamepad/profiles';

function validChannel(value: unknown): value is ChannelCal {
  if (!value || typeof value !== 'object') return false;
  const cal = value as Partial<ChannelCal>;
  return [cal.axis, cal.plus, cal.minus, cal.center].every((entry) => typeof entry === 'number' && Number.isFinite(entry));
}

function validArm(value: unknown): value is ArmCal {
  if (value === null || value === undefined) return true;
  if (typeof value !== 'object') return false;
  const arm = value as { type?: unknown; axis?: unknown; onRaw?: unknown; offRaw?: unknown; button?: unknown };
  if (arm.type === 'axis') {
    return [arm.axis, arm.onRaw, arm.offRaw].every((entry) => typeof entry === 'number' && Number.isFinite(entry));
  }
  return arm.type === 'button' && typeof arm.button === 'number' && Number.isFinite(arm.button);
}

export function validDeviceProfile(value: unknown): value is DeviceProfile {
  if (!value || typeof value !== 'object') return false;
  const profile = value as Partial<DeviceProfile>;
  return typeof profile.id === 'string' && profile.id.length > 0 && profile.id.length <= 200
    && validChannel(profile.roll) && validChannel(profile.pitch)
    && validChannel(profile.throttle) && validChannel(profile.yaw)
    && validArm(profile.arm) && validArm(profile.reset ?? null) && validArm(profile.experiment ?? null)
    && (profile.calibratedAt === null
      || (typeof profile.calibratedAt === 'string' && Number.isFinite(Date.parse(profile.calibratedAt))));
}

const calibrationTime = (profile: DeviceProfile): number =>
  profile.calibratedAt ? Date.parse(profile.calibratedAt) : Number.NEGATIVE_INFINITY;

/**
 * Union of both stores; per device the newer user calibration wins and a
 * preset guess (calibratedAt null) always loses to a real calibration.
 * Ties keep the local copy. `changed*` say which side needs updating.
 */
export function mergeProfileStores(
  local: GamepadProfileStore, remote: GamepadProfileStore, localHasSelected: boolean,
): { merged: GamepadProfileStore; changedLocal: boolean; changedRemote: boolean } {
  const profiles: Record<string, DeviceProfile> = { ...local.profiles };
  let changedLocal = false;
  for (const [id, theirs] of Object.entries(remote.profiles)) {
    if (!validDeviceProfile(theirs)) continue;
    const ours = profiles[id];
    if (!ours || calibrationTime(theirs) > calibrationTime(ours)) {
      profiles[id] = theirs;
      changedLocal = true;
    }
  }
  const selected = localHasSelected || !remote.selected ? local.selected : remote.selected;
  changedLocal ||= selected !== local.selected;
  const changedRemote = Object.keys(profiles).some((id) => profiles[id] !== remote.profiles[id])
    || selected !== remote.selected;
  return { merged: { profiles, selected }, changedLocal, changedRemote };
}

/** null means the endpoint is absent (static build) or unusable — skip sync. */
export async function pullGamepadProfiles(): Promise<GamepadProfileStore | null> {
  try {
    const response = await fetch(ENDPOINT);
    if (!response.ok) return null;
    const body = await response.json() as { profiles?: unknown; selected?: unknown };
    if (!body || typeof body !== 'object' || !body.profiles || typeof body.profiles !== 'object') return null;
    const profiles = Object.fromEntries(
      Object.entries(body.profiles as Record<string, unknown>).filter(([, entry]) => validDeviceProfile(entry)),
    ) as Record<string, DeviceProfile>;
    return { profiles, selected: typeof body.selected === 'string' ? body.selected : 'auto' };
  } catch {
    return null;
  }
}

export function pushGamepadProfiles(store: GamepadProfileStore): void {
  void fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(store),
  }).catch(() => { /* dev-server sync is best-effort */ });
}
