// Cloudflare Worker: owner-only login + upload API. Secrets: GITHUB_TOKEN, SESSION_SECRET, OWNER_PASSWORD. Vars: REPO, ALLOWED_ORIGIN.
import { DurableObject } from 'cloudflare:workers';
export class Counter extends DurableObject {
  constructor(ctx, env) { super(ctx, env); ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS v (k TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)'); ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS iv (h TEXT NOT NULL, s TEXT NOT NULL, PRIMARY KEY (h, s))'); }
  interest(s, h, on) {
    const sql = this.ctx.storage.sql, has = sql.exec('SELECT 1 FROM iv WHERE h = ? AND s = ?', h, s).toArray().length > 0;
    if (on && !has) { sql.exec('INSERT INTO iv (h, s) VALUES (?, ?)', h, s); sql.exec('INSERT INTO v (k, n) VALUES (?, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1', 'i:' + s); }
    if (!on && has) { sql.exec('DELETE FROM iv WHERE h = ? AND s = ?', h, s); sql.exec('UPDATE v SET n = MAX(n - 1, 0) WHERE k = ?', 'i:' + s); }
  }
  hit(s, n) { for (const k of ['s:' + s, 'e:' + s + ':' + n]) this.ctx.storage.sql.exec('INSERT INTO v (k, n) VALUES (?, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1', k); }
  like(s, h, on) {
    const sql = this.ctx.storage.sql, key = 'l:' + s, has = sql.exec('SELECT 1 FROM iv WHERE h = ? AND s = ?', h, key).toArray().length > 0;
    if (on && !has) { sql.exec('INSERT INTO iv (h, s) VALUES (?, ?)', h, key); sql.exec('INSERT INTO v (k, n) VALUES (?, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1', key); }
    if (!on && has) { sql.exec('DELETE FROM iv WHERE h = ? AND s = ?', h, key); sql.exec('UPDATE v SET n = MAX(n - 1, 0) WHERE k = ?', key); }
  }
  all() { const o = {}; for (const r of this.ctx.storage.sql.exec('SELECT k, n FROM v').toArray()) o[r.k] = r.n; return o; }
}
const enc = new TextEncoder();
const b64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function sign(env, m) { const k = await crypto.subtle.importKey('raw', enc.encode(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); return b64u(await crypto.subtle.sign('HMAC', k, enc.encode(m))); }
async function same(a, b) { const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]); const u = new Uint8Array(x), v = new Uint8Array(y); let d = 0; for (let i = 0; i < 32; i++) d |= u[i] ^ v[i]; return d === 0; }
async function authed(env, req) { const [p, s] = (req.headers.get('Authorization') || '').replace(/^Bearer /, '').split('.'); if (!p || !s || !(await same(s, await sign(env, p)))) return false; try { return JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/'))).e > Date.now(); } catch (e) { return false; } }
const gh = (env, path, o = {}) => fetch('https://api.github.com/repos/' + env.REPO + '/contents/' + path, { ...o, headers: { Authorization: 'Bearer ' + env.GITHUB_TOKEN, Accept: 'application/vnd.github+json', 'User-Agent': 'webcomic-worker' } });
const toB64 = (buf) => { let s = ''; const b = new Uint8Array(buf); for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode.apply(null, b.subarray(i, i + 32768)); return btoa(s); };
const rd = async (env) => { const c = await (await gh(env, 'comics.json?t=' + Date.now())).json(); return { sha: c.sha, data: JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(c.content.replace(/\s/g, '')), (x) => x.charCodeAt(0)))) }; };
async function save(env, fn, msg) { for (let a = 0; a < 4; a++) { const { sha, data } = await rd(env); fn(data); const r = await gh(env, 'comics.json', { method: 'PUT', body: JSON.stringify({ message: msg, content: toB64(enc.encode(JSON.stringify(data, null, 2))), sha }) }); if (r.ok) return true; await sleep(500); } return false; }
async function put(env, path, file, msg) { const r = await gh(env, path, { method: 'PUT', body: JSON.stringify({ message: msg, content: toB64(await file.arrayBuffer()) }) }); return r.ok ? null : 'GitHub rejected ' + file.name + ': ' + (await r.json()).message; }
const okImg = (f) => f && f.name && ({ png: 1, jpg: 1, jpeg: 1, webp: 1, gif: 1 })[f.name.split('.').pop().toLowerCase()] && f.size <= 10e6;
const ext = (f) => f.name.split('.').pop().toLowerCase();
const RATINGS = ['All ages', '13+', '16+', '18+'], STATUSES = ['Under development', 'Ongoing', 'Completed'];
const meta = (f, t) => ({ genre: t('genre', 40), summary: t('summary', 600), rating: RATINGS.includes(f.get('rating')) ? f.get('rating') : 'All ages', status: String(f.get('status') || '').trim().slice(0, 24) || 'Ongoing', release: vIso(String(f.get('release') || '')), tags: t('tags', 300).split(',').map((x) => x.trim().slice(0, 24)).filter(Boolean).slice(0, 8) });
const dec = (c) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(c.replace(/\s/g, '')), (x) => x.charCodeAt(0))));
async function cmtSave(env, s, n, fn) {
  const p = 'comments/' + s + '/' + n + '.json';
  for (let a = 0; a < 3; a++) {
    const r = await gh(env, p + '?ref=comments&t=' + Date.now()); let arr = [], sha;
    if (r.ok) { const j = await r.json(); sha = j.sha; arr = dec(j.content); }
    const pr = await gh(env, p, { method: 'PUT', body: JSON.stringify({ message: 'comment ' + s + '/' + n, content: toB64(enc.encode(JSON.stringify(fn(arr)))), branch: 'comments', ...(sha ? { sha } : {}) }) });
    if (pr.ok) return true; await sleep(400);
  }
  return false;
}
const cmeta = (f, t) => ({ name: t('name', 60), species: t('species', 30), role: t('role', 40), age: t('age', 40), bio: t('bio', 2000), traits: t('traits', 300).split(',').map((x) => x.trim().slice(0, 30)).filter(Boolean).slice(0, 10) });
const dbx = (u) => { try { const x = new URL(u); if (!/(^|\.)dropbox\.com$|(^|\.)dropboxusercontent\.com$/.test(x.hostname)) return null; x.protocol = 'https:'; x.searchParams.delete('dl'); x.searchParams.set('raw', '1'); return x.toString(); } catch (e) { return null; } };
const vIso = (v) => { const x = Date.parse(v); return !v || isNaN(x) || x <= Date.now() ? '' : new Date(x).toISOString(); };
const okOrder = (eps) => { let fut = false, last = 0; for (const e of eps) { const r = e.release ? Date.parse(e.release) : 0, f = r > Date.now(); if (fut && !f) return false; if (f) { if (r < last) return false; last = r; fut = true; } } return true; };
const ORDER_MSG = 'An episode can’t release before an earlier one. Pick a time after your last scheduled episode, or release the earlier ones first.';
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'series';

