import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCourseItem } from '../course';
import { getCommunityTrack, listCommunityTracks, publishCommunityTrack } from '../community-client';
import { createTrackPackage } from '../track-package';

afterEach(() => vi.unstubAllGlobals());

function setupFetch(body: unknown, status = 200) {
  vi.stubGlobal('location', { origin: 'http://localhost:5173' });
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('community track client', () => {
  it('bounds the search and accepts only validated summary rows', async () => {
    const valid = { id: 'a'.repeat(24), name: 'Flow', author: 'Pilot', publishedAt: new Date().toISOString(),
      objects: 2, checkpoints: 2, terrain: { profile: 'flat', theme: 'grass', seed: 1, amplitudeScale: 1 },
      difficulty: { rating: 2, label: 'Intermediate', score: 2.4 } };
    const fetch = setupFetch({ tracks: [valid, { id: 'bad' }] });
    expect(await listCommunityTracks('flow')).toEqual([valid]);
    expect(fetch).toHaveBeenCalledWith('http://localhost:5173/api/tracks?q=flow');
    await listCommunityTracks('flow', 2);
    expect(fetch).toHaveBeenLastCalledWith('http://localhost:5173/api/tracks?q=flow&difficulty=2');
  });

  it('revalidates full downloaded geometry before returning it', async () => {
    const track = createTrackPackage('Shared', [createCourseItem('arch', 0, 0), createCourseItem('gate-5ft', 0, -10)]);
    setupFetch(track);
    expect(await getCommunityTrack('b'.repeat(24))).toEqual(track);
    setupFetch({ ...track, course: [{ type: 'gate', colliders: [] }] });
    await expect(getCommunityTrack('b'.repeat(24))).rejects.toThrow('invalid track geometry');
  });

  it('sends a parsed package and surfaces server rejection', async () => {
    const track = createTrackPackage('Shared', [createCourseItem('gate-5ft', 0, 0)]);
    const summary = { id: 'c'.repeat(24), name: 'Shared', author: 'Pilot', publishedAt: new Date().toISOString(),
      objects: 1, checkpoints: 0, terrain: track.terrain,
      difficulty: { rating: 0, label: 'Unrated', score: 0 } };
    const fetch = setupFetch({ track: summary }, 201);
    expect(await publishCommunityTrack(track, 'Pilot')).toEqual(summary);
    expect((fetch.mock.calls[0][1] as RequestInit).method).toBe('POST');
    setupFetch({ error: 'invalid publication' }, 400);
    await expect(publishCommunityTrack(track, 'Pilot')).rejects.toThrow('invalid publication');
  });

  it('keeps an older compatible catalog visible as explicitly unrated', async () => {
    const legacy = { id: 'd'.repeat(24), name: 'Legacy Relay', author: 'Pilot', publishedAt: new Date().toISOString(),
      objects: 3, checkpoints: 2, terrain: { profile: 'flat', theme: 'grass', seed: 1, amplitudeScale: 1 } };
    setupFetch({ tracks: [legacy] });
    expect(await listCommunityTracks()).toEqual([{
      ...legacy, difficulty: { rating: 0, label: 'Unrated', score: 0 },
    }]);
  });
});
