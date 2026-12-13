import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import * as feed_writer from '../scripts/feed_writer.ts';
import { parseModelJson } from '../scripts/llm_client.ts';
import * as seed_prod_firestore from '../scripts/seed_prod_firestore.ts';
import * as update_disco from '../scripts/update_disco.ts';

const TMP_DATA_DIR = path.join(os.tmpdir(), 'radar_test_feed_data');

function makeInsight(api = 'bigquery.v2', score = 5, breaking = false, overrides: Record<string, any> = {}): Record<string, any> {
  return {
    api,
    service_name: 'BigQuery',
    title: 'BigQuery adds a useful flag',
    summary: 'A short summary.',
    details: 'More detail about the changed API surface.',
    impact: 'medium',
    breaking,
    tags: ['bigquery', 'jobs'],
    interesting_score: score,
    ...overrides,
  };
}

describe('Feed Writer', () => {
  beforeEach(() => {
    if (fs.existsSync(TMP_DATA_DIR)) {
      fs.rmSync(TMP_DATA_DIR, { recursive: true, force: true });
    }
    fs.mkdirSync(TMP_DATA_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TMP_DATA_DIR)) {
      fs.rmSync(TMP_DATA_DIR, { recursive: true, force: true });
    }
  });

  it('write_insight creates json and index entry', () => {
    const slug = feed_writer.writeInsight(makeInsight(), '2026-04-17', TMP_DATA_DIR);
    expect(slug).toBe('2026-04-17-bigquery-v2');

    const jsonPath = path.join(TMP_DATA_DIR, 'changes/2026-04-17-bigquery-v2.json');
    expect(fs.existsSync(jsonPath)).toBe(true);

    const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
    expect(doc.date).toBe('2026-04-17');
    expect(doc.api).toBe('bigquery.v2');
    expect(doc.title).toBe('BigQuery adds a useful flag');
    expect(doc.service).toBe('BigQuery');

    const indexPath = path.join(TMP_DATA_DIR, 'index.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    expect(index.length).toBe(1);
    expect(index[0].id).toBe('2026-04-17-bigquery-v2');
    expect(index[0].api).toBe('bigquery.v2');
    expect(index[0].tags).toEqual(['bigquery', 'jobs']);
  });

  it('write_insight persists methods and target paths', () => {
    const insight = makeInsight();
    insight.extracted_methods = ['jobs.get'];
    insight.target_paths = ['schemas.Job.properties.status.type'];

    const slug = feed_writer.writeInsight(insight, '2026-04-17', TMP_DATA_DIR);
    const [, recentHistory] = feed_writer.getRecentFeedEntries('bigquery.v2', '2026-04-18', 3, TMP_DATA_DIR);

    const jsonPath = path.join(TMP_DATA_DIR, `changes/${slug}.json`);
    const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
    expect(doc.extracted_methods).toEqual(['jobs.get']);
    expect(doc.target_paths).toEqual(['schemas.Job.properties.status.type']);

    const indexPath = path.join(TMP_DATA_DIR, 'index.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    expect(index[0].extracted_methods).toEqual(['jobs.get']);
    expect(index[0].target_paths).toEqual(['schemas.Job.properties.status.type']);

    expect(recentHistory.length).toBe(1);
    expect(recentHistory[0].extracted_methods).toEqual(['jobs.get']);
    expect(recentHistory[0].target_paths).toEqual(['schemas.Job.properties.status.type']);
  });

  it('write_insight updates in place for same api and date', () => {
    const first = feed_writer.writeInsight(makeInsight(), '2026-04-17', TMP_DATA_DIR);
    const second = feed_writer.writeInsight(makeInsight('bigquery.v2', 7), '2026-04-17', TMP_DATA_DIR);

    expect(first).toBe('2026-04-17-bigquery-v2');
    expect(second).toBe('2026-04-17-bigquery-v2');

    const jsonPath = path.join(TMP_DATA_DIR, 'changes/2026-04-17-bigquery-v2.json');
    expect(fs.existsSync(jsonPath)).toBe(true);

    const indexPath = path.join(TMP_DATA_DIR, 'index.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    expect(index.length).toBe(1);
    expect(index[0].interesting_score).toBe(7);
  });

  it('write_insight creates unique slugs for distinct API updates on the same date (793bacc5)', () => {
    const insight1 = makeInsight('bigquery.v2', 6, false, {
      title: 'BigQuery: Added Jobs Flag',
      extracted_methods: ['jobs.insert'],
      target_paths: ['schemas.Job.properties.flag'],
    });
    const insight2 = makeInsight('bigquery.v2', 8, true, {
      title: 'BigQuery: Tables API Deprecation',
      extracted_methods: ['tables.delete'],
      target_paths: ['methods.tables.delete'],
    });

    const slug1 = feed_writer.writeInsight(insight1, '2026-04-17', TMP_DATA_DIR);
    const slug2 = feed_writer.writeInsight(insight2, '2026-04-17', TMP_DATA_DIR);

    expect(slug1).toBe('2026-04-17-bigquery-v2');
    expect(slug2).toBe('2026-04-17-bigquery-v2-2');

    const path1 = path.join(TMP_DATA_DIR, 'changes/2026-04-17-bigquery-v2.json');
    const path2 = path.join(TMP_DATA_DIR, 'changes/2026-04-17-bigquery-v2-2.json');
    expect(fs.existsSync(path1)).toBe(true);
    expect(fs.existsSync(path2)).toBe(true);

    const indexPath = path.join(TMP_DATA_DIR, 'index.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    expect(index.length).toBe(2);
    expect(index.map((e: any) => e.id)).toContain('2026-04-17-bigquery-v2');
    expect(index.map((e: any) => e.id)).toContain('2026-04-17-bigquery-v2-2');
  });

  it('write_insight preserves release correlation status and lead time on update (2911bb03)', () => {
    feed_writer.writeInsight(makeInsight(), '2026-04-17', TMP_DATA_DIR);
    const jsonPath = path.join(TMP_DATA_DIR, 'changes/2026-04-17-bigquery-v2.json');

    // Simulate release correlation script enriching the record
    const existing = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
    existing.status = 'released';
    existing.lead_time_days = 42;
    existing.official_release_date = '2026-05-29';
    existing.official_release_notes_url = 'https://cloud.google.com/release-notes';
    fs.writeFileSync(jsonPath, JSON.stringify(existing, null, 2) + '\n', 'utf-8');

    // Re-run writeInsight on the same change
    feed_writer.writeInsight(makeInsight('bigquery.v2', 8), '2026-04-17', TMP_DATA_DIR);

    const updated = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
    expect(updated.interesting_score).toBe(8);
    expect(updated.status).toBe('released');
    expect(updated.lead_time_days).toBe(42);
    expect(updated.official_release_date).toBe('2026-05-29');
    expect(updated.official_release_notes_url).toBe('https://cloud.google.com/release-notes');
  });

  it('write_insight skips scores below threshold (non-breaking)', () => {
    const slug = feed_writer.writeInsight(makeInsight('bigquery.v2', 2), '2026-04-17', TMP_DATA_DIR);
    expect(slug).toBeNull();
    const changesDir = path.join(TMP_DATA_DIR, 'changes');
    expect(fs.existsSync(changesDir)).toBe(false);
  });

  it('write_insight always publishes breaking changes regardless of score (530514db)', () => {
    // Score 1 would normally be filtered; breaking=true bypasses that
    const slug = feed_writer.writeInsight(makeInsight('bigquery.v2', 1, true), '2026-04-17', TMP_DATA_DIR);
    expect(slug).toBe('2026-04-17-bigquery-v2');
    const jsonPath = path.join(TMP_DATA_DIR, 'changes/2026-04-17-bigquery-v2.json');
    expect(fs.existsSync(jsonPath)).toBe(true);
    const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
    expect(doc.breaking).toBe(true);
  });

  it('extracts two-segment GCP method identifiers as fallback (24ef8039)', () => {
    const insight = makeInsight('storage.v1', 5, false, {
      summary: 'Added new method `storage.insert` and updated `buckets.get` endpoint.',
      details: 'See `storage.insert` for details.',
    });
    feed_writer.writeInsight(insight, '2026-04-17', TMP_DATA_DIR);

    const jsonPath = path.join(TMP_DATA_DIR, 'changes/2026-04-17-storage-v1.json');
    expect(fs.existsSync(jsonPath)).toBe(true);
    const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
    expect(doc.extracted_methods).toContain('storage.insert');
    expect(doc.extracted_methods).toContain('buckets.get');
  });
});

describe('compareRevisions', () => {
  it('numeric comparison beats lexicographic for variable-length revision strings (7239c954)', () => {
    // Lex: "9" > "10" because "9" > "1". Numeric: 9 < 10.
    expect(update_disco.compareRevisions('9', '10')).toBeLessThan(0);
    expect(update_disco.compareRevisions('10', '9')).toBeGreaterThan(0);
    expect(update_disco.compareRevisions('10', '10')).toBe(0);
  });

  it('handles date-style revision integers correctly', () => {
    expect(update_disco.compareRevisions('20231210', '20240101')).toBeLessThan(0);
    expect(update_disco.compareRevisions('20240101', '20231210')).toBeGreaterThan(0);
  });

  it('falls back to lexicographic for non-numeric strings', () => {
    expect(update_disco.compareRevisions('alpha', 'beta')).toBeLessThan(0);
    expect(update_disco.compareRevisions('beta', 'alpha')).toBeGreaterThan(0);
    expect(update_disco.compareRevisions('same', 'same')).toBe(0);
  });

  it('rebuildIndexFromChanges syncs status and lead_time_days from changes/*.json', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-rebuild-index-'));
    try {
      const changesDir = path.join(tmpDir, 'changes');
      fs.mkdirSync(changesDir, { recursive: true });
      fs.writeFileSync(
        path.join(changesDir, '2026-10-01-bigquery-v2.json'),
        JSON.stringify({
          id: '2026-10-01-bigquery-v2',
          date: '2026-10-01',
          api: 'bigquery.v2',
          service: 'BigQuery',
          title: 'BigQuery Release',
          summary: 'Summary',
          details: 'Details',
          impact: 'medium',
          breaking: false,
          interesting_score: 7,
          tags: ['bigquery'],
          extracted_methods: [],
          target_paths: ['schemas.Job'],
          status: 'released',
          lead_time_days: 4,
          official_release_date: '2026-10-05',
          official_release_notes_url: 'https://cloud.google.com/release-notes',
          generated_at: '2026-10-01T00:00:00.000Z',
        }),
        'utf-8'
      );

      const rebuilt = feed_writer.rebuildIndexFromChanges(tmpDir);
      expect(rebuilt.length).toBe(1);
      expect(rebuilt[0].status).toBe('released');
      expect(rebuilt[0].lead_time_days).toBe(4);
      expect(rebuilt[0].official_release_date).toBe('2026-10-05');

      const diskIndex = JSON.parse(fs.readFileSync(path.join(tmpDir, 'index.json'), 'utf-8'));
      expect(diskIndex).toHaveLength(1);
      expect(diskIndex[0].status).toBe('released');
      expect(diskIndex[0].lead_time_days).toBe(4);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('parseJsonChangeFile preserves AST paths and URLs without resetting reaction_counts (d116eab0)', () => {
    const tmpFile = path.join(os.tmpdir(), `radar-seed-test-${Date.now()}.json`);
    try {
      fs.writeFileSync(
        tmpFile,
        JSON.stringify({
          id: '2026-10-03-run-v2',
          date: '2026-10-03',
          api: 'run.v2',
          service: 'Cloud Run',
          title: 'Cloud Run Update',
          summary: 'Summary',
          details: 'Details',
          impact: 'medium',
          breaking: false,
          interesting_score: 6,
          tags: ['cloud-run'],
          extracted_methods: ['run.v2.services.create'],
          target_paths: ['schemas.Service.properties.template'],
          discovery_rest_url: 'https://run.googleapis.com/$discovery/rest?version=v2',
          documentation_link: 'https://cloud.google.com/run/',
        }),
        'utf-8'
      );

      const doc = seed_prod_firestore.parseJsonChangeFile(tmpFile);
      expect(doc.target_paths).toEqual(['schemas.Service.properties.template']);
      expect(doc.discovery_rest_url).toBe('https://run.googleapis.com/$discovery/rest?version=v2');
      expect(doc.documentation_link).toBe('https://cloud.google.com/run/');
      expect(doc.reaction_counts).toBeUndefined();
      expect(doc.comments_count).toBeUndefined();
      expect(doc.stats).toBeUndefined();
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  it('persists breaking_reasons and diff_signature across writeInsight, index, and seed_prod_firestore (8de191f3 / 47c5b7f9)', () => {
    const insight = makeInsight('bigquery.v2', 8, true, {
      breaking_reasons: ["Removed parameter 'maxResults' from method"],
      diff_signature: 'deadbeef1234567890abcdef',
    });

    const slug = feed_writer.writeInsight(insight, '2026-04-17', TMP_DATA_DIR);
    expect(slug).toBe('2026-04-17-bigquery-v2');

    const jsonPath = path.join(TMP_DATA_DIR, `changes/${slug}.json`);
    const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
    expect(doc.breaking_reasons).toEqual(["Removed parameter 'maxResults' from method"]);
    expect(doc.diff_signature).toBe('deadbeef1234567890abcdef');

    const index = JSON.parse(fs.readFileSync(path.join(TMP_DATA_DIR, 'index.json'), 'utf-8'));
    expect(index[0].breaking_reasons).toEqual(["Removed parameter 'maxResults' from method"]);

    const [, recentHistory] = feed_writer.getRecentFeedEntries('bigquery.v2', '2026-04-18', 3, TMP_DATA_DIR);
    expect(recentHistory[0].diff_signature).toBe('deadbeef1234567890abcdef');
    expect(recentHistory[0].breaking).toBe(true);

    const seeded = seed_prod_firestore.parseJsonChangeFile(jsonPath);
    expect(seeded.breaking_reasons).toEqual(["Removed parameter 'maxResults' from method"]);
  });

  it('prevents path traversal slugs, strips undeclared model fields, and normalizes impact enum', () => {
    const rawModel = JSON.stringify({
      api: 'bigquery.v2',
      service_name: 'BigQuery',
      title: 'Title',
      summary: 'Summary',
      details: 'Details',
      impact: 'high',
      breaking: false,
      tags: ['bigquery'],
      interesting_score: 6,
      id: '../../outside',
      slug: '../evil',
    });
    const parsed = parseModelJson(rawModel);
    expect(parsed.id).toBeUndefined();
    expect(parsed.slug).toBeUndefined();

    expect(() => feed_writer.resolveContainedJsonPath(path.join(TMP_DATA_DIR, 'changes'), '../../evil')).toThrow();
    expect(() => feed_writer.resolveContainedJsonPath(path.join(TMP_DATA_DIR, 'changes'), 'a/b')).toThrow();

    const writtenSlug = feed_writer.writeInsight(
      makeInsight('bigquery.v2', 6, false, {
        id: '../../outside',
        slug: '../evil',
        impact: '<img src=x onerror=alert(1)>',
      }),
      '2026-12-13',
      TMP_DATA_DIR
    );
    expect(writtenSlug).toBe('2026-12-13-bigquery-v2');
    const saved = JSON.parse(
      fs.readFileSync(path.join(TMP_DATA_DIR, 'changes/2026-12-13-bigquery-v2.json'), 'utf-8')
    );
    expect(saved.impact).toBe('low');
  });

  it('unions same-day metadata and preserves breaking/higher impact on in-place update (8554cb0c)', () => {
    feed_writer.writeInsight(
      makeInsight('bigquery.v2', 8, true, {
        title: 'BigQuery Update',
        summary: 'Removed jobs.cancel',
        breaking_reasons: ["Removed API method 'cancel'"],
        extracted_methods: ['bigquery.jobs.cancel'],
        target_paths: ['resources.jobs.methods.cancel'],
        impact: 'high',
        migration_steps: ['Use jobs.delete instead'],
      }),
      '2026-12-14',
      TMP_DATA_DIR
    );

    feed_writer.writeInsight(
      makeInsight('bigquery.v2', 5, false, {
        title: 'BigQuery Update',
        summary: 'Removed jobs.cancel and added jobs.query option',
        breaking_reasons: [],
        extracted_methods: ['bigquery.jobs.cancel', 'bigquery.jobs.query'],
        target_paths: ['resources.jobs.methods.query'],
        impact: 'medium',
        migration_steps: ['Pass useLegacySql=false'],
      }),
      '2026-12-14',
      TMP_DATA_DIR
    );

    const merged = JSON.parse(
      fs.readFileSync(path.join(TMP_DATA_DIR, 'changes/2026-12-14-bigquery-v2.json'), 'utf-8')
    );
    expect(merged.breaking).toBe(true);
    expect(merged.impact).toBe('high');
    expect(merged.interesting_score).toBe(8);
    expect(merged.breaking_reasons).toEqual(["Removed API method 'cancel'"]);
    expect(merged.extracted_methods).toEqual(['bigquery.jobs.cancel', 'bigquery.jobs.query']);
    expect(merged.target_paths).toEqual([
      'resources.jobs.methods.cancel',
      'resources.jobs.methods.query',
    ]);
    expect(merged.migration_steps).toEqual([
      'Use jobs.delete instead',
      'Pass useLegacySql=false',
    ]);
  });

  it('parseJsonChangeFile computes deterministic content_hash independent of last_updated_at (4326bb2c)', async () => {
    const filePath = path.join(TMP_DATA_DIR, 'changes/2026-12-15-bigquery-v2.json');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        id: '2026-12-15-bigquery-v2',
        api: 'bigquery.v2',
        service: 'BigQuery',
        date: '2026-12-15',
        title: 'BigQuery Hash Test',
        summary: 'Initial summary',
        impact: 'medium',
        breaking: false,
      }),
      'utf-8'
    );

    const docA = seed_prod_firestore.parseJsonChangeFile(filePath);
    await new Promise((r) => setTimeout(r, 15));
    const docB = seed_prod_firestore.parseJsonChangeFile(filePath);

    expect(docA.content_hash).toBeTruthy();
    expect(docA.last_updated_at).not.toBe(docB.last_updated_at);
    expect(docA.content_hash).toBe(docB.content_hash);

    fs.writeFileSync(
      filePath,
      JSON.stringify({
        id: '2026-12-15-bigquery-v2',
        api: 'bigquery.v2',
        service: 'BigQuery',
        date: '2026-12-15',
        title: 'BigQuery Hash Test',
        summary: 'Updated summary',
        impact: 'high',
        breaking: true,
      }),
      'utf-8'
    );
    const docC = seed_prod_firestore.parseJsonChangeFile(filePath);
    expect(docC.content_hash).not.toBe(docA.content_hash);
  });

  it('skips prose fallback when extracted_methods is [] and filters non-RPC tokens when undefined (178e40a0 / 5ae57c8c)', () => {
    const schemaOnlySlug = feed_writer.writeInsight(
      makeInsight('bigquery.v2', 5, false, {
        title: 'Schema Only Update',
        summary: 'Updated `schemas.Job.id` and `JobConfig.timeout` in `bigquery.v2`.',
        details: 'Also updated `buckets.insert` mention in prose.',
        extracted_methods: [],
      }),
      '2026-12-16',
      TMP_DATA_DIR
    );
    const schemaOnlySaved = JSON.parse(
      fs.readFileSync(path.join(TMP_DATA_DIR, `changes/${schemaOnlySlug}.json`), 'utf-8')
    );
    expect(schemaOnlySaved.extracted_methods).toEqual([]);

    const legacySlug = feed_writer.writeInsight(
      makeInsight('storage.v1', 5, false, {
        title: 'Legacy Fallback Test',
        summary: 'Updated `schemas.Bucket.id`, `JobConfig.timeout`, and `storage.v1`.',
        details: 'Added `buckets.insert` method.',
      }),
      '2026-12-16',
      TMP_DATA_DIR
    );
    const legacySaved = JSON.parse(
      fs.readFileSync(path.join(TMP_DATA_DIR, `changes/${legacySlug}.json`), 'utf-8')
    );
    expect(legacySaved.extracted_methods).toEqual(['buckets.insert']);
  });
});
