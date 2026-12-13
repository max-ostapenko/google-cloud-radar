import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import {
  loadUserAlertPreferences,
  saveUserAlertPreferences,
} from '../web/src/lib/firebase.ts';

describe('Alert preferences & unsubscribe safety', () => {
  let originalWindow: any;
  let originalLocalStorage: any;

  beforeEach(() => {
    originalWindow = (globalThis as any).window;
    originalLocalStorage = (globalThis as any).localStorage;
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://localhost:4321/',
    });
    (globalThis as any).window = dom.window;
    (globalThis as any).localStorage = dom.window.localStorage;
    (globalThis as any).CustomEvent = dom.window.CustomEvent;
  });

  afterEach(() => {
    (globalThis as any).window = originalWindow;
    (globalThis as any).localStorage = originalLocalStorage;
  });

  it('preserves existing watchedServices and allServices on partial updates', async () => {
    const user = { uid: 'user-123', email: 'dev@example.com' };

    const initial = await loadUserAlertPreferences(user);
    expect(initial.exists).toBe(false);
    expect(initial.prefs.breakingAlerts).toBe(true);

    await saveUserAlertPreferences(user, {
      breakingAlerts: true,
      weeklyDigest: true,
      allServices: false,
      watchedServices: ['bigquery', 'aiplatform'],
    });

    const afterDisable = await saveUserAlertPreferences(user, {
      breakingAlerts: false,
      weeklyDigest: false,
    });

    expect(afterDisable.breakingAlerts).toBe(false);
    expect(afterDisable.weeklyDigest).toBe(false);
    expect(afterDisable.allServices).toBe(false);
    expect(afterDisable.watchedServices).toEqual(['bigquery', 'aiplatform']);

    const reloaded = await loadUserAlertPreferences(user);
    expect(reloaded.exists).toBe(true);
    expect(reloaded.prefs).toEqual(afterDisable);
  });

  it('handles unsubscribe=true and preserves existing user prefs on sign-in in AlertsModal.astro', () => {
    const modalPath = path.resolve(
      import.meta.dirname,
      '../web/src/components/AlertsModal.astro'
    );
    const source = fs.readFileSync(modalPath, 'utf-8');

    expect(source).toContain('id="alertsStatusBanner"');
    expect(source).toContain('id="alertsUnsubscribeConfirmBox"');
    expect(source).toContain('id="confirmUnsubscribeBtn"');
    expect(source).toContain("urlParams.get('unsubscribe') === 'true'");
    expect(source).toContain('performUnsubscribe');
    expect(source).toContain('loadUserAlertPreferences(user)');
    expect(source).toContain('if (!exists)');
    expect(source).toContain("backdrop.dataset.initialized === 'true'");
    expect(source).toContain('Select at least one API to watch');

    const subCardSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/components/SubscriptionCard.astro'),
      'utf-8'
    );
    expect(subCardSource).toContain('isFeedSubscribed &&\n          Boolean(prefs.allServices');

    const fbJson = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dirname, '../web/firebase.json'), 'utf-8')
    );
    const wildcardRule = fbJson.hosting.headers.find((h: any) => h.source === '**');
    expect(wildcardRule.headers).toContainEqual({ key: 'X-Frame-Options', value: 'DENY' });
  });

  it('enforces hardened Firestore security rules and atomic batched reaction sync', () => {
    const rulesSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/firestore.rules'),
      'utf-8'
    );
    expect(rulesSource).toContain('allow read: if isOwner(userId);');
    expect(rulesSource).toContain("request.auth.token.email_verified == true");
    expect(rulesSource).toContain("resource.data.get('reaction_counts', {})");
    expect(rulesSource).toContain('getAfter(');
    expect(rulesSource).toContain('isValidWatchedServices(');

    const firebaseSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/lib/firebase.ts'),
      'utf-8'
    );
    expect(firebaseSource).toContain('writeBatch(dbInstance)');
    expect(firebaseSource).toContain('batch.commit()');
  });
});
