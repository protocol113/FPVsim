import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  findVelocidroneDatabases, getVelocidroneTrack, listVelocidroneTracks,
} from '../../../velocidrone-library';

const PLAINTEXT = JSON.stringify({
  gates: [{ prefab: 150, trans: { pos: [0, 0, 0], rot: [1000, 0, 0, 0], scale: [100, 100, 100] }, gate: 0, start: true, finish: true }],
  barriers: [],
});

let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpvsim-velo-'));
  const db = new DatabaseSync(path.join(dir, 'user1.db'));
  db.exec(`CREATE TABLE tracks (
    id INTEGER PRIMARY KEY, scene_id INTEGER NOT NULL DEFAULT 0, name VARCHAR,
    value VARCHAR, protected_track TINYINT NOT NULL DEFAULT 0, date VARCHAR DEFAULT ''
  )`);
  const insert = db.prepare('INSERT INTO tracks (id, name, value, protected_track, date) VALUES (?, ?, ?, ?, ?)');
  insert.run(1, 'Open Track', PLAINTEXT, 0, '2026-07-01 10:00:00');
  insert.run(2, 'Newer Open Track', PLAINTEXT, 2, '2026-07-10 10:00:00');
  insert.run(3, 'Encrypted Track', 'AAAB64binaryblob==', 1, '2026-07-12 10:00:00');
  insert.run(4, 'Not A Track', '{"something":"else"}', 0, '2026-07-13 10:00:00');
  db.close();
  // present but not a matching database name → never opened
  fs.writeFileSync(path.join(dir, 'other.db'), 'not sqlite');
  // matching name but unreadable content → skipped, not fatal
  fs.writeFileSync(path.join(dir, 'user2.db'), 'not sqlite either');
});

afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('velocidrone local library', () => {
  it('finds only VelociDrone-named databases', () => {
    expect(findVelocidroneDatabases(dir).map((file) => path.basename(file)).sort())
      .toEqual(['user1.db', 'user2.db']);
    expect(findVelocidroneDatabases(path.join(dir, 'missing'))).toEqual([]);
  });

  it('lists only plaintext tracks, newest first, and survives broken files', () => {
    const tracks = listVelocidroneTracks(dir);
    expect(tracks.map(({ id, name, db }) => ({ id, name, db }))).toEqual([
      { id: 2, name: 'Newer Open Track', db: 'user1.db' },
      { id: 1, name: 'Open Track', db: 'user1.db' },
    ]);
    expect(tracks.every((entry) => entry.bytes === PLAINTEXT.length)).toBe(true);
  });

  it('returns one parsed plaintext track and refuses everything else', () => {
    const entry = getVelocidroneTrack('user1.db', 1, dir);
    expect(entry?.name).toBe('Open Track');
    expect((entry?.track as { gates: unknown[] }).gates).toHaveLength(1);
    expect(getVelocidroneTrack('user1.db', 3, dir)).toBeNull(); // encrypted
    expect(getVelocidroneTrack('user1.db', 999, dir)).toBeNull();
    expect(getVelocidroneTrack('../user1.db', 1, dir)).toBeNull(); // traversal
    expect(getVelocidroneTrack('other.db', 1, dir)).toBeNull(); // non-library name
    expect(getVelocidroneTrack('user1.db', 1.5, dir)).toBeNull();
  });
});