export default {
  async fetch(req, env) {
    const cors = { 'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', Vary: 'Origin' };
    const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', ...cors } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const path = new URL(req.url).pathname;
    try {
      if (path === '/login' && req.method === 'POST') {
        const { password } = await req.json();
        if (!(await same(String(password), String(env.OWNER_PASSWORD)))) { await sleep(1000); return out({ error: 'Wrong password.' }, 401); }
        const p = btoa(JSON.stringify({ e: Date.now() + 7 * 864e5 })).replace(/\+/g, '-').replace(/\//g, '_');
        return out({ token: p + '.' + (await sign(env, p)) });
      }
      if (path === '/hit' && req.method === 'POST') {
        if (!env.COUNTER) return out({ ok: false });
        const b = await req.json(), s = String(b.s || '').slice(0, 80), n = parseInt(b.n, 10), ip = req.headers.get('CF-Connecting-IP') || 'x', rl = (globalThis.__hl = globalThis.__hl || new Map()), k = ip + s + n, now = Date.now();
        if (now - (rl.get(k) || 0) < 36e5) return out({ ok: true, dup: true });
        const site = await (await fetch('https://raw.githubusercontent.com/' + env.REPO + '/main/comics.json', { cf: { cacheTtl: 120 } })).json(), sr = (site.series || []).find((x) => x.id === s);
        if (!sr || !sr.episodes[n - 1]) return out({ error: 'Episode not found.' }, 400);
        rl.set(k, now); if (rl.size > 2000) rl.clear();
        await env.COUNTER.get(env.COUNTER.idFromName('main')).hit(s, n);
        return out({ ok: true });
      }
      if (path === '/like' && req.method === 'POST') {
        if (!env.COUNTER) return out({ ok: false });
        const b = await req.json(), s = String(b.s || '').slice(0, 80), n = parseInt(b.n, 10), ip = req.headers.get('CF-Connecting-IP') || 'x';
        const site = await (await fetch('https://raw.githubusercontent.com/' + env.REPO + '/main/comics.json', { cf: { cacheTtl: 120 } })).json(), sr = (site.series || []).find((x) => x.id === s);
        if (!sr || !sr.episodes[n - 1]) return out({ error: 'Not found.' }, 400);
        const h = b64u(await crypto.subtle.digest('SHA-256', enc.encode(ip + (env.SESSION_SECRET || ''))));
        await env.COUNTER.get(env.COUNTER.idFromName('main')).like(s + ':' + n, h, !!b.on);
        return out({ ok: true });
      }
      if (path === '/feed.xml' && req.method === 'GET') {
        const site = await (await fetch('https://raw.githubusercontent.com/' + env.REPO + '/main/comics.json', { cf: { cacheTtl: 300 } })).json(), base = env.ALLOWED_ORIGIN, now = Date.now(), items = [];
        for (const s of site.series || []) { if (s.release && Date.parse(s.release) > now) continue; for (const e of s.episodes) { if (e.release && Date.parse(e.release) > now) continue; items.push({ s, e }); } }
        items.sort((a, b) => String(b.e.release || b.e.date).localeCompare(String(a.e.release || a.e.date)) || b.e.n - a.e.n);
        const x = (v) => String(v == null ? '' : v).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);
        const dt = (v) => { const d = new Date(v); return (isNaN(d) ? new Date() : d).toISOString(); };
        const xml = '<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>' + x(site.title || 'Webcomic') + '</title><id>' + x(base) + '/</id><link href="' + x(base) + '/"/><updated>' + new Date().toISOString() + '</updated>' +
          items.slice(0, 30).map(({ s, e }) => '<entry><title>' + x(s.title + ' · ' + e.title) + '</title><id>' + x(base + '/#/s/' + s.id + '/' + e.n) + '</id><link href="' + x(base + '/#/s/' + s.id + '/' + e.n) + '"/><updated>' + dt(e.release || e.date) + '</updated><summary>' + x(s.title + ' episode ' + e.n + (e.note ? ': ' + e.note : '')) + '</summary></entry>').join('') + '</feed>';
        return new Response(xml, { headers: { 'Content-Type': 'application/atom+xml; charset=utf-8', 'Cache-Control': 'public, max-age=300', ...cors } });
      }
      if (path === '/interest' && req.method === 'POST') {
        if (!env.COUNTER) return out({ ok: false });
        const b = await req.json(), s = String(b.s || '').slice(0, 80), ip = req.headers.get('CF-Connecting-IP') || 'x';
        const site = await (await fetch('https://raw.githubusercontent.com/' + env.REPO + '/main/comics.json', { cf: { cacheTtl: 120 } })).json();
        if (!(site.series || []).some((x) => x.id === s)) return out({ error: 'Not found.' }, 400);
        const h = b64u(await crypto.subtle.digest('SHA-256', enc.encode(ip + (env.SESSION_SECRET || ''))));
        await env.COUNTER.get(env.COUNTER.idFromName('main')).interest(s, h, !!b.on);
        return out({ ok: true });
      }
      if (path === '/views' && req.method === 'GET') {
        const counts = env.COUNTER ? await env.COUNTER.get(env.COUNTER.idFromName('main')).all() : {};
        return new Response(JSON.stringify({ counts }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', ...cors } });
      }
      if (path === '/comment' && req.method === 'POST') {
        const b = await req.json();
        if (b.website) return out({ ok: true });
        const s = String(b.s || '').slice(0, 80), n = parseInt(b.n, 10), text = String(b.text || '').trim().slice(0, 500), name = String(b.name || '').trim().slice(0, 30) || 'Reader';
        if (!text || !s || !n) return out({ error: 'Write a comment first.' }, 400);
        const ip = req.headers.get('CF-Connecting-IP') || 'x', rl = (globalThis.__rl = globalThis.__rl || new Map()), now = Date.now();
        if (now - (rl.get(ip) || 0) < 20000) return out({ error: 'Please wait a few seconds between comments.' }, 429);
        rl.set(ip, now); if (rl.size > 500) rl.clear();
        const site = await (await fetch('https://raw.githubusercontent.com/' + env.REPO + '/main/comics.json', { cf: { cacheTtl: 120 } })).json();
        const sr = (site.series || []).find((x) => x.id === s);
        if (!sr || !sr.episodes[n - 1]) return out({ error: 'Episode not found.' }, 400);
        const c = { id: crypto.randomUUID().slice(0, 8), name, text, t: Date.now() };
        return (await cmtSave(env, s, n, (a) => { a.push(c); return a.slice(-300); })) ? out({ ok: true, comment: c }) : out({ error: 'Could not post. Try again.' }, 502);
      }
      if (path === '/comments' && req.method === 'GET') {
        if (!(await authed(env, req))) return out({ error: 'Please log in again.' }, 401);
        const u = new URL(req.url), r = await gh(env, 'comments/' + u.searchParams.get('s') + '/' + parseInt(u.searchParams.get('n'), 10) + '.json?ref=comments&t=' + Date.now());
        return out({ comments: r.ok ? dec((await r.json()).content) : [] });
      }
      if (path === '/data' && req.method === 'GET') { if (!(await authed(env, req))) return out({ error: 'Please log in again.' }, 401); return out((await rd(env)).data); }
      if (req.method !== 'POST' || !['/series', '/update', '/episode', '/section', '/section-delete', '/delete', '/character', '/character-update', '/character-delete', '/comment-delete', '/episode-interactive', '/episode-release', '/site'].includes(path)) return out({ error: 'Not found' }, 404);
      if (!(await authed(env, req))) return out({ error: 'Please log in again.' }, 401);
      const f = await req.formData(), t = (k, n) => String(f.get(k) || '').trim().slice(0, n);
      const done = (ok) => (ok ? out({ ok: true }) : out({ error: 'Could not save. Try again.' }, 502));
      if (path === '/episode-interactive') {
        let sc; try { sc = JSON.parse(f.get('scenes')); } catch (e) { sc = null; }
        const sid = t('series', 80), title = t('title', 120), thumb = f.get('thumb');
        if (!Array.isArray(sc) || !sc.length || sc.length > 40 || !title) return out({ error: 'Add a title and 1 to 40 scenes.' }, 400);
        const { data } = await rd(env), s = data.series.find((x) => x.id === sid);
        if (!s) return out({ error: 'Choose a series.' }, 400);
      const rel = vIso(t('release', 40)); if (!okOrder([...s.episodes, rel ? { release: rel } : {}])) return out({ error: ORDER_MSG }, 400);
        const imgs = sc.map((_, i) => f.get('img' + i));
        for (const x of [...imgs, thumb]) if (x && x.name && !okImg(x)) return out({ error: 'Images must be PNG/JPG/WEBP/GIF under 10 MB.' }, 400);
        const n = s.episodes.length + 1, dir = 'comics/' + sid + '/' + String(n).padStart(3, '0') + '-' + Date.now().toString(36), scenes = [];
        for (let i = 0; i < sc.length; i++) {
          let image = ''; const x = imgs[i];
          if (x && x.name) { image = dir + '-s' + String(i + 1).padStart(2, '0') + '.' + ext(x); const e = await put(env, image, x, 'Interactive episode ' + n + ' scene ' + (i + 1)); if (e) return out({ error: e }, 502); }
          const ch = (Array.isArray(sc[i].choices) ? sc[i].choices : []).slice(0, 4).map((c) => ({ text: String(c.text || '').trim().slice(0, 100), to: Number.isInteger(c.to) && c.to >= 0 && c.to < sc.length ? c.to + 1 : 0 })).filter((c) => c.text);
          scenes.push({ id: i + 1, image, text: String(sc[i].text || '').trim().slice(0, 800), choices: ch });
        }
        let th = (scenes.find((x) => x.image) || {}).image || '';
        if (thumb && thumb.name) { th = dir + '-thumb.' + ext(thumb); const e = await put(env, th, thumb, 'Interactive episode ' + n + ' thumbnail'); if (e) return out({ error: e }, 502); }
        if (!th) return out({ error: 'Add at least one scene image or a thumbnail.' }, 400);
        const date = /^\d{4}-\d{2}-\d{2}$/.test(f.get('date')) ? f.get('date') : new Date().toISOString().slice(0, 10);
        const ep = { n, title, date, note: t('note', 1000), thumb: th, images: [], interactive: true, start: 1, scenes, ...(rel ? { release: rel } : {}) };
        return done(await save(env, (d) => { const x = d.series.find((y) => y.id === sid); ep.n = x.episodes.length + 1; x.episodes.push(ep); }, 'Add interactive episode ' + n + ' to ' + sid));
      }
      if (path === '/episode-release') {
        const sid = t('series', 80), n = parseInt(f.get('episode'), 10), rel = vIso(t('release', 40)), { data } = await rd(env), s = data.series.find((x) => x.id === sid);
        if (!s || !s.episodes[n - 1]) return out({ error: 'Not found.' }, 400);
        if (!okOrder(s.episodes.map((e, i) => (i === n - 1 ? { ...e, release: rel } : e)))) return out({ error: ORDER_MSG }, 400);
        const date = /^\d{4}-\d{2}-\d{2}$/.test(f.get('date')) ? f.get('date') : null;
        return done(await save(env, (d) => { const e = d.series.find((x) => x.id === sid).episodes[n - 1]; if (rel) e.release = rel; else delete e.release; if (date) e.date = date; }, (rel ? 'Schedule' : 'Release') + ' episode ' + n + ' of ' + sid));
      }
      if (path === '/site') {
        const alink = t('announcement_link', 300);
        if (alink && !/^https:\/\//.test(alink) && !/^#\//.test(alink)) return out({ error: 'Announcement link must start with https:// or #/' }, 400);
        const links = t('links', 1200).split('\n').map((l) => l.split('|').map((x) => x.trim())).filter((p) => p.length >= 2 && p[0] && /^https:\/\//.test(p[1])).slice(0, 8).map((p) => ({ label: p[0].slice(0, 30), url: p[1].slice(0, 300) }));
        const text = t('announcement', 200), title = t('title', 60) || 'RDOS COMICS', tagline = t('tagline', 140), about = t('about', 4000);
        return done(await save(env, (d) => { const old = (d.site && d.site.announcement) || {}; d.title = title; d.site = { tagline, about, links, announcement: { text, link: alink, t: text ? (text === old.text && old.t ? old.t : Date.now()) : 0 } }; }, 'Update site settings'));
      }
      if (path === '/comment-delete') {
        const s = t('series', 80), n = parseInt(f.get('episode'), 10), id = t('id', 20);
        return done(await cmtSave(env, s, n, (a) => a.filter((x) => x.id !== id)));
      }
      if (path === '/character' || path === '/character-update') {
        const up = path === '/character-update', img = f.get('image'), name = t('name', 60), sid = t('series', 80), { data } = await rd(env);
        if (!name) return out({ error: 'Add a character name.' }, 400);
        if (img && img.name && !okImg(img)) return out({ error: 'Image must be PNG/JPG/WEBP/GIF under 10 MB.' }, 400);
        const id = up ? t('id', 80) : slug(name) + '-' + Date.now().toString(36);
        if (up ? !(data.characters || []).some((c) => c.id === id) : !data.series.some((s) => s.id === sid)) return out({ error: 'Not found.' }, 400);
        let p = null;
        const iu = t('image_url', 600), du = iu ? dbx(iu) : null;
        if (iu && !du) return out({ error: 'Use a Dropbox share link (dropbox.com).' }, 400);
        if (!(img && img.name) && du) p = du;
        if (img && img.name) { p = 'comics/characters/' + id + '-' + Date.now().toString(36) + '.' + ext(img); const e = await put(env, p, img, 'Character image: ' + name); if (e) return out({ error: e }, 502); }
        return done(await save(env, (d) => { d.characters = d.characters || []; if (up) { const c = d.characters.find((x) => x.id === id); Object.assign(c, cmeta(f, t)); if (sid) c.series = sid; if (p) c.image = p; } else d.characters.push({ id, series: sid, ...cmeta(f, t), image: p || '' }); }, (up ? 'Update' : 'Add') + ' character ' + name));
      }
      if (path === '/character-delete') { const id = t('id', 80); return done(await save(env, (d) => { d.characters = (d.characters || []).filter((c) => c.id !== id); }, 'Remove character')); }
      if (path === '/section') {
        const title = t('title', 40), tag = t('tag', 24).replace(/^#/, '');
        if (!title || !tag) return out({ error: 'Add a section name and a tag.' }, 400);
        return done(await save(env, (d) => { (d.sections = d.sections || []).push({ id: slug(title) + '-' + Date.now().toString(36), title, tag }); }, 'Add section ' + title));
      }
      if (path === '/section-delete') { const id = t('id', 80); return done(await save(env, (d) => { d.sections = (d.sections || []).filter((s) => s.id !== id); }, 'Remove section')); }
      if (path === '/delete') {
        const sid = t('series', 80), n = parseInt(f.get('episode') || '0', 10), { data } = await rd(env), s0 = data.series.find((x) => x.id === sid);
        if (!s0 || (n && !s0.episodes[n - 1])) return out({ error: 'Not found.' }, 400);
        return done(await save(env, (d) => { if (n) { const s = d.series.find((x) => x.id === sid); s.episodes.splice(n - 1, 1); s.episodes.forEach((e, i) => (e.n = i + 1)); } else d.series = d.series.filter((x) => x.id !== sid); }, n ? 'Delete episode ' + n + ' of ' + sid : 'Delete series ' + sid));
      }
      if (path === '/update') {
        const sid = t('series', 80), title = t('title', 80), cover = f.get('cover'), { data } = await rd(env);
        if (!title || !data.series.some((x) => x.id === sid)) return out({ error: 'Choose a series and a title.' }, 400);
        let cp = null;
        if (cover && cover.name) { if (!okImg(cover)) return out({ error: 'Cover must be PNG/JPG/WEBP/GIF under 10 MB.' }, 400); cp = 'comics/' + sid + '/cover-' + Date.now().toString(36) + '.' + ext(cover); const e = await put(env, cp, cover, 'Update cover for ' + title); if (e) return out({ error: e }, 502); }
        return (await save(env, (d) => { const s = d.series.find((x) => x.id === sid); Object.assign(s, { title }, meta(f, t)); if (cp) s.cover = cp; }, 'Update series ' + title)) ? out({ ok: true }) : out({ error: 'Could not save. Try again.' }, 502);
      }
      if (path === '/series') {
        const title = t('title', 80), cover = f.get('cover');
        if (!title || !okImg(cover)) return out({ error: 'Add a title and a cover image (PNG/JPG/WEBP/GIF under 10 MB).' }, 400);
        const { data } = await rd(env); let id = slug(title); if (data.series.some((s) => s.id === id)) id += '-' + Date.now().toString(36);
        const cp = 'comics/' + id + '/cover.' + ext(cover), e = await put(env, cp, cover, 'Add cover for ' + title);
        if (e) return out({ error: e }, 502);
        return (await save(env, (d) => d.series.push({ id, title, ...meta(f, t), cover: cp, episodes: [] }), 'Add series ' + title)) ? out({ ok: true }) : out({ error: 'Could not save. Try again.' }, 502);
      }
      const imgs = f.getAll('images'), thumb = f.get('thumb'), sid = t('series', 80), title = t('title', 120);
      if (!imgs.length || !title || ![...imgs, ...(thumb && thumb.name ? [thumb] : [])].every(okImg)) return out({ error: 'Add a title and at least one valid image (PNG/JPG/WEBP/GIF under 10 MB).' }, 400);
      const { data } = await rd(env), s = data.series.find((x) => x.id === sid);
      if (!s) return out({ error: 'Choose a series.' }, 400);
      const rel = vIso(t('release', 40)); if (!okOrder([...s.episodes, rel ? { release: rel } : {}])) return out({ error: ORDER_MSG }, 400);
      const n = s.episodes.length + 1, dir = 'comics/' + sid + '/' + String(n).padStart(3, '0') + '-' + Date.now().toString(36), paths = [];
      for (let i = 0; i < imgs.length; i++) { const p = dir + '-' + String(i + 1).padStart(2, '0') + '.' + ext(imgs[i]), e = await put(env, p, imgs[i], 'Add episode ' + n + ' page ' + (i + 1)); if (e) return out({ error: e }, 502); paths.push(p); }
      let th = paths[0]; if (thumb && thumb.name) { th = dir + '-thumb.' + ext(thumb); const e = await put(env, th, thumb, 'Add episode ' + n + ' thumbnail'); if (e) return out({ error: e }, 502); }
      const date = /^\d{4}-\d{2}-\d{2}$/.test(f.get('date')) ? f.get('date') : new Date().toISOString().slice(0, 10);
      const ep = { n, title, date, note: t('note', 1000), thumb: th, images: paths, ...(rel ? { release: rel } : {}) };
      return (await save(env, (d) => { const x = d.series.find((y) => y.id === sid); ep.n = x.episodes.length + 1; x.episodes.push(ep); }, 'Add episode ' + n + ' to ' + sid)) ? out({ ok: true }) : out({ error: 'Could not save. Try again.' }, 502);
    } catch (e) { return out({ error: 'Server error: ' + e.message }, 500); }
  },
};
