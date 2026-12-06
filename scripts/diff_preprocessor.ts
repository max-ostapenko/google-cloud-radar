/**
 * Pre-processes a git diff of discovery JSON documents into a clean, structured
 * representation per API — stripping noise and surfacing semantically meaningful
 * additions, removals, and modifications.
 *
 * The output feeds directly into the LLM prompt.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

// Top-level document metadata keys that carry no developer API surface value
export const ROOT_METADATA_KEYS = new Set([
  'id',
  'revision',
  'etag',
  'rootUrl',
  'servicePath',
  'batchPath',
  'baseUrl',
  'basePath',
  'documentationLink',
  'ownerDomain',
  'ownerName',
  'packagePath',
]);

// Volatile leaf-level properties that change every build without semantic API impact
export const LEAF_NOISE_KEYS = new Set([
  'revision',
  'etag',
]);

// Alias for backward compatibility
export const NOISE_KEYS = ROOT_METADATA_KEYS;

// Top-level path segments that are structural/infrastructure, not developer API surface
export const NOISE_PATH_PREFIXES = new Set(['endpoints']);

// Keys that are only descriptive, not structural
export const DESCRIPTION_ONLY_KEYS = new Set(['description', 'title']);

// Maximum number of change entries per category to send to the LLM
export const MAX_ENTRIES_PER_CATEGORY = 60;

// Maximum buffer for git commands (50MB) to handle large discovery files (e.g. Vertex AI, Discovery Engine)
export const MAX_GIT_BUFFER = 50 * 1024 * 1024;

export function getChangedDiscoveryFiles(baseRef: string, headRef = 'WORKTREE'): string[] {
  const isWorktree = !headRef || headRef === 'WORKTREE';
  const args = isWorktree
    ? ['diff', '--name-only', baseRef, '--', 'discoveries/']
    : ['diff', '--name-only', baseRef, headRef, '--', 'discoveries/'];

  try {
    const stdout = execFileSync('git', args, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'ignore'],
      maxBuffer: MAX_GIT_BUFFER,
    });
    const files = new Set(
      stdout
        .split('\n')
        .map((p) => p.trim())
        .filter((p) => p.endsWith('.json'))
    );

    if (isWorktree) {
      const untrackedStdout = execFileSync(
        'git',
        ['ls-files', '--others', '--exclude-standard', '--', 'discoveries/'],
        {
          encoding: 'utf-8',
          stdio: ['pipe', 'pipe', 'ignore'],
          maxBuffer: MAX_GIT_BUFFER,
        }
      );
      for (const line of untrackedStdout.split('\n')) {
        const p = line.trim();
        if (p.endsWith('.json')) {
          files.add(p);
        }
      }
    }

    return Array.from(files).sort();
  } catch (err: any) {
    console.warn(`git diff --name-only failed: ${err.message}`);
    return [];
  }
}

export function getFileContentAtRef(ref: string, filepath: string): string {
  if (!ref || ref === 'WORKTREE') {
    try {
      return fs.readFileSync(filepath, 'utf-8');
    } catch {
      return '';
    }
  }

  try {
    return execFileSync('git', ['show', `${ref}:${filepath}`], {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: MAX_GIT_BUFFER,
    });
  } catch (err: any) {
    const stderr = err.stderr ? err.stderr.toString() : '';
    // If the file simply did not exist at the ref (new file), git show returns exit code 128
    // with message containing "does not exist in"
    if (err.status === 128 && stderr.includes('does not exist in')) {
      return '';
    }
    console.warn(`git show ${ref}:${filepath} failed (status=${err.status}): ${err.message}\n${stderr}`);
    return '';
  }
}

export function flattenJson(obj: any, prefix = ''): Record<string, any> {
  const items: Record<string, any> = {};
  if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      const newKey = prefix ? `${prefix}.${k}` : k;
      if (v !== null && typeof v === 'object') {
        Object.assign(items, flattenJson(v, newKey));
      } else {
        items[newKey] = v;
      }
    }
  } else if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      const v = obj[i];
      const newKey = `${prefix}[${i}]`;
      if (v !== null && typeof v === 'object') {
        Object.assign(items, flattenJson(v, newKey));
      } else {
        items[newKey] = v;
      }
    }
  }
  return items;
}

export function isNoisePath(pathStr: string): boolean {
  const parts = pathStr.split('.');
  // Top-level document metadata root keys (e.g. revision, etag, rootUrl, or root id)
  if (parts.length === 1 && ROOT_METADATA_KEYS.has(parts[0])) {
    return true;
  }
  // If first segment is a document metadata prefix (excluding 'id' which can be a valid namespace)
  if (parts.length > 1 && ROOT_METADATA_KEYS.has(parts[0]) && parts[0] !== 'id') {
    return true;
  }
  // Top-level structural prefixes (e.g. endpoints[N].location — infra noise)
  const topSegment = parts[0].split('[')[0];
  if (NOISE_PATH_PREFIXES.has(topSegment)) {
    return true;
  }
  // Truly volatile build-artifact fields at leaf level (e.g. revision, etag)
  const leaf = parts[parts.length - 1].split('[')[0];
  if (LEAF_NOISE_KEYS.has(leaf)) {
    return true;
  }
  return false;
}

export function isDescriptionOnly(pathStr: string): boolean {
  const parts = pathStr.split('.');
  const leaf = parts[parts.length - 1].split('[')[0];
  return DESCRIPTION_ONLY_KEYS.has(leaf);
}

export interface ParsedSchemaPropertyPath {
  schemaName: string;
  propPath: string;
  propPrefix: string;
  attrParts: string[];
}

export function parseSchemaPropertyPath(parts: string[]): ParsedSchemaPropertyPath | null {
  const sIdx = parts.indexOf('schemas');
  if (sIdx === -1 || parts.length <= sIdx + 3 || parts[sIdx + 2] !== 'properties') {
    return null;
  }

  const schemaName = parts[sIdx + 1];
  const propSegments: string[] = [];
  let idx = sIdx + 2;
  let lastPropEndIdx = sIdx + 2;

  while (idx < parts.length) {
    if (parts[idx] === 'properties' && idx + 1 < parts.length) {
      propSegments.push(parts[idx + 1]);
      lastPropEndIdx = idx + 1;
      idx += 2;
      continue;
    }
    if (
      parts[idx] === 'items' &&
      idx + 2 < parts.length &&
      parts[idx + 1] === 'properties'
    ) {
      propSegments.push('items', parts[idx + 2]);
      lastPropEndIdx = idx + 2;
      idx += 3;
      continue;
    }
    break;
  }

  if (propSegments.length === 0) {
    return null;
  }

  return {
    schemaName,
    propPath: propSegments.join('.'),
    propPrefix: parts.slice(0, lastPropEndIdx + 1).join('.'),
    attrParts: parts.slice(lastPropEndIdx + 1),
  };
}

export type Aip203Marker = 'REQUIRED' | 'IMMUTABLE' | 'OUTPUT_ONLY';

const AIP203_LEADING_RE = /^(Required|Optional|Immutable|Output only|Input only|Identifier)\.\s*/i;

