import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import * as update_disco from '../scripts/update_disco.ts';

const TMP_DIR = path.join(os.tmpdir(), 'radar_test_disco');

const DISCOVERY_0001_CONTENT = Buffer.from(`{
  "revision": "0001",
  "data": "foo"
}`);

const DISCOVERY_0001_CONTENT_SORTED = Buffer.from(`{\n  "data": "foo",\n  "revision": "0001"\n}\n`);

const DISCOVERY_0001A_CONTENT = Buffer.from(`{
  "revision": "0001",
  "data": "bar"
}`);

const DISCOVERY_0002_CONTENT = Buffer.from(`{
  "revision": "0002",
  "data": "bar"
}`);

const DISCOVERY_0002_CONTENT_SORTED = Buffer.from(`{\n  "data": "bar",\n  "revision": "0002"\n}\n`);

const DISCOVERY_0003_CONTENT = Buffer.from(`{
  "revision": "0003",
  "data": "bar"
}`);

const INDEX_1_CONTENT = Buffer.from(`{
  "items": [
    {
      "name": "service1",
      "version": "v1",
      "discoveryRestUrl": "https://example.com/service1_v1.json"
    },
    {
      "name": "service2",
      "version": "v1",
      "discoveryRestUrl": "https://example.com/service2_v1.json"
    }
  ]
}`);

const INDEX_2_CONTENT = Buffer.from(`{
  "items": [
    {
      "name": "service1",
      "version": "v1",
      "discoveryRestUrl": "https://example.com/service1_v1.json"
    },
    {
      "name": "service1",
      "version": "v2",
      "discoveryRestUrl": "https://example.com/service1_v2.json"
    }
  ]
}`);

const INDEX_2_CONTENT_SORTED = Buffer.from(`{\n  "items": [\n    {\n      "discoveryRestUrl": "https://example.com/service1_v1.json",\n      "name": "service1",\n      "version": "v1"\n    },\n    {\n      "discoveryRestUrl": "https://example.com/service1_v2.json",\n      "name": "service1",\n      "version": "v2"\n    }\n  ]\n}\n`);

