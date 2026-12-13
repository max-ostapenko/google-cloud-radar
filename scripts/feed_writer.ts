/**
 * Writes LLM-generated API insights as structured JSON documents to data/changes/
 * and maintains data/index.json as a chronological manifest.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findServiceMeta } from './taxonomy.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_DATA_DIR = path.resolve(__dirname, '../data');
export const DEFAULT_CHANGES_DIR = path.join(DEFAULT_DATA_DIR, 'changes');
export const DEFAULT_INDEX_PATH = path.join(DEFAULT_DATA_DIR, 'index.json');

export const INTERESTING_SCORE_THRESHOLD = 3;
export const ALLOWED_IMPACTS = new Set(['low', 'medium', 'high']);
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

export function normalizeImpact(val: unknown): 'low' | 'medium' | 'high' {
  const normalized = String(val || 'low').trim().toLowerCase();
  return ALLOWED_IMPACTS.has(normalized) ? (normalized as 'low' | 'medium' | 'high') : 'low';
}

export function sanitizeChangeSlug(rawSlug: unknown, fallbackSlug: string): string {
  const candidate = typeof rawSlug === 'string' ? rawSlug.trim() : '';
  if (candidate && SAFE_SLUG_RE.test(candidate)) {
    return candidate;
  }
  const fallback = String(fallbackSlug || '').trim();
  if (fallback && SAFE_SLUG_RE.test(fallback)) {
    return fallback;
  }
  throw new Error(`Invalid change slug: '${candidate || fallback}'`);
}

export function resolveContainedJsonPath(changesDir: string, slug: string): string {
  if (!SAFE_SLUG_RE.test(slug)) {
    throw new Error(`Unsafe change slug rejected: '${slug}'`);
  }
  const baseDir = path.resolve(changesDir);
  const resolved = path.resolve(baseDir, `${slug}.json`);
  if (!resolved.startsWith(`${baseDir}${path.sep}`)) {
    throw new Error(`Path traversal rejected for slug: '${slug}'`);
  }
  return resolved;
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function makeSlug(api: string, insightDate: string): string {
  return `${insightDate}-${slugify(api)}`;
}

export function loadIndex(indexPath = DEFAULT_INDEX_PATH): any[] {
  if (fs.existsSync(indexPath)) {
    try {
      return JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    } catch {
      console.warn('data/index.json is malformed — starting fresh');
    }
  }
  return [];
}

export function saveIndex(entries: any[], indexPath = DEFAULT_INDEX_PATH): void {
  fs.writeFileSync(indexPath, JSON.stringify(entries, null, 2) + '\n', 'utf-8');
}

export function getRecentFeedEntries(
  api: string,
  insightDate: string,
  maxEntries = 3,
  dataDir = DEFAULT_DATA_DIR
): [string | null, any[]] {
  const indexPath = path.join(dataDir, 'index.json');
  const changesDir = path.join(dataDir, 'changes');

  const index = loadIndex(indexPath);
  const apiEntries = index.filter((e) => e.api === api);
  if (apiEntries.length === 0) {
    return [null, []];
  }

  apiEntries.sort((a, b) => {
    const da = `${a.date || ''}-${a.slug || a.id || ''}`;
    const db = `${b.date || ''}-${b.slug || b.id || ''}`;
    return db.localeCompare(da);
  });

  let existingTodayContent: string | null = null;
  const recentHistory: any[] = [];

  for (const entry of apiEntries) {
    const entryDate = entry.date;
    const slug = entry.slug || entry.id;
    if (!slug || !entryDate || !SAFE_SLUG_RE.test(String(slug))) continue;

    const jsonPath = resolveContainedJsonPath(changesDir, String(slug));
    if (!fs.existsSync(jsonPath)) continue;

    try {
      const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
      const summary = doc.summary || '';
      const details = doc.details || '';
      const contentStr = `Summary: ${summary}\n\nDetails: ${details}`;
      const extractedMethods = doc.extracted_methods || [];
      const targetPaths = doc.target_paths || doc.extracted_paths || doc.target_schema_paths || [];

      if (entryDate === insightDate) {
        existingTodayContent = contentStr;
      } else if (recentHistory.length < maxEntries) {
        recentHistory.push({
          date: entryDate,
          slug,
          content: contentStr,
          extracted_methods: extractedMethods,
          target_paths: targetPaths,
          breaking: Boolean(doc.breaking ?? doc.is_breaking),
          ...(doc.diff_signature ? { diff_signature: doc.diff_signature } : {}),
        });
      }
    } catch (err: any) {
      console.warn(`Failed to read data file ${jsonPath}:`, err.message);
    }
  }

  return [existingTodayContent, recentHistory];
}

export function isSameInsight(existing: Record<string, any>, incoming: Record<string, any>): boolean {
  if (!existing || Object.keys(existing).length === 0) return true;
  if (existing.id && incoming.id && existing.id === incoming.id) return true;
  if (existing.title && incoming.title && existing.title.trim().toLowerCase() === incoming.title.trim().toLowerCase()) {
    return true;
  }
  const existingMethods = new Set((existing.extracted_methods || []).map((m: string) => String(m).toLowerCase()));
  const incomingMethods = (incoming.extracted_methods || []).map((m: string) => String(m).toLowerCase());
  if (existingMethods.size > 0 && incomingMethods.some((m: string) => existingMethods.has(m))) {
    return true;
  }
  const existingPaths = new Set((existing.target_paths || []).map((p: string) => String(p).toLowerCase()));
  const incomingPaths = (incoming.target_paths || []).map((p: string) => String(p).toLowerCase());
  if (existingPaths.size > 0 && incomingPaths.some((p: string) => existingPaths.has(p))) {
    return true;
  }
  if (existingMethods.size === 0 && incomingMethods.length === 0 && existingPaths.size === 0 && incomingPaths.length === 0) {
    if (existing.title === incoming.title || existing.summary === incoming.summary) {
      return true;
    }
  }
  return false;
}

export function writeInsight(
  insight: Record<string, any>,
  insightDate?: string,
  dataDir = DEFAULT_DATA_DIR
): string | null {
  const score = insight.interesting_score ?? 0;
  const api = insight.api || 'unknown';
  const isBreaking = Boolean(insight.breaking);

  // Breaking changes always get published regardless of score, because a dropped
  // breaking alert is worse than a noisy feed entry (insight 530514db).
  if (!isBreaking && score < INTERESTING_SCORE_THRESHOLD) {
    console.info(`  Skipping ${api} (interesting_score=${score} < ${INTERESTING_SCORE_THRESHOLD}, non-breaking)`);
    return null;
  }

  const resolvedDate = insightDate || new Date().toISOString().slice(0, 10);
  const changesDir = path.join(dataDir, 'changes');
  const indexPath = path.join(dataDir, 'index.json');

  fs.mkdirSync(changesDir, { recursive: true });

  const baseSlug = makeSlug(api, resolvedDate);
  const apiId = api ? api.split('.')[0].toLowerCase() : '';
  const canonicalMeta = findServiceMeta(apiId) || findServiceMeta(insight.service_name || insight.service || '');
  const serviceName = canonicalMeta?.name || insight.service_name || insight.service || 'Google Cloud';
  const title = insight.title || `${serviceName} API Update`;
  const summary = insight.summary || '';
  const details = insight.details || summary;
  const impact = normalizeImpact(insight.impact);
  const breaking = Boolean(insight.breaking);
  let tags = insight.tags || [];
  if (typeof tags === 'string') tags = [tags];

  let extractedMethods: string[] = [];
  if (Array.isArray(insight.extracted_methods)) {
    extractedMethods = insight.extracted_methods
      .map((m: any) => String(m).trim())
      .filter(Boolean);
  } else {
    const combined = `${summary} ${details}`;
    // Support standard 2-segment GCP RPC patterns (`service.method`) as well as 3+ segment paths (24ef8039)
    const matches = combined.match(/`([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+)`/g) || [];
    const filtered = matches
      .map((m) => m.slice(1, -1))
      .filter((token) => {
        if (/^(schemas|resources|parameters|auth)\./i.test(token)) return false;
        if (/\.(?:v\d+(?:alpha\d*|beta\d*|p\d+)?)$/i.test(token)) return false;
        if (/^[A-Z]/.test(token)) return false;
        return true;
      });
    extractedMethods = Array.from(new Set(filtered)).slice(0, 6);
  }

  const targetPaths = insight.target_paths || insight.extracted_paths || [];
  const migrationSteps = Array.isArray(insight.migration_steps)
    ? insight.migration_steps.map((s: any) => String(s).trim()).filter(Boolean)
    : [];
  const rawBreakingReasons = Array.isArray(insight.breaking_reasons) ? insight.breaking_reasons : [];

  const hasExplicitSlug = typeof insight.id === 'string' || typeof insight.slug === 'string';
  let finalSlug = sanitizeChangeSlug(insight.id || insight.slug, baseSlug);
  let filePath = resolveContainedJsonPath(changesDir, finalSlug);

  // Detect whether this is an update to an existing record or a distinct change on the same date (793bacc5)
  if (!hasExplicitSlug && fs.existsSync(filePath)) {
    let existingDoc: Record<string, any> = {};
    try {
      existingDoc = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch {}

    const isSame = isSameInsight(existingDoc, {
      id: insight.id,
      title,
      summary,
      extracted_methods: extractedMethods,
      target_paths: targetPaths,
    });

    if (!isSame) {
      let suffix = 2;
      while (fs.existsSync(path.join(changesDir, `${baseSlug}-${suffix}.json`))) {
        try {
          const suffixedDoc = JSON.parse(fs.readFileSync(path.join(changesDir, `${baseSlug}-${suffix}.json`), 'utf-8'));
          if (isSameInsight(suffixedDoc, { id: insight.id, title, summary, extracted_methods: extractedMethods, target_paths: targetPaths })) {
            break;
          }
        } catch {}
        suffix++;
      }
      finalSlug = `${baseSlug}-${suffix}`;
      filePath = path.join(changesDir, `${finalSlug}.json`);
    }
  }

  const isUpdate = fs.existsSync(filePath);
  let existing: Record<string, any> = {};
  if (isUpdate) {
    try {
      existing = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch (err: any) {
      console.warn(`Could not read existing file for update ${filePath}:`, err.message);
    }
  }

  const existingBreakingReasons = Array.isArray(existing.breaking_reasons) ? existing.breaking_reasons : [];
  const breakingReasons = Array.from(
    new Set(
      [...existingBreakingReasons, ...rawBreakingReasons]
        .map((r: any) => String(r).trim())
        .filter(Boolean)
    )
  );
  const mergedBreaking = Boolean(breaking || (isUpdate && existing.breaking));
  const impactRank: Record<string, number> = { low: 0, medium: 1, high: 2 };
  const existingImpact = typeof existing.impact === 'string' ? existing.impact.toLowerCase() : 'low';
  const mergedImpact =
    isUpdate && (impactRank[existingImpact] ?? 0) > (impactRank[impact] ?? 0)
      ? existingImpact
      : impact;
  const mergedScore = isUpdate
    ? Math.max(score, Number(existing.interesting_score ?? 0))
    : score;
  const mergedExtractedMethods = isUpdate && Array.isArray(existing.extracted_methods)
    ? Array.from(new Set([...existing.extracted_methods, ...extractedMethods].map((m: any) => String(m).trim()).filter(Boolean)))
    : extractedMethods;
  const mergedTargetPaths = isUpdate && Array.isArray(existing.target_paths)
    ? Array.from(new Set([...existing.target_paths, ...targetPaths].map((p: any) => String(p).trim()).filter(Boolean))).sort()
    : targetPaths;
  const mergedMigrationSteps = isUpdate && Array.isArray(existing.migration_steps)
    ? Array.from(new Set([...existing.migration_steps, ...migrationSteps].map((s: any) => String(s).trim()).filter(Boolean)))
    : migrationSteps;
  const mergedTags = isUpdate && Array.isArray(existing.tags)
    ? Array.from(new Set([...existing.tags, ...tags].map((t: any) => String(t).trim()).filter(Boolean)))
    : tags;
  const diffSignature = insight.diff_signature || existing.diff_signature;

  const entry = {
    id: finalSlug,
    date: resolvedDate,
    api,
    service: serviceName,
    title,
    summary,
    details,
    impact: mergedImpact,
    breaking: mergedBreaking,
    ...(breakingReasons.length > 0 ? { breaking_reasons: breakingReasons } : {}),
    interesting_score: mergedScore,
    tags: mergedTags,
    extracted_methods: mergedExtractedMethods,
    target_paths: mergedTargetPaths,
    ...(diffSignature ? { diff_signature: diffSignature } : {}),
    ...(mergedMigrationSteps.length > 0 ? { migration_steps: mergedMigrationSteps } : {}),
    status: existing.status ?? 'canary',
    lead_time_days: existing.lead_time_days !== undefined ? existing.lead_time_days : null,
    generated_at: existing.generated_at ?? new Date().toISOString(),
    ...(existing.official_release_date ? { official_release_date: existing.official_release_date } : {}),
    ...(existing.official_release_notes_url ? { official_release_notes_url: existing.official_release_notes_url } : {}),
    ...(existing.corroborated_at ? { corroborated_at: existing.corroborated_at } : {}),
    ...(existing.release_notes_summary ? { release_notes_summary: existing.release_notes_summary } : {}),
    ...(existing.release_notes_match ? { release_notes_match: existing.release_notes_match } : {}),
  };

  fs.writeFileSync(filePath, JSON.stringify(entry, null, 2) + '\n', 'utf-8');

  console.info(`  ${isUpdate ? 'Updated' : 'Written'}: ${filePath} (score=${mergedScore})`);

  // Update index
  const index = loadIndex(indexPath);
  const indexEntry = buildIndexEntry(entry);

  let replaced = false;
  for (let i = 0; i < index.length; i++) {
    if (index[i].id === finalSlug || index[i].slug === finalSlug) {
      index[i] = indexEntry;
      replaced = true;
      break;
    }
  }
  if (!replaced) {
    index.push(indexEntry);
  }

  index.sort((a, b) => {
    const da = `${a.date || ''}-${a.id || a.slug || ''}`;
    const db = `${b.date || ''}-${b.id || b.slug || ''}`;
    return db.localeCompare(da);
  });
  saveIndex(index, indexPath);

  return finalSlug;
}

export function writeInsights(
  insights: Array<Record<string, any>>,
  insightDate?: string,
  dataDir = DEFAULT_DATA_DIR
): string[] {
  const written: string[] = [];
  for (const insight of insights) {
    const slug = writeInsight(insight, insightDate, dataDir);
    if (slug) {
      written.push(slug);
    }
  }
  return written;
}

/** Build the canonical data/index.json manifest entry from a change document. */
export function buildIndexEntry(doc: Record<string, any>): Record<string, any> {
  const id = doc.id || doc.slug;
  const targetPaths = doc.target_paths || doc.extracted_paths || [];
  return {
    id,
    date: doc.date,
    api: doc.api,
    service: doc.service || doc.service_name,
    title: doc.title,
    summary: doc.summary,
    impact: doc.impact,
    breaking: Boolean(doc.breaking ?? doc.is_breaking),
    ...(Array.isArray(doc.breaking_reasons) && doc.breaking_reasons.length > 0
      ? { breaking_reasons: doc.breaking_reasons }
      : {}),
    interesting_score: Number(doc.interesting_score ?? 5),
    tags: Array.isArray(doc.tags) ? doc.tags : [],
    extracted_methods: Array.isArray(doc.extracted_methods) ? doc.extracted_methods : [],
    target_paths: Array.isArray(targetPaths) ? targetPaths : [],
    status: doc.status ?? 'canary',
    lead_time_days: doc.lead_time_days !== undefined ? doc.lead_time_days : null,
    generated_at: doc.generated_at,
    ...(doc.official_release_date ? { official_release_date: doc.official_release_date } : {}),
    ...(doc.official_release_notes_url ? { official_release_notes_url: doc.official_release_notes_url } : {}),
  };
}