const AIP203_MARKER_LABELS: Record<Aip203Marker, string> = {
  REQUIRED: 'Required',
  IMMUTABLE: 'Immutable',
  OUTPUT_ONLY: 'Output only',
};

export function extractAip203Markers(description: unknown): Set<Aip203Marker> {
  const markers = new Set<Aip203Marker>();
  if (typeof description !== 'string') return markers;

  let remaining = description.trimStart();
  while (remaining.length > 0) {
    const match = remaining.match(AIP203_LEADING_RE);
    if (!match) break;

    const token = match[1].toLowerCase();
    if (token === 'required') markers.add('REQUIRED');
    else if (token === 'immutable') markers.add('IMMUTABLE');
    else if (token === 'output only') markers.add('OUTPUT_ONLY');

    remaining = remaining.slice(match[0].length).trimStart();
  }

  return markers;
}

export interface ParsedMethodParameterPath {
  methodPath: string;
  paramName: string;
  paramPrefix: string;
  attr: string;
}

export function parseMethodParameterPath(parts: string[]): ParsedMethodParameterPath | null {
  if (!parts.includes('parameters') || parts.includes('schemas')) {
    return null;
  }
  const pIdx = parts.indexOf('parameters');
  if (parts.length !== pIdx + 3) {
    return null;
  }
  const methodSegments = parts
    .slice(0, pIdx)
    .filter((seg) => seg !== 'resources' && seg !== 'methods');
  return {
    methodPath: methodSegments.join('.') || 'service',
    paramName: parts[pIdx + 1],
    paramPrefix: parts.slice(0, pIdx + 2).join('.'),
    attr: parts[pIdx + 2],
  };
}

