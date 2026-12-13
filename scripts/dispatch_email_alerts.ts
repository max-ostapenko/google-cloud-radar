/**
 * Dispatches transactional email alerts to registered subscribers
 * when breaking changes or critical schema evolutions are detected.
 *
 * Supports Resend API with idempotency tracking in Cloud Firestore.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { Firestore } from '@google-cloud/firestore';
import { isChangeWatchedBySubscriber } from './taxonomy.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(REPO_ROOT, 'data');
const CHANGES_DIR = path.join(DATA_DIR, 'changes');

// Load environment variables from .env if present
dotenv.config({ path: path.join(REPO_ROOT, '.env') });

export const DEFAULT_GCP_PROJECT = 'gcp-cloud-radar';
export const DEFAULT_FIRESTORE_DB = 'radar';
export const RESEND_API_URL = 'https://api.resend.com/emails';
export const DEFAULT_FROM_EMAIL = 'Google Cloud Radar <alerts@google-cloud-radar.com>';
export const FALLBACK_SANDBOX_FROM_EMAIL = 'Google Cloud Radar <onboarding@resend.dev>';

export interface Subscriber {
  uid: string;
  email: string;
  all_services: boolean;
  watched_services: string[];
}

export interface SendEmailOptions {
  apiKey: string;
  fromEmail: string;
  toEmail: string;
  subject: string;
  htmlContent: string;
  textContent?: string;
  allowDevFallback?: boolean;
  maxRetries?: number;
  baseDelayMs?: number;
}

export const EMAIL_SEND_PACING_MS = 250;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildEmailIdempotencyHash(email: string): string {
  return crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 24);
}

export function buildAlertDocId(slug: string, email: string): string {
  return `${slug}_${buildEmailIdempotencyHash(email)}`;
}

export function buildLegacyEmailKey(email: string): string {
  return email.replace(/[^a-zA-Z0-9]/g, '_');
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

export function isDevEnvironment(): boolean {
  const env = (process.env.ENVIRONMENT || '').toLowerCase();
  if (['production', 'prod'].includes(env)) {
    return false;
  }
  const ci = (process.env.CI || '').toLowerCase();
  if (['true', '1'].includes(ci) || process.env.GITHUB_ACTIONS === 'true') {
    return false;
  }
  return true;
}

export async function sendResendEmail(options: SendEmailOptions): Promise<boolean> {
  const {
    apiKey,
    fromEmail,
    toEmail,
    subject,
    htmlContent,
    textContent,
    allowDevFallback = false,
    maxRetries = 3,
    baseDelayMs = 1000,
  } = options;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'User-Agent': 'Google-Cloud-Radar-Dispatcher/1.0',
  };

  const unsubscribeUrl = 'https://google-cloud-radar.com/?action=alerts&unsubscribe=true';
  const unsubscribeMailto = 'mailto:alerts@google-cloud-radar.com?subject=unsubscribe';

  const payload: Record<string, any> = {
    from: fromEmail,
    to: [toEmail],
    subject,
    html: htmlContent,
    headers: {
      'List-Unsubscribe': `<${unsubscribeUrl}>, <${unsubscribeMailto}>`,
    },
  };
  if (textContent) {
    payload.text = textContent;
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(RESEND_API_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

      if (res.ok) {
        const data: any = await res.json().catch(() => ({}));
        console.log(`✓ Email successfully sent to ${toEmail} (Resend ID: ${data.id || 'N/A'})`);
        return true;
      }

      const errorMsg = await res.text();
      if (
        allowDevFallback &&
        (errorMsg.toLowerCase().includes('domain') || res.status === 403) &&
        fromEmail !== FALLBACK_SANDBOX_FROM_EMAIL
      ) {
        console.warn(
          `[DEV ENV] Domain in '${fromEmail}' is not yet verified in Resend. Retrying with '${FALLBACK_SANDBOX_FROM_EMAIL}' sandbox domain...`
        );
        return sendResendEmail({
          ...options,
          fromEmail: FALLBACK_SANDBOX_FROM_EMAIL,
          allowDevFallback: false,
        });
      }

      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        const retryAfterHeader = res.headers?.get?.('retry-after');
        const parsedRetryAfter = retryAfterHeader ? Number(retryAfterHeader) : NaN;
        const waitMs =
          Number.isFinite(parsedRetryAfter) && parsedRetryAfter > 0
            ? Math.min(15000, Math.round(parsedRetryAfter * 1000))
            : baseDelayMs * 2 ** attempt;
        console.warn(
          `⚠ Resend API HTTP ${res.status} for ${toEmail} (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${waitMs}ms...`
        );
        await sleep(waitMs);
        continue;
      }

      console.error(`✗ Resend API HTTP error sending to ${toEmail} (${res.status}): ${errorMsg}`);
      return false;
    } catch (err: any) {
      if (attempt < maxRetries) {
        const waitMs = baseDelayMs * 2 ** attempt;
        console.warn(
          `⚠ Resend network error for ${toEmail} (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${waitMs}ms: ${err.message}`
        );
        await sleep(waitMs);
        continue;
      }
      console.error(`✗ Failed to send email to ${toEmail}: ${err.message}`);
      return false;
    }
  }

  return false;
}

export function formatAlertSubject(changes: Array<Record<string, any>>): string {
  if (changes.length === 0) {
    return '⚠️ [Breaking Alert] Google Cloud Radar Update';
  }
  if (changes.length === 1) {
    const c = changes[0];
    const serviceName = String(c.service || c.service_name || 'Google Cloud').trim();
    let title = String(c.title || 'Breaking Change Detected').trim();

    // Avoid duplicating service prefixes (e.g. "Vertex AI: Vertex AI: ...") (82f62c05)
    const escapedService = serviceName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const servicePrefixRegex = new RegExp(`^${escapedService}\\s*[:\\-–—]\\s*`, 'i');
    if (servicePrefixRegex.test(title)) {
      title = title.replace(servicePrefixRegex, '');
    } else {
      const shortName = serviceName.replace(/^Google\s+|^Cloud\s+/i, '').trim();
      if (shortName.length > 2) {
        const escapedShort = shortName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const shortPrefixRegex = new RegExp(`^${escapedShort}\\s*[:\\-–—]\\s*`, 'i');
        if (shortPrefixRegex.test(title)) {
          title = title.replace(shortPrefixRegex, '');
        }
      }
    }
    return `⚠️ [Breaking Alert] ${serviceName}: ${title}`;
  }
  const services = Array.from(
    new Set(changes.map((c) => c.service || c.service_name || 'Google Cloud'))
  );
  const servicesStr =
    services.length <= 2
      ? services.join(', ')
      : `${services.slice(0, 2).join(', ')} +${services.length - 2} more`;
  return `⚠️ [Breaking Alert] ${changes.length} breaking changes detected (${servicesStr})`;
}

function getApiVersionPart(api: string): string {
  const parts = String(api || '').trim().split('.');
  return parts.length > 1 ? parts.slice(1).join('.') : '';
}

function isStableApiVersion(version: string): boolean {
  if (!version) return false;
  return !/(alpha|beta)/i.test(version);
}

/**
 * Collapses same-day sibling versions of the same API (e.g. aiplatform.v1 + aiplatform.v1beta1)
 * into a single representative entry, preferring breaking > stable > higher interesting_score,
 * unioning extracted_methods and attaching affected_versions when multiple siblings exist.
 */
