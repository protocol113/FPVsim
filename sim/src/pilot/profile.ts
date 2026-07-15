/**
 * Local pilot profile — the "login" of NEEDFPV until a real account system
 * exists. Stored in the browser, feeds the multiplayer pilot name and the
 * verified-leaderboard alias. The optional `auth` field is the seam a future
 * backend fills in; nothing local ever writes it.
 */

export const PILOT_PROFILE_KEY = 'fpvsim-pilot-profile-v1';
/** Legacy free-text name keys; still mirrored on save for one release. */
const LEGACY_NAME_KEYS = ['fpvsim-pilot-name-v1', 'fpvsim-pilot-name'] as const;

export const CALLSIGN_MAX = 24; // multiplayer roster limit

/** Token-derived roster/ghost colors (see design/tokens.css). */
export const PILOT_ACCENTS = [
  '#7fd0ff', '#57ff7a', '#ffb02e', '#ff5757', '#c792ea', '#ff8fd0', '#eff9ff', '#91a9ba',
] as const;

export const PILOT_AVATARS = ['quad', 'helmet', 'bolt', 'skull', 'gate', 'ghost'] as const;
export type PilotAvatarId = (typeof PILOT_AVATARS)[number];

export interface PilotProfile {
  version: 1;
  callsign: string;
  accentColor: string;
  avatarId: PilotAvatarId;
  createdAtMs: number;
  updatedAtMs: number;
  /** Future real-auth seam — populated only by an auth adapter, never locally. */
  auth?: { provider: string; subject: string; displayName?: string };
}

export type ProfileStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function sanitizeCallsign(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, CALLSIGN_MAX);
}

function sanitizeProfile(p: Partial<PilotProfile>, nowMs: number): PilotProfile {
  const accent = PILOT_ACCENTS.includes(p.accentColor as (typeof PILOT_ACCENTS)[number])
    ? (p.accentColor as string) : PILOT_ACCENTS[0];
  const avatar = PILOT_AVATARS.includes(p.avatarId as PilotAvatarId)
    ? (p.avatarId as PilotAvatarId) : PILOT_AVATARS[0];
  return {
    version: 1,
    callsign: sanitizeCallsign(p.callsign ?? ''),
    accentColor: accent,
    avatarId: avatar,
    createdAtMs: typeof p.createdAtMs === 'number' ? p.createdAtMs : nowMs,
    updatedAtMs: nowMs,
    ...(p.auth && typeof p.auth.provider === 'string' && typeof p.auth.subject === 'string'
      ? { auth: { provider: p.auth.provider, subject: p.auth.subject, displayName: p.auth.displayName } }
      : {}),
  };
}

export function loadPilotProfile(storage: ProfileStorage = localStorage): PilotProfile | null {
  const raw = storage.getItem(PILOT_PROFILE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PilotProfile>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.callsign !== 'string') return null;
    // Re-sanitize on read so a hand-edited store can't smuggle bad values in,
    // but keep the stored updatedAtMs rather than bumping it.
    const cleaned = sanitizeProfile(parsed, typeof parsed.createdAtMs === 'number' ? parsed.createdAtMs : 0);
    cleaned.updatedAtMs = typeof parsed.updatedAtMs === 'number' ? parsed.updatedAtMs : cleaned.createdAtMs;
    return cleaned;
  } catch {
    return null;
  }
}

export function savePilotProfile(
  patch: Partial<PilotProfile>,
  storage: ProfileStorage = localStorage,
  nowMs: number = Date.now(),
): PilotProfile {
  const current = loadPilotProfile(storage);
  const next = sanitizeProfile({ ...current, ...patch }, nowMs);
  if (current) next.createdAtMs = current.createdAtMs;
  storage.setItem(PILOT_PROFILE_KEY, JSON.stringify(next));
  // Mirror the callsign into the legacy keys so anything not yet migrated
  // (and older builds) keep seeing the same name. Remove after one release.
  if (next.callsign) for (const key of LEGACY_NAME_KEYS) storage.setItem(key, next.callsign);
  return next;
}

/**
 * One-time migration: if no profile exists but a legacy pilot name does,
 * promote it to a profile. Returns the profile either way (null = brand new
 * user with nothing stored).
 */
export function migrateLegacyPilotName(
  storage: ProfileStorage = localStorage,
  nowMs: number = Date.now(),
): PilotProfile | null {
  const existing = loadPilotProfile(storage);
  if (existing) return existing;
  for (const key of LEGACY_NAME_KEYS) {
    const legacy = storage.getItem(key);
    if (legacy && sanitizeCallsign(legacy)) {
      return savePilotProfile({ callsign: legacy }, storage, nowMs);
    }
  }
  return null;
}
