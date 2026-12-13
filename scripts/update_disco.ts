/**
 * Pulls the latest discovery documents from the Google API discovery service
 * and updates the discoveries directory.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWatchedApi } from './taxonomy.ts';
import { getArrayObjectSortKey } from './normalize_discovery.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ALLOWED_DISCOVERY_HOSTS = new Set([
  'discovery.googleapis.com',
  'example.com', // Mock testing host
]);

export function isSafeDiscoveryUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:') return false;
    const host = (parsed.hostname || '').toLowerCase().split(':')[0];
    if (ALLOWED_DISCOVERY_HOSTS.has(host) || host.endsWith('.googleapis.com')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isSafeFilename(name: string, version: string): boolean {
  if (!/^[a-zA-Z0-9_\-]+$/.test(name)) return false;
  if (!/^[a-zA-Z0-9_\-\.]+$/.test(version)) return false;
  const filename = `${name}.${version}.json`;
  return path.basename(filename) === filename;
}

// Keys where array element order is semantically meaningful and must not be sorted (b00b1e45)
export const PRESERVE_ARRAY_ORDER = new Set([
  'parameterOrder',
  'enum',
  'enumDescriptions',
  'enumDeprecated',
]);

export function deterministicStringify(val: any): string {
  if (val === null || typeof val !== 'object') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return '[' + val.map(deterministicStringify).join(',') + ']';
  }
  const keys = Object.keys(val).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + deterministicStringify(val[k])).join(',') + '}';
}

export function sortKeys(value: any, keyName?: string): any {
  if (Array.isArray(value)) {
    const mapped = value.map((item) => sortKeys(item));
    if (keyName && PRESERVE_ARRAY_ORDER.has(keyName)) {
      return mapped;
    }
    // Sort arrays of primitive strings/numbers
    if (mapped.every((x) => typeof x === 'string' || typeof x === 'number')) {
      return [...mapped].sort((a, b) => String(a).localeCompare(String(b)));
    }
    // Sort arrays of objects deterministically by identifier or serialized content
    if (mapped.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x))) {
      return [...mapped].sort((a, b) => {
        const keyCmp = getArrayObjectSortKey(a).localeCompare(getArrayObjectSortKey(b));
        if (keyCmp !== 0) return keyCmp;
        return deterministicStringify(a).localeCompare(deterministicStringify(b));
      });
    }
    return mapped;
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, any> = {};
    const keys = Object.keys(value).sort();
    for (const key of keys) {
      sorted[key] = sortKeys(value[key], key);
    }
    return sorted;
  }
  return value;
}

/**
 * Compares two revision strings in a numeric-aware manner.
 * Discovery revision strings are typically date-based integers (e.g. "20231210").
 * Lexicographic comparison fails when they differ in digit count.
 * Returns negative if a < b, positive if a > b, 0 if equal.
 * (7239c954 / 4f5ad5f6)
 */
export function compareRevisions(a: string, b: string): number {
  const na = parseInt(a, 10);
  const nb = parseInt(b, 10);
  if (!isNaN(na) && !isNaN(nb)) {
    return na - nb;
  }
  // Fallback to lexicographic for non-numeric revision strings
  return a.localeCompare(b);
}

export class DocumentInfo {
  filename: string;
  content: Buffer;
  json: any;
  revision: string | null = null;
  json_without_revision: any = null;
  json_string: string = '';

  constructor(content: Buffer | string, filename?: string) {
    this.filename = filename || 'index.json';
    this.content = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf-8');

    try {
      this.json = JSON.parse(this.content.toString('utf-8'));
      this.revision = this.json.revision ?? null;

      const sorted = sortKeys(this.json);
      this.json_string = JSON.stringify(sorted, null, 2) + '\n';

      const withoutRev = { ...sorted };
      delete withoutRev.revision;
      delete withoutRev.etag;
      this.json_without_revision = withoutRev;
    } catch {
      this.json = null;
      this.json_without_revision = null;
      this.revision = null;
      this.json_string = '';
    }
  }

  // Alias getter for backward compatibility
  get jsonWithoutRevision() {
    return this.json_without_revision;
  }

  get jsonString() {
    return this.json_string;
  }
}

