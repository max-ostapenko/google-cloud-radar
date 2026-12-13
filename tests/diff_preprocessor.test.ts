import { describe, it, expect } from 'vitest';
import * as diff_preprocessor from '../scripts/diff_preprocessor.ts';

describe('Diff Preprocessor', () => {
  it('build_structured_diff ignores noise only changes', () => {
    const old = {
      revision: '1',
      etag: 'old',
      resources: {
        jobs: {
          methods: {
            get: {
              description: 'Get a job.',
              httpMethod: 'GET',
            },
          },
        },
      },
    };
    const next = {
      revision: '2',
      etag: 'new',
      resources: {
        jobs: {
          methods: {
            get: {
              description: 'Get a job.',
              httpMethod: 'GET',
            },
          },
        },
      },
    };

    const result = diff_preprocessor.buildStructuredDiff(
      'bigquery.v2.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );

    expect(result).toBeNull();
  });

  it('build_structured_diff groups added removed and modified paths', () => {
    const old = {
      revision: '1',
      resources: {
        jobs: {
          methods: {
            get: {
              httpMethod: 'GET',
              parameters: {
                jobId: { type: 'string' },
                oldFlag: { type: 'boolean' },
              },
            },
          },
        },
      },
    };
    const next = {
      revision: '2',
      resources: {
        jobs: {
          methods: {
            get: {
              httpMethod: 'POST',
              parameters: {
                jobId: { type: 'string' },
                newFlag: { type: 'boolean' },
              },
            },
          },
        },
      },
    };

    const result = diff_preprocessor.buildStructuredDiff(
      'bigquery.v2.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );

    expect(result).not.toBeNull();
    expect(result!.api).toBe('bigquery.v2');
    expect(result!.added).toEqual([
      {
        path: 'resources.jobs.methods.get.parameters.newFlag.type',
        value: 'boolean',
      },
    ]);
    expect(result!.removed).toEqual([
      {
        path: 'resources.jobs.methods.get.parameters.oldFlag.type',
        old_value: 'boolean',
      },
    ]);
    expect(result!.modified).toEqual([
      {
        path: 'resources.jobs.methods.get.httpMethod',
        old: 'GET',
        new: 'POST',
      },
    ]);
    expect(result!._stats.added_count).toBe(1);
    expect(result!._stats.removed_count).toBe(1);
    expect(result!._stats.modified_count).toBe(1);
    expect(result!._stats.description_only_modified).toBe(0);
    expect(result!._stats.is_breaking).toBe(true);
    expect(result!.is_breaking).toBe(true);
  });

  it('build_structured_diff ignores whole document deletion or sweeps', () => {
    const resources: Record<string, any> = {};
    for (let i = 0; i < 50; i++) {
      resources[`res_${i}`] = { methods: { get: { httpMethod: 'GET' } } };
    }
    const old = {
      name: 'libraryagent',
      version: 'v1',
      resources,
    };

    const resDeleted = diff_preprocessor.buildStructuredDiff(
      'libraryagent.v1.json',
      JSON.stringify(old),
      ''
    );
    expect(resDeleted).toBeNull();

    const newGutted = { name: 'libraryagent' };
    const resGutted = diff_preprocessor.buildStructuredDiff(
      'libraryagent.v1.json',
      JSON.stringify(old),
      JSON.stringify(newGutted)
    );
    expect(resGutted).toBeNull();
  });

  it('detect_breaking_changes identifies removed properties and methods', () => {
    const old = {
      resources: {
        datasets: {
          methods: {
            delete: {
              httpMethod: 'DELETE',
              parameters: {
                datasetId: { type: 'string' },
                deleteContents: {
                  type: 'boolean',
                  required: false,
                },
              },
            },
            legacyMethod: {
              httpMethod: 'POST',
            },
          },
        },
      },
      schemas: {
        Dataset: {
          properties: {
            id: { type: 'string' },
            removedField: { type: 'string' },
            typeMutatedField: { type: 'array' },
          },
        },
      },
    };

    const next = {
      resources: {
        datasets: {
          methods: {
            delete: {
              httpMethod: 'DELETE',
              parameters: {
                datasetId: { type: 'string', required: true },
              },
            },
            newMethod: {
              httpMethod: 'GET',
            },
          },
        },
      },
      schemas: {
        Dataset: {
          properties: {
            id: { type: 'string' },
            typeMutatedField: { type: 'object' },
            newField: { type: 'string' },
          },
        },
      },
    };

    const result = diff_preprocessor.buildStructuredDiff(
      'bigquery.v2.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );

    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(true);
    const reasons = result!.breaking_reasons;

    expect(reasons.some((r: string) => r.includes("Removed API method 'legacyMethod'"))).toBe(true);
    expect(reasons.some((r: string) => r.includes("Removed parameter 'deleteContents'"))).toBe(true);
    expect(reasons.some((r: string) => r.includes("Removed property 'removedField'"))).toBe(true);
    expect(reasons.some((r: string) => r.includes("changed type from 'array' to 'object'"))).toBe(true);
    expect(reasons.some((r: string) => r.includes('was changed to strictly required'))).toBe(true);
  });

  it('detect_breaking_changes false for pure additions', () => {
    const old = {
      resources: {
        jobs: {
          methods: {
            query: {
              httpMethod: 'POST',
              parameters: {
                projectId: { type: 'string' },
              },
            },
          },
        },
      },
      schemas: {
        Job: {
          properties: {
            id: { type: 'string' },
          },
        },
      },
    };

    const next = {
      resources: {
        jobs: {
          methods: {
            query: {
              httpMethod: 'POST',
              parameters: {
                projectId: { type: 'string' },
                newOptionalParam: {
                  type: 'boolean',
                  required: false,
                },
              },
            },
            newExtraMethod: {
              httpMethod: 'GET',
            },
          },
        },
      },
      schemas: {
        Job: {
          properties: {
            id: { type: 'string' },
            newResponseField: { type: 'string' },
          },
        },
      },
    };

    const result = diff_preprocessor.buildStructuredDiff(
      'bigquery.v2.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );

    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(false);
    expect(result!.breaking_reasons).toEqual([]);
  });

  it('parameter enum removal flags breaking change', () => {
    const old = {
      resources: {
        jobs: {
          methods: {
            list: {
              httpMethod: 'GET',
              parameters: {
                projection: {
                  type: 'string',
                  enum: ['full', 'minimal'],
                },
              },
            },
          },
        },
      },
    };
    const next = {
      resources: {
        jobs: {
          methods: {
            list: {
              httpMethod: 'GET',
              parameters: {
                projection: {
                  type: 'string',
                  enum: ['full'],
                },
              },
            },
          },
        },
      },
    };

    const result = diff_preprocessor.buildStructuredDiff(
      'bigquery.v2.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );

    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(true);
    expect(result!._stats.is_breaking).toBe(true);
    const expectedReason = "Removed enum value 'minimal' from parameter 'projection'";
    expect(result!.breaking_reasons).toContain(expectedReason);
    expect(result!._stats.breaking_reasons).toContain(expectedReason);
  });

  it('parameter enum addition is non breaking', () => {
    const old = {
      resources: {
        jobs: {
          methods: {
            list: {
              httpMethod: 'GET',
              parameters: {
                projection: {
                  type: 'string',
                  enum: ['full'],
                },
              },
            },
          },
        },
      },
    };
    const next = {
      resources: {
        jobs: {
          methods: {
            list: {
              httpMethod: 'GET',
              parameters: {
                projection: {
                  type: 'string',
                  enum: ['full', 'minimal'],
                },
              },
            },
          },
        },
      },
    };

    const result = diff_preprocessor.buildStructuredDiff(
      'bigquery.v2.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );

    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(false);
    expect(result!.breaking_reasons).toEqual([]);
  });

  it('parameter default modification flags breaking change', () => {
    const old = {
      resources: {
        jobs: {
          methods: {
            list: {
              httpMethod: 'GET',
              parameters: {
                maxResults: {
                  type: 'integer',
                  default: '100',
                },
              },
            },
          },
        },
      },
    };
    const next = {
      resources: {
        jobs: {
          methods: {
            list: {
              httpMethod: 'GET',
              parameters: {
                maxResults: {
                  type: 'integer',
                  default: '50',
                },
              },
            },
          },
        },
      },
    };

    const result = diff_preprocessor.buildStructuredDiff(
      'bigquery.v2.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );

    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(true);
    const expectedReason = "Default value for parameter 'maxResults' changed from '100' to '50'";
    expect(result!.breaking_reasons).toContain(expectedReason);
  });

  it('parameter default removal flags breaking change', () => {
    const old = {
      resources: {
        jobs: {
          methods: {
            list: {
              httpMethod: 'GET',
              parameters: {
                maxResults: {
                  type: 'integer',
                  default: '100',
                },
              },
            },
          },
        },
      },
    };
    const next = {
      resources: {
        jobs: {
          methods: {
            list: {
              httpMethod: 'GET',
              parameters: {
                maxResults: {
                  type: 'integer',
                },
              },
            },
          },
        },
      },
    };

    const result = diff_preprocessor.buildStructuredDiff(
      'bigquery.v2.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );

    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(true);
    const expectedReason = "Default value for parameter 'maxResults' was removed";
    expect(result!.breaking_reasons).toContain(expectedReason);
  });

  it('schema property enum or default change does not trigger parameter breaking', () => {
    const old = {
      schemas: {
        JobConfig: {
          properties: {
            state: {
              type: 'string',
              enum: ['PENDING', 'RUNNING'],
              default: 'PENDING',
            },
          },
        },
      },
    };
    const next = {
      schemas: {
        JobConfig: {
          properties: {
            state: {
              type: 'string',
              enum: ['PENDING'],
              default: 'RUNNING',
            },
          },
        },
      },
    };

    const result = diff_preprocessor.buildStructuredDiff(
      'bigquery.v2.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );

    if (result !== null) {
      expect(result.breaking_reasons).not.toContain("Removed enum value 'RUNNING' from parameter 'state'");
      expect(result.breaking_reasons.some((r: string) => r.includes("parameter 'state'"))).toBe(false);
    }
  });

  it('getFileContentAtRef reads large files without ENOBUFS and handles non-existent paths', () => {
    expect(diff_preprocessor.MAX_GIT_BUFFER).toBeGreaterThanOrEqual(50 * 1024 * 1024);

    // Non-existent path returns empty string
    const missing = diff_preprocessor.getFileContentAtRef('HEAD', 'discoveries/nonexistent_file_xyz.json');
    expect(missing).toBe('');

    // Reading aiplatform.v1.json (3.7MB) should succeed without throwing ENOBUFS
    const content = diff_preprocessor.getFileContentAtRef('HEAD', 'discoveries/aiplatform.v1.json');
    expect(content.length).toBeGreaterThan(1024 * 1024);
  });

  it('detects parameter removal from root service definitions as breaking (2e7659ed)', () => {
    const old = {
      name: 'bigquery',
      version: 'v2',
      parameters: {
        alt: { type: 'string', description: 'Data format for the response.' },
        quotaUser: { type: 'string', description: 'Available to use for quota purposes.' },
      },
    };
    const next = {
      name: 'bigquery',
      version: 'v2',
      parameters: {
        alt: { type: 'string', description: 'Data format for the response.' },
      },
    };

    const result = diff_preprocessor.buildStructuredDiff(
      'bigquery.v2.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );

    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(true);
    expect(result!.breaking_reasons).toContain("Removed parameter 'quotaUser' from service");
  });

  describe('isNoisePath (f011a1d9)', () => {
    it('filters top-level document metadata', () => {
      expect(diff_preprocessor.isNoisePath('id')).toBe(true);
      expect(diff_preprocessor.isNoisePath('revision')).toBe(true);
      expect(diff_preprocessor.isNoisePath('etag')).toBe(true);
      expect(diff_preprocessor.isNoisePath('rootUrl')).toBe(true);
      expect(diff_preprocessor.isNoisePath('servicePath')).toBe(true);
      expect(diff_preprocessor.isNoisePath('endpoints[0].location')).toBe(true);
    });

    it('does NOT filter resource or schema properties named id', () => {
      expect(diff_preprocessor.isNoisePath('schemas.Job.properties.id')).toBe(false);
      expect(diff_preprocessor.isNoisePath('schemas.Dataset.properties.id.type')).toBe(false);
      expect(diff_preprocessor.isNoisePath('parameters.id')).toBe(false);
      expect(diff_preprocessor.isNoisePath('resources.tables.methods.get.parameters.tableId')).toBe(false);
    });
  });

  it('detects entire schema removal (77e1dd28)', () => {
    const old = {
      schemas: {
        Status: { type: 'object', properties: { code: { type: 'integer' } } },
        KeepMe: { type: 'string' },
      },
    };
    const next = {
      schemas: {
        KeepMe: { type: 'string' },
      },
    };
    const result = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );
    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(true);
    expect(result!.breaking_reasons).toContain("Removed schema 'Status'");
  });

  it('detects array item type and $ref mutations (c101333c)', () => {
    const old = {
      schemas: {
        Job: {
          properties: {
            tags: { type: 'array', items: { type: 'string' } },
            refs: { type: 'array', items: { $ref: 'OldRef' } },
          },
        },
      },
    };
    const next = {
      schemas: {
        Job: {
          properties: {
            tags: { type: 'array', items: { type: 'integer' } },
            refs: { type: 'array', items: { $ref: 'NewRef' } },
          },
        },
      },
    };
    const result = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );
    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(true);
    expect(result!.breaking_reasons).toContain(
      "Array property 'tags' in schema 'Job' changed item type from 'string' to 'integer'"
    );
    expect(result!.breaking_reasons).toContain(
      "Array property 'refs' in schema 'Job' changed item referenced type from 'OldRef' to 'NewRef'"
    );
  });

  it('detects OAuth2 scope removals (eb08f54e)', () => {
    const old = {
      auth: {
        oauth2: {
          scopes: {
            'https://www.googleapis.com/auth/cloud-platform': { description: 'Full access' },
            'https://www.googleapis.com/auth/readonly': { description: 'Read only' },
          },
        },
      },
    };
    const next = {
      auth: {
        oauth2: {
          scopes: {
            'https://www.googleapis.com/auth/cloud-platform': { description: 'Full access' },
          },
        },
      },
    };
    const result = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );
    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(true);
    expect(result!.breaking_reasons).toContain(
      "Removed OAuth2 scope 'https://www.googleapis.com/auth/readonly'"
    );
  });

  it('detects method request and response schema $ref changes (28516393)', () => {
    const old = {
      resources: {
        jobs: {
          methods: {
            insert: {
              httpMethod: 'POST',
              request: { $ref: 'JobV1' },
              response: { $ref: 'JobResponseV1' },
            },
          },
        },
      },
    };
    const next = {
      resources: {
        jobs: {
          methods: {
            insert: {
              httpMethod: 'POST',
              request: { $ref: 'JobV2' },
              response: { $ref: 'JobResponseV2' },
            },
          },
        },
      },
    };
    const result = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );
    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(true);
    expect(result!.breaking_reasons).toContain("Method 'insert' request schema changed from 'JobV1' to 'JobV2'");
    expect(result!.breaking_reasons).toContain(
      "Method 'insert' response schema changed from 'JobResponseV1' to 'JobResponseV2'"
    );
  });

  it('detects method parameter type, location, format, and repeated changes (813ac203)', () => {
    const old = {
      resources: {
        jobs: {
          methods: {
            list: {
              httpMethod: 'GET',
              parameters: {
                limit: { type: 'string', location: 'query', format: 'int32', repeated: false },
              },
            },
          },
        },
      },
    };
    const next = {
      resources: {
        jobs: {
          methods: {
            list: {
              httpMethod: 'GET',
              parameters: {
                limit: { type: 'integer', location: 'path', format: 'int64', repeated: true },
              },
            },
          },
        },
      },
    };
    const result = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );
    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(true);
    expect(result!.breaking_reasons).toContain("Parameter 'limit' changed type from 'string' to 'integer'");
    expect(result!.breaking_reasons).toContain("Parameter 'limit' changed location from 'query' to 'path'");
    expect(result!.breaking_reasons).toContain("Parameter 'limit' changed format from 'int32' to 'int64'");
    expect(result!.breaking_reasons).toContain("Parameter 'limit' changed repeated from 'false' to 'true'");
  });

  it('does not flag required parameters on a brand-new method as breaking (50fb807f)', () => {
    const old = {
      resources: {
        jobs: {
          methods: {
            list: { httpMethod: 'GET' },
          },
        },
      },
    };
    const next = {
      resources: {
        jobs: {
          methods: {
            list: { httpMethod: 'GET' },
            create: {
              httpMethod: 'POST',
              parameters: {
                parent: { type: 'string', required: true, location: 'path' },
              },
            },
          },
        },
      },
    };
    const result = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );
    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(false);
    expect(result!.breaking_reasons).toEqual([]);
  });

  it('flags new required parameter added to an existing method as breaking', () => {
    const old = {
      resources: {
        jobs: {
          methods: {
            list: {
              httpMethod: 'GET',
              parameters: { pageSize: { type: 'integer' } },
            },
          },
        },
      },
    };
    const next = {
      resources: {
        jobs: {
          methods: {
            list: {
              httpMethod: 'GET',
              parameters: {
                pageSize: { type: 'integer' },
                projectId: { type: 'string', required: true },
              },
            },
          },
        },
      },
    };
    const result = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );
    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(true);
    expect(result!.breaking_reasons).toContain("Parameter 'projectId' was changed to strictly required");
  });

  it('detects nested schema property removals, type changes, readOnly, and enum removals (ba3d3bec)', () => {
    const old = {
      schemas: {
        ParentSchema: {
          properties: {
            config: {
              type: 'object',
              properties: {
                removedNested: { type: 'string' },
                mutatedNested: { type: 'string' },
                lockedNested: { type: 'string', readOnly: false },
                mode: { type: 'string', enum: ['FAST', 'SAFE'] },
                itemsList: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
    };
    const next = {
      schemas: {
        ParentSchema: {
          properties: {
            config: {
              type: 'object',
              properties: {
                mutatedNested: { type: 'integer' },
                lockedNested: { type: 'string', readOnly: true },
                addedReadOnlyNested: { type: 'string', readOnly: true },
                mode: { type: 'string', enum: ['FAST'] },
                itemsList: { type: 'array', items: { type: 'integer' } },
              },
            },
          },
        },
      },
    };

    const result = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );

    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(true);
    expect(result!.breaking_reasons).toContain("Removed property 'config.removedNested' from schema 'ParentSchema'");
    expect(result!.breaking_reasons).toContain(
      "Property 'config.mutatedNested' in schema 'ParentSchema' changed type from 'string' to 'integer'"
    );
    expect(result!.breaking_reasons).toContain(
      "Property 'config.lockedNested' in schema 'ParentSchema' was made read-only / immutable"
    );
    expect(result!.breaking_reasons).not.toContain(
      "Property 'config.addedReadOnlyNested' in schema 'ParentSchema' was made read-only / immutable"
    );
    expect(result!.breaking_reasons).toContain(
      "Removed enum value 'SAFE' from schema property 'config.mode (schema: ParentSchema)'"
    );
    expect(result!.breaking_reasons).toContain(
      "Array property 'config.itemsList' in schema 'ParentSchema' changed item type from 'string' to 'integer'"
    );
  });

  it('flags schema property required=true additions/mutations on existing schemas only (b8d1b75a)', () => {
    const old = {
      schemas: {
        ExistingRequest: {
          properties: {
            existingOpt: { type: 'string', required: false },
          },
        },
      },
    };
    const next = {
      schemas: {
        ExistingRequest: {
          properties: {
            existingOpt: { type: 'string', required: true },
            newlyRequired: { type: 'string', required: true },
          },
        },
        BrandNewRequest: {
          properties: {
            id: { type: 'string', required: true },
          },
        },
      },
    };

    const result = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );

    expect(result).not.toBeNull();
    expect(result!.is_breaking).toBe(true);
    expect(result!.breaking_reasons).toContain(
      "Property 'existingOpt' in schema 'ExistingRequest' was changed to strictly required"
    );
    expect(result!.breaking_reasons).toContain(
      "Property 'newlyRequired' in schema 'ExistingRequest' was changed to strictly required"
    );
    expect(
      result!.breaking_reasons.some((r: string) => r.includes('BrandNewRequest'))
    ).toBe(false);
  });

  it('prioritizes method/parameter paths above lower-signal paths when capping at MAX_ENTRIES_PER_CATEGORY (74154f28)', () => {
    const oldProps: Record<string, any> = {};
    const nextProps: Record<string, any> = {};
    for (let i = 0; i < 70; i++) {
      const name = `aaaField${String(i).padStart(2, '0')}`;
      nextProps[name] = { format: 'custom', deprecated: false };
    }
    const old = {
      resources: {
        jobs: {
          methods: {
            query: {
              httpMethod: 'POST',
              parameters: { keep: { type: 'string' } },
            },
          },
        },
      },
      schemas: {
        BigSchema: { properties: oldProps },
      },
    };
    const next = {
      resources: {
        jobs: {
          methods: {
            query: {
              httpMethod: 'POST',
              parameters: {
                keep: { type: 'string' },
                zzzMandatory: { type: 'string', required: true },
              },
            },
          },
        },
      },
      schemas: {
        BigSchema: { properties: nextProps },
      },
    };

    const result = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );

    expect(result).not.toBeNull();
    expect(result!.added.length).toBe(diff_preprocessor.MAX_ENTRIES_PER_CATEGORY);
    expect(
      result!.added.some(
        (e: any) => e.path === 'resources.jobs.methods.query.parameters.zzzMandatory.required'
      )
    ).toBe(true);
  });

  it('does not flag newly added readOnly properties as breaking, while flagging existing properties made readOnly', () => {
    const old = {
      schemas: {
        Resource: {
          properties: {
            existingProp: { type: 'string' },
          },
        },
      },
    };
    const nextWithNewReadOnly = {
      schemas: {
        Resource: {
          properties: {
            existingProp: { type: 'string' },
            newOutputOnlyProp: { type: 'string', readOnly: true },
          },
        },
      },
    };
    const res1 = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(nextWithNewReadOnly)
    );
    expect(res1).not.toBeNull();
    expect(res1!.is_breaking).toBe(false);
    expect(res1!.breaking_reasons).toEqual([]);

    const nextWithExistingReadOnly = {
      schemas: {
        Resource: {
          properties: {
            existingProp: { type: 'string', readOnly: true },
          },
        },
      },
    };
    const res2 = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(nextWithExistingReadOnly)
    );
    expect(res2).not.toBeNull();
    expect(res2!.is_breaking).toBe(true);
    expect(res2!.breaking_reasons).toContain(
      "Property 'existingProp' in schema 'Resource' was made read-only / immutable"
    );
  });

  it('detects AIP-203 description tightenings while still filtering pure prose edits', () => {
    const old = {
      schemas: {
        Job: {
          properties: {
            name: { type: 'string', description: 'Optional. The job name.' },
            region: { type: 'string', description: 'The region.' },
            proseOnly: { type: 'string', description: 'Old prose.' },
          },
        },
      },
      resources: {
        jobs: {
          methods: {
            create: {
              httpMethod: 'POST',
              parameters: {
                parent: { type: 'string', description: 'Optional. Parent path.' },
              },
            },
          },
        },
      },
    };
    const nextBreaking = {
      schemas: {
        Job: {
          properties: {
            name: { type: 'string', description: 'Required. Immutable. The job name.' },
            region: { type: 'string', description: 'Output only. The region.' },
            proseOnly: { type: 'string', description: 'Updated prose.' },
            brandNew: { type: 'string', description: 'Required. Brand new field.' },
          },
        },
      },
      resources: {
        jobs: {
          methods: {
            create: {
              httpMethod: 'POST',
              parameters: {
                parent: { type: 'string', description: 'Required. Parent path.' },
              },
            },
          },
        },
      },
    };

    const resBreaking = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(nextBreaking)
    );
    expect(resBreaking).not.toBeNull();
    expect(resBreaking!.is_breaking).toBe(true);
    expect(resBreaking!.breaking_reasons).toContain(
      "Property 'name' in schema 'Job' became Required (AIP-203)"
    );
    expect(resBreaking!.breaking_reasons).toContain(
      "Property 'name' in schema 'Job' became Immutable (AIP-203)"
    );
    expect(resBreaking!.breaking_reasons).toContain(
      "Property 'region' in schema 'Job' became Output only (AIP-203)"
    );
    expect(resBreaking!.breaking_reasons).toContain(
      "Parameter 'parent' on 'jobs.create' became Required (AIP-203)"
    );
    expect(resBreaking!.breaking_reasons).toContain(
      "Property 'brandNew' in schema 'Job' became Required (AIP-203)"
    );
    expect(
      resBreaking!.modified.some((m: any) => m.path.includes('proseOnly'))
    ).toBe(false);

    // Pure prose edit (even containing the word "required" mid-sentence) is still filtered out
    const nextProseOnly = {
      ...old,
      schemas: {
        Job: {
          properties: {
            ...old.schemas.Job.properties,
            proseOnly: { type: 'string', description: 'This field is not required.' },
          },
        },
      },
    };
    const resProse = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(nextProseOnly)
    );
    expect(resProse).toBeNull();
  });

  it('detects enum removals on large schemas in linear time without quadratic scans', () => {
    const oldProps: Record<string, any> = {};
    const nextProps: Record<string, any> = {};
    for (let i = 0; i < 600; i++) {
      oldProps[`field${i}`] = { type: 'string', enum: ['A', 'B', 'C'] };
      nextProps[`field${i}`] = { type: 'string', enum: ['A', 'B', 'C'] };
    }
    // Remove one enum value from field0
    nextProps.field0 = { type: 'string', enum: ['A', 'B'] };

    const old = { schemas: { HugeSchema: { properties: oldProps } } };
    const next = { schemas: { HugeSchema: { properties: nextProps } } };

    const start = performance.now();
    const res = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );
    const elapsedMs = performance.now() - start;

    expect(res).not.toBeNull();
    expect(res!.is_breaking).toBe(true);
    expect(res!.breaking_reasons).toContain(
      "Removed enum value 'C' from schema property 'field0 (schema: HugeSchema)'"
    );
    expect(elapsedMs).toBeLessThan(500);
  });

  it('flags newly added Required fields (period, colon, bracket) on existing schemas/methods while ignoring brand-new schemas and new Output only fields', () => {
    const old = {
      schemas: {
        ExistingRequest: {
          properties: {
            keep: { type: 'string' },
          },
        },
      },
      resources: {
        jobs: {
          methods: {
            list: {
              httpMethod: 'GET',
              parameters: {
                pageSize: { type: 'integer', description: 'Optional. Page size.' },
              },
            },
          },
        },
      },
    };
    const next = {
      schemas: {
        ExistingRequest: {
          properties: {
            keep: { type: 'string' },
            newReqColon: { type: 'string', description: 'Required: Must be provided.' },
            newReqBracket: { type: 'string', description: '[Required] Another required field.' },
            newOutputOnly: { type: 'string', description: 'Output only. Server assigned.' },
          },
        },
        BrandNewSchema: {
          properties: {
            fieldA: { type: 'string', description: 'Required. Only required on new schema.' },
          },
        },
      },
      resources: {
        jobs: {
          methods: {
            list: {
              httpMethod: 'GET',
              parameters: {
                pageSize: { type: 'integer', description: 'Optional. Page size.' },
                tenantId: { type: 'string', description: 'Required: Tenant identifier.' },
              },
            },
          },
        },
      },
    };

    const res = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );
    expect(res).not.toBeNull();
    expect(res!.is_breaking).toBe(true);
    expect(res!.breaking_reasons).toContain(
      "Property 'newReqColon' in schema 'ExistingRequest' became Required (AIP-203)"
    );
    expect(res!.breaking_reasons).toContain(
      "Property 'newReqBracket' in schema 'ExistingRequest' became Required (AIP-203)"
    );
    expect(res!.breaking_reasons).toContain(
      "Parameter 'tenantId' on 'jobs.list' became Required (AIP-203)"
    );
    expect(res!.breaking_reasons.some((r: string) => r.includes('newOutputOnly'))).toBe(false);
    expect(res!.breaking_reasons.some((r: string) => r.includes('BrandNewSchema'))).toBe(false);
  });

  it('handles resources.schemas method parameters and schema properties named methods without collisions (72940507)', () => {
    const old = {
      schemas: {
        AuthConfig: {
          properties: {
            keep: { type: 'string' },
            methods: {
              type: 'array',
              items: { type: 'string' },
            },
          },
        },
      },
      resources: {
        schemas: {
          methods: {
            get: {
              httpMethod: 'GET',
              parameters: {
                schemaId: { type: 'string', repeated: true },
                filter: { type: 'string' },
              },
            },
          },
        },
      },
    };
    const next = {
      schemas: {
        AuthConfig: {
          properties: {
            keep: { type: 'string' },
          },
        },
      },
      resources: {
        schemas: {
          methods: {
            get: {
              httpMethod: 'GET',
              parameters: {
                schemaId: { type: 'string' },
              },
            },
          },
        },
      },
    };

    const res = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );
    expect(res).not.toBeNull();
    expect(res!.is_breaking).toBe(true);
    expect(res!.breaking_reasons).toContain("Removed parameter 'filter' from method");
    expect(res!.breaking_reasons).toContain("Parameter 'schemaId' is no longer repeated");
    expect(res!.breaking_reasons).toContain("Removed property 'methods' from schema 'AuthConfig'");
    expect(res!.breaking_reasons.some((r: string) => r.includes('Removed API method'))).toBe(false);
  });

  it('detects type<->$ref swaps, format removals/modifications, and array item swaps without false property removals (72940507)', () => {
    const old = {
      schemas: {
        ItemRecord: {
          properties: {
            payload: { type: 'string' },
            refPayload: { $ref: 'LegacyBox' },
            createdAt: { type: 'string', format: 'google-datetime' },
            updatedAt: { type: 'string', format: 'google-datetime' },
            tags: { type: 'array', items: { type: 'string' } },
            codes: { type: 'array', items: { type: 'string', format: 'byte' } },
          },
        },
      },
    };
    const next = {
      schemas: {
        ItemRecord: {
          properties: {
            payload: { $ref: 'NewPayload' },
            refPayload: { type: 'object' },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string', format: 'date-time' },
            tags: { type: 'array', items: { $ref: 'TagObj' } },
            codes: { type: 'array', items: { type: 'string', format: 'int64' } },
          },
        },
      },
    };

    const res = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );
    expect(res).not.toBeNull();
    expect(res!.is_breaking).toBe(true);
    expect(res!.breaking_reasons).toContain(
      "Property 'payload' in schema 'ItemRecord' changed type from 'string' to referenced type 'NewPayload'"
    );
    expect(res!.breaking_reasons).toContain(
      "Property 'refPayload' in schema 'ItemRecord' changed referenced type from 'LegacyBox' to 'object'"
    );
    expect(res!.breaking_reasons).toContain(
      "Property 'createdAt' in schema 'ItemRecord' removed format 'google-datetime'"
    );
    expect(res!.breaking_reasons).toContain(
      "Property 'updatedAt' in schema 'ItemRecord' changed format from 'google-datetime' to 'date-time'"
    );
    expect(res!.breaking_reasons).toContain(
      "Array property 'tags' in schema 'ItemRecord' changed item type from 'string' to referenced type 'TagObj'"
    );
    expect(res!.breaking_reasons).toContain(
      "Array property 'codes' in schema 'ItemRecord' changed item format from 'byte' to 'int64'"
    );
    expect(res!.breaking_reasons.some((r: string) => r.startsWith('Removed property'))).toBe(false);
  });

  it('detects additionalProperties map value breaking changes and method-level OAuth2 scope removals without reorder false positives (95d29ba9)', () => {
    const old = {
      schemas: {
        ConfigMap: {
          properties: {
            labels: {
              type: 'object',
              additionalProperties: { type: 'string' },
            },
            metadata: {
              type: 'object',
              additionalProperties: { $ref: 'OldMeta' },
            },
          },
        },
      },
      resources: {
        items: {
          methods: {
            get: {
              httpMethod: 'GET',
              scopes: ['https://www.googleapis.com/auth/cloud-platform', 'https://www.googleapis.com/auth/legacy'],
            },
            list: {
              httpMethod: 'GET',
              scopes: ['https://www.googleapis.com/auth/cloud-platform'],
            },
          },
        },
      },
    };

    const next = {
      schemas: {
        ConfigMap: {
          properties: {
            labels: {
              type: 'object',
              additionalProperties: { type: 'integer' },
            },
            metadata: {
              type: 'object',
              additionalProperties: {},
            },
          },
        },
      },
      resources: {
        items: {
          methods: {
            get: {
              httpMethod: 'GET',
              scopes: ['https://www.googleapis.com/auth/cloud-platform'],
            },
            list: {
              httpMethod: 'GET',
              // Prepended new scope without removing existing scope -> NOT breaking
              scopes: ['https://www.googleapis.com/auth/extra', 'https://www.googleapis.com/auth/cloud-platform'],
            },
          },
        },
      },
    };

    const res = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(old),
      JSON.stringify(next)
    );
    expect(res).not.toBeNull();
    expect(res!.is_breaking).toBe(true);
    expect(res!.breaking_reasons).toContain(
      "Property 'labels.additionalProperties' in schema 'ConfigMap' changed type from 'string' to 'integer'"
    );
    expect(res!.breaking_reasons).toContain(
      "Removed property 'metadata.additionalProperties' from schema 'ConfigMap'"
    );
    expect(res!.breaking_reasons).toContain(
      "Removed OAuth2 scope 'https://www.googleapis.com/auth/legacy' from method 'get'"
    );
    expect(res!.breaking_reasons.some((r: string) => r.includes("from method 'list'"))).toBe(false);
  });

  it('computes uncapped diff_signature across changes beyond MAX_ENTRIES_PER_CATEGORY (4ed1d853)', () => {
    const baseProps: Record<string, any> = {};
    for (let i = 0; i < 65; i++) {
      baseProps[`prop_${String(i).padStart(2, '0')}`] = { type: 'string' };
    }
    const oldDoc = { schemas: { BigSchema: { properties: baseProps } } };
    const nextDocA = {
      schemas: {
        BigSchema: {
          properties: {
            ...baseProps,
            prop_64: { type: 'integer' },
          },
        },
      },
    };
    const nextDocB = {
      schemas: {
        BigSchema: {
          properties: {
            ...baseProps,
            prop_64: { type: 'boolean' },
          },
        },
      },
    };
    // Add 65 added properties so prop_64 modification/addition is beyond index 60 in added/modified
    const manyOld = { schemas: { BigSchema: { properties: { keep: { type: 'string' } } } } };
    const addedA: Record<string, any> = { keep: { type: 'string' } };
    const addedB: Record<string, any> = { keep: { type: 'string' } };
    for (let i = 0; i < 65; i++) {
      addedA[`field_${String(i).padStart(2, '0')}`] = { type: 'string' };
      addedB[`field_${String(i).padStart(2, '0')}`] = { type: i === 64 ? 'integer' : 'string' };
    }
    const diffA = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(manyOld),
      JSON.stringify({ schemas: { BigSchema: { properties: addedA } } })
    );
    const diffB = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(manyOld),
      JSON.stringify({ schemas: { BigSchema: { properties: addedB } } })
    );

    expect(diffA?.added).toHaveLength(60);
    expect(diffB?.added).toHaveLength(60);
    expect(diffA?.diff_signature).toBeTruthy();
    expect(diffB?.diff_signature).toBeTruthy();
    expect(diffA?.diff_signature).not.toBe(diffB?.diff_signature);

    // Also verify single-path modification beyond 60
    const modDiffA = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(oldDoc),
      JSON.stringify(nextDocA)
    );
    const modDiffB = diff_preprocessor.buildStructuredDiff(
      'test.v1.json',
      JSON.stringify(oldDoc),
      JSON.stringify(nextDocB)
    );
    expect(modDiffA?.diff_signature).not.toBe(modDiffB?.diff_signature);
  });

  it('extractMethodIdentifiersFromPaths scopes strictly to resources/methods and preserves camelCase (836ebf8a)', () => {
    const methods = diff_preprocessor.extractMethodIdentifiersFromPaths([
      'schemas.AuthPolicy.properties.methods.type',
      'resources.projects.resources.locations.resources.endpoints.methods.generateContent.description',
      'resources.methods.methods.get.httpMethod',
      'methods.discoveryCall.path',
    ]);

    expect(methods).toEqual([
      'discoveryCall',
      'methods.get',
      'projects.locations.endpoints.generateContent',
    ]);
  });

  it('attributes direct, transitive, and removed $ref schema edits to referencing RPC methods without cycling (836ebf8a)', () => {
    const leafA: any = {
      type: 'object',
      properties: {
        nested: { $ref: 'LeafSchema' },
        value: { type: 'string' },
      },
    };
    const cyclicDoc = {
      schemas: {
        LeafSchema: leafA,
        WrapperSchema: {
          type: 'object',
          properties: {
            leaf: { $ref: 'LeafSchema' },
          },
        },
        GenerateContentRequest: {
          type: 'object',
          properties: {
            wrapper: { $ref: 'WrapperSchema' },
          },
        },
      },
      resources: {
        projects: {
          resources: {
            locations: {
              resources: {
                endpoints: {
                  methods: {
                    generateContent: {
                      request: { $ref: 'GenerateContentRequest' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const viaHelper = diff_preprocessor.extractMethodsReferencingSchemas(
      cyclicDoc,
      new Set(['LeafSchema'])
    );
    expect(viaHelper).toEqual(['projects.locations.endpoints.generateContent']);

    const oldDoc = {
      schemas: {
        PredictPayload: {
          type: 'object',
          properties: {
            legacyField: { type: 'string' },
          },
        },
      },
      resources: {
        projects: {
          resources: {
            endpoints: {
              methods: {
                predict: {
                  request: { $ref: 'PredictPayload' },
                },
              },
            },
          },
        },
      },
    };
    const nextDoc = {
      schemas: {
        PredictPayload: {
          type: 'object',
          properties: {
            legacyField: { type: 'string' },
            cachedToken: { type: 'string' },
          },
        },
      },
      resources: oldDoc.resources,
    };

    const diff = diff_preprocessor.buildStructuredDiff(
      'aiplatform.v1.json',
      JSON.stringify(oldDoc),
      JSON.stringify(nextDoc)
    );
    expect(diff).not.toBeNull();
    expect(diff!.extracted_methods).toEqual(['projects.endpoints.predict']);
  });
});

