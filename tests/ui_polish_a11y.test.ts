import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildPermalink } from '../web/src/lib/share';

const ROOT = resolve(import.meta.dirname, '..');

function readWebFile(relPath: string): string {
  return readFileSync(resolve(ROOT, 'web', relPath), 'utf8');
}

describe('Cluster 12 search performance, a11y, dark mode & UI polish', () => {
  it('pre-indexes cardRecords, debounces search input, removes duplicate CTA, and provides reset-filters-btn in index.astro', () => {
    const html = readWebFile('src/pages/index.astro');
    expect(html).toContain('cardRecords');
    expect(html).toContain('searchDebounceTimer');
    expect(html).toContain('urlSyncTimer');
    expect(html).toContain('id="reset-filters-btn"');
    expect(html).toContain('resetAllFilters');
    expect(html).not.toContain('id="feed-alerts-cta-btn"');
  });

  it('defines --bg-canvas and dark mode tokens in global.css', () => {
    const css = readWebFile('src/styles/global.css');
    expect(css).toContain('--bg-canvas:');
    expect(css).toContain('@media (prefers-color-scheme: dark)');
    expect(css).toContain('color-scheme: dark;');
  });

  it('supports Escape key and Tab focus trap in AlertsModal.astro', () => {
    const html = readWebFile('src/components/AlertsModal.astro');
    expect(html).toContain("e.key === 'Escape'");
    expect(html).toContain("e.key === 'Tab'");
    expect(html).toContain('previouslyFocused');
  });

  it('toggles inert on closed mobile drawer in Sidebar.astro', () => {
    const html = readWebFile('src/components/Sidebar.astro');
    expect(html).toContain('syncDrawerInert');
    expect(html).toContain('sidebar.inert = isHiddenDrawer');
    expect(html).toContain("matchMedia('(max-width: 900px)')");
  });

  it('strips backticks in ChangeCard.astro and catches clipboard rejections in BaseLayout.astro', () => {
    const cardHtml = readWebFile('src/components/ChangeCard.astro');
    expect(cardHtml).not.toContain('>`{entry.api}`<');
    expect(cardHtml).toContain('{stripMarkdownToPlainText(entry.title)}');
    expect(cardHtml).toContain('{stripMarkdownToPlainText(sib.summary)}');

    const layoutHtml = readWebFile('src/layouts/BaseLayout.astro');
    expect(layoutHtml).toContain('.catch(');
  });

  it('fixes ShareScoopModal external-link icon, LinkedIn clipboard copy, scrollable tabs, and focus trap', () => {
    const shareHtml = readWebFile('src/components/ShareScoopModal.astro');
    expect(shareHtml).not.toContain('M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z');
    expect(shareHtml).toContain('M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6');
    expect(shareHtml).toContain("linkedInIntent?.addEventListener('click'");
    expect(shareHtml).toContain('flex-shrink: 0;');
    expect(shareHtml).toContain("e.key === 'Tab'");
    expect(shareHtml).toContain('data-share-version');
  });

  it('builds version-aware permalinks and syncs hero badge and share payload on tab switch (Cluster 13)', () => {
    expect(buildPermalink('2026-08-30-aiplatform')).toBe('https://google-cloud-radar.com/changes/2026-08-30-aiplatform');
    expect(buildPermalink('2026-08-30-aiplatform', 'v1beta1')).toBe(
      'https://google-cloud-radar.com/changes/2026-08-30-aiplatform#version=v1beta1'
    );

    const slugHtml = readWebFile('src/pages/changes/[slug].astro');
    expect(slugHtml).toContain('data-hero-impact-badge');
    expect(slugHtml).toContain('data-detail-share-btn');
    expect(slugHtml).toContain('renderHeroImpactBadge');
    expect(slugHtml).toContain("detailShareBtn.setAttribute('data-share-version', version)");
  });

  it('adds /services and /timeline hubs, exposes service feed links, fixes mobile overflow, and supports route-aware search (Cluster 16)', () => {
    expect(existsSync(resolve(ROOT, 'web/src/pages/services/index.astro'))).toBe(true);
    expect(existsSync(resolve(ROOT, 'web/src/pages/timeline/index.astro'))).toBe(true);

    const headerHtml = readWebFile('src/components/Header.astro');
    expect(headerHtml).toContain('href="/services"');
    expect(headerHtml).toContain('href="/timeline"');
    expect(headerHtml).toContain('min-width: 0;');

    const cardHtml = readWebFile('src/components/ChangeCard.astro');
    expect(cardHtml).toContain('overflow-wrap: anywhere;');

    const serviceHtml = readWebFile('src/pages/services/[service].astro');
    expect(serviceHtml).toContain('serviceInfo.category || serviceInfo.ecosystem');
    expect(serviceHtml).toContain('/rss.xml');
    expect(serviceHtml).toContain('/atom.xml');
    expect(serviceHtml).toContain('/llms.txt');
    expect(serviceHtml).toContain('/feed.json');
    expect(serviceHtml).toContain('applyServiceInlineSearch');

    const sidebarHtml = readWebFile('src/components/Sidebar.astro');
    expect(sidebarHtml).not.toContain("globalInput.addEventListener('input'");

    const indexHtml = readWebFile('src/pages/index.astro');
    expect(indexHtml).toContain("else if (paramQ && paramQ.trim())");
    expect(indexHtml).toContain("if (!timeline && q && q.trim()) timeline = 'all';");

    const distServices = resolve(ROOT, 'web/dist/services/index.html');
    const distTimeline = resolve(ROOT, 'web/dist/timeline/index.html');
    if (existsSync(distServices)) {
      expect(readFileSync(distServices, 'utf8')).toContain('Monitored Google Cloud');
      expect(readFileSync(distTimeline, 'utf8')).toContain('Monthly Google Cloud API Timeline');
    }
  });
});