export function deduplicateSameDaySiblingChanges<T extends Record<string, any>>(
  changes: T[]
): Array<T & { affected_versions?: string[] }> {
  const groups = new Map<string, T[]>();
  const orderedKeys: string[] = [];

  changes.forEach((change, index) => {
    const date = String(change.date || '').slice(0, 10).trim();
    const rawApi = String(change.api || '').trim();
    const baseApi = rawApi.split('.')[0].toLowerCase().trim();
    const key = date && baseApi ? `${date}|${baseApi}` : `__single_${String(change.slug || change.id || index)}`;
    const existing = groups.get(key);
    if (existing) {
      existing.push(change);
    } else {
      groups.set(key, [change]);
      orderedKeys.push(key);
    }
  });

  const result: T[] = [];
  for (const key of orderedKeys) {
    const group = groups.get(key)!;
    if (group.length === 1) {
      result.push(group[0]);
      continue;
    }

    const sorted = [...group].sort((a, b) => {
      const breakingDiff = Number(Boolean(b.breaking)) - Number(Boolean(a.breaking));
      if (breakingDiff !== 0) return breakingDiff;

      const aStable = isStableApiVersion(getApiVersionPart(a.api || ''));
      const bStable = isStableApiVersion(getApiVersionPart(b.api || ''));
      if (aStable !== bStable) return Number(bStable) - Number(aStable);

      const scoreDiff = Number(b.interesting_score || 0) - Number(a.interesting_score || 0);
      if (scoreDiff !== 0) return scoreDiff;

      const aMethods = Array.isArray(a.extracted_methods) ? a.extracted_methods.length : 0;
      const bMethods = Array.isArray(b.extracted_methods) ? b.extracted_methods.length : 0;
      return bMethods - aMethods;
    });

    const primary = sorted[0];
    const unionMethods = Array.from(
      new Set(
        group.flatMap((c) => (Array.isArray(c.extracted_methods) ? c.extracted_methods : []))
      )
    );
    const affectedVersions = Array.from(
      new Set(group.map((c) => getApiVersionPart(c.api || '')).filter(Boolean))
    );

    result.push({
      ...primary,
      extracted_methods: unionMethods,
      ...(affectedVersions.length > 1 ? { affected_versions: affectedVersions } : {}),
    });
  }

  return result;
}