export function detectAip203BreakingReasons(
  pathStr: string,
  oldDesc: unknown,
  newDesc: unknown
): string[] {
  const parts = pathStr.split('.');
  const schemaProp = parseSchemaPropertyPath(parts);
  const isSchemaDesc = Boolean(
    schemaProp && schemaProp.attrParts.length === 1 && schemaProp.attrParts[0] === 'description'
  );
  const paramProp = !isSchemaDesc ? parseMethodParameterPath(parts) : null;
  const isParamDesc = Boolean(paramProp && paramProp.attr === 'description');

  if (!isSchemaDesc && !isParamDesc) {
    return [];
  }

  const oldMarkers = extractAip203Markers(oldDesc);
  const newMarkers = extractAip203Markers(newDesc);
  const reasons: string[] = [];

  for (const marker of ['REQUIRED', 'IMMUTABLE', 'OUTPUT_ONLY'] as const) {
    if (newMarkers.has(marker) && !oldMarkers.has(marker)) {
      const label = AIP203_MARKER_LABELS[marker];
      if (isSchemaDesc && schemaProp) {
        reasons.push(
          `Property '${schemaProp.propPath}' in schema '${schemaProp.schemaName}' became ${label} (AIP-203)`
        );
      } else if (isParamDesc && paramProp) {
        reasons.push(
          `Parameter '${paramProp.paramName}' on '${paramProp.methodPath}' became ${label} (AIP-203)`
        );
      }
    }
  }

  return reasons;
}

const HIGH_SIGNAL_LEAVES = new Set([
  'httpMethod',
  'path',
  'required',
  'readOnly',
  'type',
  '$ref',
  'format',
  'repeated',
  'location',
]);

export function getDiffPathPriority(pathStr: string): number {
  const parts = pathStr.split('.');
  const rawLeaf = parts[parts.length - 1] || '';
  const leaf = rawLeaf.split('[')[0];
  if (
    parts.includes('methods') ||
    parts.includes('parameters') ||
    HIGH_SIGNAL_LEAVES.has(leaf) ||
    pathStr.includes('.enum[')
  ) {
    return 0;
  }
  if (parts.includes('schemas')) {
    return 1;
  }
  return 2;
}

export function prioritizeDiffPaths(paths: string[]): string[] {
  return [...paths].sort((a, b) => {
    const prioDiff = getDiffPathPriority(a) - getDiffPathPriority(b);
    if (prioDiff !== 0) return prioDiff;
    return a.localeCompare(b);
  });
}

