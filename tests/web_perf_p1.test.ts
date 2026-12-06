import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { hasStoredAuthSession, markAuthSession } from '../web/src/lib/authHint';

describe('Web CWV & cold-load Firebase performance invariants', () => {
  let originalWindow: any;
  let originalLocalStorage: any;

  beforeEach(() => {
    originalWindow = (globalThis as any).window;
    originalLocalStorage = (globalThis as any).localStorage;
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://google-cloud-radar.com/',
    });
    (globalThis as any).window = dom.window;
    (globalThis as any).localStorage = dom.window.localStorage;
  });

  afterEach(() => {
    (globalThis as any).window = originalWindow;
    (globalThis as any).localStorage = originalLocalStorage;
  });

  it('authHint returns false on cold anonymous localStorage and true when auth session exists', () => {
    expect(hasStoredAuthSession()).toBe(false);

    markAuthSession(true);
    expect(hasStoredAuthSession()).toBe(true);

    markAuthSession(false);
    expect(hasStoredAuthSession()).toBe(false);

    window.localStorage.setItem('firebase:authUser:AIzaTest:[DEFAULT]', '{"uid":"u1"}');
    expect(hasStoredAuthSession()).toBe(true);
  });

  it('gates idle Firebase imports behind hasStoredAuthSession across global and feed components', () => {
    const files = [
      '../web/src/components/Header.astro',
      '../web/src/pages/index.astro',
      '../web/src/components/SubscriptionCard.astro',
      '../web/src/components/ReactionsBar.astro',
    ];
    for (const rel of files) {
      const content = fs.readFileSync(path.resolve(import.meta.dirname, rel), 'utf-8');
      expect(content).toContain('hasStoredAuthSession');
    }

    const reactionsSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/components/ReactionsBar.astro'),
      'utf-8'
    );
    expect(reactionsSource).toContain("container.dataset.liveSync === 'true'");
    expect(reactionsSource).toContain('getSharedObserver');
  });

  it('uses shared SVG sprite, caps card method chips, applies content-visibility, and syncs tabs pre-paint', () => {
    const baseLayout = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/layouts/BaseLayout.astro'),
      'utf-8'
    );
    expect(baseLayout).toContain('id="icon-thumb-up"');
    expect(baseLayout).toContain('id="icon-share"');
    expect(baseLayout).toContain('display=optional');
    expect(baseLayout).not.toContain('backdrop-filter');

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
