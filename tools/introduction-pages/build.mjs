import { readFile, writeFile, mkdir } from 'node:fs/promises';
const root = new URL('../../', import.meta.url);
const local = name => new URL(name, import.meta.url);
const template = await readFile(local('template.html'), 'utf8');
const example = (await readFile(local('servlet-example.txt'), 'utf8')).trimEnd();
const escape = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const languages = JSON.parse(await readFile(local('languages.json'), 'utf8'));
const base = 'https://highlevellogic.github.io/achieve/';
const codes = new Set();
for (const language of languages) {
  if (!/^[a-z]{2}$/.test(language.code) || codes.has(language.code) ||
      language.url !== `${base}${language.code}/index.htm` || language.source !== `${language.code}.html` ||
      ![language.name, language.title, language.description, ...Object.values(language.footer)].every(v => typeof v === 'string' && v.trim())) {
    throw new Error(`Invalid/duplicate manifest entry: ${language.code}`);
  }
  codes.add(language.code);
}
const english = languages.find(l => l.code === 'en');
if (!english) throw new Error('English x-default is required');
const canonicalBase = 'https://hll.nu/achieve/';
const canonicalUrl = language => new URL(language.url.slice(base.length), canonicalBase).href;
const alternates = languages.map(l => `<link rel="alternate" hreflang="${l.code}" href="${escape(canonicalUrl(l))}">`);
alternates.push(`<link rel="alternate" hreflang="x-default" href="${escape(canonicalUrl(english))}">`);
// Prepare all pages before writing, so missing fragments cannot leave a partial build.
const pages = [];
for (const language of languages) {
  const body = (await readFile(local(language.source), 'utf8')).trimEnd();
  if (body.split('{{SERVLET_EXAMPLE}}').length !== 2) throw new Error(`Expected one example in ${language.source}`);
  const values = {
    LANG: language.code, URL: escape(canonicalUrl(language)), TITLE: escape(language.title), DESCRIPTION: escape(language.description),
    DOCS_LABEL: escape(language.footer.docs), NPM_LABEL: escape(language.footer.npm), GITHUB_LABEL: escape(language.footer.github),
    LANGUAGE_NAV: [
      '<nav><details>',
      '<summary lang="en">Languages</summary>',
      languages.map(l => {
        const current = l.code === language.code ? ' aria-current="page"' : '';
        return `<a class="packageLink" href="../${l.code}/index.htm" lang="${l.code}" hreflang="${l.code}"${current}>${escape(l.name)}</a>`;
      }).join(' ·\n'),
      '</details></nav>',
    ].join('\n'),
    ALTERNATES: alternates.join('\n'), CONTENT: body.replace('{{SERVLET_EXAMPLE}}', escape(example)),
  };
  const html = template.replace(/\{\{([A-Z_]+)\}\}/g, (_, key) => {
    if (!(key in values)) throw new Error(`Missing template value ${key}`);
    return values[key];
  });
  if (/\{\{[A-Z_]+\}\}/.test(html)) throw new Error('Unresolved template placeholder');
  pages.push([`docs/${language.code}/index.htm`, html]);
}
const tocPath = new URL('docs/index.htm', root);
const toc = await readFile(tocPath, 'utf8');
const section = /<h2>Achieve in other languages<\/h2>\s*<ul class="docList">[\s\S]*?<\/ul>/g;
if ([...toc.matchAll(section)].length !== 1) throw new Error('Expected one existing language TOC section');
const links = languages.map(l => `<li><a class="docLink" href="${l.code}/index.htm" lang="${l.code}" hreflang="${l.code}">${escape(l.name)}</a></li>`);
const newToc = toc.replace(section, `<h2>Achieve in other languages</h2>\n\n<ul class="docList">\n${links.join('\n')}\n</ul>`);
const sitemapPath = new URL('docs/sitemap.xml', root);
const sitemap = await readFile(sitemapPath, 'utf8');
const baseline = await readFile(local('sitemap-baseline.xml'), 'utf8');
const opening = baseline.split(/\r?\n/, 2).join('\n') + '\n';
if (!sitemap.replaceAll('\r\n', '\n').startsWith(opening) || !/<\/urlset>\s*$/.test(sitemap)) {
  throw new Error('Unexpected sitemap declaration or root element');
}
// Preserve published entries, including pages that this builder does not generate.
const locations = new Set([...sitemap.matchAll(/<loc>\s*([^<]*?)\s*<\/loc>/g)].map(([, url]) => url));
const missing = languages.filter(l => !locations.has(escape(l.url)));
const newline = sitemap.includes('\r\n') ? '\r\n' : '\n';
const newSitemap = missing.length
  ? sitemap.replace(/<\/urlset>(\s*)$/, (_, tail) =>
    missing.map(l => `  <url><loc>${escape(l.url)}</loc></url>`).join(newline) + newline + '</urlset>' + tail)
  : sitemap;
for (const [path, html] of pages) {
  const target = new URL(path, root);
  await mkdir(new URL('./', target), { recursive: true });
  await writeFile(target, html);
  console.log(path);
}
await writeFile(tocPath, newToc);
if (newSitemap !== sitemap) await writeFile(sitemapPath, newSitemap);
console.log(`Generated ${pages.length} pages, TOC links and sitemap from languages.json`);
