// Fails when a built page links to an internal page or file that doesn't exist.
// Run after `astro build`:
//   node scripts/check-links.mjs
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const WEB_DIR = path.resolve(import.meta.dirname, '..');
const DIST = path.join(WEB_DIR, 'dist');
const rawHosting = JSON.parse(readFileSync(path.join(WEB_DIR, 'firebase.json'), 'utf8')).hosting;
const hostingList = Array.isArray(rawHosting) ? rawHosting : [rawHosting];
const redirects = hostingList.flatMap((h) =>
  (h?.redirects ?? []).map((r) =>
    r.regex
      ? new RegExp(r.regex)
      : new RegExp(
          `^${r.source
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*\*/g, '.*')
            .replace(/\*/g, '[^/]*')}$`,
        ),
  ),
);

const files = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (p.endsWith('.html')) files.push(p);
  }
}
walk(DIST);

const exists = (href) => {
  const clean = decodeURI(href.split(/[?#]/)[0]).replace(/\/$/, '') || '/';
  if (clean === '/') return true;
  const rel = clean.slice(1);
  return (
    (existsSync(path.join(DIST, rel)) && statSync(path.join(DIST, rel)).isFile()) ||
    existsSync(path.join(DIST, `${rel}.html`)) ||
    existsSync(path.join(DIST, rel, 'index.html')) ||
    redirects.some((re) => re.test(clean) || re.test(`${clean}/`))
  );
};

const broken = new Map();
for (const file of files) {
  const html = readFileSync(file, 'utf8');
  for (const [, href] of html.matchAll(/\shref="(\/[^"]*)"/g)) {
    if (href.startsWith('//') || exists(href)) continue;
    const page = '/' + path.relative(DIST, file).replace(/\.html$/, '');
    if (!broken.has(href)) broken.set(href, new Set());
    broken.get(href).add(page);
  }
}

if (broken.size) {
  for (const [href, pages] of [...broken].sort()) {
    const sample = [...pages].slice(0, 3).join(', ');
    const more = pages.size > 3 ? ` and ${pages.size - 3} more` : '';
    console.log(`✗ ${href}  ← ${sample}${more}`);
  }
  console.log(`\n${broken.size} broken internal link target(s) in ${files.length} pages.`);
  process.exit(1);
}
console.log(`Internal links OK in ${files.length} pages.`);
