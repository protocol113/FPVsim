import { describe, expect, it } from 'vitest';
import {
  CALLSIGN_MAX, loadPilotProfile, migrateLegacyPilotName, PILOT_ACCENTS, PILOT_PROFILE_KEY,
  sanitizeCallsign, savePilotProfile, type ProfileStorage,
} from '../profile';

function memStorage(seed: Record<string, string> = {}): ProfileStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

describe('sanitizeCallsign', () => {
  it('trims, collapses whitespace, and clamps length', () => {
    expect(sanitizeCallsign('  KWAD   MIKE  ')).toBe('KWAD MIKE');
    expect(sanitizeCallsign('x'.repeat(60))).toHaveLength(CALLSIGN_MAX);
    expect(sanitizeCallsign('   ')).toBe('');
  });
});

describe('save/load round trip', () => {
  it('persists a sanitized profile and reads it back', () => {
    const s = memStorage();
    const saved = savePilotProfile({ callsign: ' Justin ', accentColor: PILOT_ACCENTS[2], avatarId: 'bolt' }, s, 1000);
    expect(saved).toMatchObject({ version: 1, callsign: 'Justin', accentColor: PILOT_ACCENTS[2], avatarId: 'bolt' });
    expect(saved.createdAtMs).toBe(1000);
    expect(loadPilotProfile(s)).toEqual(saved);
  });

  it('preserves createdAtMs across updates and bumps updatedAtMs', () => {
    const s = memStorage();
    savePilotProfile({ callsign: 'A' }, s, 1000);
    const updated = savePilotProfile({ callsign: 'B' }, s, 2000);
    expect(updated.createdAtMs).toBe(1000);
    expect(updated.updatedAtMs).toBe(2000);
    expect(updated.callsign).toBe('B');
  });

  it('rejects invalid accent/avatar values by falling back to defaults', () => {
    const s = memStorage();
    const saved = savePilotProfile(
      { callsign: 'X', accentColor: 'red', avatarId: 'nope' as never }, s, 1,
    );
    expect(saved.accentColor).toBe(PILOT_ACCENTS[0]);
    expect(saved.avatarId).toBe('quad');
  });

  it('mirrors the callsign into legacy keys on save', () => {
    const s = memStorage();
    savePilotProfile({ callsign: 'Justin' }, s, 1);
    expect(s.data.get('fpvsim-pilot-name-v1')).toBe('Justin');
    expect(s.data.get('fpvsim-pilot-name')).toBe('Justin');
  });

  it('returns null for corrupted or missing stores', () => {
    expect(loadPilotProfile(memStorage())).toBeNull();
    expect(loadPilotProfile(memStorage({ [PILOT_PROFILE_KEY]: 'not json{' }))).toBeNull();
    expect(loadPilotProfile(memStorage({ [PILOT_PROFILE_KEY]: '{"version":1}' }))).toBeNull();
  });

  it('never fabricates auth locally but preserves a valid stored auth seam', () => {
    const s = memStorage();
    const saved = savePilotProfile({ callsign: 'X' }, s, 1);
    expect(saved.auth).toBeUndefined();
    const withAuth = savePilotProfile(
      { auth: { provider: 'test', subject: 'abc' } }, s, 2,
    );
    expect(withAuth.auth).toEqual({ provider: 'test', subject: 'abc', displayName: undefined });
  });
});

describe('migrateLegacyPilotName', () => {
  it('promotes the v1 legacy key to a profile', () => {
    const s = memStorage({ 'fpvsim-pilot-name-v1': 'Justin' });
    const migrated = migrateLegacyPilotName(s, 500);
    expect(migrated?.callsign).toBe('Justin');
    expect(loadPilotProfile(s)?.callsign).toBe('Justin');
  });

  it('falls back to the stray legacy key', () => {
    const s = memStorage({ 'fpvsim-pilot-name': 'Mike' });
    expect(migrateLegacyPilotName(s, 500)?.callsign).toBe('Mike');
  });

  it('does not overwrite an existing profile', () => {
    const s = memStorage({ 'fpvsim-pilot-name-v1': 'Old' });
    savePilotProfile({ callsign: 'New' }, s, 1);
    expect(migrateLegacyPilotName(s, 2)?.callsign).toBe('New');
  });

  it('returns null when nothing is stored', () => {
    expect(migrateLegacyPilotName(memStorage(), 1)).toBeNull();
  });
});
