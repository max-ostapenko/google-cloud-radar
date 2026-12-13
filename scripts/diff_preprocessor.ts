/**
 * Pre-processes a git diff of discovery JSON documents into a clean, structured
 * representation per API — stripping noise and surfacing semantically meaningful
 * additions, removals, and modifications.
 *
 * The output feeds directly into the LLM prompt.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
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
  if (parts[0] !== 'schemas' || parts.length <= 3 || parts[2] !== 'properties') {
    return null;
  }

  const schemaName = parts[1];
  const propSegments: string[] = [];
  let idx = 2;
  let lastPropEndIdx = 2;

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
    if (parts[idx] === 'additionalProperties') {
      propSegments.push('additionalProperties');
      lastPropEndIdx = idx;
      idx += 1;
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

const AIP203_LEADING_RE = /^(?:\[\s*(Required|Optional|Immutable|Output only|Input only|Identifier)\s*\]|(Required|Optional|Immutable|Output only|Input only|Identifier)\s*[.:])\s*/i;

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

    const token = (match[1] || match[2] || '').toLowerCase();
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

function findScopedMethodIndex(parts: string[]): number {
  if (parts[0] !== 'resources' && parts[0] !== 'methods') {
    return -1;
  }
  return parts.indexOf('methods');
}

function findScopedParameterIndex(parts: string[]): number {
  if (parts[0] === 'parameters') {
    return 0;
  }
  const mIdx = findScopedMethodIndex(parts);
  if (mIdx === -1) {
    return -1;
  }
  return parts.indexOf('parameters', mIdx + 2);
}