export function buildCanonicalChangeUrl(change: {
  slug?: string;
  id?: string;
  api?: string;
}): string {
  const rawSlug = String(change.slug || change.id || '').trim();
  if (!rawSlug) {
    return 'https://google-cloud-radar.com';
  }
  const versionMatch = rawSlug.match(/^(.+?)[-_](v[0-9]+[a-z0-9]*|alpha|beta)(-[0-9]+)?$/i);
  if (versionMatch) {
    const groupedSlug = `${versionMatch[1]}${versionMatch[3] || ''}`;
    const version = versionMatch[2];
    return `https://google-cloud-radar.com/changes/${encodeURIComponent(groupedSlug)}#version=${encodeURIComponent(version)}`;
  }
  return `https://google-cloud-radar.com/changes/${encodeURIComponent(rawSlug)}`;
}

export function renderChangeCardHtml(change: Record<string, any>, isSingle = true): string {
  const rawService = change.service || change.service_name || 'Google Cloud Service';
  const rawTitle = change.title || `${rawService} Breaking Change Detected`;
  const rawSummary = change.summary || '';
  const rawApi = change.api || '';
  const rawDate = change.date || new Date().toISOString().slice(0, 10);
  const extractedMethods: string[] = Array.isArray(change.extracted_methods)
    ? change.extracted_methods
    : [];
  const tags: string[] = Array.isArray(change.tags) ? change.tags : [];

  const serviceName = escapeHtml(String(rawService));
  const title = escapeHtml(String(rawTitle));
  const summary = escapeHtml(String(rawSummary));
  const api = escapeHtml(String(rawApi));
  const dateStr = escapeHtml(String(rawDate));
  const diffUrl = buildCanonicalChangeUrl(change);

  let methodsHtml = '';
  if (extractedMethods.length > 0) {
    const methodsItems = extractedMethods
      .slice(0, 8)
      .map(
        (m) =>
          `<li style="margin-bottom: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12px; color: #b3261e;"><code>${escapeHtml(String(m))}</code></li>`
      )
      .join('');
    methodsHtml = `
        <div style="margin-top: 16px; margin-bottom: 16px; padding: 12px 14px; background-color: #ffffff; border: 1px solid #e0e0e0; border-left: 4px solid #ea4335; border-radius: 6px;">
          <strong style="display: block; margin-bottom: 8px; font-size: 12px; color: #b3261e; text-transform: uppercase; letter-spacing: 0.5px;">Impacted Methods &amp; Schema Elements:</strong>
          <ul style="margin: 0; padding-left: 20px;">
            ${methodsItems}
          </ul>
        </div>
        `;
  }

  const tagsHtml = tags
    .slice(0, 6)
    .map(
      (t) =>
        `<span style="display: inline-block; background-color: #f1f3f4; color: #5f6368; border: 1px solid #e8eaed; padding: 2px 7px; border-radius: 4px; font-size: 11px; margin-right: 6px; margin-bottom: 6px; font-family: ui-monospace, Menlo, monospace;">#${escapeHtml(String(t))}</span>`
    )
    .join('');

  const titleTag = isSingle ? 'h1' : 'h2';

  return `
    <div style="${isSingle ? '' : 'padding: 24px 0; border-top: 1px solid #e8eaed;'}">
      <!-- Meta Row -->
      <div style="font-size: 12.5px; color: #5f6368; margin-bottom: 8px;">
        <strong style="color: #1a73e8; font-size: 13.5px;">${serviceName}</strong> &nbsp;•&nbsp; <code style="font-family: monospace; background: #f1f3f4; padding: 2px 6px; border-radius: 4px;">${api}</code> &nbsp;•&nbsp; ${dateStr}
      </div>

      <!-- Title -->
      <${titleTag} style="font-size: ${isSingle ? '20px' : '18px'}; font-weight: 700; color: #202124; margin: 0 0 14px 0; line-height: 1.35; letter-spacing: -0.2px;">
        ${title}
      </${titleTag}>

      <!-- Summary -->
      <p style="font-size: 14.5px; color: #3c4043; line-height: 1.55; margin: 0 0 16px 0;">
        ${summary}
      </p>

      <!-- Extracted Methods -->
      ${methodsHtml}

      <!-- Tags -->
      <div style="margin-top: 14px; margin-bottom: 20px;">
        ${tagsHtml}
      </div>

      <!-- CTA Button -->
      <div style="text-align: ${isSingle ? 'center' : 'left'}; margin-top: 16px; margin-bottom: 8px;">
        <a href="${diffUrl}" target="_blank" style="display: inline-block; background-color: #1a73e8; color: #ffffff; font-size: 13.5px; font-weight: 600; text-decoration: none; padding: 10px 20px; border-radius: 6px; box-shadow: 0 1px 3px rgba(26,115,232,0.3);">
          View Full AST Diff &amp; Impact Analysis →
        </a>
      </div>
    </div>
  `;
}