export async function loadIndex(
  url = 'https://discovery.googleapis.com/discovery/v1/apis'
): Promise<DocumentInfo> {
  console.log('LOADING index document ...');
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Got HTTP status ${res.status} for discovery index`);
  }
  const text = await res.text();
  const doc = new DocumentInfo(text);
  if (doc.json === null) {
    throw new Error('Unable to parse discovery index');
  }
  return doc;
}

export async function loadDocuments(
  indexDocument: DocumentInfo,
  whitelistCheck = true,
  concurrency = 10
): Promise<DocumentInfo[]> {
  console.log('LOADING service documents ...');
  const items = indexDocument.json?.items || [];
  const candidates: Array<{ filename: string; discoveryRestUrl: string }> = [];

  for (const item of items) {
    const name: string = item.name;
    const version: string = item.version;
    const discoveryRestUrl: string = item.discoveryRestUrl;
    const filename = `${name}.${version}.json`;

    if (whitelistCheck && !isWatchedApi(name)) {
      continue;
    }

    if (!isSafeFilename(name, version)) {
      console.error(`Unsafe service name or version rejected: ${name}/${version}`);
      continue;
    }

    if (!isSafeDiscoveryUrl(discoveryRestUrl)) {
      console.error(`Untrusted URL scheme or host rejected for ${discoveryRestUrl}`);
      continue;
    }

    candidates.push({ filename, discoveryRestUrl });
  }

  if (candidates.length === 0) {
    return [];
  }

  const results: Array<DocumentInfo | null> = new Array(candidates.length).fill(null);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(concurrency, candidates.length));

  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIdx++;
      if (idx >= candidates.length) return;
      const { filename, discoveryRestUrl } = candidates[idx];
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);
        const res = await fetch(discoveryRestUrl, { signal: controller.signal });
        clearTimeout(timeout);

        if (!res.ok) {
          console.error(`HTTP status ${res.status} when loading ${filename} from ${discoveryRestUrl}`);
          continue;
        }

        const text = await res.text();
        const doc = new DocumentInfo(text, filename);
        if (doc.revision === null) {
          console.error(`Malformed document for ${filename} from ${discoveryRestUrl}`);
          continue;
        }

        results[idx] = doc;
      } catch (err: any) {
        console.error(`Failed to load ${filename} from ${discoveryRestUrl}:`, err.message);
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results.filter((doc): doc is DocumentInfo => doc !== null);
}

export function deleteUnusedFiles(
  indexDocument: DocumentInfo,
  serviceDocuments: DocumentInfo[],
  targetDir = '.'
): void {
  const expectedNames = new Set<string>([indexDocument.filename]);
  for (const doc of serviceDocuments) {
    expectedNames.add(doc.filename);
  }

  const indexItems = indexDocument.json?.items || [];
  for (const item of indexItems) {
    if (item.name && item.version && isWatchedApi(item.name)) {
      expectedNames.add(`${item.name}.${item.version}.json`);
    }
  }

  const files = fs.readdirSync(targetDir).filter((f) => f.endsWith('.json'));
  for (const filename of files) {
    if (expectedNames.has(filename)) continue;
    console.log(`REMOVING decommissioned file ${filename}`);
    fs.unlinkSync(path.join(targetDir, filename));
  }
}

export function updateFiles(
  serviceDocuments: DocumentInfo[],
  targetDir = '.'
): void {
  for (const document of serviceDocuments) {
    const documentRevision = document.revision;
    if (!documentRevision) continue;
    const filename = document.filename;
    const fullPath = path.join(targetDir, filename);

    if (fs.existsSync(fullPath)) {
      const existingContent = fs.readFileSync(fullPath);
      const existing = new DocumentInfo(existingContent, filename);
      const existingRevision = existing.revision || '(unknown)';

      // Use numeric-aware comparison: Discovery revisions are date integers
      // like "20231210". Raw string > fails for variable-length numerics.
      // (7239c954 / 4f5ad5f6)
      const cmp = compareRevisions(existingRevision, documentRevision);
      if (cmp > 0) {
        // Existing is newer — skip
        continue;
      } else if (cmp === 0) {
        // Same revision — authoritative signal, skip regardless of content
        continue;
      } else if (
        // Incoming is newer but content (sans revision/etag) is identical — no-op write
        JSON.stringify(existing.json_without_revision) ===
        JSON.stringify(document.json_without_revision)
      ) {
        continue;
      }

      console.log(`UPDATING revision ${existingRevision} to ${documentRevision} for ${filename}`);
      fs.writeFileSync(fullPath, Buffer.from(document.json_string));
    } else {
      console.log(`WRITING new file ${filename} at revision ${documentRevision}`);
      fs.writeFileSync(fullPath, Buffer.from(document.json_string));
    }
  }
}

function getNormalizedWatchedItems(indexJson: Record<string, any> | null): string {
  const items = Array.isArray(indexJson?.items) ? indexJson.items : [];
  const watched = items
    .filter((item: any) => item?.name && isWatchedApi(String(item.name)))
    .map((item: any) => `${item.name}:${item.version || ''}:${item.discoveryRestUrl || ''}`)
    .sort();
  return JSON.stringify(watched);
}

export function updateIndex(
  indexDocument: DocumentInfo,
  targetDir = '.',
  watchedOnly = false
): void {
  const filename = indexDocument.filename;
  const fullPath = path.join(targetDir, filename);
  const targetBuf = Buffer.from(indexDocument.json_string, 'utf-8');
  if (fs.existsSync(fullPath)) {
    const existingContent = fs.readFileSync(fullPath);
    if (existingContent.equals(targetBuf)) {
      return;
    }
    if (watchedOnly) {
      const existingDoc = new DocumentInfo(existingContent, filename);
      if (
        getNormalizedWatchedItems(existingDoc.json) ===
        getNormalizedWatchedItems(indexDocument.json)
      ) {
        return;
      }
    }
  }
  console.log(`UPDATING index file ${filename}`);
  fs.writeFileSync(fullPath, targetBuf);
}

export async function main(): Promise<void> {
  const discoveriesDir = path.resolve(__dirname, '../discoveries');
  const indexDoc = await loadIndex();
  const serviceDocs = await loadDocuments(indexDoc);
  deleteUnusedFiles(indexDoc, serviceDocs, discoveriesDir);
  updateFiles(serviceDocs, discoveriesDir);
  updateIndex(indexDoc, discoveriesDir, true);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('Fatal update_disco error:', err);
    process.exit(1);
  });
}
