import { describe, expect, it } from 'vitest';
import { COURSE } from '../../map/course';
import { createTrackPackage } from '../../map/track-package';
import { aircraftLoadoutFingerprint } from '../../physics/aircraft';
import {
  decodeLobbyTrack, encodeLobbyTrack, hashLobbyConfiguration, sha256Hex, verifyLobbyConfiguration,
} from '../configuration';
import type { LobbyRules } from '../protocol';

describe('multiplayer track transfer', () => {
  it('round-trips collider-complete track and race data', async () => {
    const track = createTrackPackage('Room course', COURSE);
    const transfer = await encodeLobbyTrack(track);
    expect(transfer.trackHash).toMatch(/^[a-f0-9]{64}$/);
    expect(await decodeLobbyTrack({ ...transfer, terrain: track.terrain })).toEqual(track);
  });

  it('binds terrain, wind, video, damage, aircraft, mode, laps, and track into one readiness hash', async () => {
    const track = createTrackPackage('Room course', COURSE);
    const transfer = await encodeLobbyTrack(track);
    const fields = {
      ...transfer, raceMode: 'race' as const, laps: 3, gridSlots: 8, aircraft: 'justin-5' as const,
      batteryMode: 'realistic' as const,
      terrain: { profile: 'rolling' as const, theme: 'grass' as const, seed: 9, amplitudeScale: 1 },
      damage: { enabled: true, thresholdScale: 1, severityScale: 1, opticalScale: 1 },
      wind: { enabled: false, directionDeg: 0, speedMs: 0, gustStrength: 0.25, seed: 4815 },
      videoLink: { enabled: false, powerMw: 25 as const, rangeScale: 1, interference: 0 },
    };
    const rules: LobbyRules = { ...fields, configurationHash: await hashLobbyConfiguration(fields) };
    const legacyHash = await sha256Hex(JSON.stringify({
      trackHash: fields.trackHash, raceMode: fields.raceMode, laps: fields.laps,
      gridSlots: fields.gridSlots, aircraft: fields.aircraft, batteryMode: fields.batteryMode,
      terrain: fields.terrain, damage: fields.damage, wind: fields.wind, videoLink: fields.videoLink,
    }));
    expect(aircraftLoadoutFingerprint(fields.aircraft)).toMatch(/^loadout-v1-/);
    expect(rules.configurationHash).not.toBe(legacyHash);
    await expect(verifyLobbyConfiguration(rules)).resolves.toBeUndefined();
    await expect(verifyLobbyConfiguration({ ...rules, laps: 4 })).rejects.toThrow('configuration');
    await expect(verifyLobbyConfiguration({ ...rules, wind: { ...rules.wind, speedMs: 4 } }))
      .rejects.toThrow('configuration');
    await expect(verifyLobbyConfiguration({ ...rules, videoLink: { ...rules.videoLink, interference: 0.5 } }))
      .rejects.toThrow('configuration');
    await expect(verifyLobbyConfiguration({ ...rules, batteryMode: 'ideal' }))
      .rejects.toThrow('configuration');
  });

  it('rejects content tampering and identity substitution', async () => {
    const track = createTrackPackage('Room course', COURSE);
    const transfer = await encodeLobbyTrack(track);
    const index = Math.floor(transfer.trackShare.length / 2);
    const replacement = transfer.trackShare[index] === 'A' ? 'B' : 'A';
    const tampered = transfer.trackShare.slice(0, index) + replacement + transfer.trackShare.slice(index + 1);
    await expect(decodeLobbyTrack({ ...transfer, terrain: track.terrain, trackShare: tampered }))
      .rejects.toThrow('integrity');
    await expect(decodeLobbyTrack({ ...transfer, terrain: track.terrain, trackId: 'different-track' }))
      .rejects.toThrow('identity');
    await expect(decodeLobbyTrack({
      ...transfer, terrain: { ...track.terrain, seed: track.terrain.seed + 1 },
    })).rejects.toThrow('landscape');
  });
});
