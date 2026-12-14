import { createHash } from 'crypto';
import { expect, test } from 'vitest';
import { vtFileLink, vtReport, vtScanUrls } from '../src/virustotal.js';

const URL1 = 'https://github.com/ZL-Audio/ZLEqualizer/releases/download/1.4.1/ZL.Equalizer.2-1.4.1-macOS-x86-64.dmg';
const status = (code: number) => ({ ok: code >= 200 && code < 300, status: code });
const noWait = async () => {};
const BYTES = new TextEncoder().encode('release file');
const BYTES_SHA = createHash('sha256').update(BYTES).digest('hex');
const getBytes = async () => BYTES;

// Build a fetch mock that answers from a queue and records the calls
function mock(...responses: any[]) {
  const calls: string[] = [];
  const fetchFn = (async (input: string, init: RequestInit) => {
    calls.push(`${init?.method || 'GET'} ${input.split('/api/v3')[1] ?? input}`);
    return responses.shift();
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

const SHA = 'c30cc40d08b921c99d807db645f659657fdd7764fa6a20dd338649215e33572e';
const fileReport = (results: Record<string, { category: string; result: string | null }>, date = 1) => ({
  ok: true,
  status: 200,
  json: async () => {
    const values = Object.values(results);
    const count = (c: string) => values.filter(r => r.category === c).length;
    return {
      data: {
        attributes: {
          last_analysis_date: date,
          last_analysis_stats: {
            malicious: count('malicious'),
            suspicious: count('suspicious'),
            harmless: 0,
            undetected: 60,
          },
          last_analysis_results: results,
        },
      },
    };
  },
});

const FILE = { url: URL1, sha256: SHA };
const FILE2 = { url: URL1 + '2', sha256: SHA.replace('c', 'd') };
const clean = () => fileReport({ Avast: { category: 'undetected', result: null } });
const run = (files: any[], fetchFn: typeof fetch, options = {}) =>
  vtScanUrls(files, { apiKey: 'k', fetchFn, wait: noWait, ...options });

test('no api key makes no requests and links the file report', async () => {
  const { fetchFn, calls } = mock();
  const [r] = await vtScanUrls([FILE], { fetchFn, wait: noWait });
  expect(calls).toEqual([]);
  expect(r).toMatchObject({ submitted: 'unknown', result: '', link: vtFileLink(SHA) });
});

test('file report gives flags and engines, and is the only request', async () => {
  const { fetchFn, calls } = mock(
    fileReport({
      APEX: { category: 'malicious', result: 'Malicious' },
      Skyhigh: { category: 'suspicious', result: 'BehavesLike.Win32' },
      Avast: { category: 'undetected', result: null },
    }),
  );
  const [r] = await run([FILE], fetchFn);
  expect(calls).toEqual([`GET /files/${SHA}`]);
  expect(r).toMatchObject({
    submitted: 'yes',
    result: '2 flags',
    flags: 2,
    link: vtFileLink(SHA),
    detections: ['APEX: Malicious', 'Skyhigh: BehavesLike.Win32'],
  });
});

test('uploaded file still being analysed is pending', async () => {
  const { fetchFn } = mock(fileReport({}, 0));
  const [r] = await run([FILE], fetchFn);
  expect(r).toMatchObject({ result: 'pending', link: vtFileLink(SHA) });
});

test('file with no report is uploaded, never submitted by url', async () => {
  const { fetchFn, calls } = mock(status(404), status(200));
  const file = { url: URL1, sha256: BYTES_SHA };
  const [r] = await run([file], fetchFn, { getBytes });
  expect(calls).toEqual([`GET /files/${BYTES_SHA}`, 'POST /files']);
  expect(r).toMatchObject({ submitted: 'yes', result: 'pending', link: vtFileLink(BYTES_SHA) });
  expect(r.flags).toBeUndefined();
});

test('file over 32 MB is uploaded through a one-off upload url', async () => {
  const big = new Uint8Array(33 * 1024 * 1024);
  const sha = createHash('sha256').update(big).digest('hex');
  const upload = { ok: true, status: 200, json: async () => ({ data: 'https://upload.example/abc' }) };
  const { fetchFn, calls } = mock(status(404), upload, status(200));
  const [r] = await run([{ url: URL1, sha256: sha }], fetchFn, { getBytes: async () => big });
  expect(calls).toEqual([`GET /files/${sha}`, 'GET /files/upload_url', 'POST https://upload.example/abc']);
  expect(r).toMatchObject({ submitted: 'yes', result: 'pending' });
});

test('file whose sha256 does not match is not uploaded', async () => {
  const { fetchFn, calls } = mock(status(404));
  const [r] = await run([FILE], fetchFn, { getBytes });
  expect(calls).toEqual([`GET /files/${SHA}`]);
  expect(r).toMatchObject({ submitted: 'no', result: 'not scanned' });
});

test('upload disabled or failed leaves the file as not scanned', async () => {
  const file = { url: URL1, sha256: BYTES_SHA };
  const off = mock(status(404));
  expect((await run([file], off.fetchFn, { submit: false, getBytes }))[0]).toMatchObject({ submitted: 'no' });
  expect(off.calls).toHaveLength(1);
  const failed = mock(status(404), status(500));
  expect((await run([file], failed.fetchFn, { getBytes }))[0]).toMatchObject({
    submitted: 'no',
    result: 'not scanned',
  });
});

test('without a sha256 there is nothing to look up or link', async () => {
  const { fetchFn, calls } = mock();
  const [r] = await run([URL1], fetchFn);
  expect(calls).toEqual([]);
  expect(r).toMatchObject({ result: '', link: '' });
});

test('single 429 is retried and recovers', async () => {
  const { fetchFn, calls } = mock(status(429), clean());
  const waits: number[] = [];
  const [r] = await run([FILE], fetchFn, { wait: async (ms: number) => void waits.push(ms) });
  expect(calls).toHaveLength(2);
  expect(waits[0]).toBe(60000);
  expect(r).toMatchObject({ result: '0 flags' });
});

test('exhausted quota gives no result and stops further requests', async () => {
  const { fetchFn, calls } = mock(status(429), status(429));
  const results = await run([FILE, FILE2], fetchFn);
  expect(calls).toHaveLength(2);
  expect(results.map(r => r.result)).toEqual(['', '']);
  expect(results.map(r => r.link)).toEqual([vtFileLink(FILE.sha256), vtFileLink(FILE2.sha256)]);
});

test('quota hit while uploading stops the rest', async () => {
  const f1 = { url: URL1, sha256: BYTES_SHA };
  const f2 = { url: URL1 + '2', sha256: BYTES_SHA.replace(/^./, c => (c === 'a' ? 'b' : 'a')) };
  const { fetchFn, calls } = mock(status(404), status(429), status(429));
  const results = await run([f1, f2], fetchFn, { getBytes });
  expect(calls).toHaveLength(3);
  expect(results.map(r => r.result)).toEqual(['not scanned', '']);
});

test('vtReport lists engines and total flags', () => {
  const report = vtReport(
    [{ pkg: 'Stochas' }],
    [{ url: URL1, link: 'L', submitted: 'yes', result: '2 flags', flags: 2, detections: ['APEX: Malicious'] }],
    true,
  );
  expect(report).toContain(
    '| Stochas | ZL.Equalizer.2-1.4.1-macOS-x86-64.dmg | 2 flags (APEX: Malicious) | [VirusTotal](L) |',
  );
  expect(report).toContain('Total flags: 2');
  expect(report).not.toContain('have no result');
});

test('vtReport shows no total when nothing could be read', () => {
  const report = vtReport([{ pkg: 'Stochas' }], [{ url: URL1, link: 'L', submitted: 'unknown', result: '' }], true);
  expect(report).toContain('| no result |');
  expect(report).not.toContain('Total flags');
  expect(report).toContain('1 of 1 files have no result');
});