describe('Update Disco', () => {
  beforeEach(() => {
    if (fs.existsSync(TMP_DIR)) {
      fs.rmSync(TMP_DIR, { recursive: true, force: true });
    }
    fs.mkdirSync(TMP_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TMP_DIR)) {
      fs.rmSync(TMP_DIR, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it('document info interprets discovery', () => {
    const doc = new update_disco.DocumentInfo(DISCOVERY_0001_CONTENT, 'disc.json');
    expect(doc.filename).toBe('disc.json');
    expect(doc.content).toEqual(DISCOVERY_0001_CONTENT);
    expect(doc.json).toEqual({ revision: '0001', data: 'foo' });
    expect(doc.revision).toBe('0001');
    expect(doc.json_without_revision).toEqual({ data: 'foo' });
  });

  it('document info interprets index', () => {
    const doc = new update_disco.DocumentInfo(INDEX_1_CONTENT);
    expect(doc.filename).toBe('index.json');
    expect(doc.content).toEqual(INDEX_1_CONTENT);
    const expectedJson = {
      items: [
        {
          name: 'service1',
          version: 'v1',
          discoveryRestUrl: 'https://example.com/service1_v1.json',
        },
        {
          name: 'service2',
          version: 'v1',
          discoveryRestUrl: 'https://example.com/service2_v1.json',
        },
      ],
    };
    expect(doc.json).toEqual(expectedJson);
    expect(doc.revision).toBeNull();
    expect(doc.json_without_revision).toEqual(expectedJson);
  });

  it('document info fails parsing', () => {
    const doc = new update_disco.DocumentInfo('{', 'disc.json');
    expect(doc.filename).toBe('disc.json');
    expect(doc.content.toString()).toBe('{');
    expect(doc.json).toBeNull();
    expect(doc.revision).toBeNull();
    expect(doc.json_without_revision).toBeNull();
    expect(doc.json_string).toBe('');
  });

  it('update index', () => {
    const indexPath = path.join(TMP_DIR, 'index.json');
    fs.writeFileSync(indexPath, INDEX_1_CONTENT);
    const doc = new update_disco.DocumentInfo(INDEX_2_CONTENT);
    update_disco.updateIndex(doc, TMP_DIR);
    expect(fs.readFileSync(indexPath)).toEqual(INDEX_2_CONTENT_SORTED);
  });

  it('delete unused files', () => {
    const indexPath = path.join(TMP_DIR, 'index.json');
    const disc1Path = path.join(TMP_DIR, 'disc1.json');
    const disc2Path = path.join(TMP_DIR, 'disc2.json');

    fs.writeFileSync(indexPath, INDEX_1_CONTENT);
    fs.writeFileSync(disc1Path, DISCOVERY_0001_CONTENT);
    fs.writeFileSync(disc2Path, DISCOVERY_0002_CONTENT);

    expect(fs.existsSync(indexPath)).toBe(true);
    expect(fs.existsSync(disc1Path)).toBe(true);
    expect(fs.existsSync(disc2Path)).toBe(true);

    const indexDoc = new update_disco.DocumentInfo(INDEX_1_CONTENT);
    const disc2Doc = new update_disco.DocumentInfo(DISCOVERY_0002_CONTENT, 'disc2.json');
    update_disco.deleteUnusedFiles(indexDoc, [disc2Doc], TMP_DIR);

    expect(fs.existsSync(indexPath)).toBe(true);
    expect(fs.existsSync(disc1Path)).toBe(false);
    expect(fs.existsSync(disc2Path)).toBe(true);
  });

  it('update files same revision', () => {
    const discPath = path.join(TMP_DIR, 'disc.json');
    fs.writeFileSync(discPath, DISCOVERY_0001_CONTENT);
    expect(fs.readFileSync(discPath)).toEqual(DISCOVERY_0001_CONTENT);

    const discDoc = new update_disco.DocumentInfo(DISCOVERY_0001A_CONTENT, 'disc.json');
    update_disco.updateFiles([discDoc], TMP_DIR);
    expect(fs.readFileSync(discPath)).toEqual(DISCOVERY_0001_CONTENT);
  });

  it('update files older revision', () => {
    const discPath = path.join(TMP_DIR, 'disc.json');
    fs.writeFileSync(discPath, DISCOVERY_0002_CONTENT);
    expect(fs.readFileSync(discPath)).toEqual(DISCOVERY_0002_CONTENT);

    const discDoc = new update_disco.DocumentInfo(DISCOVERY_0001_CONTENT, 'disc.json');
    update_disco.updateFiles([discDoc], TMP_DIR);
    expect(fs.readFileSync(discPath)).toEqual(DISCOVERY_0002_CONTENT);
  });

  it('update files newer revision same data', () => {
    const discPath = path.join(TMP_DIR, 'disc.json');
    fs.writeFileSync(discPath, DISCOVERY_0002_CONTENT);
    expect(fs.readFileSync(discPath)).toEqual(DISCOVERY_0002_CONTENT);

    const discDoc = new update_disco.DocumentInfo(DISCOVERY_0003_CONTENT, 'disc.json');
    update_disco.updateFiles([discDoc], TMP_DIR);
    expect(fs.readFileSync(discPath)).toEqual(DISCOVERY_0002_CONTENT);
  });

  it('update files newer revision same data different key order', () => {
    const discPath = path.join(TMP_DIR, 'disc.json');
    const existingContent = Buffer.from(JSON.stringify({ data: 'bar', extra: { y: 2, x: 1 }, revision: '0002' }));
    fs.writeFileSync(discPath, existingContent);

    // Incoming document has different key order and newer revision, but identical schema
    const incomingContent = Buffer.from(JSON.stringify({ revision: '0003', extra: { x: 1, y: 2 }, data: 'bar' }));
    const discDoc = new update_disco.DocumentInfo(incomingContent, 'disc.json');
    update_disco.updateFiles([discDoc], TMP_DIR);

    // File on disk should remain untouched
    expect(fs.readFileSync(discPath)).toEqual(existingContent);
  });

  it('update files newer revision updated data', () => {
    const discPath = path.join(TMP_DIR, 'disc.json');
    fs.writeFileSync(discPath, DISCOVERY_0001_CONTENT);
    expect(fs.readFileSync(discPath)).toEqual(DISCOVERY_0001_CONTENT);

    const discDoc = new update_disco.DocumentInfo(DISCOVERY_0002_CONTENT, 'disc.json');
    update_disco.updateFiles([discDoc], TMP_DIR);
    expect(fs.readFileSync(discPath)).toEqual(DISCOVERY_0002_CONTENT_SORTED);
  });

  it('update files new file', () => {
    const discPath = path.join(TMP_DIR, 'disc.json');
    expect(fs.existsSync(discPath)).toBe(false);

    const discDoc = new update_disco.DocumentInfo(DISCOVERY_0001_CONTENT, 'disc.json');
    update_disco.updateFiles([discDoc], TMP_DIR);
    expect(fs.readFileSync(discPath)).toEqual(DISCOVERY_0001_CONTENT_SORTED);
  });

  it('load index with mock fetch', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: () => Promise.resolve(INDEX_1_CONTENT.toString('utf-8')),
    }));

    const doc = await update_disco.loadIndex();
    expect(doc.content).toEqual(INDEX_1_CONTENT);
  });

  it('load documents with mock fetch', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
      if (url === 'https://example.com/service1_v1.json') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(DISCOVERY_0001_CONTENT.toString('utf-8')),
        });
      } else if (url === 'https://example.com/service2_v1.json') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(DISCOVERY_0002_CONTENT.toString('utf-8')),
        });
      }
      return Promise.resolve({ ok: false, status: 404 });
    }));

    const indexDoc = new update_disco.DocumentInfo(INDEX_1_CONTENT);
    const docs = await update_disco.loadDocuments(indexDoc, false);
    expect(docs.length).toBe(2);
    expect(docs[0].content).toEqual(DISCOVERY_0001_CONTENT);
    expect(docs[1].content).toEqual(DISCOVERY_0002_CONTENT);
  });

  it('load documents failures handled gracefully', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
    }));

    const indexDoc = new update_disco.DocumentInfo(INDEX_1_CONTENT);
    const docs = await update_disco.loadDocuments(indexDoc, false);
    expect(docs.length).toBe(0);
  });

  it('is safe discovery URL', () => {
    expect(update_disco.isSafeDiscoveryUrl('https://discovery.googleapis.com/discovery/v1/apis')).toBe(true);
    expect(update_disco.isSafeDiscoveryUrl('https://aiplatform.googleapis.com/$discovery/rest?version=v1')).toBe(true);
    expect(update_disco.isSafeDiscoveryUrl('https://example.com/api.json')).toBe(true);

    expect(update_disco.isSafeDiscoveryUrl('http://discovery.googleapis.com/test')).toBe(false);
    expect(update_disco.isSafeDiscoveryUrl('file:///etc/passwd')).toBe(false);
    expect(update_disco.isSafeDiscoveryUrl('ftp://example.com/test')).toBe(false);
    expect(update_disco.isSafeDiscoveryUrl('http://169.254.169.254/computeMetadata/v1/')).toBe(false);
    expect(update_disco.isSafeDiscoveryUrl('https://malicious-site.attacker.com/disco.json')).toBe(false);
  });

  it('is safe filename', () => {
    expect(update_disco.isSafeFilename('aiplatform', 'v1')).toBe(true);
    expect(update_disco.isSafeFilename('bigquery', 'v2')).toBe(true);
    expect(update_disco.isSafeFilename('admin-directory', 'v1')).toBe(true);

    expect(update_disco.isSafeFilename('../evil', 'v1')).toBe(false);
    expect(update_disco.isSafeFilename('aiplatform', '../evil')).toBe(false);
    expect(update_disco.isSafeFilename('service/nested', 'v1')).toBe(false);
    expect(update_disco.isSafeFilename('service', 'v1/../../cron.d')).toBe(false);
  });

  describe('sortKeys array normalization (b00b1e45)', () => {
    it('sorts arrays of strings and numbers deterministically', () => {
      const input = {
        scopes: ['https://auth/b', 'https://auth/a'],
        ports: [8080, 80],
      };
      const sorted = update_disco.sortKeys(input);
      expect(sorted.scopes).toEqual(['https://auth/a', 'https://auth/b']);
      expect(sorted.ports).toEqual([80, 8080]);
    });

    it('sorts arrays of objects deterministically by key identifier', () => {
      const input = {
        endpoints: [
          { location: 'us-east1', endpointUrl: 'https://us-east1.example.com' },
          { location: 'europe-west1', endpointUrl: 'https://europe-west1.example.com' },
        ],
      };
      const sorted = update_disco.sortKeys(input);
      expect(sorted.endpoints[0].location).toBe('europe-west1');
      expect(sorted.endpoints[1].location).toBe('us-east1');
    });

    it('preserves array order for semantic fields like parameterOrder and enum', () => {
      const input = {
        parameterOrder: ['project', 'zone', 'instance'],
        enum: ['B', 'A', 'C'],
        enumDescriptions: ['desc B', 'desc A', 'desc C'],
      };
      const sorted = update_disco.sortKeys(input);
      expect(sorted.parameterOrder).toEqual(['project', 'zone', 'instance']);
      expect(sorted.enum).toEqual(['B', 'A', 'C']);
      expect(sorted.enumDescriptions).toEqual(['desc B', 'desc A', 'desc C']);
    });

    it('sorts arrays of objects deterministically even when keys have different insertion orders (a24525a7)', () => {
      // Objects lacking standard name/id/location/endpointUrl
      const item1 = { z_prop: 'val1', a_prop: { nested_b: 2, nested_a: 1 } };
      const item2 = { a_prop: { nested_a: 1, nested_b: 2 }, z_prop: 'val1' };

      const inputA = { items: [item1, { other: 'first' }] };
      const inputB = { items: [{ other: 'first' }, item2] };

      const sortedA = update_disco.sortKeys(inputA);
      const sortedB = update_disco.sortKeys(inputB);

      expect(JSON.stringify(sortedA)).toBe(JSON.stringify(sortedB));
    });

    it('uses nullish checks so falsy name="" and id=0 keys are preserved in sort order (a81b556b)', () => {
      const inputA = {
        items: [
          { id: 10, extra: 'ten' },
          { id: 0, extra: 'zero' },
          { name: '', extra: 'empty-name' },
        ],
      };
      const inputB = {
        items: [
          { name: '', extra: 'empty-name' },
          { id: 10, extra: 'ten' },
          { id: 0, extra: 'zero' },
        ],
      };

      const sortedA = update_disco.sortKeys(inputA);
      const sortedB = update_disco.sortKeys(inputB);

      expect(sortedA.items).toEqual(sortedB.items);
      expect(sortedA.items[0]).toEqual({ name: '', extra: 'empty-name' });
      expect(sortedA.items[1]).toEqual({ id: 0, extra: 'zero' });
      expect(sortedA.items[2]).toEqual({ id: 10, extra: 'ten' });
    });
  });

  it('loadDocuments fetches watched schemas concurrently while preserving deterministic order (249883f5)', async () => {
    const indexPayload = {
      items: [
        { name: 'alpha', version: 'v1', discoveryRestUrl: 'https://alpha.googleapis.com/$discovery/rest?version=v1' },
        { name: 'beta', version: 'v1', discoveryRestUrl: 'https://beta.googleapis.com/$discovery/rest?version=v1' },
        { name: 'gamma', version: 'v1', discoveryRestUrl: 'https://gamma.googleapis.com/$discovery/rest?version=v1' },
      ],
    };

    let active = 0;
    let maxActive = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        active++;
        maxActive = Math.max(maxActive, active);
        // Delay alpha longer than beta/gamma to verify deterministic ordering
        const delayMs = url.includes('alpha') ? 25 : 5;
        await new Promise((r) => setTimeout(r, delayMs));
        active--;
        const name = url.includes('alpha') ? 'alpha' : url.includes('beta') ? 'beta' : 'gamma';
        return {
          ok: true,
          text: async () => JSON.stringify({ name, revision: '20261213' }),
        };
      })
    );

    const indexDoc = new update_disco.DocumentInfo(JSON.stringify(indexPayload));
    const docs = await update_disco.loadDocuments(indexDoc, false, 2);

    expect(docs.map((d) => d.filename)).toEqual(['alpha.v1.json', 'beta.v1.json', 'gamma.v1.json']);
    expect(maxActive).toBe(2);
  });

  it('deleteUnusedFiles removes unwatched schemas even if listed in index.json and updateIndex(watchedOnly=true) ignores unwatched churn (56322113)', () => {
    const watchedIndex = {
      items: [
        { name: 'bigquery', version: 'v2', discoveryRestUrl: 'https://bigquery.googleapis.com/$discovery/rest?version=v2' },
        { name: 'unwatchedapi', version: 'v1', discoveryRestUrl: 'https://unwatched.googleapis.com/$discovery/rest?version=v1' },
      ],
    };
    const indexPath = path.join(TMP_DIR, 'index.json');
    const bqPath = path.join(TMP_DIR, 'bigquery.v2.json');
    const unwatchedPath = path.join(TMP_DIR, 'unwatchedapi.v1.json');

    const initialIndexDoc = new update_disco.DocumentInfo(JSON.stringify(watchedIndex));
    fs.writeFileSync(indexPath, initialIndexDoc.json_string, 'utf-8');
    fs.writeFileSync(bqPath, DISCOVERY_0001_CONTENT);
    fs.writeFileSync(unwatchedPath, DISCOVERY_0001_CONTENT);

    const bqDoc = new update_disco.DocumentInfo(DISCOVERY_0001_CONTENT, 'bigquery.v2.json');
    update_disco.deleteUnusedFiles(initialIndexDoc, [bqDoc], TMP_DIR);
    expect(fs.existsSync(bqPath)).toBe(true);
    expect(fs.existsSync(unwatchedPath)).toBe(false);

    // Unwatched API changed in index -> updateIndex(..., true) skips rewriting index.json
    const unwatchedChurnIndex = new update_disco.DocumentInfo(
      JSON.stringify({
        items: [
          { name: 'bigquery', version: 'v2', discoveryRestUrl: 'https://bigquery.googleapis.com/$discovery/rest?version=v2' },
          { name: 'unwatchedapi', version: 'v2', discoveryRestUrl: 'https://unwatched.googleapis.com/$discovery/rest?version=v2' },
        ],
      })
    );
    update_disco.updateIndex(unwatchedChurnIndex, TMP_DIR, true);
    expect(fs.readFileSync(indexPath, 'utf-8')).toBe(initialIndexDoc.json_string);

    // Watched API changed in index -> updateIndex(..., true) DOES rewrite index.json
    const watchedChangeIndex = new update_disco.DocumentInfo(
      JSON.stringify({
        items: [
          { name: 'bigquery', version: 'v3', discoveryRestUrl: 'https://bigquery.googleapis.com/$discovery/rest?version=v3' },
          { name: 'unwatchedapi', version: 'v2', discoveryRestUrl: 'https://unwatched.googleapis.com/$discovery/rest?version=v2' },
        ],
      })
    );
    update_disco.updateIndex(watchedChangeIndex, TMP_DIR, true);
    expect(fs.readFileSync(indexPath, 'utf-8')).toBe(watchedChangeIndex.json_string);
  });
});
