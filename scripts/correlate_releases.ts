/**
 * Automated Canary -> GA Release Correlator for Google Cloud Radar.
 *
 * Scans official Google Cloud release note RSS/Atom feeds, detects when an
 * unpublished Canary method or feature is officially documented, calculates
 * the lead time (in days), and updates the JSON records and Firestore documents.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { XMLParser } from 'fast-xml-parser';
import { Firestore } from '@google-cloud/firestore';
import {
  getOfficialReleaseFeeds,
  getReleaseFeedUrls,
} from './taxonomy.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_FIRESTORE_DB = 'radar';
export const ARCHIVE_RETENTION_DAYS = 180;
export const RELEASE_PRIOR_GRACE_DAYS = 2;

export const GENERIC_METHOD_VERBS = new Set([
  'get',
  'list',
  'create',
  'insert',
  'update',
  'patch',
  'delete',
  'remove',
  'cancel',
  'export',
  'import',
  'search',
  'submit',
  'enable',
  'disable',
  'resume',
  'deploy',
  'verify',
  'revoke',
  'invoke',
  'notify',
  'lookup',
  'repair',
  'resize',
  'rotate',
  'revert',
  'commit',
  'finish',
  'attach',
  'detach',
  'ingest',
  'render',
  'report',
  'sample',
  'upload',
  'stream',
  'access',
  'assign',
  'accept',
  'reject',
  'rename',
  'expand',
  'extend',
  'filter',
  'format',
  'record',
  'return',
  'select',
  'switch',
  'toggle',
  'unlock',
  'mutate',
  'modify',
  'append',
]);

export const GENERIC_RESOURCE_SEGMENTS = new Set([
  'projects',
  'locations',
  'operations',
  'resources',
  'services',
  'methods',
  'v1',
  'v2',
  'v1beta1',
  'v1alpha',
]);

const _FEED_CACHE: Record<string, any[]> = {};

export function parseFeedDate(rawDate: unknown): string {
  if (!rawDate) return '';
  const str = String(rawDate).trim();
  if (!str) return '';
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  const isoMatch = str.match(/(\d{4}-\d{2}-\d{2})/);
  return isoMatch ? isoMatch[1] : '';
}

function subtractUtcDays(dateStr: string, days: number): string {
  const d = new Date(dateStr.slice(0, 10) + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWordBoundaryMatch(text: string, token: string): boolean {
  if (!token) return false;
  const re = new RegExp(`(?<![a-z0-9_])${escapeRegex(token)}(?![a-z0-9_])`, 'i');
  return re.test(text);
}

export function calculateLeadTime(canaryDateStr: string, gaDateStr: string): number {
  try {
    const d1 = new Date(canaryDateStr.slice(0, 10) + 'T00:00:00Z');
    const d2 = new Date(gaDateStr.slice(0, 10) + 'T00:00:00Z');
    if (Number.isNaN(d1.getTime()) || Number.isNaN(d2.getTime())) {
      return 0;
    }
    const diffDays = Math.round((d2.getTime() - d1.getTime()) / (1000 * 3600 * 24));
    return Math.max(0, diffDays);
  } catch {
    return 0;
  }
}

const HTML_ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
  apos: "'",
  nbsp: ' ',
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/gi, (match, key: string) => {
    return HTML_ENTITY_MAP[key.toLowerCase()] ?? match;
  });
}

function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractReleaseSections(
  content: string,
  title = '',
  bullets: string[] = []
): string[] {
  const rawContent = String(content || '');
  const cleanTitle = stripHtmlTags(String(title || ''));

  let bodySections: string[] = [];
  if (rawContent.trim()) {
    bodySections = rawContent
      .split(/<\/(?:p|li|section|div|h[1-6]|tr|article)>|<br\s*\/?>|\n{2,}/i)
      .map((chunk) => stripHtmlTags(chunk))
      .filter((s) => s.length > 0);
  } else if (Array.isArray(bullets) && bullets.length > 0) {
    bodySections = bullets.map((b) => stripHtmlTags(String(b))).filter((s) => s.length > 0);
  }

  if (bodySections.length === 0) {
    return cleanTitle ? [cleanTitle] : [];
  }
  if (bodySections.length === 1) {
    const combined = [cleanTitle, bodySections[0]].filter(Boolean).join(' ');
    return combined ? [combined] : [];
  }
  return cleanTitle ? [cleanTitle, ...bodySections] : bodySections;
}

export function extractBullets(content: string, title = ''): string[] {
  if (!content) return [];
  const text = stripHtmlTags(content);
  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 15);
  return sentences.slice(0, 5);
}

export function parseFeedXml(xmlContent: string): any[] {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    textNodeName: '#text',
  });

  const parsed = parser.parse(xmlContent);
  const entries: any[] = [];

  // 1. Atom feed (<feed><entry>...</feed>)
  if (parsed.feed && parsed.feed.entry) {
    const rawEntries = Array.isArray(parsed.feed.entry) ? parsed.feed.entry : [parsed.feed.entry];
    for (const item of rawEntries) {
      const title = typeof item.title === 'string' ? item.title : item.title?.['#text'] || '';
      let url = '';
      if (typeof item.link === 'string') {
        url = item.link;
      } else if (item.link?.['@_href']) {
        url = item.link['@_href'];
      } else if (Array.isArray(item.link)) {
        const alt = item.link.find((l: any) => l['@_rel'] === 'alternate' || !l['@_rel']);
        url = alt?.['@_href'] || item.link[0]?.['@_href'] || '';
      }

      const rawDate = item.updated || item.published || '';
      const dateStr = parseFeedDate(rawDate);
      const content = typeof item.content === 'string' ? item.content : item.content?.['#text'] || item.summary || '';

      if (title || content) {
        entries.push({
          title,
          url,
          date: dateStr,
          content: String(content),
          bullets: extractBullets(String(content), title),
        });
      }
    }
    return entries;
  }

  // 2. RSS feed (<rss><channel><item>...</rss>)
  const channel = parsed.rss?.channel || parsed.channel;
  if (channel && channel.item) {
    const rawItems = Array.isArray(channel.item) ? channel.item : [channel.item];
    for (const item of rawItems) {
      const title = typeof item.title === 'string' ? item.title : item.title?.['#text'] || '';
      const url = typeof item.link === 'string' ? item.link : item.link?.['#text'] || item.guid?.['#text'] || '';
      const dateStr = parseFeedDate(item.pubDate);
      const content = typeof item.description === 'string' ? item.description : item.description?.['#text'] || '';

      entries.push({
        title,
        url,
        date: dateStr,
        content: String(content),
        bullets: extractBullets(String(content), title),
      });
    }
  }

  return entries;
}

const GENERIC_SCHEMA_NAMES = new Set([
  'operation',
  'status',
  'empty',
  'request',
  'response',
  'policy',
  'binding',
  'location',
]);

function isHighSpecificitySchemaName(name: string): boolean {
  if (!name || name.length < 10) return false;
  if (GENERIC_SCHEMA_NAMES.has(name.toLowerCase())) return false;
  const camelHumps = name.match(/[A-Z][a-z0-9]+/g) || [];
  return camelHumps.length >= 2 || name.includes('_');
}

export function extractCandidateSchemaIdentifiers(changeMeta: Record<string, any>): string[] {
  const targetPaths = Array.isArray(changeMeta.target_paths) ? changeMeta.target_paths : [];
  const candidates = new Set<string>();

  for (const rawPath of targetPaths) {
    const p = String(rawPath || '').trim();
    const parts = p.split('.');
    if (parts[0] !== 'schemas' || parts.length < 2 || !parts[1]) continue;
    const schemaName = parts[1].replace(/\[\d+\]$/, '');
    if (isHighSpecificitySchemaName(schemaName)) {
      candidates.add(schemaName);
    }

    const stripped = schemaName.replace(/^GoogleCloud[A-Za-z0-9]*?V\d+(?:alpha\d*|beta\d*|p\d+b\d*)?(?=[A-Z])/, '');
    if (stripped && stripped !== schemaName && isHighSpecificitySchemaName(stripped)) {
      candidates.add(stripped);
    }
  }

  return Array.from(candidates).sort();
}

export function matchChangeAgainstReleases(changeMeta: Record<string, any>, releaseEntries: any[]): any | null {
  const firstDetected = String(
    changeMeta.first_detected || changeMeta.date || changeMeta.first_detected_at || ''
  ).slice(0, 10);
  const minDate = firstDetected ? subtractUtcDays(firstDetected, RELEASE_PRIOR_GRACE_DAYS) : '';

  const extractedMethods: string[] = (changeMeta.extracted_methods || [])
    .map((m: string) => String(m || '').trim())
    .filter((m: string) => m.includes('.'));
  const candidateSchemas = extractedMethods.length === 0 ? extractCandidateSchemaIdentifiers(changeMeta) : [];

  if (extractedMethods.length === 0 && candidateSchemas.length === 0) {
    return null;
  }

  // Sort chronologically oldest-first so we always match the earliest qualifying release (9bd4c64e)
  const chronologicalReleases = [...releaseEntries].sort((a, b) =>
    String(a?.date || '').localeCompare(String(b?.date || ''))
  );

  for (const release of chronologicalReleases) {
    const relDate = release.date;
    if (!relDate || (minDate && relDate < minDate)) {
      continue; // Skip releases older than the prior grace window
    }

    const rawSections: string[] =
      Array.isArray(release.sections) && release.sections.length > 0 && !release.content
        ? extractReleaseSections(
            release.sections.join('\n\n'),
            release.title || '',
            release.bullets || []
          )
        : extractReleaseSections(
            release.content || '',
            release.title || '',
            release.bullets || []
          );

    const sections = rawSections.map((s) => s.toLowerCase()).filter(Boolean);
    if (sections.length === 0) continue;

    for (const section of sections) {
      for (const rawMethod of extractedMethods) {
        const fullMethod = rawMethod.toLowerCase();
        const rawSegments = rawMethod.split('.').filter(Boolean);
        const segments = rawSegments.map((s) => s.toLowerCase());
        if (segments.length < 2) continue;

        if (hasWordBoundaryMatch(section, fullMethod)) {
          return release;
        }

        const leafRaw = rawSegments[rawSegments.length - 1] || rawMethod;
        const leaf = segments[segments.length - 1] || fullMethod;
        const resource = segments[segments.length - 2];
        const resourcePair = `${resource}.${leaf}`;

        if (hasWordBoundaryMatch(section, resourcePair)) {
          return release;
        }

        if (resource.length >= 5 && !GENERIC_RESOURCE_SEGMENTS.has(resource)) {
          const resourceSingular =
            resource.endsWith('s') && resource.length >= 6 ? resource.slice(0, -1) : resource;
          const hasResource =
            hasWordBoundaryMatch(section, resource) ||
            (resourceSingular !== resource && hasWordBoundaryMatch(section, resourceSingular));
          if (hasResource && hasWordBoundaryMatch(section, leaf)) {
            return release;
          }
        }

        // Only allow standalone leaf match for distinctive camelCase technical identifiers
        const isCamelCaseLeaf = /[a-z][A-Z]/.test(leafRaw);
        if (
          isCamelCaseLeaf &&
          leaf.length >= 7 &&
          !GENERIC_METHOD_VERBS.has(leaf) &&
          hasWordBoundaryMatch(section, leaf)
        ) {
          return release;
        }
      }

      if (extractedMethods.length === 0) {
        for (const schemaToken of candidateSchemas) {
          if (hasWordBoundaryMatch(section, schemaToken.toLowerCase())) {
            return release;
          }
        }
      }
    }
  }

  return null;
}

export function loadReleaseArchive(archivePath: string): Record<string, any[]> {
  if (fs.existsSync(archivePath)) {
    try {
      const data = JSON.parse(fs.readFileSync(archivePath, 'utf-8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        return data;
      }
    } catch (err: any) {
      console.warn(`Warning loading release archive: ${err.message}`);
    }
  }
  return {};
}

export function saveReleaseArchive(archivePath: string, archiveData: Record<string, any[]>): void {
  try {
    const cutoffDate = new Date(Date.now() - ARCHIVE_RETENTION_DAYS * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 10);

    const leanArchive: Record<string, any[]> = {};
    for (const [feedUrl, entries] of Object.entries(archiveData)) {
      const feedEntries = [];
      for (const e of entries) {
        const d = e.date || '';
        if (d && d < cutoffDate) continue;
        const bullets = e.bullets || extractBullets(e.content || '', e.title || '');
        const sections =
          Array.isArray(e.sections) && e.sections.length > 0 && !e.content
            ? e.sections.slice(0, 40)
            : extractReleaseSections(e.content || '', '', bullets).slice(0, 40);
        feedEntries.push({
          title: e.title || '',
          url: e.url || '',
          date: d,
          bullets,
          sections,
        });
      }
      if (feedEntries.length > 0) {
        leanArchive[feedUrl] = feedEntries;
      }
    }

    fs.mkdirSync(path.dirname(path.resolve(archivePath)), { recursive: true });
    fs.writeFileSync(archivePath, JSON.stringify(leanArchive, null, 2) + '\n', 'utf-8');
  } catch (err: any) {
    console.warn(`Warning saving release archive: ${err.message}`);
  }
}

export function updateJsonFile(filePath: string, releaseInfo: any, leadTimeDays: number): boolean {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const data = JSON.parse(raw);

    data.status = 'released';
    data.lead_time_days = leadTimeDays;
    data.official_release_date = releaseInfo.date;
    data.official_release_notes_url = releaseInfo.url || '';

    fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
    return true;
  } catch (err: any) {
    console.error(`Error updating ${filePath}: ${err.message}`);
    return false;
  }
}

export function syncIndexManifest(
  dataDir: string,
  updates: Array<{ slug: string; releaseInfo: any; leadTimeDays: number }>
): boolean {
  if (updates.length === 0) return false;
  const indexPath = path.join(dataDir, 'index.json');
  if (!fs.existsSync(indexPath)) return false;

  try {
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    if (!Array.isArray(index)) return false;

    const updateMap = new Map(updates.map((u) => [u.slug, u]));
    let changed = false;

    for (const entry of index) {
      const slug = entry?.id || entry?.slug;
      const match = slug ? updateMap.get(slug) : undefined;
      if (!match) continue;

      entry.status = 'released';
      entry.lead_time_days = match.leadTimeDays;
      entry.official_release_date = match.releaseInfo.date;
      entry.official_release_notes_url = match.releaseInfo.url || '';
      changed = true;
    }

    if (changed) {
      fs.writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n', 'utf-8');
    }
    return changed;
  } catch (err: any) {
    console.error(`Error syncing index manifest ${indexPath}: ${err.message}`);
    return false;
  }
}

export async function updateFirestoreRelease(
  firestore: Firestore,
  slug: string,
  releaseInfo: any,
  leadTimeDays: number
): Promise<boolean> {
  try {
    const relDate = `${releaseInfo.date.slice(0, 10)}T00:00:00.000Z`;
    await firestore.collection('changes').doc(slug).update({
      status: 'released',
      lead_time_days: leadTimeDays,
      official_release_date: relDate,
      official_release_notes_url: releaseInfo.url || '',
      last_updated_at: new Date().toISOString(),
    });
    return true;
  } catch (err: any) {
    console.error(`Error updating Firestore document ${slug}: ${err.message}`);
    return false;
  }
}

export async function fetchFeedEntries(feedUrl: string, archive?: Record<string, any[]>): Promise<any[]> {
  if (_FEED_CACHE[feedUrl]) {
    return _FEED_CACHE[feedUrl];
  }

  let entries: any[] = [];
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    const res = await fetch(feedUrl, { signal: controller.signal });
    clearTimeout(timeout);

    if (res.ok) {
      const xml = await res.text();
      entries = parseFeedXml(xml);
    }
  } catch (err: any) {
    console.warn(`Could not fetch live feed from ${feedUrl}: ${err.message}`);
  }

  // Merge live entries into archive and archive entries into result (40191c37)
  if (archive) {
    if (!archive[feedUrl]) {
      archive[feedUrl] = [];
    }
    const archSeen = new Set(archive[feedUrl].map((e) => `${e.date}-${e.title}`));
    for (const liveItem of entries) {
      const key = `${liveItem.date}-${liveItem.title}`;
      if (!archSeen.has(key)) {
        archive[feedUrl].push(liveItem);
        archSeen.add(key);
      }
    }

    const seen = new Set(entries.map((e) => `${e.date}-${e.title}`));
    for (const archItem of archive[feedUrl]) {
      const key = `${archItem.date}-${archItem.title}`;
      if (!seen.has(key)) {
        entries.push(archItem);
        seen.add(key);
      }
    }
  }

  entries.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  _FEED_CACHE[feedUrl] = entries;
  return entries;
}

export async function runCorrelation(options: {
  dataDir?: string;
  archivePath?: string;
  projectId?: string;
  databaseId?: string;
  dryRun?: boolean;
}): Promise<any[]> {
  const dataDir = options.dataDir || path.resolve(__dirname, '../data');
  const changesDir = path.join(dataDir, 'changes');
  const archivePath = options.archivePath || path.join(dataDir, 'release_notes_archive.json');

  const archive = loadReleaseArchive(archivePath);

  let firestore: Firestore | null = null;
  if (!options.dryRun && options.projectId) {
    try {
      firestore = new Firestore({
        projectId: options.projectId,
        databaseId: options.databaseId || DEFAULT_FIRESTORE_DB,
      });
    } catch (err: any) {
      console.warn(`Could not initialise Firestore: ${err.message}`);
    }
  }

  const changeFiles = fs.existsSync(changesDir)
    ? fs.readdirSync(changesDir).filter((f) => f.endsWith('.json'))
    : [];

  // First pass: parse canary change files and collect unique feed URLs to pre-fetch concurrently (dfa3a32e)
  const canaryCandidates: Array<{ file: string; filePath: string; doc: any; feedUrls: string[] }> = [];
  const uniqueFeedUrls = new Set<string>();

  for (const file of changeFiles) {
    const filePath = path.join(changesDir, file);
    try {
      const doc = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (doc.status === 'released') continue;

      const apiName = doc.api ? doc.api.split('.')[0] : '';
      const feedUrls = getReleaseFeedUrls(apiName);
      if (feedUrls.length === 0) continue;

      canaryCandidates.push({ file, filePath, doc, feedUrls });
      for (const u of feedUrls) uniqueFeedUrls.add(u);
    } catch (err: any) {
      console.error(`Error processing ${file}: ${err.message}`);
    }
  }

  // Pre-fetch all unique release feeds concurrently (bounded pool = 8)
  if (uniqueFeedUrls.size > 0) {
    const urlsToFetch = Array.from(uniqueFeedUrls);
    let feedIdx = 0;
    const workerCount = Math.min(8, urlsToFetch.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (true) {
          const i = feedIdx++;
          if (i >= urlsToFetch.length) return;
          await fetchFeedEntries(urlsToFetch[i], archive);
        }
      })
    );
  }

  const matchedResults: any[] = [];
  const firestoreUpdates: Array<{ slug: string; releaseInfo: any; leadTimeDays: number }> = [];

  for (const { filePath, doc, feedUrls } of canaryCandidates) {
    for (const feedUrl of feedUrls) {
      const releaseEntries = await fetchFeedEntries(feedUrl, archive);
      const match = matchChangeAgainstReleases(doc, releaseEntries);
      if (match) {
        const detectedDate = String(
          doc.first_detected ||
            doc.date ||
            doc.first_detected_at ||
            (doc.id && /^\d{4}-\d{2}-\d{2}/.test(String(doc.id)) ? String(doc.id).slice(0, 10) : '')
        ).slice(0, 10);
        const leadTime = calculateLeadTime(detectedDate, match.date);
        const slug = doc.id || doc.slug || path.basename(filePath, '.json');
        matchedResults.push({
          slug,
          filePath,
          releaseInfo: match,
          leadTimeDays: leadTime,
        });

        if (!options.dryRun) {
          updateJsonFile(filePath, match, leadTime);
          if (firestore) {
            firestoreUpdates.push({ slug, releaseInfo: match, leadTimeDays: leadTime });
          }
        }
        break;
      }
    }
  }

  // Commit matched Firestore updates in batches of up to 400 (dfa3a32e)
  if (!options.dryRun && firestore && firestoreUpdates.length > 0) {
    const nowIso = new Date().toISOString();
    for (let i = 0; i < firestoreUpdates.length; i += 400) {
      const batch = firestore.batch();
      for (const item of firestoreUpdates.slice(i, i + 400)) {
        const relDate = `${item.releaseInfo.date.slice(0, 10)}T00:00:00.000Z`;
        batch.update(firestore.collection('changes').doc(item.slug), {
          status: 'released',
          lead_time_days: item.leadTimeDays,
          official_release_date: relDate,
          official_release_notes_url: item.releaseInfo.url || '',
          last_updated_at: nowIso,
        });
      }
      await batch.commit();
    }
  }

  if (!options.dryRun && matchedResults.length > 0) {
    syncIndexManifest(dataDir, matchedResults);
  }
  saveReleaseArchive(archivePath, archive);
  return matchedResults;
}

export function parseCorrelateArgs(args: string[]): {
  dryRun: boolean;
  projectId: string | undefined;
  databaseId: string;
} {
  const dryRun = args.includes('--dry-run');
  const projectIdx = args.indexOf('--project');
  const projectId =
    projectIdx !== -1 && args[projectIdx + 1] ? args[projectIdx + 1] : undefined;
  const databaseIdx = args.indexOf('--database');
  const databaseId =
    databaseIdx !== -1 && args[databaseIdx + 1] ? args[databaseIdx + 1] : DEFAULT_FIRESTORE_DB;

  return { dryRun, projectId, databaseId };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const options = parseCorrelateArgs(process.argv.slice(2));

  runCorrelation(options).catch((err) => {
    console.error('Fatal correlate_releases error:', err);
    process.exit(1);
  });
}
