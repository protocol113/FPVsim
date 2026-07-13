/**
 * Dev-server bridge to a locally installed VelociDrone client: lists the
 * plaintext tracks already sitting in its SQLite databases so the editor can
 * import them without a manual export step.
 *
 * Server-side only (Vite middleware / Node) — the browser cannot read local
 * files. Databases are opened read-only and never written. Only rows whose
 * stored value is the plaintext `{"gates":...}` JSON are listed; encrypted
 * "protected" tracks are invisible here by construction, never decrypted.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface VelocidroneLibraryEntry {
  /** Database basename the row lives in, e.g. 'user11.db'. */
  db: string;
  id: number;
  name: string;
  date: string;
  bytes: number;
}

const DB_NAME = /^(user\d*|settings)\.db$/;

export function defaultVelocidroneDir(): string {
  return process.env.FPVSIM_VELOCIDRONE_DIR
    ?? path.join(os.homedir(), 'Library', 'Application Support', 'com.velocidrone.velocidrone');
}

export function findVelocidroneDatabases(dir = defaultVelocidroneDir()): string[] {
  try {
    return fs.readdirSync(dir)
      .filter((file) => DB_NAME.test(file))
      .map((file) => path.join(dir, file));
  } catch {
    return [];
  }
}

function openReadOnly(file: string): DatabaseSync {
  return new DatabaseSync(file, { readOnly: true });
}

const cleanName = (value: unknown): string =>
  (typeof value === 'string' ? value : '').trim().slice(0, 80) || 'Unnamed track';

/**
 * All plaintext tracks across the install's databases, newest first. A
 * database that is locked or has no tracks table is skipped, not fatal.
 */
export function listVelocidroneTracks(dir = defaultVelocidroneDir()): VelocidroneLibraryEntry[] {
  const entries: VelocidroneLibraryEntry[] = [];
  for (const file of findVelocidroneDatabases(dir)) {
    try {
      const db = openReadOnly(file);
      try {
        const rows = db.prepare(
          `SELECT id, name, date, length(value) AS bytes FROM tracks
           WHERE value LIKE '{"gates":%' ORDER BY date DESC`,
        ).all() as Array<{ id: number; name: unknown; date: unknown; bytes: number }>;
        for (const row of rows) {
          entries.push({
            db: path.basename(file),
            id: row.id,
            name: cleanName(row.name),
            date: typeof row.date === 'string' ? row.date : '',
            bytes: row.bytes,
          });
        }
      } finally {
        db.close();
      }
    } catch { /* locked, missing table, or not a database — skip this file */ }
  }
  return entries.sort((a, b) => b.date.localeCompare(a.date));
}

/** One plaintext track's raw VelociDrone JSON, parsed, plus its name. */
export function getVelocidroneTrack(
  dbName: string, id: number, dir = defaultVelocidroneDir(),
): { name: string; track: unknown } | null {
  if (!DB_NAME.test(dbName) || !Number.isInteger(id)) return null;
  const file = findVelocidroneDatabases(dir).find((candidate) => path.basename(candidate) === dbName);
  if (!file) return null;
  const db = openReadOnly(file);
  try {
    const row = db.prepare(
      `SELECT name, value FROM tracks WHERE id = ? AND value LIKE '{"gates":%'`,
    ).get(id) as { name: unknown; value: string } | undefined;
    if (!row) return null;
    return { name: cleanName(row.name), track: JSON.parse(row.value) as unknown };
  } finally {
    db.close();
  }
}
