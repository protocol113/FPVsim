/**
 * Browser client for the dev server's local VelociDrone library
 * (vite.config.ts `velocidroneLibrary()`). Static builds have no such
 * endpoint: list() rejects and the editor hides the section.
 */

export interface VelocidroneLibrarySummary {
  db: string;
  id: number;
  name: string;
  date: string;
  bytes: number;
}

async function responseJson(response: Response): Promise<unknown> {
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
      ? (body as { error: string }).error : `VelociDrone library returned ${response.status}`;
    throw new Error(message);
  }
  return body;
}

function validSummary(value: unknown): value is VelocidroneLibrarySummary {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<VelocidroneLibrarySummary>;
  return typeof entry.db === 'string' && /^(user\d*|settings)\.db$/.test(entry.db)
    && Number.isInteger(entry.id)
    && typeof entry.name === 'string' && entry.name.length <= 80
    && typeof entry.date === 'string'
    && Number.isInteger(entry.bytes) && entry.bytes! >= 0;
}

export async function listVelocidroneLibrary(): Promise<VelocidroneLibrarySummary[]> {
  const body = await responseJson(await fetch('/__velocidrone/tracks'));
  if (!body || typeof body !== 'object' || !Array.isArray((body as { tracks?: unknown }).tracks)) {
    throw new Error('VelociDrone library returned invalid data');
  }
  return (body as { tracks: unknown[] }).tracks.filter(validSummary).slice(0, 500);
}

/** The raw VelociDrone track JSON for one library row, plus its stored name. */
export async function getVelocidroneLibraryTrack(db: string, id: number): Promise<{ name: string; track: unknown }> {
  if (!/^(user\d*|settings)\.db$/.test(db) || !Number.isInteger(id)) {
    throw new Error('invalid VelociDrone library reference');
  }
  const body = await responseJson(
    await fetch(`/__velocidrone/track?${new URLSearchParams({ db, id: String(id) })}`),
  );
  if (!body || typeof body !== 'object'
    || typeof (body as { name?: unknown }).name !== 'string'
    || !(body as { track?: unknown }).track) {
    throw new Error('VelociDrone library returned an invalid track');
  }
  return body as { name: string; track: unknown };
}