export function parseMethodParameterPath(parts: string[]): ParsedMethodParameterPath | null {
  const pIdx = findScopedParameterIndex(parts);
  if (pIdx === -1 || parts.length !== pIdx + 3) {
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

export function buildPrefixIndex(flat: Record<string, any>): Set<string> {
  const prefixes = new Set<string>();
  for (const key of Object.keys(flat)) {
    prefixes.add(key);
    let idx = key.indexOf('.');
    while (idx !== -1) {
      prefixes.add(key.slice(0, idx));
      idx = key.indexOf('.', idx + 1);
    }
  }
  return prefixes;
}

export function detectBreakingChanges(
  oldFlat: Record<string, any>,
  newFlat: Record<string, any>,
  addedPaths: string[],
  removedPaths: string[],
  modifiedPaths: string[]
): [boolean, string[]] {
  const reasons: string[] = [];
  const reasonSet = new Set<string>();
  const addReason = (reason: string) => {
    if (!reasonSet.has(reason)) {
      reasonSet.add(reason);
      reasons.push(reason);
    }
  };

  const oldPrefixes = buildPrefixIndex(oldFlat);
  const newPrefixes = buildPrefixIndex(newFlat);

  // 1. Inspect Added Paths (New required parameters or readOnly constraints on existing resources)
  for (const p of addedPaths) {
    const parts = p.split('.');
    const newVal = newFlat[p];
    const addedParamIdx = findScopedParameterIndex(parts);
    if (
      addedParamIdx !== -1 &&
      parts.length === addedParamIdx + 3 &&
      parts[addedParamIdx + 2] === 'required' &&
      (newVal === true || newVal === 'true')
    ) {
      // Only flag as breaking if the parent method already existed; new methods with required params are additive (50fb807f)
      let isNewMethod = false;
      const mIdx = findScopedMethodIndex(parts);
      if (mIdx !== -1 && parts.length > mIdx + 1) {
        const methodPrefix = parts.slice(0, mIdx + 2).join('.');
        isNewMethod = !oldPrefixes.has(methodPrefix);
      }
      if (!isNewMethod) {
        const paramName = parts[addedParamIdx + 1] || 'parameter';
        addReason(`Parameter '${paramName}' was changed to strictly required`);
      }
    } else {
      const schemaProp = parseSchemaPropertyPath(parts);
      if (schemaProp && schemaProp.attrParts.length === 1) {
        const attr = schemaProp.attrParts[0];
        if (attr === 'readOnly' && (newVal === true || newVal === 'true')) {
          if (oldPrefixes.has(schemaProp.propPrefix)) {
            addReason(
              `Property '${schemaProp.propPath}' in schema '${schemaProp.schemaName}' was made read-only / immutable`
            );
          }
        } else if (attr === 'required' && (newVal === true || newVal === 'true')) {
          const schemaPrefix = `schemas.${schemaProp.schemaName}`;
          if (oldPrefixes.has(schemaPrefix)) {
            addReason(
              `Property '${schemaProp.propPath}' in schema '${schemaProp.schemaName}' was changed to strictly required`
            );
          }
        } else if (attr === 'description') {
          if (oldPrefixes.has(schemaProp.propPrefix)) {
            for (const reason of detectAip203BreakingReasons(p, '', newVal)) {
              addReason(reason);
            }
          } else if (oldPrefixes.has(`schemas.${schemaProp.schemaName}`)) {
            for (const reason of detectAip203BreakingReasons(p, '', newVal)) {
              if (reason.includes('became Required (AIP-203)')) {
                addReason(reason);
              }
            }
          }
        }
      } else {
        const paramProp = parseMethodParameterPath(parts);
        if (paramProp && paramProp.attr === 'description') {
          if (oldPrefixes.has(paramProp.paramPrefix)) {
            for (const reason of detectAip203BreakingReasons(p, '', newVal)) {
              addReason(reason);
            }
          } else {
            const mIdx = findScopedMethodIndex(parts);
            if (mIdx !== -1 && parts.length > mIdx + 1) {
              const methodPrefix = parts.slice(0, mIdx + 2).join('.');
              if (oldPrefixes.has(methodPrefix)) {
                for (const reason of detectAip203BreakingReasons(p, '', newVal)) {
                  if (reason.includes('became Required (AIP-203)')) {
                    addReason(reason);
                  }
                }
              }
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
    const removedMethodIdx = findScopedMethodIndex(parts);
    if (removedMethodIdx !== -1 && parts.length > removedMethodIdx + 1) {
      const methodName = parts[removedMethodIdx + 1];
      if (
        parts.length === removedMethodIdx + 2 ||
        (parts.length === removedMethodIdx + 3 && ['httpMethod', 'id', 'path'].includes(parts[removedMethodIdx + 2]))
      ) {
        addReason(`Removed API method '${methodName}'`);
      }
    }

    // Removed parameter or parameter attribute from method or root service definition (2e7659ed, 72940507)
    const removedParamIdx = findScopedParameterIndex(parts);
    if (removedParamIdx !== -1 && parts.length > removedParamIdx + 1) {
      const paramName = parts[removedParamIdx + 1];
      const paramPrefix = parts.slice(0, removedParamIdx + 2).join('.');
      const scope = removedMethodIdx !== -1 ? 'method' : 'service';
      if (!newPrefixes.has(paramPrefix)) {
        if (
          parts.length === removedParamIdx + 2 ||
          (parts.length === removedParamIdx + 3 && ['type', 'location', 'format', 'repeated'].includes(parts[removedParamIdx + 2]))
        ) {
          addReason(`Removed parameter '${paramName}' from ${scope}`);
        }
      } else if (parts.length === removedParamIdx + 3) {
        const attr = parts[removedParamIdx + 2];
        if (attr === 'default') {
          addReason(`Default value for parameter '${paramName}' was removed`);
        } else if (attr === 'format') {
          addReason(`Parameter '${paramName}' removed format '${oldFlat[p]}'`);
        } else if (attr === 'repeated' && (oldFlat[p] === true || oldFlat[p] === 'true')) {
          addReason(`Parameter '${paramName}' is no longer repeated`);
        }
      }
    }

    // Removed entire schema definition (77e1dd28)
    if (parts[0] === 'schemas' && parts.length >= 2) {
      const schemaName = parts[1];
      const schemaPrefix = `schemas.${schemaName}`;
      if (!newPrefixes.has(schemaPrefix)) {
        addReason(`Removed schema '${schemaName}'`);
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
      if (!newPrefixes.has(scopePrefix)) {
        addReason(`Removed OAuth2 scope '${scopeUrl}'`);
      }
    }

    // Removed schema property or attribute swap (72940507)
    const removedSchemaProp = parseSchemaPropertyPath(parts);
    if (removedSchemaProp) {
      const { schemaName, propPath, propPrefix, attrParts } = removedSchemaProp;
      if (!newPrefixes.has(propPrefix)) {
        if (
          attrParts.length === 0 ||
          (attrParts.length === 1 && ['type', '$ref', 'format'].includes(attrParts[0]))
        ) {
          addReason(`Removed property '${propPath}' from schema '${schemaName}'`);
        }
      } else if (attrParts.length === 1) {
        const attr = attrParts[0];
        if (attr === 'type' && newFlat[`${propPrefix}.$ref`] !== undefined) {
          addReason(
            `Property '${propPath}' in schema '${schemaName}' changed type from '${oldFlat[p]}' to referenced type '${newFlat[`${propPrefix}.$ref`]}'`
          );
        } else if (attr === '$ref' && newFlat[`${propPrefix}.type`] !== undefined) {
          addReason(
            `Property '${propPath}' in schema '${schemaName}' changed referenced type from '${oldFlat[p]}' to '${newFlat[`${propPrefix}.type`]}'`
          );
        } else if (attr === 'format') {
          addReason(`Property '${propPath}' in schema '${schemaName}' removed format '${oldFlat[p]}'`);
        }
      } else if (
        attrParts.length === 2 &&
        attrParts[0] === 'items' &&
        newPrefixes.has(`${propPrefix}.items`)
      ) {
        const itemAttr = attrParts[1];
        if (itemAttr === 'type' && newFlat[`${propPrefix}.items.$ref`] !== undefined) {
          addReason(
            `Array property '${propPath}' in schema '${schemaName}' changed item type from '${oldFlat[p]}' to referenced type '${newFlat[`${propPrefix}.items.$ref`]}'`
          );
        } else if (itemAttr === '$ref' && newFlat[`${propPrefix}.items.type`] !== undefined) {
          addReason(
            `Array property '${propPath}' in schema '${schemaName}' changed item referenced type from '${oldFlat[p]}' to '${newFlat[`${propPrefix}.items.type`]}'`
          );
        } else if (itemAttr === 'format') {
          addReason(
            `Array property '${propPath}' in schema '${schemaName}' removed item format '${oldFlat[p]}'`
          );
        }
      }
    }
  }

  // 3. Inspect Modified Paths
  for (const p of modifiedPaths) {
    const parts = p.split('.');
    const oldVal = oldFlat[p];
    const newVal = newFlat[p];

    // Parameter made required
    const modParamIdx = findScopedParameterIndex(parts);
    if (modParamIdx !== -1 && parts.length === modParamIdx + 3) {
      const paramName = parts[modParamIdx + 1];
      const attr = parts[modParamIdx + 2];
      if (attr === 'required') {
        if ((oldVal === false || oldVal === null || oldVal === 'false') && (newVal === true || newVal === 'true')) {
          addReason(`Parameter '${paramName}' was changed to strictly required`);
        }
      } else if (attr === 'default') {
        addReason(`Default value for parameter '${paramName}' changed from '${oldVal}' to '${newVal}'`);
      } else if (['type', 'location', 'format', 'repeated'].includes(attr) && oldVal !== newVal) {
        addReason(`Parameter '${paramName}' changed ${attr} from '${oldVal}' to '${newVal}'`);
      }
    }

    // AIP-203 contract tightenings in modified descriptions (Required / Immutable / Output only)
    if (parts[parts.length - 1] === 'description') {
      for (const reason of detectAip203BreakingReasons(p, oldVal, newVal)) {
        addReason(reason);
      }
    }

    // Schema property type, $ref, readOnly, required, or array item type/$ref changes (c101333c)
    const modSchemaProp = parseSchemaPropertyPath(parts);
    if (modSchemaProp && modSchemaProp.attrParts.length >= 1) {
      const attr = modSchemaProp.attrParts[0];
      if (attr === 'type' && modSchemaProp.attrParts.length === 1 && oldVal !== newVal) {
        addReason(`Property '${modSchemaProp.propPath}' in schema '${modSchemaProp.schemaName}' changed type from '${oldVal}' to '${newVal}'`);
      } else if (attr === '$ref' && modSchemaProp.attrParts.length === 1 && oldVal !== newVal) {
        addReason(`Property '${modSchemaProp.propPath}' in schema '${modSchemaProp.schemaName}' changed referenced type from '${oldVal}' to '${newVal}'`);
      } else if (attr === 'format' && modSchemaProp.attrParts.length === 1 && oldVal !== newVal) {
        addReason(`Property '${modSchemaProp.propPath}' in schema '${modSchemaProp.schemaName}' changed format from '${oldVal}' to '${newVal}'`);
      } else if (
        attr === 'readOnly' &&
        modSchemaProp.attrParts.length === 1 &&
        (oldVal === false || oldVal === null || oldVal === 'false') &&
        (newVal === true || newVal === 'true')
      ) {
        addReason(`Property '${modSchemaProp.propPath}' in schema '${modSchemaProp.schemaName}' was made read-only / immutable`);
      } else if (
        attr === 'required' &&
        modSchemaProp.attrParts.length === 1 &&
        (oldVal === false || oldVal === null || oldVal === 'false') &&
        (newVal === true || newVal === 'true')
      ) {
        addReason(`Property '${modSchemaProp.propPath}' in schema '${modSchemaProp.schemaName}' was changed to strictly required`);
      } else if (attr === 'items' && modSchemaProp.attrParts.length >= 2) {
        const itemAttr = modSchemaProp.attrParts[1];
        if (itemAttr === 'type' && oldVal !== newVal) {
          addReason(`Array property '${modSchemaProp.propPath}' in schema '${modSchemaProp.schemaName}' changed item type from '${oldVal}' to '${newVal}'`);
        } else if (itemAttr === '$ref' && oldVal !== newVal) {
          addReason(`Array property '${modSchemaProp.propPath}' in schema '${modSchemaProp.schemaName}' changed item referenced type from '${oldVal}' to '${newVal}'`);
        } else if (itemAttr === 'format' && oldVal !== newVal) {
          addReason(`Array property '${modSchemaProp.propPath}' in schema '${modSchemaProp.schemaName}' changed item format from '${oldVal}' to '${newVal}'`);
        }
      }
    }

    // Method HTTP verb, URI path template, or request/response schema $ref change (28516393)
    const modMethodIdx = findScopedMethodIndex(parts);
    if (modMethodIdx !== -1 && parts.length > modMethodIdx + 2) {
      const methodName = parts[modMethodIdx + 1];
      const attr = parts[modMethodIdx + 2];
      if (attr === 'httpMethod' && oldVal !== newVal) {
        addReason(`Method '${methodName}' changed HTTP verb from '${oldVal}' to '${newVal}'`);
      } else if (attr === 'path' && oldVal !== newVal) {
        addReason(`Method '${methodName}' URI path template changed from '${oldVal}' to '${newVal}'`);
      } else if (
        (attr === 'response' || attr === 'request') &&
        parts.length > modMethodIdx + 3 &&
        parts[modMethodIdx + 3] === '$ref' &&
        oldVal !== newVal
      ) {
        addReason(`Method '${methodName}' ${attr} schema changed from '${oldVal}' to '${newVal}'`);
      }
    }
  }

  // 4. Enum Value Removal — method parameters and schema properties (aa4df698)
  //
  // Discovery JSON stores enum arrays as:
  //   methods.foo.parameters.bar.enum[0]   — method parameter
  //   schemas.MySchema.properties.baz.enum[0]  — schema property
  // Only scan enum prefixes actually touched by removedPaths or modifiedPaths.

  const touchedEnumTargets = new Map<string, { name: string; context: string }>();
  const registerTouchedEnumPath = (k: string) => {
    const enumMarkerIdx = k.indexOf('.enum[');
    if (enumMarkerIdx === -1) return;
    const prefix = k.slice(0, enumMarkerIdx);
    if (touchedEnumTargets.has(prefix) || !newPrefixes.has(prefix)) return;

    const parts = k.split('.');
    const enumParamIdx = findScopedParameterIndex(parts);
    if (enumParamIdx !== -1 && parts.length > enumParamIdx + 1) {
      touchedEnumTargets.set(prefix, {
        name: parts[enumParamIdx + 1],
        context: 'parameter',
      });
      return;
    }

    const enumSchemaProp = parseSchemaPropertyPath(parts);
    if (enumSchemaProp) {
      touchedEnumTargets.set(prefix, {
        name: `${enumSchemaProp.propPath} (schema: ${enumSchemaProp.schemaName})`,
        context: 'schema property',
      });
    }
  };

  for (const p of removedPaths) registerTouchedEnumPath(p);
  for (const p of modifiedPaths) registerTouchedEnumPath(p);

  if (touchedEnumTargets.size > 0) {
    const oldEnumsByPrefix = new Map<string, Set<string>>();
    const newEnumsByPrefix = new Map<string, Set<string>>();

    for (const [k, v] of Object.entries(oldFlat)) {
      const enumIdx = k.indexOf('.enum[');
      if (enumIdx === -1) continue;
      const prefix = k.slice(0, enumIdx);
      if (!touchedEnumTargets.has(prefix)) continue;
      let set = oldEnumsByPrefix.get(prefix);
      if (!set) {
        set = new Set<string>();
        oldEnumsByPrefix.set(prefix, set);
      }
      set.add(String(v));
    }

    for (const [k, v] of Object.entries(newFlat)) {
      const enumIdx = k.indexOf('.enum[');
      if (enumIdx === -1) continue;
      const prefix = k.slice(0, enumIdx);
      if (!touchedEnumTargets.has(prefix)) continue;
      let set = newEnumsByPrefix.get(prefix);
      if (!set) {
        set = new Set<string>();
        newEnumsByPrefix.set(prefix, set);
      }
      set.add(String(v));
    }

    for (const [prefix, { name, context }] of touchedEnumTargets.entries()) {
      const oldEnums = oldEnumsByPrefix.get(prefix);
      if (!oldEnums) continue;
      const newEnums = newEnumsByPrefix.get(prefix) || new Set<string>();
      const removedEnums = Array.from(oldEnums).filter((x) => !newEnums.has(x));
      for (const val of removedEnums.sort()) {
        addReason(`Removed enum value '${val}' from ${context} '${name}'`);
      }
    }
  }

  // 5. Method-level OAuth2 Scope Removal — set-based comparison (95d29ba9)
  const touchedMethodScopes = new Map<string, string>();
  const registerTouchedMethodScope = (k: string) => {
    const scopeMarkerIdx = k.indexOf('.scopes[');
    if (scopeMarkerIdx === -1) return;
    const prefix = k.slice(0, scopeMarkerIdx);
    if (touchedMethodScopes.has(prefix) || !newPrefixes.has(prefix)) return;

    const parts = prefix.split('.');
    const mIdx = findScopedMethodIndex(parts);
    if (mIdx !== -1 && parts.length === mIdx + 2) {
      touchedMethodScopes.set(prefix, parts[mIdx + 1]);
    }
  };

  for (const p of removedPaths) registerTouchedMethodScope(p);
  for (const p of modifiedPaths) registerTouchedMethodScope(p);

  if (touchedMethodScopes.size > 0) {
    const oldScopesByPrefix = new Map<string, Set<string>>();
    const newScopesByPrefix = new Map<string, Set<string>>();

    for (const [k, v] of Object.entries(oldFlat)) {
      const scopeIdx = k.indexOf('.scopes[');
      if (scopeIdx === -1) continue;
      const prefix = k.slice(0, scopeIdx);
      if (!touchedMethodScopes.has(prefix)) continue;
      let set = oldScopesByPrefix.get(prefix);
      if (!set) {
        set = new Set<string>();
        oldScopesByPrefix.set(prefix, set);
      }
      set.add(String(v));
    }

    for (const [k, v] of Object.entries(newFlat)) {
      const scopeIdx = k.indexOf('.scopes[');
      if (scopeIdx === -1) continue;
      const prefix = k.slice(0, scopeIdx);
      if (!touchedMethodScopes.has(prefix)) continue;
      let set = newScopesByPrefix.get(prefix);
      if (!set) {
        set = new Set<string>();
        newScopesByPrefix.set(prefix, set);
      }
      set.add(String(v));
    }

    for (const [prefix, methodName] of touchedMethodScopes.entries()) {
      const oldScopes = oldScopesByPrefix.get(prefix);
      if (!oldScopes) continue;
      const newScopes = newScopesByPrefix.get(prefix) || new Set<string>();
      const removedScopes = Array.from(oldScopes).filter((s) => !newScopes.has(s));
      for (const scopeUrl of removedScopes.sort()) {
        addReason(`Removed OAuth2 scope '${scopeUrl}' from method '${methodName}'`);
      }
    }
  }

  const isBreaking = reasons.length > 0;
  return [isBreaking, reasons];
}

export function extractMethodIdentifiersFromPaths(paths: Set<string> | string[]): string[] {
  const methods = new Set<string>();
  for (const p of paths) {
    const parts = p.split('.');
    if (parts.length < 2) continue;

    let i = 0;
    const resParts: string[] = [];
    while (i + 1 < parts.length && parts[i] === 'resources') {
      const resName = parts[i + 1].replace(/\[\d+\]$/, '');
      if (!resName) break;
      resParts.push(resName);
      i += 2;
    }

    if (i + 1 < parts.length && parts[i] === 'methods') {
      const methodName = parts[i + 1].replace(/\[\d+\]$/, '');
      if (!methodName) continue;
      const methodId = resParts.length > 0 ? `${resParts.join('.')}.${methodName}` : methodName;
      methods.add(methodId);
    }
  }
  return Array.from(methods).sort();
}

export function extractChangedSchemaNames(paths: Set<string> | string[]): Set<string> {
  const schemas = new Set<string>();
  for (const p of paths) {
    const parts = p.split('.');
    if (parts[0] === 'schemas' && parts.length >= 2 && parts[1]) {
      schemas.add(parts[1].replace(/\[\d+\]$/, ''));
    }
  }
  return schemas;
}

function collectSchemaRefs(node: unknown, out: Set<string>, seen: WeakSet<object>): void {
  if (!node || typeof node !== 'object') return;
  if (seen.has(node)) return;
  seen.add(node);

  if (Array.isArray(node)) {
    for (const item of node) {
      collectSchemaRefs(item, out, seen);
    }
    return;
  }

  const record = node as Record<string, unknown>;
  if (typeof record.$ref === 'string' && record.$ref.trim()) {
    out.add(record.$ref.trim());
  }
  for (const value of Object.values(record)) {
    if (value && typeof value === 'object') {
      collectSchemaRefs(value, out, seen);
    }
  }
}

export function extractMethodsReferencingSchemas(
  doc: any,
  changedSchemaNames: Set<string>
): string[] {
  if (!doc || typeof doc !== 'object' || changedSchemaNames.size === 0) {
    return [];
  }

  const referencedBy = new Map<string, Set<string>>();
  const schemasObj = doc.schemas;
  if (schemasObj && typeof schemasObj === 'object') {
    for (const [schemaName, schemaDef] of Object.entries(schemasObj)) {
      const refs = new Set<string>();
      collectSchemaRefs(schemaDef, refs, new WeakSet<object>());
      for (const target of refs) {
        let parents = referencedBy.get(target);
        if (!parents) {
          parents = new Set<string>();
          referencedBy.set(target, parents);
        }
        parents.add(schemaName);
      }
    }
  }

  // BFS from changed schemas across reverse $ref edges to find all transitively impacted schemas
  const impactedSchemas = new Set<string>(changedSchemaNames);
  const queue = Array.from(changedSchemaNames);
  while (queue.length > 0) {
    const current = queue.shift()!;
    const parents = referencedBy.get(current);
    if (!parents) continue;
    for (const parent of parents) {
      if (!impactedSchemas.has(parent)) {
        impactedSchemas.add(parent);
        queue.push(parent);
      }
    }
  }

  const matchedMethods = new Set<string>();
  function walkContainer(container: any, resourcePath: string[]): void {
    if (!container || typeof container !== 'object') return;

    if (container.methods && typeof container.methods === 'object') {
      for (const [methodName, methodDef] of Object.entries<any>(container.methods)) {
        if (!methodDef || typeof methodDef !== 'object') continue;
        const refs = new Set<string>();
        const seen = new WeakSet<object>();
        collectSchemaRefs(methodDef.request, refs, seen);
        collectSchemaRefs(methodDef.response, refs, seen);
        collectSchemaRefs(methodDef.parameters, refs, seen);
        for (const target of refs) {
          if (impactedSchemas.has(target)) {
            const methodId =
              resourcePath.length > 0 ? `${resourcePath.join('.')}.${methodName}` : methodName;
            matchedMethods.add(methodId);
            break;
          }
        }
      }
    }

    if (container.resources && typeof container.resources === 'object') {
      for (const [resName, resDef] of Object.entries(container.resources)) {
        walkContainer(resDef, [...resourcePath, resName]);
      }
    }
  }

  walkContainer(doc, []);
  return Array.from(matchedMethods).sort();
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
  const directMethods = extractMethodIdentifiersFromPaths(allChangedPaths);
  const changedSchemas = extractChangedSchemaNames(allChangedPaths);
  const refMethodsNew = extractMethodsReferencingSchemas(newObj, changedSchemas);
  const refMethodsOld = extractMethodsReferencingSchemas(oldObj, changedSchemas);
  const extractedMethods = Array.from(
    new Set([...directMethods, ...refMethodsNew, ...refMethodsOld])
  ).sort();
  const targetPaths = Array.from(allChangedPaths).sort();

  const signatureTokens: string[] = [];
  for (const p of added) {
    const val = newFlat[p];
    const encodedVal = val !== null && typeof val !== 'object' ? JSON.stringify(val) : '';
    signatureTokens.push(`A:${p.toLowerCase()}:${encodedVal}`);
  }
  for (const p of removed) {
    const oldVal = oldFlat[p];
    const encodedVal = oldVal !== null && typeof oldVal !== 'object' ? JSON.stringify(oldVal) : '';
    signatureTokens.push(`R:${p.toLowerCase()}:${encodedVal}`);
  }
  for (const p of modified) {
    const oldVal = oldFlat[p];
    const newVal = newFlat[p];
    const encodedOld = oldVal !== undefined ? JSON.stringify(oldVal) : '';
    const encodedNew = newVal !== undefined ? JSON.stringify(newVal) : '';
    signatureTokens.push(`M:${p.toLowerCase()}:${encodedOld}->${encodedNew}`);
  }
  signatureTokens.sort();
  const diffSignature =
    signatureTokens.length > 0
      ? crypto.createHash('sha256').update(signatureTokens.join('\n')).digest('hex').slice(0, 24)
      : null;

  return {
    api: apiName,
    is_breaking: isBreaking,
    breaking_reasons: breakingReasons,
    added: addedEntries,
    removed: removedEntries,
    modified: modifiedEntries,
    extracted_methods: extractedMethods,
    target_paths: targetPaths,
    ...(diffSignature ? { diff_signature: diffSignature } : {}),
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
