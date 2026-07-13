import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadGamepadStore, normalizeGamepadStore, saveGamepadStore } from '../../../gamepad-store';
import type { DeviceProfile } from '../input';
import { radioPresetProfile } from '../input';
import { mergeProfileStores, validDeviceProfile } from '../profile-sync';

const calibrated = (id: string, at: string | null): DeviceProfile =>
  ({ ...radioPresetProfile(id), calibratedAt: at });

describe('gamepad profile merge (cross-dev-server calibration)', () => {
  it('adopts remote devices and keeps local-only devices', () => {
    const { merged, changedLocal, changedRemote } = mergeProfileStores(
      { profiles: { a: calibrated('a', '2026-07-01T00:00:00Z') }, selected: 'a' },
      { profiles: { b: calibrated('b', '2026-07-02T00:00:00Z') }, selected: 'b' },
      true,
    );
    expect(Object.keys(merged.profiles).sort()).toEqual(['a', 'b']);
    expect(merged.selected).toBe('a'); // explicit local selection wins
    expect(changedLocal).toBe(true); // gained device b
    expect(changedRemote).toBe(true); // remote lacks device a
  });

  it('resolves same-device conflicts by newest real calibration', () => {
    const older = calibrated('radio', '2026-07-01T00:00:00Z');
    const newer = calibrated('radio', '2026-07-12T00:00:00Z');
    const preset = calibrated('radio', null);
    expect(mergeProfileStores(
      { profiles: { radio: older }, selected: 'auto' },
      { profiles: { radio: newer }, selected: 'auto' }, false,
    ).merged.profiles.radio).toBe(newer);
    // a preset guess never beats a user calibration, in either direction
    expect(mergeProfileStores(
      { profiles: { radio: preset }, selected: 'auto' },
      { profiles: { radio: older }, selected: 'auto' }, false,
    ).merged.profiles.radio).toBe(older);
    expect(mergeProfileStores(
      { profiles: { radio: older }, selected: 'auto' },
      { profiles: { radio: preset }, selected: 'auto' }, false,
    ).merged.profiles.radio).toBe(older);
    // tie keeps the local copy and reports nothing to write
    const tie = mergeProfileStores(
      { profiles: { radio: older }, selected: 'auto' },
      { profiles: { radio: { ...older } }, selected: 'auto' }, false,
    );
    expect(tie.merged.profiles.radio).toBe(older);
    expect(tie.changedLocal).toBe(false);
  });

  it('adopts the remote device selection only when the pilot never chose one', () => {
    expect(mergeProfileStores(
      { profiles: {}, selected: 'auto' }, { profiles: {}, selected: 'radio-id' }, false,
    ).merged.selected).toBe('radio-id');
    expect(mergeProfileStores(
      { profiles: {}, selected: 'auto' }, { profiles: {}, selected: 'radio-id' }, true,
    ).merged.selected).toBe('auto');
  });

  it('rejects malformed remote profiles instead of importing them', () => {
    expect(validDeviceProfile(calibrated('a', null))).toBe(true);
    expect(validDeviceProfile({ id: 'x' })).toBe(false);
    expect(validDeviceProfile({ ...calibrated('a', null), roll: { axis: 'no' } })).toBe(false);
    expect(validDeviceProfile({ ...calibrated('a', null), calibratedAt: 'not a date' })).toBe(false);
    const { merged } = mergeProfileStores(
      { profiles: {}, selected: 'auto' },
      { profiles: { junk: { id: 'junk' } as DeviceProfile }, selected: 'auto' }, false,
    );
    expect(merged.profiles.junk).toBeUndefined();
  });
});

describe('gamepad store file persistence', () => {
  it('round-trips through an atomic write and defaults when missing/corrupt', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpvsim-pad-'));
    const file = path.join(dir, 'gamepad-profiles.json');
    try {
      expect(loadGamepadStore(file)).toEqual({ profiles: {}, selected: 'auto', updatedAt: null });
      const stored = saveGamepadStore(
        { profiles: { radio: calibrated('radio', '2026-07-12T00:00:00Z') }, selected: 'radio' }, file,
      );
      expect(stored?.updatedAt).toBeTruthy();
      expect(loadGamepadStore(file)).toEqual(stored);
      fs.writeFileSync(file, 'not json');
      expect(loadGamepadStore(file).profiles).toEqual({});
      expect(saveGamepadStore('nonsense', file)).toBeNull();
      expect(saveGamepadStore({ profiles: [] }, file)).toBeNull();
      expect(normalizeGamepadStore({ profiles: {}, selected: 42 })?.selected).toBe('auto');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
