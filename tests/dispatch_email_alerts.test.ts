import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  buildCanonicalChangeUrl,
  renderBreakingEmailHtml,
  renderBreakingChangesEmailHtml,
  formatAlertSubject,
  isServiceWatched,
  isDevEnvironment,
  sendResendEmail,
  escapeHtml,
  loadBreakingChanges,
  buildAlertDocId,
  buildLegacyEmailKey,
  hasAlertBeenSent,
  loadSentAlertDocs,
  deduplicateSameDaySiblingChanges,
} from '../scripts/dispatch_email_alerts.ts';

describe('dispatch_email_alerts', () => {
  const sampleChange = {
    slug: '2026-08-30-aiplatform-v1beta1',
    date: '2026-08-30',
    service: 'Vertex AI',
    api: 'aiplatform.v1beta1',
    title: 'Vertex AI: Breaking Changes & Agent IAM Controls',
    summary: 'Mandatory resource parameters added and deprecated methods removed.',
    impact: 'high',
    breaking: true,
    extracted_methods: ['publishers.v1beta1.compact'],
    lead_time_days: 14,
    breaking_reasons: ["Removed method 'transcribe'"],
  };

  it('renders breaking email html properly', () => {
    const html = renderBreakingEmailHtml(sampleChange);
    expect(html).toContain('Vertex AI');
    expect(html).toContain('Vertex AI: Breaking Changes &amp; Agent IAM Controls');
    expect(html).toContain(
      'https://google-cloud-radar.com/changes/2026-08-30-aiplatform#version=v1beta1'
    );
    expect(html).toContain('https://google-cloud-radar.com/?action=alerts');
    expect(html).toContain('https://google-cloud-radar.com/?action=alerts&amp;unsubscribe=true');
    expect(html).toContain('Unsubscribe');
    expect(html).toContain('publishers.v1beta1.compact');
  });

  it('buildCanonicalChangeUrl normalizes versioned, underscore, and collision slugs', () => {
    expect(buildCanonicalChangeUrl({ slug: '2026-12-04-youtube-v3' })).toBe(
      'https://google-cloud-radar.com/changes/2026-12-04-youtube#version=v3'
    );
    expect(buildCanonicalChangeUrl({ slug: '2026-12-06-aiplatform-v1beta1-2' })).toBe(
      'https://google-cloud-radar.com/changes/2026-12-06-aiplatform-2#version=v1beta1'
    );
    expect(buildCanonicalChangeUrl({ slug: '2026-08-25-admin-directory_v1' })).toBe(
      'https://google-cloud-radar.com/changes/2026-08-25-admin-directory#version=v1'
    );
    expect(buildCanonicalChangeUrl({ slug: '2026-12-04-youtube' })).toBe(
      'https://google-cloud-radar.com/changes/2026-12-04-youtube'
    );
  });

  it('escapes special characters to prevent XSS in email template', () => {
    const maliciousChange = {
      slug: '2026-08-30-malicious',
      date: '2026-08-30',
      service: 'Malicious <script>alert(1)</script>',
      api: 'test.api & co',
      title: "Title with <img src=x onerror=alert('xss')>",
      summary: 'Summary & <b>bold</b> payloads',
      extracted_methods: ['<evil_method()>'],
      tags: ['<tag1>'],
    };

    const rendered = renderBreakingEmailHtml(maliciousChange);
    expect(rendered).not.toContain('<script>');
    expect(rendered).not.toContain('<img src=x');
    expect(rendered).not.toContain('<evil_method()>');
    expect(rendered).not.toContain('<tag1>');
    expect(rendered).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(rendered).toContain('&lt;img src=x onerror=alert(&#x27;xss&#x27;)&gt;');
    expect(rendered).toContain('&lt;evil_method()&gt;');
    expect(rendered).toContain('#&lt;tag1&gt;');
  });

  it('checks is_service_watched correctly for subscribers', () => {
    // All services subscriber
    const subAll = {
      uid: 'u1',
      email: 'user@example.com',
      all_services: true,
      watched_services: [],
    };
    expect(isServiceWatched(subAll, 'vertex-ai')).toBe(true);
    expect(isServiceWatched(subAll, 'bigquery')).toBe(true);

    // Specific services subscriber
    const subSpecific = {
      uid: 'u2',
      email: 'dev@example.com',
      all_services: false,
      watched_services: ['vertex-ai', 'dataform'],
    };
    expect(isServiceWatched(subSpecific, 'vertex-ai')).toBe(true);
    expect(isServiceWatched(subSpecific, 'bigquery')).toBe(false);

    // Support change object with canonical API matching (589fadd7, e05efb2f)
    expect(
      isServiceWatched(subSpecific, {
        service: 'Vertex AI',
        api: 'aiplatform.v1beta1',
      })
    ).toBe(true);

    // Match subscriber watching service ID 'aiplatform'
    const subByServiceId = {
      all_services: false,
      watched_services: ['aiplatform'],
    };
    expect(
      isServiceWatched(subByServiceId, {
        service: 'Vertex AI',
        api: 'aiplatform.v1',
      })
    ).toBe(true);

    // Match subscriber watching exact API 'bigquery.v2'
    const subByApi = {
      all_services: false,
      watched_services: ['bigquery.v2'],
    };
    expect(
      isServiceWatched(subByApi, {
        service: 'BigQuery',
        api: 'bigquery.v2',
      })
    ).toBe(true);

    // Match subscriber watching alias/taxonomy id 'discoveryengine'
    const subByAlias = {
      all_services: false,
      watched_services: ['discoveryengine'],
    };
    expect(
      isServiceWatched(subByAlias, {
        service: 'Vertex AI Agent Builder',
        api: 'discoveryengine.v1beta',
      })
    ).toBe(true);
  });

  describe('isDevEnvironment', () => {
    const originalEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...originalEnv };
    });

    it('returns false in production', () => {
      process.env.ENVIRONMENT = 'production';
      delete process.env.CI;
      delete process.env.GITHUB_ACTIONS;
      expect(isDevEnvironment()).toBe(false);
    });

    it('returns false in CI', () => {
      delete process.env.ENVIRONMENT;
      process.env.CI = 'true';
      expect(isDevEnvironment()).toBe(false);
    });

    it('returns true in local dev', () => {
      delete process.env.ENVIRONMENT;
      delete process.env.CI;
      delete process.env.GITHUB_ACTIONS;
      expect(isDevEnvironment()).toBe(true);
    });
  });

  it('sends email successfully via Resend with RFC 8058 headers', async () => {
    let capturedBody: any = null;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      if (init?.body) {
        capturedBody = JSON.parse(init.body as string);
      }
      return new Response(JSON.stringify({ id: 'msg_12345' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const success = await sendResendEmail({
      apiKey: 're_test_key',
      fromEmail: 'Google Cloud Radar <alerts@google-cloud-radar.com>',
      toEmail: 'test@example.com',
      subject: 'Test Subject',
      htmlContent: '<p>Test</p>',
      textContent: 'Test',
    });

    expect(success).toBe(true);
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(capturedBody).toBeDefined();
    expect(capturedBody.headers).toBeDefined();
    expect(capturedBody.headers['List-Unsubscribe']).toBe(
      '<https://google-cloud-radar.com/?action=alerts&unsubscribe=true>, <mailto:alerts@google-cloud-radar.com?subject=unsubscribe>'
    );
    expect(capturedBody.headers['List-Unsubscribe']).not.toContain('test@example.com');
    expect(capturedBody.headers['List-Unsubscribe-Post']).toBeUndefined();
    expect(capturedBody.text).toBe('Test');
    fetchSpy.mockRestore();
  });

  describe('formatAlertSubject', () => {
    it('formats subject for single change without duplicate prefix (82f62c05)', () => {
      const subject = formatAlertSubject([sampleChange]);
      expect(subject).toBe(
        '⚠️ [Breaking Alert] Vertex AI: Breaking Changes & Agent IAM Controls'
      );
    });

    it('formats subject for multiple changes from 2 services', () => {
      const change2 = {
        slug: '2026-08-30-storage-v1',
        service: 'Cloud Storage',
        title: 'Storage API v1 Updates',
      };
      const subject = formatAlertSubject([sampleChange, change2]);
      expect(subject).toBe(
        '⚠️ [Breaking Alert] 2 breaking changes detected (Vertex AI, Cloud Storage)'
      );
    });

    it('formats subject for 3+ services with overflow count', () => {
      const change2 = { service: 'Cloud Storage', title: 'Storage v1' };
      const change3 = { service: 'BigQuery', title: 'BigQuery v2' };
      const subject = formatAlertSubject([sampleChange, change2, change3]);
      expect(subject).toBe(
        '⚠️ [Breaking Alert] 3 breaking changes detected (Vertex AI, Cloud Storage +1 more)'
      );
    });
  });

  describe('renderBreakingChangesEmailHtml', () => {
    it('returns empty string for empty changes array', () => {
      expect(renderBreakingChangesEmailHtml([])).toBe('');
    });

    it('renders single change identical to renderBreakingEmailHtml', () => {
      const html1 = renderBreakingChangesEmailHtml([sampleChange]);
      const html2 = renderBreakingEmailHtml(sampleChange);
      expect(html1).toBe(html2);
      expect(html1).toContain('⚠️ Breaking Alert');
      expect(html1).toContain('Vertex AI');
      expect(html1).not.toContain('We detected <strong>');
    });

    it('renders multiple breaking changes with combined header and multiple cards', () => {
      const change2 = {
        slug: '2026-08-30-storage-v1',
        date: '2026-08-30',
        service: 'Cloud Storage',
        api: 'storage.v1',
        title: 'Cloud Storage: Bucket Policy Enforcements',
        summary: 'Enforces strict bucket policy controls.',
        extracted_methods: ['buckets.setIamPolicy'],
        tags: ['storage', 'iam'],
      };

      const html = renderBreakingChangesEmailHtml([sampleChange, change2]);
      expect(html).toContain('⚠️ 2 Breaking Alerts');
      expect(html).toContain('We detected <strong>2 breaking changes</strong>');
      expect(html).toContain('Vertex AI');
      expect(html).toContain('Cloud Storage');
      expect(html).toContain('https://google-cloud-radar.com/changes/2026-08-30-aiplatform#version=v1beta1');
      expect(html).toContain('https://google-cloud-radar.com/changes/2026-08-30-storage#version=v1');
      expect(html).toContain('publishers.v1beta1.compact');
      expect(html).toContain('buckets.setIamPolicy');
    });
  });

  describe('loadBreakingChanges (740f4036 / 4b80e126)', () => {
    const testDir = path.join(os.tmpdir(), 'radar_test_breaking_changes');

    beforeEach(() => {
      if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
      }
      fs.mkdirSync(testDir, { recursive: true });
    });

    afterEach(() => {
      if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
      }
    });

    it('filters out breaking changes older than maxAgeDays (740f4036)', () => {
      const today = new Date().toISOString().slice(0, 10);
      const oldDate = new Date(Date.now() - 15 * 86400000).toISOString().slice(0, 10);

      fs.writeFileSync(
        path.join(testDir, 'recent.json'),
        JSON.stringify({ slug: 'recent', date: today, breaking: true })
      );
      fs.writeFileSync(
        path.join(testDir, 'old.json'),
        JSON.stringify({ slug: 'old', date: oldDate, breaking: true })
      );

      const recentOnly = loadBreakingChanges(undefined, testDir, 7);
      expect(recentOnly.map((c) => c.slug)).toEqual(['recent']);

      const all = loadBreakingChanges(undefined, testDir, 0);
      expect(all.map((c) => c.slug).sort()).toEqual(['old', 'recent']);
    });

    it('returns all breaking changes without pre-truncating to 3 (4b80e126)', () => {
      const today = new Date().toISOString().slice(0, 10);
      for (let i = 1; i <= 5; i++) {
        fs.writeFileSync(
          path.join(testDir, `change-${i}.json`),
          JSON.stringify({ slug: `change-${i}`, date: today, breaking: true })
        );
      }

      const results = loadBreakingChanges(undefined, testDir, 7);
      expect(results.length).toBe(5);
    });

    it('falls back to id for deterministic secondary sorting when slug is omitted (fbdea4d5)', () => {
      const today = new Date().toISOString().slice(0, 10);
      fs.writeFileSync(
        path.join(testDir, 'a.json'),
        JSON.stringify({ id: 'change-a', date: today, breaking: true })
      );
      fs.writeFileSync(
        path.join(testDir, 'b.json'),
        JSON.stringify({ id: 'change-b', date: today, breaking: true })
      );

      const results = loadBreakingChanges(undefined, testDir, 7);
      expect(results.map((c) => c.id)).toEqual(['change-b', 'change-a']);
    });
  });

  describe('idempotency keys and Resend retries (6d6de126 / 6e51acc3)', () => {
    it('generates distinct doc IDs for punctuation-differing emails and verifies legacy fallback email', async () => {
      const id1 = buildAlertDocId('2026-10-01-bigquery-v2', 'user.name@example.com');
      const id2 = buildAlertDocId('2026-10-01-bigquery-v2', 'user_name@example.com');
      const id3 = buildAlertDocId('2026-10-01-bigquery-v2', 'user+alerts@example.com');

      expect(id1).not.toBe(id2);
      expect(id1).not.toBe(id3);
      expect(id2).not.toBe(id3);
      expect(buildAlertDocId('2026-10-01-bigquery-v2', 'User.Name@Example.COM')).toBe(id1);

      const legacyKey = `2026-10-01-bigquery-v2_${buildLegacyEmailKey('user.name@example.com')}`;
      const mockFirestore: any = {
        collection: () => ({
          doc: (docId: string) => ({
            get: async () => {
              if (docId === legacyKey) {
                return { exists: true, data: () => ({ email: 'user.name@example.com' }) };
              }
              return { exists: false };
            },
          }),
        }),
      };

      expect(await hasAlertBeenSent(mockFirestore, '2026-10-01-bigquery-v2', 'user.name@example.com')).toBe(true);
      expect(await hasAlertBeenSent(mockFirestore, '2026-10-01-bigquery-v2', 'user_name@example.com')).toBe(false);
    });

    it('retries Resend HTTP 429 and 503 responses and fails fast on 400', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } })
        )
        .mockResolvedValueOnce(new Response('upstream error', { status: 503 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ id: 'msg_retry_ok' }), { status: 200 })
        );

      const ok = await sendResendEmail({
        apiKey: 're_test',
        fromEmail: 'Google Cloud Radar <alerts@google-cloud-radar.com>',
        toEmail: 'retry@example.com',
        subject: 'Retry Test',
        htmlContent: '<p>Test</p>',
        maxRetries: 3,
        baseDelayMs: 1,
      });

      expect(ok).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      fetchSpy.mockRestore();

      const badSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('bad request', { status: 400 }));

      const badOk = await sendResendEmail({
        apiKey: 're_test',
        fromEmail: 'Google Cloud Radar <alerts@google-cloud-radar.com>',
        toEmail: 'bad@example.com',
        subject: 'Fail Fast',
        htmlContent: '<p>Test</p>',
        maxRetries: 3,
        baseDelayMs: 1,
      });

      expect(badOk).toBe(false);
      expect(badSpy).toHaveBeenCalledTimes(1);
      badSpy.mockRestore();
    });

    it('loadSentAlertDocs batches getAll() lookups and returns existing doc map (b01234aa)', async () => {
      const getAllMock = vi.fn().mockImplementation(async (...refs: any[]) =>
        refs.map((ref) =>
          ref.id === 'doc-1'
            ? { id: 'doc-1', exists: true, data: () => ({ email: 'a@example.com' }) }
            : { id: ref.id, exists: false, data: () => undefined }
        )
      );
      const mockFirestore: any = {
        collection: () => ({ doc: (id: string) => ({ id }) }),
        getAll: getAllMock,
      };

      const empty = await loadSentAlertDocs(mockFirestore, []);
      expect(empty.size).toBe(0);
      expect(getAllMock).not.toHaveBeenCalled();

      const loaded = await loadSentAlertDocs(mockFirestore, ['doc-1', 'doc-2', 'doc-1']);
      expect(getAllMock).toHaveBeenCalledTimes(1);
      expect(loaded.size).toBe(1);
      expect(loaded.get('doc-1')).toEqual({ email: 'a@example.com' });
    });
  });

  describe('deduplicateSameDaySiblingChanges (Cluster 13)', () => {
    it('collapses same-day sibling versions, prefers breaking then stable, and unions extracted_methods', () => {
      const result = deduplicateSameDaySiblingChanges([
        {
          slug: '2026-08-30-aiplatform-v1beta1',
          date: '2026-08-30',
          api: 'aiplatform.v1beta1',
          service: 'Vertex AI',
          breaking: true,
          interesting_score: 70,
          extracted_methods: ['projects.locations.endpoints.predict', 'shared.method'],
        },
        {
          slug: '2026-08-30-aiplatform-v1',
          date: '2026-08-30',
          api: 'aiplatform.v1',
          service: 'Vertex AI',
          breaking: false,
          interesting_score: 90,
          extracted_methods: ['shared.method', 'projects.locations.models.get'],
        },
        {
          slug: '2026-08-30-storage-v1',
          date: '2026-08-30',
          api: 'storage.v1',
          service: 'Cloud Storage',
          breaking: false,
          interesting_score: 50,
          extracted_methods: ['buckets.list'],
        },
      ]);

      expect(result).toHaveLength(2);
      expect(result[0].slug).toBe('2026-08-30-aiplatform-v1beta1');
      expect(result[0].affected_versions).toEqual(['v1beta1', 'v1']);
      expect(result[0].extracted_methods).toEqual([
        'projects.locations.endpoints.predict',
        'shared.method',
        'projects.locations.models.get',
      ]);
      expect(result[1].slug).toBe('2026-08-30-storage-v1');
      expect(result[1].affected_versions).toBeUndefined();
    });

    it('prefers stable version when breaking status is equal', () => {
      const result = deduplicateSameDaySiblingChanges([
        {
          slug: '2026-08-30-bigquery-v2alpha',
          date: '2026-08-30',
          api: 'bigquery.v2alpha',
          breaking: true,
          interesting_score: 95,
          extracted_methods: [],
        },
        {
          slug: '2026-08-30-bigquery-v2',
          date: '2026-08-30',
          api: 'bigquery.v2',
          breaking: true,
          interesting_score: 60,
          extracted_methods: [],
        },
      ]);

      expect(result).toHaveLength(1);
      expect(result[0].slug).toBe('2026-08-30-bigquery-v2');
    });
  });
});

