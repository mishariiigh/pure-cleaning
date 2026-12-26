const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SECURITY_HEADERS } = require('../utils/securityHeaders');
const vercelConfig = require('../vercel.json');
const app = require('../server');

const PUBLIC = path.join(__dirname, '..', 'public');
const PAGES = { '/': 'index', '/services': 'services', '/commercial': 'commercial', '/areas': 'areas', '/about': 'about', '/privacy': 'privacy' };
const html = Object.fromEntries(
  Object.entries(PAGES).map(([route, file]) => [route, fs.readFileSync(path.join(PUBLIC, `${file}.html`), 'utf8')])
);
const decode = (text) => text.replace(/&amp;/g, '&').replace(/&quot;/g, '"');

let server;
let base;
before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); server.closeAllConnections(); });

test('site: Express and Vercel send the same security headers', async () => {
  const configured = Object.fromEntries(vercelConfig.headers[0].headers.map(({ key, value }) => [key, value]));
  assert.deepEqual(configured, SECURITY_HEADERS);
  const res = await fetch(`${base}/services`);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) assert.equal(res.headers.get(key), value);
  assert.equal(res.headers.get('x-powered-by'), null);
});

test('site: every page has unique metadata, one h1 and valid structured data', async () => {
  const titles = new Set();
  const descriptions = new Set();
  for (const [route, page] of Object.entries(html)) {
    const served = await fetch(base + route);
    assert.equal(await served.text(), page, `${route} serves its own page`);
    titles.add(page.match(/<title>(.*?)<\/title>/)[1]);
    descriptions.add(page.match(/<meta\s+name="description"\s+content="([^"]+)"/)[1]);
    assert.equal(page.match(/<h1/g).length, 1, route);
    assert.ok(page.includes(`<link rel="canonical" href="https://purecleaningco.ca${route}" />`), route);
    assert.ok(page.includes('property="og:image"'), route);
    for (const [, json] of page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) JSON.parse(json);
  }
  assert.equal(titles.size, Object.keys(PAGES).length);
  assert.equal(descriptions.size, Object.keys(PAGES).length);
});

test('site: internal links, anchors and images all resolve', () => {
  for (const [route, page] of Object.entries(html)) {
    for (const [, raw] of page.matchAll(/<a\b[^>]*?href="([^"]+)"/g)) {
      if (/^(mailto|tel):/.test(raw)) continue;
      const url = new URL(decode(raw), `https://purecleaningco.ca${route}`);
      const target = html[url.pathname];
      assert.ok(target, `${route} links to missing page ${raw}`);
      if (url.hash) assert.ok(target.includes(`id="${url.hash.slice(1)}"`), `${route} links to missing anchor ${raw}`);
      for (const value of url.searchParams.values()) {
        assert.ok(value === 'Commercial Cleaning' || decode(html['/']).includes(`<option value="${value}">`), `${raw} is not a form option`);
      }
    }
    for (const [tag, src] of page.matchAll(/<img\b[^>]*?src="([^"]+)"[^>]*>/g)) {
      assert.ok(fs.existsSync(path.join(PUBLIC, src)), `${route} is missing image ${src}`);
      assert.match(tag, /alt="[^"]+"/);
    }
  }
});

test('site: FAQ structured data matches the visible questions', () => {
  const page = html['/'];
  const visible = [...page.matchAll(/<div class="faq-item">\s*<h3>(.*?)<\/h3>\s*<p>(.*?)<\/p>/g)].map(([, q, a]) => [decode(q), decode(a)]);
  const blocks = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(([, json]) => JSON.parse(json));
  const faq = blocks.find((block) => block['@type'] === 'FAQPage').mainEntity.map((item) => [item.name, item.acceptedAnswer.text]);
  assert.deepEqual(faq, visible);
});

test('site: public pages do not link to staff areas, which are kept out of search', () => {
  for (const page of Object.values(html)) assert.doesNotMatch(page, /href="\/(admin|employee)/);
  for (const file of ['admin', 'employee']) {
    assert.match(fs.readFileSync(path.join(PUBLIC, `${file}.html`), 'utf8'), /<meta name="robots" content="noindex/);
  }
});

test('site: the company phone number is the same everywhere', () => {
  for (const [route, page] of Object.entries(html)) {
    assert.ok(page.includes('<a href="tel:+13432977979">(343) 297-7979</a>'), `${route} footer`);
    for (const [, number] of page.matchAll(/(?:tel:|"telephone": ")([+\d]+)/g)) assert.equal(number, '+13432977979', route);
    assert.doesNotMatch(page, /555[\s.-]?01\d\d/, `${route} has a fictional number`);
  }
  assert.ok(html['/'].includes('"telephone": "+13432977979"'));
});
