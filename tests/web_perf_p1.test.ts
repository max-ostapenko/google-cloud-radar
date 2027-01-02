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

  it('pre-paint feed filter enforces both custom date bounds and matches applyFilters impact semantics', () => {
    const indexSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/pages/index.astro'),
      'utf-8'
    );
    const match = indexSource.match(/<div class="feed-timeline" id="cards-container">[\s\S]*?<\/div>\s*<script is:inline>([\s\S]*?)<\/script>/);
    expect(match).not.toBeNull();
    const inlineScript = match![1];

    const runFeedPrePaint = (search: string) => {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <div id="cards-container">
            <section class="month-section" data-month="2026-11" style="display: none;">
              <article class="change-card" data-date="2026-11-05" data-impact="high" data-breaking="false" style="display: none;"></article>
            </section>
            <section class="month-section" data-month="2026-10" style="display: none;">
              <article class="change-card" data-date="2026-10-15" data-impact="high" data-breaking="false" style="display: none;"></article>
              <article class="change-card" data-date="2026-10-10" data-impact="medium" data-breaking="true" style="display: none;"></article>
            </section>
            <section class="month-section" data-month="2026-09" style="display: none;">
              <article class="change-card" data-date="2026-09-20" data-impact="low" data-breaking="false" style="display: none;"></article>
            </section>
          </div>
        </body></html>`,
        { url: `https://google-cloud-radar.com/${search}`, runScripts: 'outside-only' }
      );
      dom.window.eval(inlineScript);
      return Array.from(dom.window.document.querySelectorAll('.change-card')).map((el) => ({
        date: el.getAttribute('data-date'),
        visible: (el as HTMLElement).style.display !== 'none',
      }));
    };

    // Custom timeline enforces both minDate and maxDate
    expect(runFeedPrePaint('?timeline=2026-10-01:2026-10-31')).toEqual([
      { date: '2026-11-05', visible: false },
      { date: '2026-10-15', visible: true },
      { date: '2026-10-10', visible: true },
      { date: '2026-09-20', visible: false },
    ]);

    // ?impact=high-impact maps to data-impact="high" (within default 30d window of latestDate=2026-11-05)
    expect(runFeedPrePaint('?impact=high-impact')).toEqual([
      { date: '2026-11-05', visible: true },
      { date: '2026-10-15', visible: true },
      { date: '2026-10-10', visible: false },
      { date: '2026-09-20', visible: false },
    ]);

    // Unsupported impact values ('medium', 'high') are ignored just like applyFilters()
    expect(runFeedPrePaint('?impact=medium')).toEqual([
      { date: '2026-11-05', visible: true },
      { date: '2026-10-15', visible: true },
      { date: '2026-10-10', visible: true },
      { date: '2026-09-20', visible: false },
    ]);
    expect(runFeedPrePaint('?impact=high')).toEqual([
      { date: '2026-11-05', visible: true },
      { date: '2026-10-15', visible: true },
      { date: '2026-10-10', visible: true },
      { date: '2026-09-20', visible: false },
    ]);
  });

  it('pre-paint version tab sync updates tabs, panels, and hero metadata for #version= hashes', () => {
    const slugPage = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/pages/changes/[slug].astro'),
      'utf-8'
    );
    const match = slugPage.match(/<script is:inline>\s*(\(function \(\) \{\s*var match = window\.location\.hash[\s\S]*?)<\/script>/);
    expect(match).not.toBeNull();
    const inlineScript = match![1];

    const dom = new JSDOM(
      `<!doctype html><html><head><title>v1 Title — Google Cloud Radar</title></head><body>
        <span class="breadcrumb-item current"><code>aiplatform.v1</code></span>
        <h1 class="change-title">v1 Title</h1>
        <a data-hero-api-link href="https://example.com/v1"><code data-hero-api>aiplatform.v1</code></a>
        <a data-version-tab="v1" data-tab-title="v1 Title" data-tab-api="aiplatform.v1" data-tab-discovery="https://example.com/v1" class="version-tab-btn is-active" aria-selected="true">v1</a>
        <a data-version-tab="v1beta1" data-tab-title="v1beta1 Breaking Title" data-tab-api="aiplatform.v1beta1" data-tab-discovery="https://example.com/v1beta1" class="version-tab-btn" aria-selected="false">v1beta1</a>
        <section data-version-panel="v1" class="is-active"></section>
        <section data-version-panel="v1beta1" hidden></section>
      </body></html>`,
      { url: 'https://google-cloud-radar.com/changes/2026-12-06-aiplatform#version=v1beta1', runScripts: 'outside-only' }
    );
    dom.window.eval(inlineScript);

    const doc = dom.window.document;
    expect(doc.querySelector('[data-version-tab="v1"]')?.classList.contains('is-active')).toBe(false);
    expect(doc.querySelector('[data-version-tab="v1"]')?.getAttribute('aria-selected')).toBe('false');
    expect(doc.querySelector('[data-version-tab="v1beta1"]')?.classList.contains('is-active')).toBe(true);
    expect(doc.querySelector('[data-version-tab="v1beta1"]')?.getAttribute('aria-selected')).toBe('true');
    expect((doc.querySelector('[data-version-panel="v1"]') as HTMLElement).hidden).toBe(true);
    expect((doc.querySelector('[data-version-panel="v1beta1"]') as HTMLElement).hidden).toBe(false);
    expect(doc.querySelector('.change-title')?.textContent).toBe('v1beta1 Breaking Title');
    expect(doc.title).toBe('v1beta1 Breaking Title — Google Cloud Radar');
    expect(doc.querySelector('[data-hero-api]')?.textContent).toBe('aiplatform.v1beta1');
    expect(doc.querySelector('[data-hero-api-link]')?.getAttribute('href')).toBe('https://example.com/v1beta1');
    expect(doc.querySelector('.breadcrumb-item.current code')?.textContent).toBe('aiplatform.v1beta1');
  });

  it('defers AlertsModal auth init, masks chrome with data-nosnippet, fixes /breaking redirect, and adds peer links on change pages (e8213ad1 / 89099fc8 / 0de78069 / 4bb71971 / 8ab25a5d)', () => {
    const alertsSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/components/AlertsModal.astro'),
      'utf-8'
    );
    expect(alertsSource).toContain('requestAnimationFrame(() => {');
    expect(alertsSource).toContain('ensureFirebaseAuth();');

    const baseLayoutSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/layouts/BaseLayout.astro'),
      'utf-8'
    );
    expect(baseLayoutSource).toContain('data-nosnippet');
    expect(baseLayoutSource).not.toMatch(/<main[^>]*>[\s\S]*<Footer\s*\/>[\s\S]*<\/main>/);

    const breakingSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/pages/breaking.astro'),
      'utf-8'
    );
    expect(breakingSource).toContain('/?impact=breaking&timeline=all');

    const slugSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/pages/changes/[slug].astro'),
      'utf-8'
    );
    expect(slugSource).toContain('related-updates-section');
    expect(slugSource).toContain('class="tag-chip"');
    expect(slugSource).toContain('<a href={`/?q=${encodeURIComponent(tag)}&timeline=all`} class="tag-chip" rel="nofollow">');
  });

  it('scopes immutable caching to hashed assets, deduplicates footer counts, and hardens mock Firestore server (a0c61d74 / d08150ef / 72bfa539 / 19180308)', () => {
    const firebaseConfig = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dirname, '../web/firebase.json'), 'utf-8')
    );
    const breakingRedirect = firebaseConfig.hosting.redirects.find((r: any) => r.source === '/breaking');
    expect(breakingRedirect?.destination).toBe('/?impact=breaking&timeline=all');

    const imgHeaderRule = firebaseConfig.hosting.headers.find((h: any) =>
      String(h.source).includes('png')
    );
    expect(imgHeaderRule?.headers[0]?.value).not.toContain('immutable');
    const astroHeaderRule = firebaseConfig.hosting.headers.find((h: any) => h.source === '/_astro/**');
    expect(astroHeaderRule?.headers[0]?.value).toContain('immutable');

    const ogRouteSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/pages/changes/[slug]/og.png.ts'),
      'utf-8'
    );
    expect(ogRouteSource).not.toContain('immutable');

    const footerSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/components/Footer.astro'),
      'utf-8'
    );
    expect(footerSource).toContain('deduplicateFeedSiblingVersions(await getAllFeedEntries())');

    const mockServerSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/scripts/mock_db_server.js'),
      'utf-8'
    );
    expect(mockServerSource).not.toContain("'Access-Control-Allow-Origin': '*'");
    expect(mockServerSource).toContain('MAX_BODY_BYTES');
    expect(mockServerSource).toContain('isAllowedOrigin');
    expect(mockServerSource).toContain('PayloadTooLargeError');
    expect(mockServerSource).toContain('InvalidJsonError');
  });

  it('deduplicates stats, guards 0-day lead badge, and noindexes empty service hubs (67123006 / 537b0fb6 / 14c830f1)', () => {
    const statsSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/lib/stats.ts'),
      'utf-8'
    );
    expect(statsSource).toContain('deduplicateFeedSiblingVersions(await getAllFeedEntries())');

    const slugSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/pages/changes/[slug].astro'),
      'utf-8'
    );
    expect(slugSource).toContain('entry.lead_time_days > 0');

    const serviceSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/pages/services/[service].astro'),
      'utf-8'
    );
    expect(serviceSource).toContain('noindex={entries.length === 0}');
    expect(serviceSource).toContain('entries.filter(isIndexableChange)');
  });

  it('sets build concurrency, caches static OG background, enables HTML CDN caching, and configures Vertex AI & Web Risk feeds (97403eb0 / 22dfc8b8 / e1aad194 / 05d27d81)', () => {
    const astroConfig = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/astro.config.mjs'),
      'utf-8'
    );
    expect(astroConfig).toMatch(/build:\s*\{[\s\S]*concurrency:/);

    const ogRouteSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../web/src/pages/changes/[slug]/og.png.ts'),
      'utf-8'
    );
    expect(ogRouteSource).toContain('getStaticBackgroundRaw');
    expect(ogRouteSource).toContain('compressionLevel: 6');
    expect(ogRouteSource).not.toContain('compressionLevel: 9');

    const firebaseConfig = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dirname, '../web/firebase.json'), 'utf-8')
    );
    const headers = firebaseConfig.hosting.headers;
    expect(headers[0].source).toBe('**');
    const cacheHeader = headers[0].headers.find((h: any) => h.key === 'Cache-Control');
    expect(cacheHeader?.value).toContain('s-maxage=600, stale-while-revalidate=3600');
    const astroIndex = headers.findIndex((h: any) => h.source === '/_astro/**');
    expect(astroIndex).toBeGreaterThan(0);

    const taxonomy = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dirname, '../data/taxonomy.json'), 'utf-8')
    );
    expect(taxonomy.services.aiplatform.release_feed_urls).toContain(
      'https://cloud.google.com/feeds/vertex-ai-release-notes.xml'
    );
    expect(taxonomy.services.webrisk.release_feed_url).toBe(
      'https://cloud.google.com/feeds/webrisk-release-notes.xml'
    );
  });
});
