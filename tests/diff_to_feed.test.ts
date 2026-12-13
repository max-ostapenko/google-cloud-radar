import { describe, it, expect, vi } from 'vitest';
import {
  computeDiffSignature,
  extractMethodAndPathMetadata,
  isDuplicateDiff,
  runDiffToFeed,
} from '../scripts/diff_to_feed.ts';
import { buildPromptDiffPayload, callWithRetry, isRetryableGeminiError, parseModelJson } from '../scripts/llm_client.ts';

describe('Diff To Feed Deduplication', () => {
  it('extract_method_and_path_metadata', () => {
    const diff = {
      api: 'bigquery.v2',
      extracted_methods: ['jobs.get'],
      target_paths: ['schemas.Job.properties.status.type'],
    };
    const [methods, paths] = extractMethodAndPathMetadata(diff);
    expect(methods).toEqual(new Set(['jobs.get']));
    expect(paths).toEqual(new Set(['schemas.job.properties.status.type']));
  });

  it('extract_method_and_path_metadata_fallback', () => {
    const diff = {
      api: 'bigquery.v2',
      added: [
        {
          path: 'resources.jobs.methods.get.parameters.newParam.type',
          value: 'string',
        },
        { path: 'schemas.Job.properties.version.type', value: 'string' },
      ],
      modified: [
        {
          path: 'schemas.Job.properties.status.type',
          old: 'string',
          new: 'integer',
        },
      ],
    };
    const [methods, paths] = extractMethodAndPathMetadata(diff);
    expect(methods).toEqual(new Set(['jobs.get']));
    expect(paths).toEqual(
      new Set([
        'resources.jobs.methods.get.parameters.newparam.type',
        'schemas.job.properties.version.type',
        'schemas.job.properties.status.type',
      ])
    );
  });

  it('is_duplicate_diff exact duplicate suppressed', () => {
    const history = [
      {
        slug: '2026-08-01-bigquery-v2',
        date: '2026-08-01',
        extracted_methods: ['jobs.get'],
        target_paths: ['schemas.job.properties.status.type'],
        content: 'Summary: BigQuery updated status field. Details: None',
      },
    ];
    const diff = {
      api: 'bigquery.v2',
      extracted_methods: ['jobs.get'],
      target_paths: ['schemas.job.properties.status.type'],
    };
    const [isDup, reason] = isDuplicateDiff(diff, history);
    expect(isDup).toBe(true);
    expect(reason).toContain('Identical method set');
  });

  it('is_duplicate_diff distinct common property name published', () => {
    const history = [
      {
        slug: '2026-08-01-bigquery-v2',
        date: '2026-08-01',
        extracted_methods: ['jobs.get'],
        target_paths: ['schemas.job.properties.status.type'],
        content: 'Summary: BigQuery status and version updates. Details: None',
      },
    ];
    const diff = {
      api: 'bigquery.v2',
      extracted_methods: ['jobs.get'],
      target_paths: ['schemas.job.properties.version.type'],
    };
    const [isDup, reason] = isDuplicateDiff(diff, history);
    expect(isDup).toBe(false);
    expect(reason).toBe('');
  });

  it('is_duplicate_diff partial overlap methods published', () => {
    const history = [
      {
        slug: '2026-08-01-bigquery-v2',
        date: '2026-08-01',
        extracted_methods: ['jobs.get'],
        target_paths: ['schemas.job.properties.status.type'],
      },
    ];
    const diff = {
      api: 'bigquery.v2',
      extracted_methods: ['jobs.get', 'jobs.list'],
      target_paths: ['schemas.job.properties.status.type'],
    };
    const [isDup] = isDuplicateDiff(diff, history);
    expect(isDup).toBe(false);
  });

  it('is_duplicate_diff partial overlap paths published', () => {
    const history = [
      {
        slug: '2026-08-01-bigquery-v2',
        date: '2026-08-01',
        extracted_methods: ['jobs.get'],
        target_paths: ['schemas.job.properties.status.type'],
      },
    ];
    const diff = {
      api: 'bigquery.v2',
      extracted_methods: ['jobs.get'],
      target_paths: [
        'schemas.job.properties.status.type',
        'schemas.job.properties.version.type',
      ],
    };
    const [isDup] = isDuplicateDiff(diff, history);
    expect(isDup).toBe(false);
  });

  it('is_duplicate_diff backward compatibility with legacy history', () => {
    const history = [
      {
        slug: '2026-05-01-bigquery-v2',
        date: '2026-05-01',
        content: 'Summary: BigQuery jobs.get updated status field.',
      },
    ];
    const diff = {
      api: 'bigquery.v2',
      extracted_methods: ['jobs.get'],
      target_paths: ['schemas.job.properties.status.type'],
    };
    const [isDup] = isDuplicateDiff(diff, history);
    expect(isDup).toBe(false);
  });

  it('does not suppress rollbacks or distinct mutations with identical method/path metadata (47c5b7f9)', () => {
    const initialDiff = {
      api: 'bigquery.v2',
      added: [{ path: 'resources.jobs.methods.get.parameters.trace.type', value: 'string' }],
      removed: [],
      modified: [],
      extracted_methods: ['jobs.get'],
      target_paths: ['resources.jobs.methods.get.parameters.trace.type'],
    };
    const initialSig = computeDiffSignature(initialDiff);
    expect(initialSig).toBeTruthy();

    const history = [
      {
        slug: '2026-10-01-bigquery-v2',
        date: '2026-10-01',
        extracted_methods: ['jobs.get'],
        target_paths: ['resources.jobs.methods.get.parameters.trace.type'],
        diff_signature: initialSig,
        breaking: false,
      },
    ];

    // Rollback (removal) on the exact same method + path must NOT be suppressed
    const rollbackDiff = {
      api: 'bigquery.v2',
      added: [],
      removed: [{ path: 'resources.jobs.methods.get.parameters.trace.type', old_value: 'string' }],
      modified: [],
      is_breaking: true,
      extracted_methods: ['jobs.get'],
      target_paths: ['resources.jobs.methods.get.parameters.trace.type'],
    };
    expect(isDuplicateDiff(rollbackDiff, history)[0]).toBe(false);

    // Rollback against legacy history without diff_signature must also NOT be suppressed
    const legacyHistory = [
      {
        slug: '2026-10-01-bigquery-v2',
        date: '2026-10-01',
        extracted_methods: ['jobs.get'],
        target_paths: ['resources.jobs.methods.get.parameters.trace.type'],
        breaking: false,
      },
    ];
    expect(isDuplicateDiff(rollbackDiff, legacyHistory)[0]).toBe(false);

    // Exact same diff signature IS suppressed
    expect(isDuplicateDiff(initialDiff, history)[0]).toBe(true);
  });
});