export function renderBreakingChangesEmailHtml(changes: Array<Record<string, any>>): string {
  if (changes.length === 0) return '';
  const isSingle = changes.length === 1;
  const firstChange = changes[0];
  const serviceName = escapeHtml(String(firstChange.service || firstChange.service_name || 'Google Cloud'));
  const headerBadge = isSingle ? '⚠️ Breaking Alert' : `⚠️ ${changes.length} Breaking Alerts`;
  const pageTitle = isSingle ? `Breaking Alert: ${serviceName}` : `${changes.length} Breaking Changes Detected`;

  const introHtml = !isSingle
    ? `<div style="font-size: 14.5px; color: #3c4043; line-height: 1.5; margin-bottom: 20px; padding-bottom: 12px;">
        We detected <strong>${changes.length} breaking changes</strong> affecting your watched services in the latest crawl:
       </div>`
    : '';

  const cardsHtml = changes
    .map((c) => renderChangeCardHtml(c, isSingle))
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${pageTitle}</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f8f9fa; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #202124; line-height: 1.5;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color: #f8f9fa; padding: 24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" style="max-width: 580px; background-color: #ffffff; border-radius: 12px; overflow: hidden; border: 1px solid #dadce0; box-shadow: 0 2px 6px rgba(0,0,0,0.04);">
          <!-- Header Branding -->
          <tr>
            <td style="padding: 20px 24px; background-color: #202124; border-bottom: 1px solid #3c4043;">
              <table role="presentation" width="100%">
                <tr>
                  <td>
                    <span style="font-size: 16px; font-weight: 700; color: #ffffff; letter-spacing: -0.2px;">
                      Google Cloud <span style="color: #8ab4f8;">Radar</span>
                    </span>
                  </td>
                  <td align="right">
                    <span style="background-color: rgba(234,67,53,0.2); color: #f28b82; border: 1px solid #ea4335; padding: 3px 8px; border-radius: 12px; font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px;">
                      ${headerBadge}
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Main Content -->
          <tr>
            <td style="padding: 28px 24px;">
              ${introHtml}
              ${cardsHtml}
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding: 18px 24px; background-color: #f8f9fa; border-top: 1px solid #dadce0; text-align: center; font-size: 12px; color: #70757a;">
              You received this automated notification because you subscribed to instant breaking change alerts on <a href="https://google-cloud-radar.com" style="color: #1a73e8; text-decoration: none;">Google Cloud Radar</a>.<br><br>
              <a href="https://google-cloud-radar.com/?action=alerts" style="color: #5f6368; text-decoration: underline;">Manage Alert Preferences</a> &nbsp;|&nbsp; <a href="https://google-cloud-radar.com/?impact=breaking" style="color: #5f6368; text-decoration: underline;">View All Breaking Alerts</a> &nbsp;|&nbsp; <a href="https://google-cloud-radar.com/?action=alerts&amp;unsubscribe=true" style="color: #5f6368; text-decoration: underline;">Unsubscribe</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;
}

