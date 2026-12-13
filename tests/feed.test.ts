import { describe, expect, it } from 'vitest';
import {
  deduplicateFeedSiblingVersions,
  enrichWithSiblingVersions,
  getLocalFeedEntries,
  getPublishedTimestamp,
  isSafeMarkdownUrl,
  renderSafeMarkdown,
  safeJsonLd,
  sanitizeExternalHttpUrl,
  stripMarkdownToPlainText,
  type FeedEntry,
  type FeedEntryMeta,
} from '../web/src/lib/feed';

describe('Feed ISO Timestamps and Published Timestamp Helper', () => {
  it('uses generated_at ISO timestamp when present', () => {
    const entry: FeedEntryMeta = {
      slug: 'test-entry-1',
      date: '2026-10-03',
      api: 'storage.v1',
      service: 'Cloud Storage',
      title: 'Test Update',
      impact: 'medium',
      breaking: false,
      tags: ['storage'],
      interesting_score: 7,
      generated_at: '2026-10-03T18:37:16.195Z',
    };

    const pubDate = getPublishedTimestamp(entry);
    expect(pubDate.toISOString()).toBe('2026-10-03T18:37:16.195Z');
  });

  it('falls back to 12:00:00 UTC when only YYYY-MM-DD date is provided', () => {
    const entry: FeedEntryMeta = {
      slug: 'test-entry-2',
      date: '2026-10-03',
      api: 'bigquery.v2',
      service: 'BigQuery',
      title: 'BigQuery Update',
      impact: 'low',
      breaking: false,
      tags: ['bigquery'],
      interesting_score: 5,
    };

    const pubDate = getPublishedTimestamp(entry);
    expect(pubDate.toISOString()).toBe('2026-10-03T12:00:00.000Z');
  });

  it('falls back to 12:00:00 UTC on date when generated_at is malformed', () => {
    const entry: FeedEntryMeta = {
      slug: 'test-entry-malformed',
      date: '2026-10-03',
      api: 'bigquery.v2',
      service: 'BigQuery',
      title: 'BigQuery Update',
      impact: 'low',
      breaking: false,
      tags: ['bigquery'],
      interesting_score: 5,
      generated_at: 'not-a-valid-date',
    };

    const pubDate = getPublishedTimestamp(entry);
    expect(pubDate.toISOString()).toBe('2026-10-03T12:00:00.000Z');
  });

  it('ensures distinct pubDate timestamps for entries published on the same day', () => {
    const entryA: FeedEntryMeta = {
      slug: 'entry-a',
      date: '2026-10-03',
      api: 'aiplatform.v1',
      service: 'Vertex AI',
      title: 'Entry A',
      impact: 'medium',
      breaking: false,
      tags: [],
      interesting_score: 5,
      generated_at: '2026-10-03T10:15:00.000Z',
    };

    const entryB: FeedEntryMeta = {
      slug: 'entry-b',
      date: '2026-10-03',
      api: 'compute.v1',
      service: 'Compute Engine',
      title: 'Entry B',
      impact: 'high',
      breaking: true,
      tags: [],
      interesting_score: 8,
      generated_at: '2026-10-03T14:45:30.000Z',
    };

    const dateA = getPublishedTimestamp(entryA);
    const dateB = getPublishedTimestamp(entryB);

    expect(dateA.toISOString()).not.toBe(dateB.toISOString());
    expect(dateB.getTime() - dateA.getTime()).toBeGreaterThan(0);
  });

  it('populates generated_at in getLocalFeedEntries', () => {
    const entries = getLocalFeedEntries();
    expect(entries.length).toBeGreaterThan(0);

    const entryWithGeneratedAt = entries.find((e) => Boolean(e.generated_at));
    expect(entryWithGeneratedAt).toBeDefined();
    expect(entryWithGeneratedAt?.generated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('preserves generated_at across deduplicateFeedSiblingVersions', () => {
    const baseEntry: FeedEntry = {
      slug: '2026-11-20-aiplatform',
      docId: '2026-11-20-aiplatform-v1',
      date: '2026-11-20',
      api: 'aiplatform.v1',
      version: 'v1',
      service: 'Vertex AI',
      title: 'Vertex AI Update',
      impact: 'medium',
      breaking: false,
      tags: ['AI'],
      interesting_score: 7,
      status: 'canary',
      reaction_counts: { like_change: 0, released: 0, false_positive_or_duplicate: 0 },
      comments_count: 0,
      rawContent: 'Details v1',
      htmlContent: '<p>Details v1</p>',
      summary: 'Summary v1',
      detailsHtml: '<p>Details v1</p>',
      extractedMethods: [],
      ecosystem: 'AI & ML',
      category: 'AI & Machine Learning',
    };

    const betaEntry: FeedEntry = {
      ...baseEntry,
      docId: '2026-11-20-aiplatform-v1beta1',
      api: 'aiplatform.v1beta1',
      version: 'v1beta1',
      impact: 'high',
      breaking: true,
      generated_at: '2026-11-20T22:11:41.921Z',
    };

    const enriched = enrichWithSiblingVersions([baseEntry, betaEntry]);
    const deduplicated = deduplicateFeedSiblingVersions(enriched);

    expect(deduplicated).toHaveLength(1);
    expect(deduplicated[0].generated_at).toBe('2026-11-20T22:11:41.921Z');
    expect(getPublishedTimestamp(deduplicated[0]).toISOString()).toBe('2026-11-20T22:11:41.921Z');
    // GA v1 must not inherit breaking/impact from v1beta1 sibling (85e007fb)
    expect(deduplicated[0].breaking).toBe(false);
    expect(deduplicated[0].impact).toBe('medium');
    expect(deduplicated[0].status).toBe('canary');
  });

  it('renderSafeMarkdown strips unsafe link and image schemes while preserving valid URLs', () => {
    expect(isSafeMarkdownUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeMarkdownUrl('  JaVaScRiPt:alert(1)')).toBe(false);
    expect(isSafeMarkdownUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeMarkdownUrl('vbscript:msgbox(1)')).toBe(false);
    expect(isSafeMarkdownUrl('https://cloud.google.com/bigquery/docs')).toBe(true);
    expect(isSafeMarkdownUrl('#version=v1')).toBe(true);

    const html = renderSafeMarkdown(
      [
        '[click me](javascript:alert(1))',
        '[also bad](data:text/html;base64,PHNjcmlwdD4=)',
        '![xss](javascript:alert(2))',
        '[safe](https://cloud.google.com/bigquery/docs)',
      ].join(' ')
    );
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text/html');
    expect(html).toContain('click me');
    expect(html).toContain('<a href="https://cloud.google.com/bigquery/docs">safe</a>');
  });

  it('safeJsonLd escapes HTML/script breakout characters while remaining valid JSON', () => {
    const payload = {
      name: 'Test </script><script>alert(1)</script> & <tag>',
      line: 'a\u2028b\u2029c',
    };
    const serialized = safeJsonLd(payload);
    expect(serialized).not.toContain('<');
    expect(serialized).not.toContain('>');
    expect(serialized).not.toContain('&');
    expect(serialized).not.toContain('\u2028');
    expect(serialized).not.toContain('\u2029');
    expect(serialized).toContain('\\u003c/script\\u003e');
    expect(JSON.parse(serialized)).toEqual(payload);
  });

  it('sanitizeExternalHttpUrl accepts http/https and rejects unsafe schemes or malformed URLs', () => {
    expect(sanitizeExternalHttpUrl('https://cloud.google.com/bigquery/docs')).toBe(
      'https://cloud.google.com/bigquery/docs'
    );
    expect(sanitizeExternalHttpUrl('  http://example.com/path?a=1  ')).toBe(
      'http://example.com/path?a=1'
    );
    expect(sanitizeExternalHttpUrl('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeExternalHttpUrl('data:text/html,<script>alert(1)</script>')).toBeUndefined();
    expect(sanitizeExternalHttpUrl('ftp://example.com/file')).toBeUndefined();
    expect(sanitizeExternalHttpUrl('//evil.com/path')).toBeUndefined();
    expect(sanitizeExternalHttpUrl('')).toBeUndefined();
    expect(sanitizeExternalHttpUrl(null)).toBeUndefined();
  });

  it('stripMarkdownToPlainText removes Markdown syntax and caps length at word boundaries (a1ebf2d0)', () => {
    const raw = '**Breaking**: Added `projects.locations.get` in [BigQuery Docs](https://cloud.google.com/bigquery).';
    expect(stripMarkdownToPlainText(raw)).toBe(
      'Breaking: Added projects.locations.get in BigQuery Docs.'
    );
    const capped = stripMarkdownToPlainText(raw, 38);
    expect(capped.length).toBeLessThanOrEqual(38);
    expect(capped.endsWith('…')).toBe(true);
    expect(capped).not.toContain('`');
    expect(capped).not.toContain('**');
  });
});