describe('callWithRetry and isRetryableGeminiError (ba992b7f)', () => {
  it('identifies transient status codes and network errors as retryable', () => {
    expect(isRetryableGeminiError({ status: 429, message: 'Too Many Requests' })).toBe(true);
    expect(isRetryableGeminiError({ status: 503, message: 'Service Unavailable' })).toBe(true);
    expect(isRetryableGeminiError({ code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' })).toBe(true);
    expect(isRetryableGeminiError({ status: 400, message: 'Invalid argument' })).toBe(false);
  });

  it('retries transient failures and succeeds, while failing fast on 400', async () => {
    const transientFn = vi
      .fn()
      .mockRejectedValueOnce({ status: 503, message: 'UNAVAILABLE' })
      .mockResolvedValueOnce('ok');

    const res = await callWithRetry(transientFn, { maxRetries: 2, baseDelayMs: 1 });
    expect(res).toBe('ok');
    expect(transientFn).toHaveBeenCalledTimes(2);

    const badReqFn = vi.fn().mockRejectedValue({ status: 400, message: 'Bad Request' });
    await expect(callWithRetry(badReqFn, { maxRetries: 2, baseDelayMs: 1 })).rejects.toMatchObject({
      status: 400,
    });
    expect(badReqFn).toHaveBeenCalledTimes(1);
  });
});

describe('parseModelJson', () => {
  it('parses clean JSON objects correctly', () => {
    const raw = '{"api": "bigquery.v2", "interesting_score": 7, "breaking": false}';
    const parsed = parseModelJson(raw);
    expect(parsed).toEqual({
      api: 'bigquery.v2',
      interesting_score: 7,
      breaking: false,
    });
  });

  it('strips markdown ```json ... ``` fences (5d5d4406)', () => {
    const raw = '```json\n{\n  "api": "bigquery.v2",\n  "interesting_score": 9,\n  "breaking": true\n}\n```';
    const parsed = parseModelJson(raw);
    expect(parsed.api).toBe('bigquery.v2');
    expect(parsed.interesting_score).toBe(9);
    expect(parsed.breaking).toBe(true);
  });

  it('strips plain ``` ... ``` fences without json tag', () => {
    const raw = '```\n{\n  "api": "storage.v1",\n  "interesting_score": 4\n}\n```';
    const parsed = parseModelJson(raw);
    expect(parsed.api).toBe('storage.v1');
    expect(parsed.interesting_score).toBe(4);
  });

  it('throws on invalid JSON syntax', () => {
    const raw = '```json\n{ not valid json }\n```';
    expect(() => parseModelJson(raw)).toThrow();
  });
});

describe('runDiffToFeed failure handling', () => {
  it('throws when LLM analysis returns null for a non-duplicate diff', async () => {
    const fakeDiff = {
      api: 'bigquery.v2',
      added: [{ path: 'schemas.Job.properties.foo.type', value: 'string' }],
      removed: [],
      modified: [],
      extracted_methods: [],
      target_paths: ['schemas.job.properties.foo.type'],
    };

    await expect(
      runDiffToFeed({
        date: '2026-12-06',
        extractDiffsFn: () => [fakeDiff],
        getRecentFeedEntriesFn: () => [null, []],
        analyzeFn: async () => null,
        writeInsightsFn: () => [],
      })
    ).rejects.toThrow('LLM analysis failed for 1 API(s): bigquery.v2');
  });

  it('buildPromptDiffPayload strips target_paths, caps extracted_methods, and deduplicates _stats (f58186a6)', () => {
    const manyMethods = Array.from({ length: 75 }, (_, i) => `svc.res.m${i}`);
    const manyPaths = Array.from({ length: 500 }, (_, i) => `schemas.S${i}.properties.p.type`);
    const payload = buildPromptDiffPayload({
      api: 'bigtableadmin.v2',
      is_breaking: true,
      breaking_reasons: ['Removed method m0'],
      added: [],
      removed: [],
      modified: [],
      extracted_methods: manyMethods,
      target_paths: manyPaths,
      _stats: {
        added_count: 10,
        removed_count: 20,
        modified_count: 30,
        description_only_modified: 5,
        is_breaking: true,
        breaking_reasons: ['Removed method m0'],
      },
    });

    expect(payload).not.toHaveProperty('target_paths');
    expect(payload.extracted_methods).toHaveLength(50);
    expect(payload.extracted_methods_truncated_count).toBe(25);
    expect(payload._stats).toEqual({
      added_count: 10,
      removed_count: 20,
      modified_count: 30,
      description_only_modified: 5,
    });
    expect(payload.breaking_reasons).toEqual(['Removed method m0']);
  });

  it('preserves original camelCase casing for extracted_methods and target_paths in runDiffToFeed (5ae57c8c)', async () => {
    const fakeDiff = {
      api: 'aiplatform.v1beta1',
      added: [{ path: 'schemas.ReasoningEngine.properties.displayName.type', value: 'string' }],
      removed: [],
      modified: [],
      extracted_methods: ['projects.locations.reasoningEngines.sessions.compact'],
      target_paths: ['schemas.ReasoningEngine.properties.displayName.type'],
    };

    let capturedInsights: any[] = [];
    await runDiffToFeed({
      date: '2026-12-16',
      extractDiffsFn: () => [fakeDiff],
      getRecentFeedEntriesFn: () => [null, []],
      analyzeFn: async () => ({
        api: 'aiplatform.v1beta1',
        title: 'Vertex AI ReasoningEngine update',
        summary: 'Added displayName and compact.',
        details: 'Details.',
        impact: 'medium',
        breaking: false,
        tags: ['Vertex AI'],
        interesting_score: 6,
      }),
      writeInsightsFn: (insights) => {
        capturedInsights = insights;
        return ['2026-12-16-aiplatform-v1beta1'];
      },
    });

    expect(capturedInsights).toHaveLength(1);
    expect(capturedInsights[0].extracted_methods).toEqual([
      'projects.locations.reasoningEngines.sessions.compact',
    ]);
    expect(capturedInsights[0].target_paths).toEqual([
      'schemas.ReasoningEngine.properties.displayName.type',
    ]);
  });
});