export function renderBreakingChangesEmailText(changes: Array<Record<string, any>>): string {
  if (changes.length === 0) return '';
  const isSingle = changes.length === 1;
  const lines: string[] = [
    isSingle ? '⚠️ GOOGLE CLOUD RADAR BREAKING CHANGE ALERT' : `⚠️ GOOGLE CLOUD RADAR — ${changes.length} BREAKING CHANGES DETECTED`,
    '========================================================================',
    '',
  ];

  for (const c of changes) {
    const rawService = c.service || c.service_name || 'Google Cloud Service';
    const rawTitle = c.title || `${rawService} Breaking Change Detected`;
    const rawSummary = c.summary || '';
    const rawApi = c.api || '';
    const rawDate = c.date || new Date().toISOString().slice(0, 10);
    const diffUrl = buildCanonicalChangeUrl(c);
    const extractedMethods: string[] = Array.isArray(c.extracted_methods) ? c.extracted_methods : [];

    lines.push(`* [${rawService}] ${rawTitle}`);
    lines.push(`  API: ${rawApi} · Date: ${rawDate}`);
    if (rawSummary) {
      lines.push(`  Summary: ${rawSummary}`);
    }
    if (extractedMethods.length > 0) {
      lines.push(`  Impacted Methods: ${extractedMethods.slice(0, 8).join(', ')}`);
    }
    lines.push(`  View Diff: ${diffUrl}`);
    lines.push('');
  }

  lines.push('------------------------------------------------------------------------');
  lines.push('Manage alerts: https://google-cloud-radar.com/?action=alerts');
  lines.push('Unsubscribe: https://google-cloud-radar.com/?action=alerts&unsubscribe=true');

  return lines.join('\n');
}

export function renderBreakingEmailText(change: Record<string, any>): string {
  return renderBreakingChangesEmailText([change]);
}

export function renderBreakingEmailHtml(change: Record<string, any>): string {
  return renderBreakingChangesEmailHtml([change]);
}

export function isServiceWatched(
  subscriber: {
    all_services?: boolean;
    allServices?: boolean;
    watched_services?: string[];
    watchedServices?: string[];
  },
  serviceSlugOrChange: string | Record<string, any>,
  api?: string
): boolean {
  if (typeof serviceSlugOrChange === 'object' && serviceSlugOrChange !== null) {
    return isChangeWatchedBySubscriber(subscriber, serviceSlugOrChange);
  }
  return isChangeWatchedBySubscriber(subscriber, {
    service: serviceSlugOrChange,
    api: api || '',
  });
}

