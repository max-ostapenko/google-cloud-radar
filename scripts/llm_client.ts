/**
 * Thin client around the Gemini API for generating API change insights.
 *
 * Uses the `@google/genai` SDK with Vertex AI backend, authenticated via
 * Application Default Credentials (ADC).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROMPT_PATH = path.join(__dirname, 'prompts/api_change_analyst.txt');
export const MODEL = 'gemini-2.5-flash';

export const INSIGHT_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    api: { type: Type.STRING },
    service_name: { type: Type.STRING },
    title: { type: Type.STRING },
    summary: { type: Type.STRING },
    details: { type: Type.STRING },
    impact: {
      type: Type.STRING,
      enum: ['low', 'medium', 'high'],
    },
    breaking: { type: Type.BOOLEAN },
    migration_steps: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Concrete actionable migration steps or code updates for breaking or complex changes',
    },
    tags: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
    interesting_score: {
      type: Type.INTEGER,
      description: 'Score from 1 to 10 indicating developer impact and significance',
    },
  },
  required: [
    'api',
    'service_name',
    'title',
    'summary',
    'details',
    'impact',
    'breaking',
    'tags',
    'interesting_score',
  ],
};

const ALLOWED_INSIGHT_FIELDS = new Set(Object.keys(INSIGHT_RESPONSE_SCHEMA.properties));

export function parseModelJson(raw: string): any {
  let cleaned = (raw || '').trim();
  // Strip markdown code fences if model wrapped response in ```json ... ``` (5d5d4406)
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return parsed;
  }
  const sanitized: Record<string, any> = {};
  for (const key of ALLOWED_INSIGHT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(parsed, key)) {
      sanitized[key] = parsed[key];
    }
  }
  return sanitized;
}

export function loadSystemPrompt(): string {
  if (fs.existsSync(PROMPT_PATH)) {
    return fs.readFileSync(PROMPT_PATH, 'utf-8');
  }
  return 'You are an expert Google Cloud API change analyst.';
}

export function getProjectId(): string | null {
  if (process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT) {
    return process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || null;
  }

  try {
    const adcPath = path.join(os.homedir(), '.config/gcloud/application_default_credentials.json');
    if (fs.existsSync(adcPath)) {
      const data = JSON.parse(fs.readFileSync(adcPath, 'utf-8'));
      if (data.quota_project_id) return data.quota_project_id;
      if (data.project_id) return data.project_id;
    }
  } catch {
    // ignore
  }

  return null;
}

export function isRetryableGeminiError(err: any): boolean {
  if (!err) return false;
  const status = Number(err.status ?? err.statusCode ?? err.code);
  if ([429, 500, 502, 503, 504].includes(status)) {
    return true;
  }
  const combined = `${err.code ?? ''} ${err.status ?? ''} ${err.message ?? ''}`.toUpperCase();
  const retryableTokens = [
    'RESOURCE_EXHAUSTED',
    'UNAVAILABLE',
    'DEADLINE_EXCEEDED',
    'ECONNRESET',
    'ETIMEDOUT',
    'FETCH FAILED',
    'RATE LIMIT',
    'TIMEOUT',
    '429',
    '503',
  ];
  return retryableTokens.some((tok) => combined.includes(tok));
}

export async function callWithRetry<T>(
  fn: () => Promise<T>,
  options?: { maxRetries?: number; baseDelayMs?: number }
): Promise<T> {
  const maxRetries = options?.maxRetries ?? 3;
  const baseDelayMs = options?.baseDelayMs ?? 1000;

  let lastError: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastError = err;
      if (attempt === maxRetries || !isRetryableGeminiError(err)) {
        throw err;
      }
      const delayMs = baseDelayMs * 2 ** attempt;
      console.warn(`Transient Gemini error (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${delayMs}ms: ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

const MAX_PROMPT_EXTRACTED_METHODS = 50;

export function buildPromptDiffPayload(diff: Record<string, any>): Record<string, any> {
  const { target_paths: _omitTargetPaths, diff_signature: _omitDiffSig, _stats, extracted_methods, ...rest } = diff || {};
  const payload: Record<string, any> = { ...rest };

  if (Array.isArray(extracted_methods)) {
    if (extracted_methods.length > MAX_PROMPT_EXTRACTED_METHODS) {
      payload.extracted_methods = extracted_methods.slice(0, MAX_PROMPT_EXTRACTED_METHODS);
      payload.extracted_methods_truncated_count =
        extracted_methods.length - MAX_PROMPT_EXTRACTED_METHODS;
    } else {
      payload.extracted_methods = extracted_methods;
    }
  }

  if (_stats && typeof _stats === 'object') {
    payload._stats = {
      added_count: _stats.added_count ?? 0,
      removed_count: _stats.removed_count ?? 0,
      modified_count: _stats.modified_count ?? 0,
      description_only_modified: _stats.description_only_modified ?? 0,
    };
  }

  return payload;
}

export async function analyzeApiDiff(
  diff: Record<string, any>,
  existingTodayContent?: string | null,
  recentHistoryContent?: string | null
): Promise<Record<string, any> | null> {
  const project = getProjectId();
  if (!project && !process.env.GEMINI_API_KEY) {
    console.warn(
      'No GCP project or GEMINI_API_KEY found. Run: gcloud config set project YOUR_PROJECT_ID ' +
        'or set GOOGLE_CLOUD_PROJECT env var. Skipping LLM analysis.'
    );
    return null;
  }

  let client: GoogleGenAI;
  try {
    if (project) {
      client = new GoogleGenAI({ vertexai: true, project, location: 'global' });
    } else {
      client = new GoogleGenAI({});
    }
  } catch (err: any) {
    console.warn(`Could not initialise Gemini client: ${err.message}`);
    return null;
  }

  const systemPrompt = loadSystemPrompt();

  const userPayload: Record<string, any> = { diff: buildPromptDiffPayload(diff) };
  if (existingTodayContent) {
    userPayload.existing_today_content = existingTodayContent;
  }
  if (recentHistoryContent) {
    userPayload.recent_history_content = recentHistoryContent;
  }

  const userMessage = JSON.stringify(userPayload, null, 2);
  const apiName = diff.api || 'unknown';
  console.info(`Sending diff for ${apiName} to Gemini (${MODEL}) ...`);

  try {
    const response = await callWithRetry(() =>
      client.models.generateContent({
        model: MODEL,
        contents: userMessage,
        config: {
          systemInstruction: systemPrompt,
          responseMimeType: 'application/json',
          responseSchema: INSIGHT_RESPONSE_SCHEMA,
          temperature: 0.3,
        },
      })
    );

    const raw = (response.text || '').trim();
    if (!raw) return null;
    const result = parseModelJson(raw);
    console.info(
      `  → ${result.api}: score=${result.interesting_score}, ` +
        `impact=${result.impact}, breaking=${result.breaking}`
    );
    return result;
  } catch (err: any) {
    console.error(`Gemini call failed for ${apiName}: ${err.message}`);
    return null;
  }
}
