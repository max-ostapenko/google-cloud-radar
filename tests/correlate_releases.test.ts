import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import * as correlate_releases from '../scripts/correlate_releases.ts';
import { getReleaseFeedUrls, getReleaseFeedUrl } from '../scripts/taxonomy.ts';

const TMP_DIR = path.join(os.tmpdir(), 'radar_test_correlate');

describe('Correlate Releases', () => {
  it('calculate lead time', () => {
    const lead = correlate_releases.calculateLeadTime('2026-08-01', '2026-08-15');
    expect(lead).toBe(14);

    const leadSame = correlate_releases.calculateLeadTime('2026-08-15', '2026-08-15');
    expect(leadSame).toBe(0);

    const leadNeg = correlate_releases.calculateLeadTime('2026-08-20', '2026-08-15');
    expect(leadNeg).toBe(0);
  });

  it('parse feed xml atom', () => {
    const sampleAtom = `<?xml version="1.0" encoding="utf-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <title>Vertex AI Release Notes</title>
      <entry>
        <title>Reasoning Engine session compaction is now GA</title>
        <link href="https://cloud.google.com/vertex-ai/docs/release-notes#August_15_2026"/>
        <updated>2026-08-15T12:00:00Z</updated>
        <content type="html">You can now use session compact method to summarize reasoning engines.</content>
      </entry>
    </feed>`;

    const entries = correlate_releases.parseFeedXml(sampleAtom);
    expect(entries.length).toBe(1);
    expect(entries[0].title).toBe('Reasoning Engine session compaction is now GA');
    expect(entries[0].date).toBe('2026-08-15');
    expect(entries[0].content).toContain('compact');
  });

  it('match change against releases by rpc', () => {
    const changeMeta = {
      slug: '2026-08-01-aiplatform-v1beta1',
      title: 'Vertex AI: Session Compaction and Transcription',
      first_detected: '2026-08-01',
      extracted_methods: ['projects.locations.reasoningEngines.sessions.compact'],
    };
    const releaseEntries = [
      {
        title: 'Unrelated BigQuery update',
        url: 'https://cloud.google.com/release-notes/1',
        date: '2026-08-10',
        content: 'bigquery adds new streaming options',
      },
      {
        title: 'Vertex AI adds session compact',
        url: 'https://cloud.google.com/release-notes/2',
        date: '2026-08-15',
        content: 'developers can now compact sessions in reasoning engines',
      },
    ];

    const match = correlate_releases.matchChangeAgainstReleases(changeMeta, releaseEntries);
    expect(match).not.toBeNull();
    expect(match.date).toBe('2026-08-15');
    expect(match.url).toBe('https://cloud.google.com/release-notes/2');
  });

  it('reject past release notes', () => {
    const changeMeta = {
      slug: '2026-08-01-aiplatform-v1beta1',
      title: 'Vertex AI: Session Compaction and Transcription',
      first_detected: '2026-08-01',
      extracted_methods: ['projects.locations.reasoningEngines.sessions.compact'],
    };
    const releaseEntries = [
      {
        title: 'Vertex AI adds session compact',
        url: 'https://cloud.google.com/release-notes/old',
        date: '2025-09-10',
        content: 'developers can now compact sessions in reasoning engines',
      },
    ];

    const match = correlate_releases.matchChangeAgainstReleases(changeMeta, releaseEntries);
    expect(match).toBeNull();
  });

  it('update json file', () => {
    if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });
    const tmpPath = path.join(TMP_DIR, 'test_change.json');

    const doc = {
      id: '2026-08-01-aiplatform-v1beta1',
      service: 'Vertex AI',
      api: 'aiplatform.v1beta1',
      title: 'Session Compaction',
      status: 'canary',
    };
    fs.writeFileSync(tmpPath, JSON.stringify(doc), 'utf-8');

    try {
      const relInfo = {
        date: '2026-08-20',
        url: 'https://cloud.google.com/release-notes#1',
      };
      const ok = correlate_releases.updateJsonFile(tmpPath, relInfo, 19);
      expect(ok).toBe(true);

      const updated = JSON.parse(fs.readFileSync(tmpPath, 'utf-8'));
      expect(updated.status).toBe('released');
      expect(updated.lead_time_days).toBe(19);
      expect(updated.official_release_date).toBe('2026-08-20');
      expect(updated.official_release_notes_url).toBe('https://cloud.google.com/release-notes#1');
    } finally {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    }
  });

  it('load and save release archive', () => {
    if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });
    const tmpPath = path.join(TMP_DIR, 'archive.json');

    try {
      const data = {
        'https://feed.test/atom.xml': [
          {
            date: '2026-08-01',
            title: 'Test Note',
            url: 'https://test.com/1',
          },
        ],
      };
      correlate_releases.saveReleaseArchive(tmpPath, data);
      const loaded = correlate_releases.loadReleaseArchive(tmpPath);
      expect(loaded['https://feed.test/atom.xml']).toBeDefined();
      expect(loaded['https://feed.test/atom.xml'].length).toBe(1);
      expect(loaded['https://feed.test/atom.xml'][0].title).toBe('Test Note');
    } finally {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    }
  });

  it('taxonomy multi feed urls', () => {
    const urls = getReleaseFeedUrls('aiplatform');
    expect(urls.length).toBeGreaterThanOrEqual(1);
    expect(urls.some((u: string) => u.includes('gemini-enterprise-agent-platform'))).toBe(true);

    const primary = getReleaseFeedUrl('aiplatform');
    expect(primary).not.toBeNull();
    expect(primary).toBe(urls[0]);
  });

  it('syncs data/index.json manifest after release correlation (b0cce428)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-correlate-'));
    try {
      const indexPath = path.join(tmpDir, 'index.json');
      fs.writeFileSync(
        indexPath,
        JSON.stringify([
          { id: '2026-10-01-test-v1', status: 'canary', lead_time_days: null },
          { id: '2026-10-02-other-v1', status: 'canary', lead_time_days: null },
        ]),
        'utf-8'
      );

      const changed = correlate_releases.syncIndexManifest(tmpDir, [
        {
          slug: '2026-10-01-test-v1',
          releaseInfo: { date: '2026-10-04', url: 'https://cloud.google.com/release-notes' },
          leadTimeDays: 3,
        },
      ]);

      expect(changed).toBe(true);
      const updated = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
      expect(updated[0].status).toBe('released');
      expect(updated[0].lead_time_days).toBe(3);
      expect(updated[0].official_release_date).toBe('2026-10-04');
      expect(updated[0].official_release_notes_url).toBe('https://cloud.google.com/release-notes');
      expect(updated[1].status).toBe('canary');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles invalid RSS pubDate safely without storing sliced garbage (e35c9304)', () => {
    const rssXml = `<?xml version="1.0" encoding="utf-8"?>
    <rss version="2.0">
      <channel>
        <title>Test Feed</title>
        <item>
          <title>Bad Date Release</title>
          <link>https://cloud.google.com/release-notes#bad</link>
          <pubDate>Not-A-Valid-Timestamp</pubDate>
          <description>Added feature X.</description>
        </item>
        <item>
          <title>Valid RFC2822 Date Release</title>
          <link>https://cloud.google.com/release-notes#ok</link>
          <pubDate>Tue, 15 Sep 2026 10:00:00 GMT</pubDate>
          <description>Added feature Y.</description>
        </item>
      </channel>
    </rss>`;

    const entries = correlate_releases.parseFeedXml(rssXml);
    expect(entries).toHaveLength(2);
    expect(entries[0].date).toBe('');
    expect(entries[1].date).toBe('2026-09-15');
  });

  it('matches release notes within 2-day prior grace window and avoids generic verb false positives (9a5ff9bb / 26c22bfd / 0226b22a)', () => {
    // 2-day prior grace window
    const changeMetaPrior = {
      first_detected: '2026-08-10',
      extracted_methods: ['projects.locations.reasoningEngines.sessions.compact'],
    };
    const withinGrace = [
      { title: 'Session compact GA', date: '2026-08-08', content: 'Added compact method.' },
    ];
    const outsideGrace = [
      { title: 'Session compact GA', date: '2026-08-05', content: 'Added compact method.' },
    ];
    expect(correlate_releases.matchChangeAgainstReleases(changeMetaPrior, withinGrace)).not.toBeNull();
    expect(correlate_releases.matchChangeAgainstReleases(changeMetaPrior, outsideGrace)).toBeNull();

    // Generic verb 'insert' / 'update' / 'delete' must NOT false-match unrelated release notes
    const genericVerbMeta = {
      first_detected: '2026-08-01',
      extracted_methods: ['projects.datasets.tables.insert'],
    };
    const unrelatedNote = [
      {
        title: 'BigQuery SQL insert optimization',
        date: '2026-08-05',
        content: 'You can now delete or update rows faster after insert operations.',
      },
    ];
    expect(correlate_releases.matchChangeAgainstReleases(genericVerbMeta, unrelatedNote)).toBeNull();

    // Standard 3-5 char CRUD methods like buckets.patch DO match when resource + verb appear
    const crudMeta = {
      first_detected: '2026-08-01',
      extracted_methods: ['projects.buckets.patch'],
    };
    const crudNote = [
      {
        title: 'Cloud Storage buckets.patch supports new retention lock',
        date: '2026-08-04',
        content: 'The buckets patch endpoint now supports retention policies.',
      },
    ];
    expect(correlate_releases.matchChangeAgainstReleases(crudMeta, crudNote)).not.toBeNull();
  });

  it('matches earliest release chronologically even when input is newest-first (9bd4c64e)', () => {
    const changeMeta = {
      first_detected: '2026-08-01',
      extracted_methods: ['projects.locations.reasoningEngines.sessions.compact'],
    };
    const newestFirst = [
      {
        title: 'Later unrelated compact mention',
        url: 'https://cloud.google.com/release-notes/late',
        date: '2026-09-20',
        content: 'The sessions.compact API gained a new option.',
      },
      {
        title: 'Initial GA release',
        url: 'https://cloud.google.com/release-notes/early',
        date: '2026-08-05',
        content: 'The sessions.compact method is now generally available.',
      },
    ];

    const match = correlate_releases.matchChangeAgainstReleases(changeMeta, newestFirst);
    expect(match).not.toBeNull();
    expect(match.date).toBe('2026-08-05');
    expect(match.url).toBe('https://cloud.google.com/release-notes/early');
  });

  it('ignores HTML href attributes and isolates multi-section release notes (9bd4c64e / 03af9839)', () => {
    const tablesMeta = {
      first_detected: '2026-08-01',
      extracted_methods: ['projects.datasets.tables.insert'],
    };
    const htmlLinkOnly = [
      {
        title: 'BigQuery Weekly Digest',
        url: 'https://cloud.google.com/release-notes/1',
        date: '2026-08-10',
        content:
          '<p>See <a href="https://cloud.google.com/bigquery/docs/reference/rest/v2/tables/insert">Docs</a> for general guidance.</p>',
      },
    ];
    expect(correlate_releases.matchChangeAgainstReleases(tablesMeta, htmlLinkOnly)).toBeNull();

    const sessionMeta = {
      first_detected: '2026-08-01',
      extracted_methods: ['projects.locations.reasoningEngines.sessions.compact'],
    };
    const crossSectionFalsePositive = [
      {
        title: 'Vertex AI Release Notes',
        url: 'https://cloud.google.com/release-notes/2',
        date: '2026-08-12',
        content:
          '<ul><li>Section 1 mentions reasoningEngines sessions in preview.</li><li>Section 2 introduces compact storage format for datasets.</li></ul>',
      },
    ];
    expect(correlate_releases.matchChangeAgainstReleases(sessionMeta, crossSectionFalsePositive)).toBeNull();

    const sameSectionMatch = [
      {
        title: 'Vertex AI Release Notes',
        url: 'https://cloud.google.com/release-notes/3',
        date: '2026-08-13',
        content:
          '<ul><li>Unrelated item.</li><li>Vertex AI sessions now support the compact operation.</li></ul>',
      },
    ];
    expect(correlate_releases.matchChangeAgainstReleases(sessionMeta, sameSectionMatch)?.date).toBe('2026-08-13');
  });

  it('preserves plain-text sections in release archive for subsequent matching (03af9839)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-archive-'));
    const archivePath = path.join(tmpDir, 'release_notes_archive.json');
    try {
      const feedUrl = 'https://cloud.google.com/feeds/vertex-ai-release-notes.xml';
      correlate_releases.saveReleaseArchive(archivePath, {
        [feedUrl]: [
          {
            date: new Date().toISOString().slice(0, 10),
            title: 'Vertex AI Release Notes',
            url: 'https://cloud.google.com/vertex-ai/docs/release-notes#today',
            content:
              '<ul><li>Added <code>sessions.compact</code> for reasoningEngines.</li></ul>',
          },
        ],
      });

      const loaded = correlate_releases.loadReleaseArchive(archivePath);
      expect(loaded[feedUrl]).toHaveLength(1);
      expect(loaded[feedUrl][0].sections).toEqual([
        'Added sessions.compact for reasoningEngines.',
      ]);

      const match = correlate_releases.matchChangeAgainstReleases(
        {
          first_detected: '2026-01-01',
          extracted_methods: ['projects.locations.reasoningEngines.sessions.compact'],
        },
        loaded[feedUrl]
      );
      expect(match).not.toBeNull();
      expect(match.url).toBe('https://cloud.google.com/vertex-ai/docs/release-notes#today');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('excludes consumer blog feeds for Workspace and Android services (03af9839)', () => {
    expect(getReleaseFeedUrls('drive')).toEqual([]);
    expect(getReleaseFeedUrls('gmail')).toEqual([]);
    expect(getReleaseFeedUrls('script')).toEqual([]);
    expect(getReleaseFeedUrls('admin')).toEqual([]);
    expect(getReleaseFeedUrls('androidpublisher')).toEqual([]);
  });

  it('runCorrelation pre-fetches unique feeds concurrently in dryRun mode (dfa3a32e)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-corr-run-'));
    const changesDir = path.join(tmpDir, 'changes');
    fs.mkdirSync(changesDir, { recursive: true });
    try {
      fs.writeFileSync(
        path.join(changesDir, '2026-12-01-bigquery-v2.json'),
        JSON.stringify({
          id: '2026-12-01-bigquery-v2',
          api: 'bigquery.v2',
          date: '2026-12-01',
          status: 'canary',
          extracted_methods: ['bigquery.datasets.patch'],
        }),
        'utf-8'
      );
      const archivePath = path.join(tmpDir, 'release_notes_archive.json');
      correlate_releases.saveReleaseArchive(archivePath, {
        'https://cloud.google.com/feeds/bigquery-release-notes.xml': [
          {
            date: '2026-12-05',
            title: 'BigQuery datasets.patch GA',
            url: 'https://cloud.google.com/bigquery/docs/release-notes#Dec_05',
            content: '<p>The datasets.patch method is now GA.</p>',
          },
        ],
      });

      const results = await correlate_releases.runCorrelation({
        dataDir: tmpDir,
        archivePath,
        dryRun: true,
      });
      expect(Array.isArray(results)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('matches schema-only canary changes against release notes using high-specificity schema identifiers (05d27d81)', () => {
    const releaseEntries = [
      {
        date: '2026-12-06',
        title: 'Vertex AI GenerateContentRequest updates',
        url: 'https://cloud.google.com/vertex-ai/docs/release-notes#Dec_06',
        content: '<p>Added cachedContent support to GenerateContentRequest in GA.</p>',
      },
    ];

    const matched = correlate_releases.matchChangeAgainstReleases(
      {
        date: '2026-12-01',
        extracted_methods: [],
        target_paths: ['schemas.GoogleCloudAiplatformV1GenerateContentRequest.properties.cachedContent'],
      },
      releaseEntries
    );
    expect(matched?.date).toBe('2026-12-06');

    const genericOnly = correlate_releases.matchChangeAgainstReleases(
      {
        date: '2026-12-01',
        extracted_methods: [],
        target_paths: ['schemas.Operation.properties.done', 'schemas.Status.properties.code'],
      },
      [
        {
          date: '2026-12-06',
          title: 'Operation Status note',
          url: 'https://cloud.google.com/vertex-ai/docs/release-notes#Dec_06',
          content: '<p>Operation Status updated.</p>',
        },
      ]
    );
    expect(genericOnly).toBeNull();
  });

  it('parseCorrelateArgs requires explicit --project and ignores GCP_PROJECT env var', () => {
    const prev = process.env.GCP_PROJECT;
    process.env.GCP_PROJECT = 'max-ostapenko';
    try {
      expect(correlate_releases.parseCorrelateArgs([])).toEqual({
        dryRun: false,
        projectId: undefined,
        databaseId: 'radar',
      });

      expect(
        correlate_releases.parseCorrelateArgs([
          '--dry-run',
          '--project',
          'gcp-cloud-radar',
          '--database',
          'custom-db',
        ])
      ).toEqual({
        dryRun: true,
        projectId: 'gcp-cloud-radar',
        databaseId: 'custom-db',
      });
    } finally {
      if (prev === undefined) {
        delete process.env.GCP_PROJECT;
      } else {
        process.env.GCP_PROJECT = prev;
      }
    }
  });
});
