// Cloudflare Worker: login + upload API for the webcomic site.
// Secrets/vars: GITHUB_TOKEN (secret), SESSION_SECRET (secret), USERS (secret, JSON like {"rd":"password"}),
// REPO (var, "rond8/rdosio-webcomic"), ALLOWED_ORIGIN (var, "https://webcomic.rdosio.shop")
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function sign(env, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
async function same(a, b) {
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const u = new Uint8Array(x), v = new Uint8Array(y); let d = 0;
  for (let i = 0; i < 32; i++) d |= u[i] ^ v[i];
  return d === 0;
}
async function who(env, req) {
  const t = (req.headers.get('Authorization') || '').replace(/^Bearer /, '');
  const [p, s] = t.split('.');
  if (!p || !s || !(await same(s, await sign(env, p)))) return null;
  try { const o = JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/'))); return o.e > Date.now() ? o.u : null; } catch (e) { return null; }
}
const gh = (env, path, opt = {}) => fetch('https://api.github.com/repos/' + env.REPO + '/contents/' + path, {
  ...opt, headers: { Authorization: 'Bearer ' + env.GITHUB_TOKEN, Accept: 'application/vnd.github+json', 'User-Agent': 'webcomic-worker', ...(opt.headers || {}) } });
function toB64(buf) { let s = ''; const b = new Uint8Array(buf); for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode.apply(null, b.subarray(i, i + 32768)); return btoa(s); }
const utf = (s) => btoa(String.fromCharCode(...enc.encode(s)));

export default {
  async fetch(req, env) {
    const cors = { 'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'POST, OPTIONS', Vary: 'Origin' };
    const out = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', ...cors } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const path = new URL(req.url).pathname;
    try {
      if (path === '/login' && req.method === 'POST') {
        const { user, password } = await req.json();
        const users = JSON.parse(env.USERS);
        const ok = Object.prototype.hasOwnProperty.call(users, user) && (await same(String(password), String(users[user])));
        if (!ok) { await sleep(1000); return out({ error: 'Wrong username or password.' }, 401); }
        const p = btoa(JSON.stringify({ u: user, e: Date.now() + 7 * 864e5 })).replace(/\+/g, '-').replace(/\//g, '_');
        return out({ token: p + '.' + (await sign(env, p)), user });
      }
      if (path === '/upload' && req.method === 'POST') {
        const user = await who(env, req);
        if (!user) return out({ error: 'Please log in again.' }, 401);
        const f = await req.formData();
        const files = f.getAll('files').filter((x) => x && x.name);
        if (!files.length) return out({ error: 'Choose at least one image.' }, 400);
        const title = String(f.get('title') || '').trim().slice(0, 120), note = String(f.get('note') || '').trim().slice(0, 1000);
        const date = /^\d{4}-\d{2}-\d{2}$/.test(f.get('date')) ? f.get('date') : new Date().toISOString().slice(0, 10);
        const ok = { png: 1, jpg: 1, jpeg: 1, webp: 1, gif: 1 };
        for (const x of files) { if (!ok[(x.name.split('.').pop() || '').toLowerCase()] || x.size > 10e6) return out({ error: x.name + ': use PNG/JPG/WEBP/GIF under 10 MB.' }, 400); }
        const cur = await (await gh(env, 'comics.json?t=' + Date.now())).json();
        const base = JSON.parse(decodeURIComponent(escape(atob(cur.content.replace(/\s/g, '')))));
        const entries = [];
        for (let i = 0; i < files.length; i++) {
          const ext = files[i].name.split('.').pop().toLowerCase(), n = base.comics.length + 1 + i;
          const p = 'comics/' + String(n).padStart(3, '0') + '-' + Date.now() + '-' + i + '.' + ext;
          const r = await gh(env, p, { method: 'PUT', body: JSON.stringify({ message: 'Add comic page ' + n + ' (by ' + user + ')', content: toB64(await files[i].arrayBuffer()) }) });
          if (!r.ok) return out({ error: 'GitHub rejected the image: ' + (await r.json()).message }, 502);
          entries.push({ title: files.length > 1 && title ? title + ' ' + (i + 1) : title || 'Page ' + n, date, file: p, note: i === files.length - 1 ? note : '' });
        }
        for (let a = 0; a < 4; a++) {
          const c = await (await gh(env, 'comics.json?t=' + Date.now())).json();
          const d = JSON.parse(decodeURIComponent(escape(atob(c.content.replace(/\s/g, '')))));
          d.comics.push(...entries);
          const r = await gh(env, 'comics.json', { method: 'PUT', body: JSON.stringify({ message: 'Update comics list', content: utf(JSON.stringify(d, null, 2)), sha: c.sha }) });
          if (r.ok) return out({ ok: true, added: entries.length });
          await sleep(500);
        }
        return out({ error: 'Could not update the comic list. Try again.' }, 502);
      }
      return out({ error: 'Not found' }, 404);
    } catch (e) { return out({ error: 'Server error: ' + e.message }, 500); }
  },
};
