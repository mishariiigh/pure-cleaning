const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { SECURITY_HEADERS } = require('../utils/securityHeaders');
const vercelConfig = require('../vercel.json');
const app = require('../server');

const PUBLIC = path.join(__dirname, '..', 'public');
const PAGES = { '/': 'index', '/services': 'services', '/commercial': 'commercial', '/areas': 'areas', '/about': 'about', '/contact': 'contact', '/privacy': 'privacy' };
const html = Object.fromEntries(
  Object.entries(PAGES).map(([route, file]) => [route, fs.readFileSync(path.join(PUBLIC, `${file}.html`), 'utf8')])
);
const DETAILS_PREFILLS = [...fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8').match(/DETAILS_PREFILLS = \[(.*?)\]/)[1].matchAll(/'([^']+)'/g)].map(([, text]) => text);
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
      for (const [key, value] of url.searchParams) {
        if (key === 'details') {
          assert.ok(DETAILS_PREFILLS.includes(value), `${raw} is not an allowed details prefill`);
          continue;
        }
        assert.ok(value === 'Commercial Cleaning' || decode(html['/']).includes(`<option value="${value}">`), `${raw} is not a form option`);
      }
    }
    for (const [tag, src] of page.matchAll(/<img\b[^>]*?src="([^"]+)"[^>]*>/g)) {
      assert.ok(fs.existsSync(path.join(PUBLIC, src)), `${route} is missing image ${src}`);
      assert.match(tag, /alt="[^"]+"/);
    }
  }
});

test('site: quote links open the quote form and contact links open the contact page', () => {
  const pages = { ...html, '/404': fs.readFileSync(path.join(PUBLIC, '404.html'), 'utf8') };
  for (const [route, page] of Object.entries(pages)) {
    const links = [...page.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>\s*([^<]*)/g)].map(([, href, text]) => [href, text.trim()]);
    assert.ok(links.some(([href]) => href.endsWith('#quote')), route);
    assert.ok(links.every(([href]) => !href.endsWith('#contact')), route);
    const contact = links.filter(([, text]) => /^Contact( Us)?$/.test(text));
    assert.deepEqual(contact.map(([href]) => href), ['/contact', '/contact'], route);
  }
});