export function detectBreakingChanges(
  oldFlat: Record<string, any>,
  newFlat: Record<string, any>,
  addedPaths: string[],
  removedPaths: string[],
  modifiedPaths: string[]
): [boolean, string[]] {
  const reasons: string[] = [];

  // 1. Inspect Added Paths (New required parameters or readOnly constraints on existing resources)
  for (const p of addedPaths) {
    const parts = p.split('.');
    const newVal = newFlat[p];
    if (
      parts[parts.length - 1] === 'required' &&
      parts.includes('parameters') &&
      (newVal === true || newVal === 'true')
    ) {
      // Only flag as breaking if the parent method already existed; new methods with required params are additive (50fb807f)
      let isNewMethod = false;
      if (parts.includes('methods')) {
        const mIdx = parts.indexOf('methods');
        if (parts.length > mIdx + 1) {
          const methodPrefix = parts.slice(0, mIdx + 2).join('.');
          isNewMethod = !Object.keys(oldFlat).some(
            (k) => k === methodPrefix || k.startsWith(`${methodPrefix}.`)
          );
        }
      }
      if (!isNewMethod) {
        const paramName = parts.length >= 2 ? parts[parts.length - 2] : 'parameter';
        const reason = `Parameter '${paramName}' was changed to strictly required`;
        if (!reasons.includes(reason)) reasons.push(reason);
      }
    } else {
      const schemaProp = parseSchemaPropertyPath(parts);
      if (schemaProp && schemaProp.attrParts.length === 1) {
        const attr = schemaProp.attrParts[0];
        if (attr === 'readOnly' && (newVal === true || newVal === 'true')) {
          const propExisted = Object.keys(oldFlat).some(
            (k) => k === schemaProp.propPrefix || k.startsWith(`${schemaProp.propPrefix}.`)
          );
          if (propExisted) {
            const reason = `Property '${schemaProp.propPath}' in schema '${schemaProp.schemaName}' was made read-only / immutable`;
            if (!reasons.includes(reason)) reasons.push(reason);
          }
        } else if (attr === 'required' && (newVal === true || newVal === 'true')) {
          const schemaPrefix = `schemas.${schemaProp.schemaName}`;
          const schemaExisted = Object.keys(oldFlat).some(
            (k) => k === schemaPrefix || k.startsWith(`${schemaPrefix}.`)
          );
          if (schemaExisted) {
            const reason = `Property '${schemaProp.propPath}' in schema '${schemaProp.schemaName}' was changed to strictly required`;
            if (!reasons.includes(reason)) reasons.push(reason);
          }
        } else if (attr === 'description') {
          const propExisted = Object.keys(oldFlat).some(
            (k) => k === schemaProp.propPrefix || k.startsWith(`${schemaProp.propPrefix}.`)
          );
          if (propExisted) {
            for (const reason of detectAip203BreakingReasons(p, '', newVal)) {
              if (!reasons.includes(reason)) reasons.push(reason);
            }
          }
        }
      } else {
        const paramProp = parseMethodParameterPath(parts);
        if (paramProp && paramProp.attr === 'description') {
          const paramExisted = Object.keys(oldFlat).some(
            (k) => k === paramProp.paramPrefix || k.startsWith(`${paramProp.paramPrefix}.`)
          );
          if (paramExisted) {
            for (const reason of detectAip203BreakingReasons(p, '', newVal)) {
              if (!reasons.includes(reason)) reasons.push(reason);
            }
          }
        }
      }
    }
  }

  // 2. Inspect Removed Paths
  for (const p of removedPaths) {
    const parts = p.split('.');

    // Removed API method
    if (parts.includes('methods')) {
      const idx = parts.indexOf('methods');
      if (parts.length > idx + 1) {
        const methodName = parts[idx + 1];
        if (
          parts.length === idx + 2 ||
          (parts.length === idx + 3 && ['httpMethod', 'id', 'path'].includes(parts[idx + 2]))
        ) {
          const reason = `Removed API method '${methodName}'`;
          if (!reasons.includes(reason)) reasons.push(reason);
        }
      }
    }

    // Removed parameter from method or root service definition (2e7659ed)
    if (parts.includes('parameters') && !parts.includes('schemas')) {
      const idx = parts.indexOf('parameters');
      if (parts.length > idx + 1) {
        const paramName = parts[idx + 1];
        if (
          parts.length === idx + 2 ||
          (parts.length === idx + 3 && ['type', 'location', 'format'].includes(parts[idx + 2]))
        ) {
          const scope = parts.includes('methods') ? 'method' : 'service';
          const reason = `Removed parameter '${paramName}' from ${scope}`;
          if (!reasons.includes(reason)) reasons.push(reason);
        }
      }
    }

    // Removed default value from method parameter
    if (parts[parts.length - 1] === 'default' && parts.includes('parameters') && !parts.includes('schemas')) {
      const pIdx = parts.indexOf('parameters');
      if (parts.length > pIdx + 1) {
        const paramName = parts[pIdx + 1];
        const paramPrefix = parts.slice(0, pIdx + 2).join('.');
        if (Object.keys(newFlat).some((k) => k === paramPrefix || k.startsWith(`${paramPrefix}.`))) {
          const reason = `Default value for parameter '${paramName}' was removed`;
          if (!reasons.includes(reason)) reasons.push(reason);
        }
      }
    }

    // Removed entire schema definition (77e1dd28)
    if (parts[0] === 'schemas' && parts.length >= 2) {
      const schemaName = parts[1];
      const schemaPrefix = `schemas.${schemaName}`;
      if (!Object.keys(newFlat).some((k) => k === schemaPrefix || k.startsWith(`${schemaPrefix}.`))) {
        const reason = `Removed schema '${schemaName}'`;
        if (!reasons.includes(reason)) reasons.push(reason);
        continue;
      }
    }

    // Removed OAuth2 scope (eb08f54e)
    if (p.startsWith('auth.oauth2.scopes.')) {
      const rest = p.slice('auth.oauth2.scopes.'.length);
      const scopeUrl = rest.endsWith('.description')
        ? rest.slice(0, -'.description'.length)
        : rest;
      const scopePrefix = `auth.oauth2.scopes.${scopeUrl}`;
      if (!Object.keys(newFlat).some((k) => k === scopePrefix || k.startsWith(`${scopePrefix}.`))) {
        const reason = `Removed OAuth2 scope '${scopeUrl}'`;
        if (!reasons.includes(reason)) reasons.push(reason);
      }
    }

    // Removed schema property
    const removedSchemaProp = parseSchemaPropertyPath(parts);
    if (
      removedSchemaProp &&
      (removedSchemaProp.attrParts.length === 0 ||
        (removedSchemaProp.attrParts.length === 1 &&
          ['type', '$ref', 'format'].includes(removedSchemaProp.attrParts[0])))
    ) {
      const reason = `Removed property '${removedSchemaProp.propPath}' from schema '${removedSchemaProp.schemaName}'`;
      if (!reasons.includes(reason)) reasons.push(reason);
    }
  }

  // 3. Inspect Modified Paths
  for (const p of modifiedPaths) {
    const parts = p.split('.');
    const oldVal = oldFlat[p];
    const newVal = newFlat[p];

    // Parameter made required
    if (parts[parts.length - 1] === 'required' && parts.includes('parameters')) {
      if ((oldVal === false || oldVal === null || oldVal === 'false') && (newVal === true || newVal === 'true')) {
        const paramName = parts.length >= 2 ? parts[parts.length - 2] : 'parameter';
        const reason = `Parameter '${paramName}' was changed to strictly required`;
        if (!reasons.includes(reason)) reasons.push(reason);
      }
    }

    // Parameter default value changed
    if (parts[parts.length - 1] === 'default' && parts.includes('parameters') && !parts.includes('schemas')) {
      const pIdx = parts.indexOf('parameters');
      if (parts.length > pIdx + 1) {
        const paramName = parts[pIdx + 1];
        const reason = `Default value for parameter '${paramName}' changed from '${oldVal}' to '${newVal}'`;
        if (!reasons.includes(reason)) reasons.push(reason);
      }
    }

    // Parameter attribute changes (type, location, format, repeated) (813ac203)
    if (parts.includes('parameters') && !parts.includes('schemas')) {
      const pIdx = parts.indexOf('parameters');
      if (parts.length === pIdx + 3) {
        const paramName = parts[pIdx + 1];
        const attr = parts[pIdx + 2];
        if (['type', 'location', 'format', 'repeated'].includes(attr) && oldVal !== newVal) {
          const reason = `Parameter '${paramName}' changed ${attr} from '${oldVal}' to '${newVal}'`;
          if (!reasons.includes(reason)) reasons.push(reason);
        }
      }
    }

    // AIP-203 contract tightenings in modified descriptions (Required / Immutable / Output only)
    if (parts[parts.length - 1] === 'description') {
      for (const reason of detectAip203BreakingReasons(p, oldVal, newVal)) {
        if (!reasons.includes(reason)) reasons.push(reason);
      }
    }

    // Schema property type, $ref, readOnly, required, or array item type/$ref changes (c101333c)
    const modSchemaProp = parseSchemaPropertyPath(parts);
    if (modSchemaProp && modSchemaProp.attrParts.length >= 1) {
      const attr = modSchemaProp.attrParts[0];
      if (attr === 'type' && modSchemaProp.attrParts.length === 1 && oldVal !== newVal) {
        const reason = `Property '${modSchemaProp.propPath}' in schema '${modSchemaProp.schemaName}' changed type from '${oldVal}' to '${newVal}'`;
        if (!reasons.includes(reason)) reasons.push(reason);
      } else if (attr === '$ref' && modSchemaProp.attrParts.length === 1 && oldVal !== newVal) {
        const reason = `Property '${modSchemaProp.propPath}' in schema '${modSchemaProp.schemaName}' changed referenced type from '${oldVal}' to '${newVal}'`;
        if (!reasons.includes(reason)) reasons.push(reason);
      } else if (
        attr === 'readOnly' &&
        modSchemaProp.attrParts.length === 1 &&
        (oldVal === false || oldVal === null || oldVal === 'false') &&
        (newVal === true || newVal === 'true')
      ) {
        const reason = `Property '${modSchemaProp.propPath}' in schema '${modSchemaProp.schemaName}' was made read-only / immutable`;
        if (!reasons.includes(reason)) reasons.push(reason);
      } else if (
        attr === 'required' &&
        modSchemaProp.attrParts.length === 1 &&
        (oldVal === false || oldVal === null || oldVal === 'false') &&
        (newVal === true || newVal === 'true')
      ) {
        const reason = `Property '${modSchemaProp.propPath}' in schema '${modSchemaProp.schemaName}' was changed to strictly required`;
        if (!reasons.includes(reason)) reasons.push(reason);
      } else if (attr === 'items' && modSchemaProp.attrParts.length >= 2) {
        const itemAttr = modSchemaProp.attrParts[1];
        if (itemAttr === 'type' && oldVal !== newVal) {
          const reason = `Array property '${modSchemaProp.propPath}' in schema '${modSchemaProp.schemaName}' changed item type from '${oldVal}' to '${newVal}'`;
          if (!reasons.includes(reason)) reasons.push(reason);
        } else if (itemAttr === '$ref' && oldVal !== newVal) {
          const reason = `Array property '${modSchemaProp.propPath}' in schema '${modSchemaProp.schemaName}' changed item referenced type from '${oldVal}' to '${newVal}'`;
          if (!reasons.includes(reason)) reasons.push(reason);
        }
      }
    }

    // Method HTTP verb, URI path template, or request/response schema $ref change (28516393)
    if (parts.includes('methods')) {
      const mIdx = parts.indexOf('methods');
      if (parts.length > mIdx + 2) {
        const methodName = parts[mIdx + 1];
        const attr = parts[mIdx + 2];
        if (attr === 'httpMethod' && oldVal !== newVal) {
          const reason = `Method '${methodName}' changed HTTP verb from '${oldVal}' to '${newVal}'`;
          if (!reasons.includes(reason)) reasons.push(reason);
        } else if (attr === 'path' && oldVal !== newVal) {
          const reason = `Method '${methodName}' URI path template changed from '${oldVal}' to '${newVal}'`;
          if (!reasons.includes(reason)) reasons.push(reason);
        } else if (
          (attr === 'response' || attr === 'request') &&
          parts.length > mIdx + 3 &&
          parts[mIdx + 3] === '$ref' &&
          oldVal !== newVal
        ) {
          const reason = `Method '${methodName}' ${attr} schema changed from '${oldVal}' to '${newVal}'`;
          if (!reasons.includes(reason)) reasons.push(reason);
        }
      }
    }
  }

  // 4. Enum Value Removal — method parameters and schema properties (aa4df698)
  //
  // Discovery JSON stores enum arrays as:
  //   methods.foo.parameters.bar.enum[0]   — method parameter
  //   schemas.MySchema.properties.baz.enum[0]  — schema property
  // Both are breaking when existing values are removed.

  interface EnumTarget {
    prefix: string;
    name: string;
    context: string;
  }
  const enumTargets: EnumTarget[] = [];

  for (const k of Object.keys(oldFlat)) {
    if (!k.includes('.enum[')) continue;
    const parts = k.split('.');

    // Method parameter enum: ..parameters.<paramName>.enum[N]
    if (parts.includes('parameters') && !parts.includes('schemas')) {
      const pIdx = parts.indexOf('parameters');
      if (parts.length > pIdx + 1) {
        const prefix = parts.slice(0, pIdx + 2).join('.');
        const name = parts[pIdx + 1];
        enumTargets.push({ prefix, name, context: 'parameter' });
      }
      continue;
    }

    // Schema property enum: schemas.<SchemaName>.properties.<propName>[.properties.<nested>].enum[N]
    const enumSchemaProp = parseSchemaPropertyPath(parts);
    if (enumSchemaProp) {
      enumTargets.push({
        prefix: enumSchemaProp.propPrefix,
        name: `${enumSchemaProp.propPath} (schema: ${enumSchemaProp.schemaName})`,
        context: 'schema property',
      });
    }
  }

  // Deduplicate by prefix (multiple enum[N] keys would add same prefix)
  const seenPrefixes = new Set<string>();
  for (const { prefix, name, context } of enumTargets) {
    if (seenPrefixes.has(prefix)) continue;
    seenPrefixes.add(prefix);

    // Skip if the entire property/param was removed (covered by removal checks above)
    if (!Object.keys(newFlat).some((k) => k === prefix || k.startsWith(`${prefix}.`))) {
      continue;
    }

    const oldEnums = new Set(
      Object.entries(oldFlat)
        .filter(([k]) => k.startsWith(`${prefix}.enum[`))
        .map(([, v]) => String(v))
    );
    const newEnums = new Set(
      Object.entries(newFlat)
        .filter(([k]) => k.startsWith(`${prefix}.enum[`))
        .map(([, v]) => String(v))
    );

    const removedEnums = Array.from(oldEnums).filter((x) => !newEnums.has(x));
    for (const val of removedEnums.sort()) {
      const reason = `Removed enum value '${val}' from ${context} '${name}'`;
      if (!reasons.includes(reason)) reasons.push(reason);
    }
  }

  const isBreaking = reasons.length > 0;
  return [isBreaking, reasons];
}