/** Deterministically rebuild data/index.json from data/changes/*.json. */
export function rebuildIndexFromChanges(dataDir = DEFAULT_DATA_DIR): Record<string, any>[] {
  const changesDir = path.join(dataDir, 'changes');
  const indexPath = path.join(dataDir, 'index.json');
  if (!fs.existsSync(changesDir)) {
    saveIndex([], indexPath);
    return [];
  }

  const files = fs.readdirSync(changesDir).filter((f) => f.endsWith('.json'));
  const entries: Record<string, any>[] = [];

  for (const file of files) {
    const filePath = path.join(changesDir, file);
    try {
      const doc = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      entries.push(
        buildIndexEntry({
          ...doc,
          id: doc.id || doc.slug || file.replace('.json', ''),
        })
      );
    } catch (err: any) {
      console.warn(`Skipping malformed change file ${filePath}:`, err.message);
    }
  }

  entries.sort((a, b) => {
    const da = `${a.date || ''}-${a.id || a.slug || ''}`;
    const db = `${b.date || ''}-${b.id || b.slug || ''}`;
    return db.localeCompare(da);
  });

  saveIndex(entries, indexPath);
  return entries;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const entries = rebuildIndexFromChanges();
  console.log(`Synced ${entries.length} entries to data/index.json.`);
}