test('site: the contact page has the contact details and the homepage does not', () => {
  const card = html['/contact'].match(/<main[\s\S]*<\/main>/)[0];
  for (const text of ['href="mailto:info@purecleaningco.ca"', 'href="tel:+13432977979"', '(343) 297-7979', 'Mon–Sat • 8am–6pm']) assert.ok(card.includes(text), text);
  assert.doesNotMatch(html['/'], /contact-points|href="(tel|mailto):/);
  assert.ok(fs.readFileSync(path.join(PUBLIC, 'sitemap.xml'), 'utf8').includes('https://purecleaningco.ca/contact<'));
});

test('site: the menu has one commercial link, Commercial Cleaning', () => {
  for (const [route, page] of Object.entries(html)) {
    const nav = page.match(/<nav class="main-nav"[\s\S]*?<\/nav>/)[0];
    assert.deepEqual([...nav.matchAll(/<a href="\/commercial[^"]*"[^>]*>(.*?)<\/a>/g)].map(([, text]) => text), ['Commercial Cleaning'], route);
    assert.doesNotMatch(page, />Commercial Contracts</, route);
  }
});

test('site: FAQ structured data matches the visible questions', () => {
  const page = html['/'];
  const visible = [...page.matchAll(/<details class="faq-item">\s*<summary><h3>(.*?)<\/h3><\/summary>\s*<p>(.*?)<\/p>/g)].map(([, q, a]) => [decode(q), decode(a)]);
  const blocks = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(([, json]) => JSON.parse(json));
  const faq = blocks.find((block) => block['@type'] === 'FAQPage').mainEntity.map((item) => [item.name, item.acceptedAnswer.text]);
  assert.equal(visible.length, 12);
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
    assert.doesNotMatch(page.match(/<footer[\s\S]*<\/footer>/)[0], /tel:|mailto:/, `${route} footer has no contact details`);
    for (const [, number] of page.matchAll(/(?:tel:|"telephone": ")([+\d]+)/g)) assert.equal(number, '+13432977979', route);
    assert.doesNotMatch(page, /555[\s.-]?01\d\d/, `${route} has a fictional number`);
  }
  assert.ok(html['/'].includes('"telephone": "+13432977979"'));
});

test('site: the homepage has only its four sections, in order', () => {
  const main = html['/'].match(/<main[\s\S]*<\/main>/)[0];
  const sections = [...main.matchAll(/<section\b([^>]*)>/g)].map(([, attrs]) => (attrs.match(/id="([^"]+)"/) || attrs.match(/class="([^"]+)"/))[1]);
  assert.deepEqual(sections, ['hero', 'services', 'areas', 'quote']);
  const quote = main.slice(main.indexOf('id="quote"'));
  assert.ok(quote.indexOf('id="contact-form"') > 0 && quote.indexOf('id="faq"') > quote.indexOf('id="contact-form"'), 'form, then questions');
  for (const route of ['/', '/about', '/contact', '/privacy']) assert.doesNotMatch(html[route], /\u2014/, route);
});

test('site: unknown URLs return the 404 page with status 404', async () => {
  const page = fs.readFileSync(path.join(PUBLIC, '404.html'), 'utf8');
  for (const route of ['/no-such-page', '/deep/no-such-page', '/images/missing.webp']) {
    const res = await fetch(base + route);
    assert.equal(res.status, 404, route);
    assert.equal(await res.text(), page, route);
  }
  // Served at any depth, so its assets and links must not be relative.
  for (const [, url] of page.matchAll(/(?:href|src)="([^"]+)"/g)) assert.match(url, /^(\/|#|https:|mailto:|tel:)/);
  assert.match(page, /<meta name="robots" content="noindex"/);

  const api = await fetch(`${base}/api/no-such-route`);
  assert.equal(api.status, 404);
  assert.equal((await api.json()).ok, false);
});

test('site: www redirects permanently to the bare domain', () => {
  assert.deepEqual(vercelConfig.redirects, [{
    source: '/(.*)', // '/:path*' does not match the bare root on Vercel
    has: [{ type: 'host', value: 'www.purecleaningco.ca' }],
    destination: 'https://purecleaningco.ca/$1',
    statusCode: 301,
  }]);
  const source = new RegExp(`^${vercelConfig.redirects[0].source}$`);
  for (const route of ['/', '/areas', '/deep/page']) assert.match(route, source);
});

test('site: the services page covers home cleaning only and keeps its links', () => {
  const page = html['/services'];
  const main = page.match(/<main[\s\S]*<\/main>/)[0];
  assert.deepEqual([...main.matchAll(/<article class="service-detail"[\s\S]*?<h3>(.*?)<\/h3>/g)].map(([, name]) => name),
    ['Standard Home Cleaning', 'Deep Cleaning', 'Move-In / Move-Out Cleaning']);
  assert.match(main, /<article class="service-detail" id="residential">/);
  for (const service of ['Residential%20Cleaning', 'Deep%20Cleaning', 'Move%20In%20%2F%20Move%20Out']) {
    assert.ok(main.includes(`href="/?service=${service}#quote"`), service);
  }
  assert.doesNotMatch(main, /commercial|business|office|oven|fridge|window|wall/i);
  // The shared social image has its own alt text; everything else is about homes.
  const head = page.match(/<head>[\s\S]*<\/head>/)[0].replace(/<meta property="og:image:alt"[^>]*>/, '');
  assert.doesNotMatch(head, /commercial|\bbusiness/i); // not schema.org's LocalBusiness type
});

test('site: the commercial page shows the four contract steps and no unconfirmed claims', () => {
  const page = html['/commercial'];
  assert.deepEqual([...page.matchAll(/<div class="timeline-step">[\s\S]*?<h3>(.*?)<\/h3>/g)].map(([, name]) => decode(name)),
    ['On-Site Assessment', 'Customized Cleaning Proposal', 'Contract & Schedule Agreement', 'Service Delivery']);
  assert.ok(page.includes('The process may vary depending on contract requirements.'));
  assert.ok(page.includes('Contract-specific qualifications and supporting documentation are available upon request, where applicable.'));
  assert.doesNotMatch(page, /note on qualifications|quality inspection|carpet|stripping|waxing|hauling/i);
});

test('site: every commercial service has a photo and a proposal link, and RFPs can be sent', () => {
  const page = html['/commercial'];
  const cards = page.match(/<article class="service-detail[\s\S]*?<\/article>/g);
  assert.equal(cards.length, 8);
  for (const card of cards) {
    assert.match(card, /<img /);
    assert.match(card, /<a class="service-link" href="[^"]*#quote"/);
  }
  assert.match(page, /details=RFP%20%2F%20RFQ%20submission#quote">Send Us Your RFP \/ RFQ</);
});

test('site: recurring visits are a frequency, not a separate service', () => {
  for (const [route, page] of Object.entries(html)) assert.doesNotMatch(page, /Recurring(%20| )Plan/, route);
  assert.match(html['/'], /<option value="Weekly">/);
});

test('site: the admin leads export has a Required Services column', async () => {
  const admin = fs.readFileSync(path.join(PUBLIC, 'admin.html'), 'utf8');
  const source = ['csvEscape', 'exportLeadsCsv'].map((name) => admin.match(new RegExp(`      function ${name}\\([\\s\\S]*?\\n      }\\n`))[0]).join('');
  let blob;
  const context = vm.createContext({
    state: { filteredLeads: [
      { contactName: 'Omar', requiredServices: ['Floor cleaning', 'Indoor bin emptying'], createdAt: '2026-12-26' },
      { contactName: 'Hana', createdAt: '2026-12-25' },
    ] },
    sourceLabel: String, statusLabel: String, leadContactName: (lead) => lead.contactName, showMessage() {},
    Blob: class { constructor(parts) { blob = parts.join(''); } },
    URL: { createObjectURL: () => '', revokeObjectURL() {} },
    document: { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } },
  });
  vm.runInContext(`${source}exportLeadsCsv();`, context);
  const [header, omar, hana] = blob.split('\r\n');
  assert.ok(header.endsWith(',Created,Required Services'));
  assert.ok(omar.endsWith(',2026-12-26,Floor cleaning; Indoor bin emptying'));
  assert.ok(hana.endsWith(',2026-12-25,'));
});
