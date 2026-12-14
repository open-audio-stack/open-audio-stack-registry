// VirusTotal helpers shared by `npm run dev:validate` and the CI VirusTotal report.
// Results and links only ever come from the file report, looked up by sha256: the antivirus results
// for the binary itself. The url report only rates the link, so a flagged binary can show 0 flags there.
// Submitting a url does not create a file report, so a file VirusTotal has never seen is uploaded itself
// (read from a local path when given, otherwise downloaded from its url) and the sha256 is checked first.
// Public API is limited to 4 requests/min, so requests are paced and only made when needed.

import { createHash } from 'crypto';
import { readFile } from 'fs/promises';

const API = 'https://www.virustotal.com/api/v3';
// The plain upload endpoint accepts up to 32 MB. Larger files need a one-off upload url, up to 650 MB.
const MAX_DIRECT_UPLOAD = 32 * 1024 * 1024;
const MAX_UPLOAD = 650 * 1024 * 1024;

export type VtSubmitted = 'yes' | 'no' | 'unknown';

export interface VtResult {
  url: string;
  // The file report, empty when the sha256 is not known
  link: string;
  // Whether the file was uploaded to VirusTotal in this run, or already has a report
  submitted: VtSubmitted;
  // 'N flags', 'pending', 'not scanned', or empty when there is no result to show
  result: string;
  flags?: number;
  // Engines that flagged the file, e.g. 'APEX: Malicious'
  detections?: string[];
}

export interface VtFile {
  url: string;
  sha256?: string;
  // Local copy of the file (e.g. from validate), uploaded instead of downloading the url again
  path?: string;
}

export interface VtOptions {
  apiKey?: string;
  // Upload files VirusTotal has no report for (default true)
  submit?: boolean;
  // Returns the bytes of a file to upload. Defaults to reading its local path, else downloading its url.
  getBytes?: (file: VtFile) => Promise<Uint8Array>;
  log?: (message: string) => void;
  wait?: (ms: number) => Promise<void>;
  fetchFn?: typeof fetch;
}

export function vtFileLink(sha256: string): string {
  return `https://www.virustotal.com/gui/file/${sha256}`;
}

// A file VirusTotal has never analysed and that could not be uploaded.
export const NOT_SCANNED = 'not scanned';

