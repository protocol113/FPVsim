/**
 * bbl-query — inspect a streamed Blackbox log from the command line.
 *
 *   npx tsx tools/bbl-query.ts <file.BF>                        # flight signature
 *   npx tsx tools/bbl-query.ts <file.BF> --window 55..70        # signature of log-seconds 55–70
 *   npx tsx tools/bbl-query.ts <file.BF> --psd roll             # per-second dominant oscillation table
 *   npx tsx tools/bbl-query.ts <file.BF> --series gyro0,throttle,vbat --downsample 50
 *
 * Intended consumers are agents (the development model and, indirectly, the
 * strategist): output is compact JSON/CSV, never raw 2 kHz sample dumps.
 */
import { decodeLog, signatureForFile } from '../lab-blackbox';
import { toneAmplitude } from '../src/lab/blackbox-signature';

const [, , file, ...rest] = process.argv;
if (!file) {
  console.error('usage: bbl-query <file.BF> [--window a..b] [--psd roll|pitch|yaw] [--series fields --downsample hz]');
  process.exit(1);
}
const arg = (name: string): string | null => {
  const index = rest.indexOf(`--${name}`);
  return index >= 0 ? rest[index + 1] ?? null : null;
};

const log = decodeLog(file);
if (!log) {
  console.error('could not decode a usable log from', file);
  process.exit(1);
}
const t0 = log.timesUs[0];
const relS = (i: number) => (log.timesUs[i] - t0) / 1e6;

let range: [number, number] = [0, log.timesUs.length];
const windowArg = arg('window');
if (windowArg) {
  const [a, b] = windowArg.split('..').map(Number);
  let start = 0;
  while (start < log.timesUs.length && relS(start) < a) start += 1;
  let end = start;
  while (end < log.timesUs.length && relS(end) <= b) end += 1;
  range = [start, end];
}

const psdAxis = arg('psd');
const series = arg('series');

if (psdAxis) {
  const axis = { roll: 0, pitch: 1, yaw: 2 }[psdAxis] ?? 0;
  const window = Math.round(log.sampleHz);
  console.log('t_s\tthrottle\tdominant_hz\tamp_deg_s\terr_rms');
  for (let start = range[0]; start + window <= range[1]; start += window) {
    const err = new Float64Array(window);
    let throttle = 0;
    for (let i = 0; i < window; i += 1) {
      err[i] = log.segmentsSource.gyro[axis][start + i] - log.segmentsSource.setpoint[axis][start + i];
      throttle += log.segmentsSource.throttle[start + i];
    }
    let best = { hz: 0, amp: 0 };
    for (let hz = 2; hz <= 90; hz += 0.5) {
      const amp = toneAmplitude(err, hz, log.sampleHz);
      if (amp > best.amp) best = { hz, amp };
    }
    let sq = 0;
    let mean = 0;
    for (const value of err) mean += value;
    mean /= window;
    for (const value of err) sq += (value - mean) ** 2;
    console.log([
      relS(start).toFixed(1), (throttle / window).toFixed(2),
      best.hz.toFixed(1), best.amp.toFixed(1), Math.sqrt(sq / window).toFixed(1),
    ].join('\t'));
  }
} else if (series) {
  const outHz = Number(arg('downsample') ?? 50);
  const stride = Math.max(1, Math.round(log.sampleHz / outHz));
  const source = log.segmentsSource;
  const columns: Record<string, (i: number) => number> = {
    gyro0: (i) => source.gyro[0][i], gyro1: (i) => source.gyro[1][i], gyro2: (i) => source.gyro[2][i],
    set0: (i) => source.setpoint[0][i], set1: (i) => source.setpoint[1][i], set2: (i) => source.setpoint[2][i],
    throttle: (i) => source.throttle[i], motorTop: (i) => source.motorTop[i],
    vbat: (i) => source.vbatV[i], amps: (i) => source.ampsA[i],
  };
  const picked = series.split(',').filter((name) => columns[name]);
  console.log(['t_s', ...picked].join(','));
  for (let i = range[0]; i < range[1]; i += stride) {
    console.log([relS(i).toFixed(3), ...picked.map((name) => columns[name](i).toFixed(2))].join(','));
  }
} else {
  const windows = windowArg
    ? [{ startUs: log.timesUs[range[0]], endUs: log.timesUs[Math.max(range[0], range[1] - 1)] }]
    : null;
  console.log(JSON.stringify(signatureForFile(file, windows), null, 2));
}