export async function fetchFirestoreSubscribers(
  projectId: string = DEFAULT_GCP_PROJECT,
  databaseId: string = DEFAULT_FIRESTORE_DB,
  existingFirestore?: Firestore
): Promise<Subscriber[]> {
  try {
    const firestore =
      existingFirestore || new Firestore({ projectId, databaseId: databaseId || DEFAULT_FIRESTORE_DB });
    const snapshot = await firestore.collection('users').get();
    const subscribers: Subscriber[] = [];
    for (const doc of snapshot.docs) {
      const data = doc.data();
      const email = data.email || '';
      const uid = data.uid || doc.id;
      const breakingAlerts = data.breakingAlerts ?? data.breaking_alerts ?? true;
      const allServices = data.allServices ?? data.all_services ?? true;
      const watchedServices = Array.isArray(data.watchedServices)
        ? data.watchedServices
        : Array.isArray(data.watched_services)
        ? data.watched_services
        : [];

      if (email && breakingAlerts) {
        subscribers.push({
          uid,
          email,
          all_services: allServices,
          watched_services: watchedServices,
        });
      }
    }
    return subscribers;
  } catch (err: any) {
    console.warn(`Failed to fetch Firestore subscribers: ${err.message}`);
    return [];
  }
}

export async function loadSentAlertDocs(
  firestore: Firestore,
  docIds: string[]
): Promise<Map<string, Record<string, any>>> {
  const result = new Map<string, Record<string, any>>();
  const uniqueIds = Array.from(new Set(docIds.filter(Boolean)));
  if (uniqueIds.length === 0) return result;

  try {
    const col = firestore.collection('sent_alerts');
    for (let i = 0; i < uniqueIds.length; i += 100) {
      const refs = uniqueIds.slice(i, i + 100).map((id) => col.doc(id));
      const snaps = await firestore.getAll(...refs);
      for (const snap of snaps) {
        if (snap.exists) {
          result.set(snap.id, snap.data() || {});
        }
      }
    }
  } catch (err: any) {
    console.warn(`Failed batch sent_alerts lookup: ${err.message}`);
  }
  return result;
}

export async function hasAlertBeenSent(
  firestore: Firestore,
  slug: string,
  email: string
): Promise<boolean> {
  const docId = buildAlertDocId(slug, email);
  try {
    const doc = await firestore.collection('sent_alerts').doc(docId).get();
    if (doc.exists) {
      return true;
    }

    const legacyDocId = `${slug}_${buildLegacyEmailKey(email)}`;
    if (legacyDocId !== docId) {
      const legacyDoc = await firestore.collection('sent_alerts').doc(legacyDocId).get();
      if (legacyDoc.exists) {
        const recordedEmail = String(legacyDoc.data()?.email || '').trim().toLowerCase();
        return recordedEmail === email.trim().toLowerCase();
      }
    }

    return false;
  } catch {
    return false;
  }
}

export async function recordAlertSent(
  firestore: Firestore,
  slug: string,
  email: string
): Promise<void> {
  const docId = buildAlertDocId(slug, email);
  try {
    await firestore.collection('sent_alerts').doc(docId).set(
      {
        slug,
        email,
        sent_at: new Date().toISOString(),
      },
      { merge: true }
    );
  } catch (err: any) {
    console.warn(`Could not record sent alert log in Firestore: ${err.message}`);
  }
}

export function loadBreakingChanges(
  slugFilter?: string,
  changesDir?: string,
  maxAgeDays: number = 7
): any[] {
  const dir = changesDir ? path.resolve(changesDir) : CHANGES_DIR;
  if (slugFilter) {
    const filePath = path.join(dir, `${slugFilter}.json`);
    if (fs.existsSync(filePath)) {
      try {
        const doc = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        return [doc];
      } catch (err: any) {
        console.error(`Failed to read ${filePath}: ${err.message}`);
      }
    }
    return [];
  }

  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  const changes: any[] = [];

  let cutoffDate = '';
  if (maxAgeDays > 0) {
    const cutoff = new Date();
    cutoff.setUTCDate(cutoff.getUTCDate() - maxAgeDays);
    cutoffDate = cutoff.toISOString().slice(0, 10);
  }

  for (const f of files) {
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8'));
      if (doc.breaking === true) {
        if (!cutoffDate || !doc.date || doc.date >= cutoffDate) {
          changes.push(doc);
        }
      }
    } catch {
      // ignore parse errors
    }
  }

  changes.sort((a, b) => {
    const dateComp = String(b.date || '').localeCompare(String(a.date || ''));
    if (dateComp !== 0) return dateComp;
    return String(b.slug || b.id || '').localeCompare(String(a.slug || a.id || ''));
  });

  return changes;
}

