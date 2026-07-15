import { decodeTrackShare, encodeTrackShare, type TrackPackage } from '../map/track-package';
import { aircraftLoadoutFingerprint } from '../physics/aircraft';
import type { LobbyRules } from './protocol';

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function encodeLobbyTrack(track: TrackPackage): Promise<Pick<LobbyRules, 'trackId' | 'trackHash' | 'trackShare'>> {
  const trackShare = await encodeTrackShare(track);
  return { trackId: track.id, trackHash: await sha256Hex(trackShare), trackShare };
}

export async function decodeLobbyTrack(
  rules: Pick<LobbyRules, 'trackId' | 'trackHash' | 'trackShare' | 'terrain'>,
): Promise<TrackPackage> {
  if (await sha256Hex(rules.trackShare) !== rules.trackHash) throw new Error('Host track failed integrity validation.');
  const track = await decodeTrackShare(rules.trackShare);
  if (track.id !== rules.trackId) throw new Error('Host track identity does not match the room.');
  if (JSON.stringify(track.terrain) !== JSON.stringify(rules.terrain)) {
    throw new Error('Host track landscape does not match the room.');
  }
  return track;
}

type ConfigurationFields = Pick<
  LobbyRules, 'trackHash' | 'raceMode' | 'laps' | 'gridSlots' | 'aircraft' | 'batteryMode' | 'terrain' | 'damage' | 'wind' | 'videoLink'
>;

export async function hashLobbyConfiguration(fields: ConfigurationFields): Promise<string> {
  return sha256Hex(JSON.stringify({
    trackHash: fields.trackHash,
    raceMode: fields.raceMode,
    laps: fields.laps,
    gridSlots: fields.gridSlots,
    aircraft: fields.aircraft,
    aircraftFingerprint: aircraftLoadoutFingerprint(fields.aircraft),
    batteryMode: fields.batteryMode,
    terrain: fields.terrain,
    damage: fields.damage,
    wind: fields.wind,
    videoLink: fields.videoLink,
  }));
}

export async function verifyLobbyConfiguration(rules: LobbyRules): Promise<void> {
  if (await hashLobbyConfiguration(rules) !== rules.configurationHash) {
    throw new Error('Room configuration failed integrity validation.');
  }
}
