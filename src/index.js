import { DurableObject } from 'cloudflare:workers';
import { newVapid, send, ub } from './webpush.js';

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const PUSH = /^(web\.push\.apple\.com|[\w-]+\.push\.apple\.com|fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[\w.-]+\.notify\.windows\.com)$/;
const SEATS = ['p1', 'p2', 'p3'];
const str = (s, n) => typeof s === 'string' && s.length > 0 && s.length <= n;

export default {
  async fetch(req, env) {
    const u = new URL(req.url), m = /^\/api\/([a-z2-9]{24})\/(state|docs|ws|sub|test)$/.exec(u.pathname);
    if (!u.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    if (!m) return json({ error: 'nada aqui' }, 404);
    if (+(req.headers.get('content-length') || 0) > 200000) return json({ error: 'grande demais' }, 413);
    return env.SALA.get(env.SALA.idFromName(m[1])).fetch(req);
  },
};

// Uma sala por jogo. Guarda documentos cifrados {k, r, c}: ganha a revisão maior e, em empate, o que chegou primeiro.
export class Sala extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS docs (k TEXT PRIMARY KEY, r INTEGER, c TEXT); CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, seat TEXT, sub TEXT, at INTEGER)');
  }
  rows(q, ...a) { return this.ctx.storage.sql.exec(q, ...a).toArray(); }
  async vapid() { let v = await this.ctx.storage.get('vapid'); if (!v) await this.ctx.storage.put('vapid', v = await newVapid()); return v; }

  async fetch(req) {
    const op = new URL(req.url).pathname.split('/').pop();
    if (op === 'ws') {
      if (req.headers.get('upgrade') !== 'websocket') return json({ error: 'só websocket' }, 426);
      if (this.ctx.getWebSockets().length >= 12) this.ctx.getWebSockets()[0].close(1000, 'demasiadas ligações');
      const [a, b] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(b);
      return new Response(null, { status: 101, webSocket: a });
    }
    if (op === 'state') return json({ docs: this.rows('SELECT k, r, c FROM docs'), vapid: (await this.vapid()).pub });
    if (req.method !== 'POST') return json({ error: 'só POST' }, 405);
    let body; try { body = await req.json(); } catch { return json({ error: 'json inválido' }, 400); }

    if (op === 'docs') {
      if (!Array.isArray(body.docs) || body.docs.length > 60) return json({ error: 'docs' }, 400);
      const ok = [], stale = [], pushes = [];
      for (const d of body.docs) {
        if (!str(d?.k, 40) || !str(d.c, 40000) || !Number.isSafeInteger(d.r)) return json({ error: 'doc inválido' }, 400);
        const [old] = this.rows('SELECT k, r, c FROM docs WHERE k = ?', d.k);
        if (old && old.r >= d.r) { if (old.c !== d.c) stale.push(old); continue; }
        if (!old && this.rows('SELECT count(*) n FROM docs')[0].n >= 3000) return json({ error: 'jogo cheio' }, 409);
        this.ctx.storage.sql.exec('INSERT OR REPLACE INTO docs VALUES (?, ?, ?)', d.k, d.r, d.c);
        ok.push({ k: d.k, r: d.r, c: d.c });
        // páginas antigas mandam só um lugar, o do outro jogador: o terceiro também recebe
        const to = !d.push ? [] : Array.isArray(d.push.to) ? SEATS.filter(s => d.push.to.includes(s)) : ['p1', 'p2'].includes(d.push.to) ? [d.push.to, 'p3'] : [];
        if (to.length && str(d.push.title, 100) && str(d.push.body, 200)) for (const s of to) pushes.push({ to: s, title: d.push.title, body: d.push.body });
      }
      if (ok.length) for (const w of this.ctx.getWebSockets()) try { w.send(JSON.stringify({ docs: ok })); } catch {}
      for (const p of pushes) this.ctx.waitUntil(this.notify(p.to, p.title, p.body));
      return json({ stale });
    }
    if (!SEATS.includes(body.seat)) return json({ error: 'lugar' }, 400);
    if (op === 'sub') {
      const s = body.sub; let host = '';
      try { const e = new URL(s.endpoint); if (e.protocol === 'https:' || this.env.PUSH_TESTE) host = e.host; if (ub(s.keys.p256dh).length !== 65 || ub(s.keys.auth).length !== 16) host = ''; } catch {}
      if (!host || !(PUSH.test(host) || host === this.env.PUSH_TESTE) || s.endpoint.length > 1000) return json({ error: 'subscrição inválida' }, 400);
      this.ctx.storage.sql.exec('INSERT OR REPLACE INTO subs VALUES (?, ?, ?, ?)', s.endpoint, body.seat, JSON.stringify({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } }), Date.now());
      // no máximo 3 aparelhos por jogador
      this.ctx.storage.sql.exec('DELETE FROM subs WHERE seat = ? AND endpoint NOT IN (SELECT endpoint FROM subs WHERE seat = ? ORDER BY at DESC LIMIT 3)', body.seat, body.seat);
      return json({ ok: true });
    }
    if (op === 'test') return json({ sent: await this.notify(body.seat, 'Teste do bingo', 'Se leste isto com o ecrã bloqueado, está tudo pronto.') });
    return json({ error: 'nada aqui' }, 404);
  }
  async notify(seat, title, body) {
    const v = await this.vapid(); let n = 0;
    await Promise.all(this.rows('SELECT endpoint, sub FROM subs WHERE seat = ?', seat).map(async x => {
      try {
        const r = await send(JSON.parse(x.sub), v, 'https://github.com/malhas0810/bingo', JSON.stringify({ title, body }));
        if (r.ok) n++; else console.log('push', r.status, (await r.text()).slice(0, 200));
        if (r.status === 404 || r.status === 410) this.ctx.storage.sql.exec('DELETE FROM subs WHERE endpoint = ?', x.endpoint);
      } catch (e) { console.log('push', String(e)); }
    }));
    return n;
  }
  webSocketMessage(ws, m) { if (m === 'ping') ws.send('pong'); }
  webSocketClose(ws) { try { ws.close(); } catch {} }
}
