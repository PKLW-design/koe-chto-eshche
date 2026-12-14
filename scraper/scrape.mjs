// Сборщик работ с сайтов галерей для ленты «Кое-что ещё».
// Раз в сутки обходит несколько художников в каждой галерее, копит работы в data.json
// и раскладывает их по маленьким файлам site/feed/N.json, которые читает лента.
// Вежливо: одна страница за раз, паузы, robots.txt, не больше PER_RUN художников на галерею за запуск.
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';

const here = p => new URL(p, import.meta.url);
const GALLERIES = JSON.parse(await fs.readFile(here('./galleries.json'), 'utf8'));
const DATA = here('./data.json'), REPORT = here('./report.md'), FEED = here('../site/feed/');
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY, 'i') : null;
const PER_RUN = +(process.env.PER_RUN || 8);
const DEBUG = !!process.env.DEBUG;       // художников на галерею за запуск
const KEEP = +(process.env.KEEP || 300);           // максимум работ от одной галереи в ленте
const PER_ARTIST = 6;                              // максимум работ одного художника
const SHARD = 250;                                 // работ в одном файле ленты
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rnd = n => Math.floor(Math.random() * n);
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const hash = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const clean = s => String(s || '').replace(/\s+/g, ' ').trim();

let data = { works: {}, visited: {} };
try { data = JSON.parse(await fs.readFile(DATA, 'utf8')); } catch (e) {}