function flagsText(flags: number): string {
  return `${flags} ${flags === 1 ? 'flag' : 'flags'}`;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function vtScanUrls(files: (string | VtFile)[], options: VtOptions = {}): Promise<VtResult[]> {
  const { apiKey, submit = true } = options;
  const log = options.log || (() => {});
  const wait = options.wait || sleep;
  const fetchFn = options.fetchFn || fetch;

  const inputs: VtFile[] = files.map(f => (typeof f === 'string' ? { url: f } : f));
  const results: VtResult[] = inputs.map(({ url, sha256 }) => ({
    url,
    link: sha256 ? vtFileLink(sha256) : '',
    submitted: 'unknown',
    result: '',
  }));
  if (!apiKey) return results;

  // Wait between requests (not after the last one) to stay within the free limit, and on 429 pause and retry once
  let requests = 0;
  const request = async (input: string, init: RequestInit): Promise<Response> => {
    if (requests++ > 0) await wait(15000);
    let res = await fetchFn(input, init);
    if (res.status === 429) {
      log(`VirusTotal rate limited, retrying in 60s: ${input}`);
      await wait(60000);
      res = await fetchFn(input, init);
    }
    return res;
  };

  const defaultBytes = async (file: VtFile): Promise<Uint8Array> => {
    if (file.path) return new Uint8Array(await readFile(file.path));
    const res = await fetchFn(file.url);
    if (!res.ok) throw new Error(`download failed (${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  };
  const getBytes = options.getBytes || defaultBytes;

  // Upload a file that has no report. Returns true when the quota is exhausted and the run should stop.
  const uploadFile = async (entry: VtResult, file: VtFile): Promise<boolean> => {
    const bytes = await getBytes(file);
    if (file.sha256 && createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
      log(`VirusTotal upload skipped, sha256 does not match the file: ${entry.url}`);
      return false;
    }
    if (bytes.length > MAX_UPLOAD) {
      log(`VirusTotal upload skipped, file is over 650 MB: ${entry.url}`);
      return false;
    }
    let target = `${API}/files`;
    if (bytes.length > MAX_DIRECT_UPLOAD) {
      const res = await request(`${API}/files/upload_url`, { headers: { 'x-apikey': apiKey } });
      if (res.status === 429) return true;
      if (!res.ok) {
        log(`VirusTotal upload url request failed (${res.status}): ${entry.url}`);
        return false;
      }
      target = ((await res.json()) as any).data;
    }
    const form = new FormData();
    form.append('file', new Blob([bytes as BlobPart]), entry.url.split('/').pop() || 'file');
    const post = await request(target, { method: 'POST', headers: { 'x-apikey': apiKey }, body: form });
    if (post.ok) {
      entry.submitted = 'yes';
      entry.result = 'pending'; // uploaded, analysis still queued
      log(`Uploaded to VirusTotal: ${entry.url}`);
    } else if (post.status === 429) {
      log('VirusTotal rate limit still reached after retry, skipping remaining files');
      return true;
    } else log(`VirusTotal upload failed (${post.status}): ${entry.url}`);
    return false;
  };

  let quotaExhausted = false;
  const readFileReport = async (entry: VtResult, file: VtFile, sha256: string): Promise<void> => {
    const res = await request(`${API}/files/${sha256}`, { headers: { 'x-apikey': apiKey } });
    if (res.status === 429) {
      quotaExhausted = true;
      log('VirusTotal rate limit still reached after retry, skipping remaining files');
      return;
    }
    if (res.status === 404) {
      entry.result = NOT_SCANNED;
      entry.submitted = 'no';
      if (submit) quotaExhausted = await uploadFile(entry, file);
      return;
    }
    if (!res.ok) {
      log(`VirusTotal file lookup failed (${res.status}): ${entry.url}`);
      return;
    }
    const attrs = ((await res.json()) as any).data?.attributes || {};
    const stats: Record<string, number> = attrs.last_analysis_stats || {};
    entry.submitted = 'yes';
    if (!attrs.last_analysis_date || !Object.values(stats).reduce((a, b) => a + b, 0)) {
      entry.result = 'pending'; // uploaded, analysis still queued
      return;
    }
    entry.flags = (stats.malicious || 0) + (stats.suspicious || 0);
    entry.result = flagsText(entry.flags);
    entry.detections = Object.entries((attrs.last_analysis_results || {}) as Record<string, any>)
      .filter(([, r]) => r.category === 'malicious' || r.category === 'suspicious')
      .map(([engine, r]) => `${engine}: ${r.result || r.category}`);
  };

  for (const [i, entry] of results.entries()) {
    if (quotaExhausted) break;
    try {
      const sha256 = inputs[i].sha256;
      if (sha256) await readFileReport(entry, inputs[i], sha256);
    } catch (e) {
      log(`VirusTotal request failed: ${entry.url} ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return results;
}

export interface VtReportEntry {
  pkg: string;
}

// Markdown report posted as a PR comment by CI, one row per file.
export function vtReport(entries: VtReportEntry[], results: VtResult[], hasKey: boolean): string {
  let totalFlags = 0;
  let withoutResult = 0;
  let output = 'VirusTotal Report:\n\n| Package | File | Result | Report |\n| --- | --- | --- | --- |\n';
  results.forEach((r, i) => {
    totalFlags += r.flags || 0;
    if (r.flags === undefined) withoutResult++;
    const fileName = r.url.split('/').pop();
    const engines = r.detections && r.detections.length ? ` (${r.detections.join(', ')})` : '';
    const link = r.link ? `[VirusTotal](${r.link})` : '';
    output += `| ${entries[i].pkg} | ${fileName} | ${r.result || 'no result'}${engines} | ${link} |\n`;
  });
  if (hasKey && withoutResult < results.length) output += `\nTotal flags: ${totalFlags}\n`;
  if (withoutResult)
    output += `\n**${withoutResult} of ${results.length} files have no result. This is not a clean scan.**\n`;
  output +=
    '\nResults are the antivirus engines that flagged the file itself. `no result` means it was not looked up (rate limit, error or no API key, as on fork PRs). `not scanned` means VirusTotal has never analysed the file and it could not be uploaded (no API key, as on fork PRs, or an upload error): upload it to VirusTotal by hand. `pending` means a scan has not finished yet.\n';

  return output;
}
