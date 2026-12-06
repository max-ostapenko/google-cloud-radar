import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import {
  AUTH_ACTIVATED_EVENT,
  hasStoredAuthSession,
  markAuthSession,
} from '../web/src/lib/authHint';

describe('Web CWV & cold-load Firebase performance invariants', () => {
  let originalWindow: any;
  let originalLocalStorage: any;
  let originalSessionStorage: any;

  beforeEach(() => {
    originalWindow = (globalThis as any).window;
    originalLocalStorage = (globalThis as any).localStorage;
    originalSessionStorage = (globalThis as any).sessionStorage;
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://google-cloud-radar.com/',
    });
    (globalThis as any).window = dom.window;
    (globalThis as any).localStorage = dom.window.localStorage;
    (globalThis as any).sessionStorage = dom.window.sessionStorage;
    (globalThis as any).CustomEvent = dom.window.CustomEvent;
  });

  afterEach(() => {
    (globalThis as any).window = originalWindow;
    (globalThis as any).localStorage = originalLocalStorage;
    (globalThis as any).sessionStorage = originalSessionStorage;
  });

  it('authHint returns false on cold anonymous storage, checks sessionStorage fallback, and dispatches activation event', () => {
    expect(hasStoredAuthSession()).toBe(false);

    let eventFired = 0;
    window.addEventListener(AUTH_ACTIVATED_EVENT, () => {
      eventFired++;
    });

    markAuthSession(true);
    expect(hasStoredAuthSession()).toBe(true);
    expect(eventFired).toBe(1);

    markAuthSession(false);
    expect(hasStoredAuthSession()).toBe(false);

    // sessionStorage-backed Firebase session when localStorage throws
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('localStorage disabled');
      },
    });
    window.sessionStorage.setItem('firebase:authUser:AIzaTest:[DEFAULT]', '{"uid":"u1"}');
    expect(hasStoredAuthSession()).toBe(true);
  });

  it('gates idle Firebase imports behind hasStoredAuthSession and wires AUTH_ACTIVATED_EVENT', () => {
    const files = [
      '../web/src/components/Header.astro',
      '../web/src/pages/index.astro',
      '../web/src/components/SubscriptionCard.astro',
      '../web/src/components/ReactionsBar.astro',
    ];
    for (const rel of files) {
      const content = fs.readFileSync(path.resolve(import.meta.dirname, rel), 'utf-8');
      expect(content).toContain('hasStoredAuthSession');
      expect(content).toContain('AUTH_ACTIVATED_EVENT');
    }

    const reactionsSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/components/ReactionsBar.astro'),
      'utf-8'
    );
    expect(reactionsSource).toContain("container.dataset.liveSync === 'true'");
    expect(reactionsSource).toContain('getSharedObserver');
  });

  it('uses shared SVG sprite, non-blocking optional fonts, pre-paint date/impact filters, and tab sync', () => {
    const baseLayout = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/layouts/BaseLayout.astro'),
      'utf-8'
    );
    expect(baseLayout).toContain('id="icon-thumb-up"');
    expect(baseLayout).toContain('id="icon-share"');
    expect(baseLayout).toContain('display=optional');
    expect(baseLayout).toContain('media="print"');
    expect(baseLayout).not.toContain('backdrop-filter');

    const indexSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/pages/index.astro'),
      'utf-8'
    );
    expect(indexSource).toContain('maxDate');
    expect(indexSource).toContain("impact === 'high-impact'");

    const changeCard = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/components/ChangeCard.astro'),
      'utf-8'
    );
    expect(changeCard).toContain('MAX_CARD_METHODS = 6');
    expect(changeCard).toContain('href="#icon-share"');
    expect(changeCard).toContain('content-visibility: auto');
    expect(changeCard).toContain('initialHidden');

    const slugPage = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/pages/changes/[slug].astro'),
      'utf-8'
    );
    expect(slugPage).toContain('liveSync={true}');
    expect(slugPage).toContain('window.location.hash.match');
  });
});