/* ---------- robots.txt: только правила для всех (User-agent: *) ---------- */
async function robots(base) {
  try {
    const r = await fetch(base + '/robots.txt', { signal: AbortSignal.timeout(15000) }); if (!r.ok) return () => true;
    const lines = (await r.text()).split(/\r?\n/); const dis = []; let on = false;
    for (const l of lines) {
      const [k, ...v] = l.split(':'); const key = (k || '').trim().toLowerCase(), val = v.join(':').trim();
      if (key === 'user-agent') on = val === '*'; else if (on && key === 'disallow' && val) dis.push(val);
    }
    const re = dis.map(d => new RegExp('^' + d.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')));
    return path => !re.some(x => x.test(path));
  } catch (e) { return () => true; }
}

/* ---------- разбор подписи к работе ---------- */
const YEAR = /\b(1[89]\d\d|20[0-2]\d)(\s*[–—-]\s*(\d{2,4}))?\b/;
const NOT_WORK = /\b(portrait of the artist|artist portrait|headshot|in (his|her|their) studio|photo of the artist|courtesy of the artist and|press image|exhibition opening|logo)\b/i;
const PHOTO = /photograph|c-print|chromogenic|gelatin silver|inkjet|pigment print|archival pigment|dye transfer|platinum print|giclée|digital print|photogravure|polaroid|silver dye bleach/i;
const ENT = { nbsp: ' ', amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…', times: '×', eacute: 'é', egrave: 'è', uuml: 'ü', ouml: 'ö', auml: 'ä', ccedil: 'ç', aacute: 'á', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ', atilde: 'ã', otilde: 'õ' };
const decode = s => String(s || '').replace(/<[^>]*>/g, ' ').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)) : (ENT[e.toLowerCase()] ?? m));
const MONTH = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\b\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/i;
const JUNK = /installation (view|shot)|exhibition view|vista da exposi|vue d.exposition|ausstellungsansicht|\bexhibition\b|curated by|group show|solo show|\bopening\b|download|\bpdf\b|ocula|\bb\.\s*\d{4}|\bborn\b|details:|in conversation|catalogue|\bpress\b|\bvideo:|watch now|read more|participat|\bbooths?\b|frieze|art basel|biennal|triennal|\bnews\b|interview|announc|\bpresents\b|\baward|\bprize\b|on view|\bfeatured?\b|\breview\b|article|podcast|\btalk\b|in (his|her) studio/i;
const titleCase = s => /[a-zа-я]/.test(s) ? s : s.toLowerCase().replace(/(^|[\s\-'’])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
function parse(cap, artist) {
  cap = clean(decode(cap)); if (MONTH.test(cap) || JUNK.test(cap)) return null;
  cap = cap.replace(/\s*©.*$/, '').replace(/\s*(Photo|Photography|Image|Courtesy)\s*(by|:|credit).*$/i, '');
  let m = cap.match(/titled\s+[«"“]?(.+?)[»"”]?,?\s+dated\s+(\d{4})/i); // «A painting by X, titled T, dated 2024.»
  if (m) return { title: m[1], date: m[2], medium: (cap.match(/^An?\s+(.+?)\s+by\s/i) || [])[1] || '' };
  const y = cap.match(YEAR); if (!y) return null;
  let title = cap.slice(0, y.index), medium = cap.slice(y.index + y[0].length);
  if (artist) { const a = artist.toLowerCase(); const t = title.toLowerCase(); const i = t.indexOf(a); if (i >= 0 && i < 4) title = title.slice(i + artist.length); }
  title = title.replace(/^[\s,.:;–—|\-]+|[\s,.:;–—|(\-]+$/g, '').replace(/^(and|by)\s+/i, '');
  medium = medium.replace(/^[\s,.:;)–—-]+/, '').split(/\s*(?:\. |; )/)[0].replace(/\b(enquire|inquire|details|sold|available|ongoing|view work|more info)\b.*$/i, '').trim();
  if (/^(details|enquire|inquire)$/i.test(title)) return null;
  if (!title || title.length > 140 || title.length > 30 && title === title.toUpperCase() && /[A-Z]/.test(title)) return null;
  return { title, date: y[0].replace(/\s+/g, ''), medium: medium.slice(0, 160) };
}
function bigger(u) {
  return u.replace(/(static-assets\.artlogic\.net\/)w_\d+(,h_\d+)?/, '$1w_1400').replace(/(cdn\.sanity\.io\/[^?]+)(\?.*)?$/, '$1?w=1400&auto=format')
    .replace(/_(300|600)x\1\.(jpe?g|png)$/i, '_1200x1200.$2').replace(/\/square\.jpg/, '/large.jpg');
}
function unwrap(u, base) {
  try {
    const x = new URL(u, base);
    if (/\/_next\/image|\/_vercel\/image/.test(x.pathname) && x.searchParams.get('url')) return unwrap(x.searchParams.get('url'), base);
    return x.href;
  } catch (e) { return ''; }
}

/* ---------- в браузере: список художников и картинки со страницы ---------- */
const ARTIST_RE = /\/(artists?|artistas?|artiste?s?|kuenstler|kunstler|künstler|artisti|sakka|作家)\/[^/?#]+/i;
async function rosterLinks(page, g) {
  for (const p of g.roster ? [g.roster] : ['/artists/', '/artists', '/en/artists', '/en/artists/', '/artist/', '/artist', '/en/artist', '/artistas', '/pt/artistas', '/es/artistas', '/en/artists-estates']) {
    try {
      const r = await page.goto(g.url + p, { waitUntil: 'domcontentloaded', timeout: 45000 });
      if (DEBUG) console.log(`  [${g.name}] ${p} -> ${r ? r.status() : 'нет ответа'}`);
      if (!r || r.status() >= 400) continue;
      await sleep(2500);
      const links = await page.$$eval('a[href]', (as, host) => as.map(a => ({ h: a.href, t: (a.innerText || a.getAttribute('aria-label') || '').trim() })).filter(x => { try { return new URL(x.h).host.replace(/^www\./, '') === host; } catch (e) { return false; } }), new URL(g.url).host.replace(/^www\./, ''));
      const seen = new Map();
      for (const l of links) {
        const u = new URL(l.h); u.hash = ''; u.search = '';
        const m = u.pathname.match(ARTIST_RE); if (!m) continue;
        const key = u.origin + u.pathname.slice(0, m.index + m[0].length) + '/';
        if (key.replace(/\/+$/, '').endsWith(p.replace(/\/+$/, ''))) continue;
        const name = clean(l.t).split('\n')[0];
        if (!seen.has(key) || (name && !seen.get(key))) seen.set(key, name.length < 60 ? name : '');
      }
      if (DEBUG) console.log(`  [${g.name}] ${p}: ссылок ${links.length}, художников ${seen.size}; примеры: ${links.slice(20, 26).map(l => l.h).join(' ')}`);
      if (seen.size >= 8) return { path: p, links: [...seen].map(([url, name]) => ({ url, name })) };
    } catch (e) { if (DEBUG) console.log(`  [${g.name}] ${p}: ${e.message.split('\n')[0]}`); }
  }
  return { path: null, links: [] };
}
async function scroll(page) {
  for (let i = 0; i < 10; i++) { await page.mouse.wheel(0, 2200); await sleep(450); }
  await sleep(1200);
}
const grabImages = () => {
  const out = [], seen = new Set();
  const cands = el => { const s = []; const add = ss => { if (!ss) return; for (const m of ss.matchAll(/(\S+)\s+(\d+)w/g)) s.push({ u: m[1], w: +m[2] }); if (!/\d+w/.test(ss)) ss.split(',').forEach(x => { const u = x.trim().split(/\s+/)[0]; if (u) s.push({ u, w: 0 }); }); };
    add(el.getAttribute('srcset')); add(el.getAttribute('data-srcset'));
    if (el.parentElement && el.parentElement.tagName === 'PICTURE') el.parentElement.querySelectorAll('source').forEach(x => { add(x.getAttribute('srcset')); add(x.getAttribute('data-srcset')); });
    for (const a of ['data-src', 'data-lazy-src', 'data-original', 'data-full', 'data-zoom-src', 'data-large']) if (el.getAttribute(a)) s.push({ u: el.getAttribute(a), w: 0 });
    if (el.currentSrc) s.push({ u: el.currentSrc, w: el.naturalWidth || 0 }); if (el.getAttribute('src')) s.push({ u: el.getAttribute('src'), w: el.naturalWidth || 0 });
    return s.filter(x => x.u && !/^data:/.test(x.u));
  };
  for (const img of document.querySelectorAll('img')) {
    const c = cands(img); if (!c.length) continue;
    const ok = c.filter(x => x.w && x.w <= 2200).sort((a, b) => b.w - a.w);
    const best = ok[0] || c.sort((a, b) => b.w - a.w)[0];
    if (seen.has(best.u)) continue; seen.add(best.u);
    const caps = [img.alt, img.title, img.getAttribute('aria-label')];
    const fig = img.closest('figure'); if (fig) caps.push((fig.querySelector('figcaption') || fig).innerText);
    let p = img.parentElement; for (let i = 0; i < 5 && p; i++, p = p.parentElement) { const t = (p.innerText || '').trim(); if (t && t.length < 500) { caps.push(t); break; } }
    const cc = img.closest('[class*=caption],[class*=Caption]'); if (cc) caps.push(cc.innerText);
    const sib = (img.closest('a,div') || {}).nextElementSibling; if (sib && sib.innerText && sib.innerText.length < 400) caps.push(sib.innerText);
    out.push({ src: best.u, w: best.w, nw: img.naturalWidth, nh: img.naturalHeight, caps: caps.filter(Boolean).map(x => String(x).trim()).filter(x => x.length > 3) });
  }
  const h1 = document.querySelector('h1'); return { h1: h1 ? h1.innerText.trim() : '', imgs: out };
};

/* ---------- одна галерея ---------- */
async function gallery(browser, g, log) {
  const allow = await robots(g.url);
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage(); page.setDefaultTimeout(45000);
  const res = { name: g.name, roster: null, artists: 0, visited: 0, found: 0, sample: [] };
  try {
    const { path, links } = await rosterLinks(page, g);
    res.roster = path; res.artists = links.length;
    if (!links.length) { log(`✗ ${g.name}: список художников не найден`); return res; }
    const v = data.visited;
    const order = shuffle(links).filter(l => allow(new URL(l.url).pathname)).sort((a, b) => (v[a.url] || 0) - (v[b.url] || 0));
    for (const l of order.slice(0, PER_RUN)) {
      try {
        const r = await page.goto(l.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        v[l.url] = Date.now(); res.visited++;
        if (!r || r.status() >= 400) continue;
        await sleep(2000); await scroll(page);
        const { h1, imgs } = await page.evaluate(grabImages);
        const nm = /縮圖|thumbnail|^image$|^view$|^more$/i.test(l.name || '') ? '' : l.name;
        const artist = titleCase(clean(nm || h1)).replace(/\s*[|–—-]\s*.*$/, '').slice(0, 70);
        let n = 0;
        for (const im of imgs) {
          if (n >= PER_ARTIST) break;
          const orig = unwrap(im.src, l.url); if (!orig || /\.svg|\.gif|logo|icon|sprite|placeholder/i.test(orig)) continue;
          let img = bigger(orig); if (img !== orig && !(await fetch(img, { method: 'HEAD', signal: AbortSignal.timeout(10000) }).then(r => r.ok && /image/.test(r.headers.get('content-type') || '')).catch(() => false))) img = orig;
          if (im.nw && im.nh && (im.nw < 120 || im.nh < 120)) continue;
          const cap = im.caps.find(c => YEAR.test(c) && c.length < 400); if (!cap || NOT_WORK.test(cap)) continue;
          const p = parse(cap, artist); if (!p) continue;
          const key = 'g' + hash(img.replace(/[?#].*$/, ''));
          const same = 's' + hash(g.name + artist + p.title.toLowerCase() + p.date); if (data.same?.[same]) continue; (data.same = data.same || {})[same] = 1;
          if (!data.works[key]) data.works[key] = {
            key, img, artist, title: p.title, date: p.date, sub: p.medium, place: g.ru, geo: g.country, gallery: g.name, url: l.url,
            photo: PHOTO.test(p.medium), text: '', tags: '', c: 1, added: Date.now()
          };
          n++; res.found++;
          if (res.sample.length < 3) res.sample.push(`${artist} — ${p.title}, ${p.date} (${p.medium.slice(0, 40)})`);
        }
      } catch (e) { log(`  ! ${g.name} ${l.url}: ${e.message.split('\n')[0]}`); }
      await sleep(1500 + rnd(1500));
    }
    log(`${res.found ? '✓' : '·'} ${g.name}: ${res.artists} художников, открыто ${res.visited}, новых работ ${res.found}`);
  } catch (e) { log(`✗ ${g.name}: ${e.message.split('\n')[0]}`); }
  finally { await ctx.close(); }
  return res;
}

/* ---------- уборка уже собранного: подписи-анонсы выставок, HTML в тексте, имена капсом ---------- */
for (const [k, w] of Object.entries(data.works)) {
  w.title = clean(decode(w.title)); w.sub = clean(decode(w.sub)).replace(/\b(enquire|inquire|details|sold|available|ongoing)\b.*$/i, '').trim(); w.artist = titleCase(clean(decode(w.artist)));
  if (MONTH.test(w.title + ' ' + w.sub) || JUNK.test(w.title + ' ' + w.sub) || /^(details|enquire|inquire)$/i.test(w.title) || /^\d{4}$/.test(w.date) && +w.date < 1900) delete data.works[k];
}

/* ---------- запуск ---------- */
const lines = []; const log = s => { console.log(s); lines.push(s); };
const browser = await chromium.launch();
const results = [];
const list = GALLERIES.filter(g => !ONLY || ONLY.test(g.name));
// по 3 галереи параллельно — на разных сайтах, каждая по одной странице за раз
for (let i = 0; i < list.length; i += 3) results.push(...await Promise.all(list.slice(i, i + 3).map(g => gallery(browser, g, log))));
await browser.close();

// чистим: не больше KEEP работ на галерею (свежие остаются)
const byG = {}; for (const w of Object.values(data.works)) (byG[w.gallery] = byG[w.gallery] || []).push(w);
for (const ws of Object.values(byG)) ws.sort((a, b) => b.added - a.added).slice(KEEP).forEach(w => delete data.works[w.key]);
await fs.writeFile(DATA, JSON.stringify(data));

// раскладываем по файлам ленты
await fs.mkdir(FEED, { recursive: true });
for (const f of await fs.readdir(FEED)) if (/^\d+\.json$/.test(f)) await fs.unlink(new URL(f, FEED));
const all = shuffle(Object.values(data.works)).map(({ added, ...w }) => w);
const n = Math.ceil(all.length / SHARD);
for (let i = 0; i < n; i++) await fs.writeFile(new URL(`${i}.json`, FEED), JSON.stringify(all.slice(i * SHARD, (i + 1) * SHARD)));
await fs.writeFile(new URL('index.json', FEED), JSON.stringify({ n, total: all.length, updated: new Date().toISOString() }));

const total = {}; all.forEach(w => total[w.gallery] = (total[w.gallery] || 0) + 1);
await fs.writeFile(REPORT, `# Отчёт сборщика — ${new Date().toISOString().slice(0, 16)}\n\nВсего работ в ленте: ${all.length}\n\n| Галерея | Список | Художников | Открыто | Новых | Всего |\n|---|---|---|---|---|---|\n` +
  results.map(r => `| ${r.name} | ${r.roster || '—'} | ${r.artists} | ${r.visited} | ${r.found} | ${total[r.name] || 0} |`).join('\n') +
  '\n\n## Примеры\n\n' + results.filter(r => r.sample.length).map(r => `**${r.name}**\n` + r.sample.map(s => `- ${s}`).join('\n')).join('\n\n') + '\n\n## Журнал\n\n```\n' + lines.join('\n') + '\n```\n');
console.log(`Готово: ${all.length} работ в ${n} файлах`);
