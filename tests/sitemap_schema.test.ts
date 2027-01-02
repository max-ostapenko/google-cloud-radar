import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function extractJsonLdBlocks(html: string): Record<string, any>[] {
  const openTag = '<script type="application/ld+json">';
  const closeTag = '</script>';
  const blocks: Record<string, any>[] = [];
  let searchFrom = 0;

  while (true) {
    const startIdx = html.indexOf(openTag, searchFrom);
    if (startIdx === -1) break;
    const contentStart = startIdx + openTag.length;
    const endIdx = html.indexOf(closeTag, contentStart);
    if (endIdx === -1) break;
    blocks.push(JSON.parse(html.slice(contentStart, endIdx)));
    searchFrom = endIdx + closeTag.length;
  }

  return blocks;
}

describe('Sitemap and Schema Indexing Integration', () => {
  it('astro.config.mjs sitemap filter excludes /breaking and /404, and filters non-indexable change pages', () => {
    const configPath = path.resolve(REPO_ROOT, 'web/astro.config.mjs');
    const configContent = fs.readFileSync(configPath, 'utf-8');

    expect(configContent).toContain("page.includes('/breaking')");
    expect(configContent).toContain("page.includes('/404')");
    expect(configContent).toContain('isIndexableChangeDoc');
  });

  it('page templates define structured CollectionPage, TechArticle, and BreadcrumbList schemas', () => {
    const serviceTemplate = fs.readFileSync(
      path.resolve(REPO_ROOT, 'web/src/pages/services/[service].astro'),
      'utf-8'
    );
    expect(serviceTemplate).toContain('"@type": "CollectionPage"');
    expect(serviceTemplate).toContain('"@type": "ItemList"');
    expect(serviceTemplate).toContain('schemaData={schemaData}');

    const changeTemplate = fs.readFileSync(
      path.resolve(REPO_ROOT, 'web/src/pages/changes/[slug].astro'),
      'utf-8'
    );
    expect(changeTemplate).toContain('"@type": "TechArticle"');
    expect(changeTemplate).toContain('entry.official_release_date || entry.date');
    expect(changeTemplate).toContain('mainEntityOfPage');
    expect(changeTemplate).toContain('schemaData={schemaData}');

    const timelineTemplate = fs.readFileSync(
      path.resolve(REPO_ROOT, 'web/src/pages/timeline/[month].astro'),
      'utf-8'
    );
    expect(timelineTemplate).toContain('"@type": "CollectionPage"');
    expect(timelineTemplate).toContain('mainEntityOfPage');
    expect(timelineTemplate).toContain('schemaData={schemaData}');

    const breadcrumbsTemplate = fs.readFileSync(
      path.resolve(REPO_ROOT, 'web/src/components/Breadcrumbs.astro'),
      'utf-8'
    );
    expect(breadcrumbsTemplate).toContain("'@type': 'BreadcrumbList'");
    expect(breadcrumbsTemplate).toContain('position: index + 1');
  });

  it('generated dist output (when built) excludes /breaking, /404, and all noindex pages from sitemap-0.xml', () => {
    const sitemapPath = path.resolve(REPO_ROOT, 'web/dist/sitemap-0.xml');
    if (!fs.existsSync(sitemapPath)) return;

    const content = fs.readFileSync(sitemapPath, 'utf-8');
    expect(content).not.toContain('<loc>https://google-cloud-radar.com/breaking</loc>');
    expect(content).not.toContain('https://google-cloud-radar.com/404');

    const distDir = path.resolve(REPO_ROOT, 'web/dist');
    const locs = [...content.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    const noindexUrls: string[] = [];
    for (const loc of locs) {
      const rel = new URL(loc).pathname.replace(/^\/|\/$/g, '');
      const htmlPath = rel ? path.join(distDir, rel, 'index.html') : path.join(distDir, 'index.html');
      if (!fs.existsSync(htmlPath)) continue;
      const html = fs.readFileSync(htmlPath, 'utf-8');
      if (/<meta[^>]+name="robots"[^>]+content="noindex/i.test(html)) {
        noindexUrls.push(loc);
      }
    }
    expect(noindexUrls).toEqual([]);
  });

  it('service page generated HTML (when built) emits compliant CollectionPage and BreadcrumbList schemas', () => {
    const servicesDistDir = path.resolve(REPO_ROOT, 'web/dist/services');
    if (!fs.existsSync(servicesDistDir)) return;

    const sampleSlug = fs
      .readdirSync(servicesDistDir)
      .find((entry) => fs.existsSync(path.join(servicesDistDir, entry, 'index.html')));
    expect(sampleSlug).toBeDefined();

    const html = fs.readFileSync(path.join(servicesDistDir, sampleSlug!, 'index.html'), 'utf-8');
    const schemas = extractJsonLdBlocks(html);
    expect(schemas.length).toBeGreaterThanOrEqual(2);

    const collectionPage = schemas.find((s) => s['@type'] === 'CollectionPage');
    expect(collectionPage).toBeDefined();
    expect(collectionPage!.url).toBe(`https://google-cloud-radar.com/services/${sampleSlug}`);
    expect(collectionPage!.mainEntityOfPage).toEqual({
      '@type': 'WebPage',
      '@id': `https://google-cloud-radar.com/services/${sampleSlug}`,
    });
    expect(collectionPage!.mainEntity?.['@type']).toBe('ItemList');
    expect(Array.isArray(collectionPage!.mainEntity?.itemListElement)).toBe(true);

    const breadcrumbList = schemas.find((s) => s['@type'] === 'BreadcrumbList');
    expect(breadcrumbList).toBeDefined();
    expect(breadcrumbList!.itemListElement.length).toBeGreaterThanOrEqual(2);
    breadcrumbList!.itemListElement.forEach((item: any, idx: number) => {
      expect(item.position).toBe(idx + 1);
      expect(item.name).toBeTruthy();
      expect(item.item).toMatch(/^https:\/\/google-cloud-radar\.com/);
    });
  });

  it('change and timeline generated HTML (when built) emit compliant TechArticle and CollectionPage schemas', () => {
    const changesDistDir = path.resolve(REPO_ROOT, 'web/dist/changes');
    if (fs.existsSync(changesDistDir)) {
      const sampleChangeSlug = fs
        .readdirSync(changesDistDir)
        .find((entry) => fs.existsSync(path.join(changesDistDir, entry, 'index.html')));
      expect(sampleChangeSlug).toBeDefined();

      const changeHtml = fs.readFileSync(
        path.join(changesDistDir, sampleChangeSlug!, 'index.html'),
        'utf-8'
      );
      const changeSchemas = extractJsonLdBlocks(changeHtml);
      const techArticle = changeSchemas.find((s) => s['@type'] === 'TechArticle');
      expect(techArticle).toBeDefined();
      expect(techArticle!.url).toBe(`https://google-cloud-radar.com/changes/${sampleChangeSlug}`);
      expect(techArticle!.mainEntityOfPage).toEqual({
        '@type': 'WebPage',
        '@id': `https://google-cloud-radar.com/changes/${sampleChangeSlug}`,
      });
      expect(techArticle!.datePublished).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(techArticle!.dateModified).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }

    const timelineDistDir = path.resolve(REPO_ROOT, 'web/dist/timeline');
    if (fs.existsSync(timelineDistDir)) {
      const sampleMonth = fs
        .readdirSync(timelineDistDir)
        .find((entry) => fs.existsSync(path.join(timelineDistDir, entry, 'index.html')));
      expect(sampleMonth).toBeDefined();

      const timelineHtml = fs.readFileSync(
        path.join(timelineDistDir, sampleMonth!, 'index.html'),
        'utf-8'
      );
      const timelineSchemas = extractJsonLdBlocks(timelineHtml);
      const collectionPage = timelineSchemas.find((s) => s['@type'] === 'CollectionPage');
      expect(collectionPage).toBeDefined();
      expect(collectionPage!.url).toBe(`https://google-cloud-radar.com/timeline/${sampleMonth}`);
      expect(collectionPage!.mainEntityOfPage).toEqual({
        '@type': 'WebPage',
        '@id': `https://google-cloud-radar.com/timeline/${sampleMonth}`,
      });
      expect(collectionPage!.mainEntity?.['@type']).toBe('ItemList');
      expect(Array.isArray(collectionPage!.mainEntity?.itemListElement)).toBe(true);
    }
  });

  it('firebase.json includes 301 redirects for legacy service and feed URLs, and robots.txt disallows /cdn-cgi/', () => {
    const firebasePath = path.resolve(REPO_ROOT, 'web/firebase.json');
    const firebaseConfig = JSON.parse(fs.readFileSync(firebasePath, 'utf-8'));
    const redirects: Array<{ source?: string; destination: string; type: number }> =
      firebaseConfig.hosting.redirects;

    const expectedRedirects = [
      ['/services/admin-sdk-directory/feed.json', '/services/admin-sdk/feed.json'],
      ['/services/looker/feed.json', '/services/looker-core/feed.json'],
      ['/services/youtube/feed.json', '/services/youtube-data-api/feed.json'],
      ['/services/vertex-ai-search-and-conversation/feed.json', '/services/vertex-ai-agent-builder/feed.json'],
      ['/services/android-publisher-api/feed.json', '/services/android-publisher/feed.json'],
      ['/services/android-publisher-api*', '/services/android-publisher'],
      ['/services/gmail/feed.json', '/services/gmail-api/feed.json'],
      ['/services/gmail', '/services/gmail-api'],
      ['/services/admin-sdk-data-transfer*', '/services/admin-sdk'],
      ['/services/agent-platform-api*', '/services/vertex-ai-agent-builder'],
      ['/services/app-optimize*', '/'],
    ];

    for (const [source, destination] of expectedRedirects) {
      const rule = redirects.find((r) => r.source === source);
      expect(rule, `Missing redirect for ${source}`).toBeDefined();
      expect(rule!.destination).toBe(destination);
      expect(rule!.type).toBe(301);
    }

    const adminFeedIdx = redirects.findIndex((r) => r.source === '/services/admin-sdk-directory/feed.json');
    const adminWildIdx = redirects.findIndex((r) => r.source === '/services/admin-sdk-directory*');
    expect(adminFeedIdx).toBeLessThan(adminWildIdx);

    const vertexFeedIdx = redirects.findIndex(
      (r) => r.source === '/services/vertex-ai-search-and-conversation/feed.json'
    );
    const vertexWildIdx = redirects.findIndex(
      (r) => r.source === '/services/vertex-ai-search-and-conversation*'
    );
    expect(vertexFeedIdx).toBeLessThan(vertexWildIdx);

    const robotsPath = path.resolve(REPO_ROOT, 'web/public/robots.txt');
    const robotsContent = fs.readFileSync(robotsPath, 'utf-8');
    expect(robotsContent).toContain('Disallow: /cdn-cgi/');
    expect(robotsContent).toContain('Disallow: /*?q=');
    expect(robotsContent).toContain('Disallow: /*?filter=');
    expect(robotsContent).not.toMatch(/^llms-txt:/m);

    const headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }> =
      firebaseConfig.hosting.headers;
    const wildcardDataRule = headers.find((h) => h.source === '**/*.@(json|xml|txt)');
    expect(wildcardDataRule).toBeDefined();
    expect(wildcardDataRule!.headers.some((h) => h.key === 'X-Robots-Tag')).toBe(false);

    const rootFeedRule = headers.find((h) => h.source === '/@(rss.xml|atom.xml)');
    expect(rootFeedRule?.headers.find((h) => h.key === 'X-Robots-Tag')?.value).toBe('noindex');

    const apiFeedRule = headers.find((h) => h.source === '/api/@(feed.json|stats.json)');
    expect(apiFeedRule?.headers.find((h) => h.key === 'X-Robots-Tag')?.value).toBe('noindex');

    const svcFeedRule = headers.find((h) => h.source === '/services/*/@(rss.xml|atom.xml|feed.json)');
    expect(svcFeedRule?.headers.find((h) => h.key === 'X-Robots-Tag')?.value).toBe('noindex');

    for (const rule of headers) {
      expect(rule.source, `Header glob contains '/' inside @(...): ${rule.source}`).not.toMatch(/@\([^)]*\//);
    }
  });
});