export async function runDispatchEmailAlerts(options?: {
  resendApiKey?: string;
  fromEmail?: string;
  testEmail?: string;
  slug?: string;
  project?: string;
  database?: string;
  dryRun?: boolean;
  maxAgeDays?: number;
}): Promise<void> {
  const apiKey = options?.resendApiKey || process.env.RESEND_API_KEY;
  const rawFrom =
    options?.fromEmail?.trim() ||
    process.env.RESEND_FROM_EMAIL?.trim() ||
    DEFAULT_FROM_EMAIL;
  const fromEmail = rawFrom;
  const dryRun = Boolean(options?.dryRun);
  const projectId = options?.project || DEFAULT_GCP_PROJECT;
  const databaseId = options?.database || DEFAULT_FIRESTORE_DB;
  const testEmail = options?.testEmail;
  const slug = options?.slug;
  const maxAgeDays = options?.maxAgeDays ?? (slug ? 0 : 7);

  if (!apiKey && !dryRun) {
    console.error('Missing RESEND_API_KEY environment variable or --resend-api-key flag.');
    console.info('Tip: Get your free Resend key at https://resend.com and pass RESEND_API_KEY=re_...');
    process.exit(1);
  }

  // 1. Load target breaking change(s) with recency window (740f4036)
  const breakingChanges = loadBreakingChanges(slug, undefined, maxAgeDays);
  if (breakingChanges.length === 0) {
    console.log('No breaking changes found to dispatch.');
    return;
  }

  // Evaluate all breaking changes without premature truncation before Firestore sent check (4b80e126)
  const targetChanges = breakingChanges;
  console.log(`Loaded ${targetChanges.length} breaking change(s) for evaluation.`);

  // 2. Test mode dispatch
  if (testEmail) {
    const displayTargetChanges = deduplicateSameDaySiblingChanges(targetChanges);
    const subject = formatAlertSubject(displayTargetChanges);
    const htmlBody = renderBreakingChangesEmailHtml(displayTargetChanges);

    console.log(`Dispatching TEST EMAIL to ${testEmail} for ${displayTargetChanges.length} change(s)`);
    if (dryRun) {
      console.log(`\n--- SUBJECT: ${subject} ---`);
      console.log(`--- TO: ${testEmail} ---`);
      console.log(`--- FROM: ${fromEmail} ---`);
      console.log('--- HTML BODY PREVIEW (first 400 chars) ---');
      console.log(htmlBody.slice(0, 400) + '...');
      return;
    }

    const isDev = isDevEnvironment();
    const textBody = renderBreakingChangesEmailText(displayTargetChanges);
    const success = await sendResendEmail({
      apiKey: apiKey!,
      fromEmail,
      toEmail: testEmail,
      subject,
      htmlContent: htmlBody,
      textContent: textBody,
      allowDevFallback: isDev || Boolean(testEmail),
    });

    if (success) {
      console.log('🎉 Test email dispatched successfully!');
    } else {
      process.exit(1);
    }
    return;
  }

  // 3. Production subscriber loop (one combined email per subscriber per crawl)
  const firestore = new Firestore({ projectId, databaseId: databaseId || DEFAULT_FIRESTORE_DB });
  const subscribers = await fetchFirestoreSubscribers(projectId, databaseId, firestore);
  console.log(`Found ${subscribers.length} active breaking change subscriber(s) in Firestore.`);

  if (subscribers.length === 0 && !dryRun) {
    console.log('No subscribers currently registered in Firestore. Done.');
    return;
  }

  // Batch-load all candidate sent_alerts docs upfront via getAll() (b01234aa)
  const candidateDocIds: string[] = [];
  for (const sub of subscribers) {
    for (const change of targetChanges) {
      const changeSlug = change.slug || change.id;
      if (typeof changeSlug !== 'string' || !isChangeWatchedBySubscriber(sub, change)) continue;
      const docId = buildAlertDocId(changeSlug, sub.email);
      candidateDocIds.push(docId);
      const legacyDocId = `${changeSlug}_${buildLegacyEmailKey(sub.email)}`;
      if (legacyDocId !== docId) {
        candidateDocIds.push(legacyDocId);
      }
    }
  }
  const sentDocsMap = await loadSentAlertDocs(firestore, candidateDocIds);

  let totalEmailsSent = 0;
  let totalChangesAlerted = 0;
  let hasAttemptedSend = false;
  const isDev = isDevEnvironment();

  for (const sub of subscribers) {
    const email = sub.email;
    const normalizedEmail = email.trim().toLowerCase();
    const eligibleChanges: Array<Record<string, any>> = [];

    for (const change of targetChanges) {
      const changeSlug = change.slug || change.id;
      if (typeof changeSlug !== 'string') {
        console.warn('Skipping change without a valid slug');
        continue;
      }
      if (!isChangeWatchedBySubscriber(sub, change)) {
        continue;
      }

      const docId = buildAlertDocId(changeSlug, email);
      if (sentDocsMap.has(docId)) {
        continue;
      }
      const legacyDocId = `${changeSlug}_${buildLegacyEmailKey(email)}`;
      if (legacyDocId !== docId && sentDocsMap.has(legacyDocId)) {
        const recordedEmail = String(sentDocsMap.get(legacyDocId)?.email || '').trim().toLowerCase();
        if (recordedEmail === normalizedEmail) {
          continue;
        }
      }

      eligibleChanges.push(change);
    }

    if (eligibleChanges.length === 0) {
      continue;
    }

    const displayChanges = deduplicateSameDaySiblingChanges(eligibleChanges);
    const subject = formatAlertSubject(displayChanges);
    const htmlBody = renderBreakingChangesEmailHtml(displayChanges);

    if (dryRun) {
      console.log(
        `[DRY-RUN] Would send combined alert (${displayChanges.length} changes: ${displayChanges.map((c) => c.slug || c.id).join(', ')}) to ${email}`
      );
      continue;
    }

    if (hasAttemptedSend) {
      await sleep(EMAIL_SEND_PACING_MS);
    }
    hasAttemptedSend = true;

    const textBody = renderBreakingChangesEmailText(displayChanges);
    const sent = await sendResendEmail({
      apiKey: apiKey!,
      fromEmail,
      toEmail: email,
      subject,
      htmlContent: htmlBody,
      textContent: textBody,
      allowDevFallback: isDev,
    });

    if (sent) {
      totalEmailsSent++;
      totalChangesAlerted += eligibleChanges.length;
      try {
        const nowIso = new Date().toISOString();
        const col = firestore.collection('sent_alerts');
        for (let i = 0; i < eligibleChanges.length; i += 400) {
          const batch = firestore.batch();
          for (const change of eligibleChanges.slice(i, i + 400)) {
            const changeSlug = change.slug || change.id;
            const docId = buildAlertDocId(changeSlug, email);
            batch.set(
              col.doc(docId),
              {
                slug: changeSlug,
                email,
                sent_at: nowIso,
              },
              { merge: true }
            );
          }
          await batch.commit();
        }
      } catch (err: any) {
        console.warn(`Failed to batch-record sent alerts in Firestore: ${err.message}`);
      }
    }
  }

  console.log(
    `Email dispatch complete. Sent ${totalEmailsSent} email(s) covering ${totalChangesAlerted} breaking change alert(s).`
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const getArg = (flag: string) => {
    const idx = args.indexOf(flag);
    return idx !== -1 ? args[idx + 1] : undefined;
  };

  runDispatchEmailAlerts({
    resendApiKey: getArg('--resend-api-key'),
    fromEmail: getArg('--from-email'),
    testEmail: getArg('--test-email'),
    slug: getArg('--slug'),
    project: getArg('--project'),
    database: getArg('--database'),
    dryRun: args.includes('--dry-run'),
    maxAgeDays: getArg('--max-age-days') ? parseInt(getArg('--max-age-days')!, 10) : undefined,
  }).catch((err) => {
    console.error('Fatal dispatch_email_alerts error:', err);
    process.exit(1);
  });
}