export function extractMethodIdentifiersFromPaths(paths: Set<string> | string[]): string[] {
  const methods = new Set<string>();
  for (const p of paths) {
    const parts = p.split('.');
    if (parts.includes('methods')) {
      const idx = parts.indexOf('methods');
      if (parts.length > idx + 1) {
        const methodName = parts[idx + 1];
        const resParts = parts.slice(0, idx).filter((part) => part !== 'resources' && part !== 'methods');
        const methodId = resParts.length > 0 ? `${resParts.join('.')}.${methodName}` : methodName;
        methods.add(methodId.toLowerCase());
      }
    }
  }
  return Array.from(methods).sort();
}

export function buildStructuredDiff(
  filename: string,
  oldJsonStr: string,
  newJsonStr: string
): Record<string, any> | null {
  let oldObj: any = {};
  let newObj: any = {};

  try {
    oldObj = oldJsonStr && oldJsonStr.trim() ? JSON.parse(oldJsonStr) : {};
    newObj = newJsonStr && newJsonStr.trim() ? JSON.parse(newJsonStr) : {};
  } catch (err: any) {
    console.warn(`Could not parse JSON for ${filename}: ${err.message}`);
    return null;
  }

  const oldFlat = flattenJson(oldObj);
  const newFlat = flattenJson(newObj);

  const oldKeys = new Set(Object.keys(oldFlat));
  const newKeys = new Set(Object.keys(newFlat));

  const addedPaths = Array.from(newKeys).filter((k) => !oldKeys.has(k));
  const removedPaths = Array.from(oldKeys).filter((k) => !newKeys.has(k));
  const commonPaths = Array.from(oldKeys).filter((k) => newKeys.has(k));
  const modifiedPaths = commonPaths.filter((p) => oldFlat[p] !== newFlat[p]);

  const filterNoise = (paths: string[]) => paths.filter((p) => !isNoisePath(p));

  const added = filterNoise(addedPaths);
  const removed = filterNoise(removedPaths);
  const allModified = filterNoise(modifiedPaths);

  // Separate description-only modifications so they don't inflate LLM context
  // (d7ce66d8: feed fluff from unfiltered description edits), while keeping
  // AIP-203 contract tightenings in description diffs.
  const aip203Modified = new Set(
    allModified.filter(
      (p) =>
        isDescriptionOnly(p) &&
        detectAip203BreakingReasons(p, oldFlat[p], newFlat[p]).length > 0
    )
  );
  const descriptionOnlyModified = allModified.filter(
    (p) => isDescriptionOnly(p) && !aip203Modified.has(p)
  );
  const modified = allModified.filter(
    (p) => !isDescriptionOnly(p) || aip203Modified.has(p)
  );

  if ((Object.keys(newFlat).length === 0 && Object.keys(oldFlat).length > 0) ||
      (Object.keys(newFlat).length < 5 && removed.length > 40 && added.length === 0)) {
    console.info(`  ${filename}: document wiped or deleted (${removed.length} removals). Skipping.`);
    return null;
  }

  // If ALL changes are description-only text edits, skip entirely — no API surface changed
  if (added.length === 0 && removed.length === 0 && modified.length === 0 && descriptionOnlyModified.length > 0) {
    console.info(`  ${filename}: only description/title text changes (${descriptionOnlyModified.length} paths). Skipping.`);
    return null;
  }

  if (added.length === 0 && removed.length === 0 && modified.length === 0) {
    return null;
  }

  const [isBreaking, breakingReasons] = detectBreakingChanges(
    oldFlat,
    newFlat,
    added,
    removed,
    modified
  );

  const addedEntries = prioritizeDiffPaths(added).slice(0, MAX_ENTRIES_PER_CATEGORY).map((p) => {
    const entry: Record<string, any> = { path: p };
    const val = newFlat[p];
    if (val !== null && typeof val !== 'object') entry.value = val;
    return entry;
  });

  const removedEntries = prioritizeDiffPaths(removed).slice(0, MAX_ENTRIES_PER_CATEGORY).map((p) => {
    const entry: Record<string, any> = { path: p };
    const val = oldFlat[p];
    if (val !== null && typeof val !== 'object') entry.old_value = val;
    return entry;
  });

  const modifiedEntries = prioritizeDiffPaths(modified).slice(0, MAX_ENTRIES_PER_CATEGORY).map((p) => ({
    path: p,
    old: oldFlat[p],
    new: newFlat[p],
  }));

  const apiName = filename.replace('.json', '');
  const allChangedPaths = new Set([...added, ...removed, ...modified]);
  const extractedMethods = extractMethodIdentifiersFromPaths(allChangedPaths);
  const targetPaths = Array.from(allChangedPaths).sort();

  return {
    api: apiName,
    is_breaking: isBreaking,
    breaking_reasons: breakingReasons,
    added: addedEntries,
    removed: removedEntries,
    modified: modifiedEntries,
    extracted_methods: extractedMethods,
    target_paths: targetPaths,
    _stats: {
      added_count: added.length,
      removed_count: removed.length,
      modified_count: modified.length,
      description_only_modified: descriptionOnlyModified.length,
      is_breaking: isBreaking,
      breaking_reasons: breakingReasons,
    },
  };
}

export function extractStructuredDiffs(
  baseRef = 'HEAD',
  headRef = 'WORKTREE'
): Array<Record<string, any>> {
  console.log(`Detecting changed discovery files between ${baseRef} and ${headRef} ...`);
  const changedPaths = getChangedDiscoveryFiles(baseRef, headRef).filter(
    (p) => !p.endsWith('index.json')
  );

  if (changedPaths.length === 0) {
    console.log('No discovery files changed — nothing to analyse');
    return [];
  }

  const results: Array<Record<string, any>> = [];
  for (const filepath of changedPaths.sort()) {
    const filename = filepath.split('/').pop() || filepath;
    const oldContent = getFileContentAtRef(baseRef, filepath);
    const newContent = getFileContentAtRef(headRef, filepath);
    const diff = buildStructuredDiff(filename, oldContent, newContent);
    if (diff !== null) {
      results.push(diff);
    }
  }

  console.log(`Produced ${results.length} non-trivial structured diffs`);
  return results;
}
