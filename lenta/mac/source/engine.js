'use strict';
/**
 * Lenta (Mac) — ommaviy bepul proksilar bilan "Avto" rejim. Android versiyasidagi ProxyEngine'ning Node.js nusxasi.
 *
 * 1. Ro'yxat: oldin ishlaganlar, keyin rasmiy (ProxyScrape, GeoNode) va norasmiy (GitHub) manbalar.
 * 2. Har bir proksi Instagram bilan haqiqiy TLS ulanish orqali tekshiriladi (soxta sertifikat rad etiladi).
 * 3. Brauzer ichki 127.0.0.1 proksiga ulanadi; u eng yaxshi tashqi proksidan foydalanadi va
 *    ishlamay qolsa keyingisiga o'tadi. Instagram uchun bitta proksi ("yopishqoq" IP) saqlanadi.
 * 4. YouTube/Google: avval to'g'ridan-to'g'ri (sayt nomi bo'laklab yuboriladi — DPI ko'rmaydi);
 *    video oqimi sekinlashtirilgan bo'lsa — proksi orqali.
 */
const net = require('net');
const tls = require('tls');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Duplex } = require('stream');
const { EventEmitter } = require('events');

const HTTP = 0, SOCKS4 = 4, SOCKS5 = 5, SS = 6, DIRECT = -1;
const TEST_HOST = 'www.instagram.com';
const TEST_TIMEOUT = 7000;
const PARALLEL = 80;
const WANT = 12;
const HEALTH_MS = 45000;
const STAGGER_MS = 1800;
const SITE_LIST = 'https://abdulaziz0196.github.io/tashlanov.ru/lenta/proxies.txt';

const SOURCES = [
  ['https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=socks5&proxy_format=protocolipport&format=text', SOCKS5, 1, 400],
  ['https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=socks4&proxy_format=protocolipport&format=text', SOCKS4, 1, 300],
  ['https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=protocolipport&format=text', HTTP, 1, 300],
  ['https://proxylist.geonode.com/api/proxy-list?limit=500&page=1&sort_by=lastChecked&sort_type=desc&protocols=socks5', SOCKS5, 1, 400],
  ['https://proxylist.geonode.com/api/proxy-list?limit=500&page=1&sort_by=lastChecked&sort_type=desc&protocols=socks4', SOCKS4, 1, 300],
  ['https://proxylist.geonode.com/api/proxy-list?limit=500&page=1&sort_by=lastChecked&sort_type=desc&protocols=http%2Chttps', HTTP, 1, 300],
  ['https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt', SOCKS5, 1, 300],
  ['https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks4.txt', SOCKS4, 1, 300],
  ['https://raw.githubusercontent.com/jetkai/proxy-list/main/online-proxies/txt/proxies-socks5.txt', SOCKS5, 1, 300],
  ['https://raw.githubusercontent.com/elliottophellia/proxylist/master/results/socks5/global/socks5_checked.txt', SOCKS5, 1, 200],
  ['https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/socks5/data.txt', SOCKS5, 2, 300],
  ['https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/socks4/data.txt', SOCKS4, 2, 200],
  ['https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt', HTTP, 2, 200],
  ['https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt', HTTP, 2, 300],
  ['https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt', SOCKS5, 2, 250],
  ['https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks4.txt', SOCKS4, 2, 200],
  ['https://raw.githubusercontent.com/hookzof/socks5_list/master/proxy.txt', SOCKS5, 2, 250],
  ['https://raw.githubusercontent.com/sunny9577/proxy-scraper/master/generated/socks5_proxies.txt', SOCKS5, 2, 200],
  ['https://raw.githubusercontent.com/r00tee/Proxy-List/main/Socks5.txt', SOCKS5, 2, 250],
  ['https://raw.githubusercontent.com/dpangestuw/Free-Proxy/main/socks5_proxies.txt', SOCKS5, 2, 250],
  ['https://raw.githubusercontent.com/zloi-user/hideip.me/main/socks5.txt', SOCKS5, 2, 100],
  ['https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/socks5.txt', SOCKS5, 2, 100],
  ['https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/socks4.txt', SOCKS4, 2, 150],
];

const P_PROXY = /(?:(socks5h?|socks4a?|socks|http|https):\/\/)?(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})/g;
const P_JSON = /"ip"\s*:\s*"(\d{1,3}(?:\.\d{1,3}){3})"[^{}]*?"port"\s*:\s*"?(\d{2,5})"?[^{}]*?"protocols"\s*:\s*\[\s*"(\w+)"/g;

function typeOf(scheme, def) {
  if (!scheme) return def;
  scheme = scheme.toLowerCase();
  if (scheme.startsWith('socks4')) return SOCKS4;
  if (scheme.startsWith('socks')) return SOCKS5;
  return HTTP;
}

function parse(text, def) {
  const out = [];
  if (!text) return out;
  const re = text.trim().startsWith('{') ? P_JSON : P_PROXY;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text))) {
    if (re === P_JSON) out.push(mk(typeOf(m[3], def), m[1], +m[2]));
    else { const port = +m[3]; if (port > 0 && port < 65536) out.push(mk(typeOf(m[1], def), m[2], port)); }
  }
  return out;
}

function mk(type, host, port) {
  return { type, host, port, ms: Infinity, fails: 0, key: (type === SOCKS5 ? 'socks5://' : type === SOCKS4 ? 'socks4://' : 'http://') + host + ':' + port };
}

// ------------------------------------------------------------ Shadowsocks (AEAD, SIP004): o'z serveringiz uchun
const SS_METHODS = {
  'aes-256-gcm': { key: 32, salt: 32, alg: 'aes-256-gcm' },
  'aes-128-gcm': { key: 16, salt: 16, alg: 'aes-128-gcm' },
  'chacha20-ietf-poly1305': { key: 32, salt: 32, alg: 'chacha20-poly1305' },
};
function evpKey(pw, len) {
  let out = Buffer.alloc(0), prev = Buffer.alloc(0);
  while (out.length < len) { prev = crypto.createHash('md5').update(Buffer.concat([prev, Buffer.from(pw)])).digest(); out = Buffer.concat([out, prev]); }
  return out.subarray(0, len);
}
const b64 = t => Buffer.from(t.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

/** ss://method:parol@host:port yoki ss://BASE64(method:parol)@host:port (#nom ixtiyoriy). */
function parseSS(line) {
  line = String(line || '').trim();
  if (!/^ss:\/\//i.test(line)) return null;
  try {
    let rest = line.slice(5).split('#')[0].split('?')[0].replace(/\/$/, '');
    let cred, hp;
    const at = rest.lastIndexOf('@');
    if (at >= 0) { cred = rest.slice(0, at); hp = rest.slice(at + 1); if (!cred.includes(':')) cred = b64(cred); else cred = decodeURIComponent(cred); }
    else { const d = b64(rest); const a2 = d.lastIndexOf('@'); if (a2 < 0) return null; cred = d.slice(0, a2); hp = d.slice(a2 + 1); }
    const ci = cred.indexOf(':'); if (ci < 0) return null;
    const method = cred.slice(0, ci).toLowerCase(), pw = cred.slice(ci + 1);
    const pi = hp.lastIndexOf(':'); const host = hp.slice(0, pi).replace(/^\[|\]$/g, ''), port = +hp.slice(pi + 1);
    if (!SS_METHODS[method] || !host || !(port > 0 && port < 65536) || !pw) return null;
    const m = SS_METHODS[method];
    return { type: SS, host, port, ms: Infinity, fails: 0, key: 'ss://' + host + ':' + port, m, mkey: evpKey(pw, m.key) };
  } catch (e) { return null; }
}

class SsCrypt {
  constructor(m, key, salt) { this.m = m; this.sub = Buffer.from(crypto.hkdfSync('sha1', key, salt, 'ss-subkey', m.key)); this.n = Buffer.alloc(12); }
  inc() { for (let i = 0; i < 12; i++) { this.n[i] = (this.n[i] + 1) & 255; if (this.n[i] !== 0) break; } }
  enc(buf) {
    const c = crypto.createCipheriv(this.m.alg, this.sub, this.n, { authTagLength: 16 });
    const ct = Buffer.concat([c.update(buf), c.final()]); const tag = c.getAuthTag(); this.inc(); return Buffer.concat([ct, tag]);
  }
  dec(buf) {
    const d = crypto.createDecipheriv(this.m.alg, this.sub, this.n, { authTagLength: 16 });
    d.setAuthTag(buf.subarray(buf.length - 16));
    const pt = Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]); this.inc(); return pt;
  }
}

/** Shifrlangan SS oqimini oddiy duplex oqim kabi ko'rsatadi: ichkariga oddiy ma'lumot yoziladi, tashqariga oddiy ma'lumot chiqadi. */
class SSConn extends Duplex {
  constructor(raw, m, key, header) {
    super(); this.raw = raw; this.m = m; this.key = key; this.dec = null; this.buf = Buffer.alloc(0); this.plen = -1;
    const salt = crypto.randomBytes(m.salt); this.enc = new SsCrypt(m, key, salt);
    raw.on('data', d => this.onRaw(d));
    raw.on('end', () => this.push(null));
    raw.on('error', e => this.destroy(e));
    raw.on('close', () => { if (!this.destroyed) this.destroy(); });
    raw.write(Buffer.concat([salt, this.chunk(header)]));
  }
  chunk(p) {
    const parts = [];
    for (let o = 0; o < p.length; o += 0x3fff) {
      const part = p.subarray(o, Math.min(p.length, o + 0x3fff)); const len = Buffer.alloc(2); len.writeUInt16BE(part.length);
      parts.push(this.enc.enc(len), this.enc.enc(part));
    }
    return Buffer.concat(parts);
  }
  onRaw(d) {
    try {
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
      let more = true;
      for (;;) {
        if (!this.dec) { if (this.buf.length < this.m.salt) break; this.dec = new SsCrypt(this.m, this.key, this.buf.subarray(0, this.m.salt)); this.buf = this.buf.subarray(this.m.salt); }
        if (this.plen < 0) { if (this.buf.length < 18) break; this.plen = this.dec.dec(this.buf.subarray(0, 18)).readUInt16BE(0) & 0x3fff; this.buf = this.buf.subarray(18); }
        if (this.buf.length < this.plen + 16) break;
        const pt = this.dec.dec(this.buf.subarray(0, this.plen + 16)); this.buf = this.buf.subarray(this.plen + 16); this.plen = -1;
        if (!this.push(pt)) more = false;
      }
      if (!more) this.raw.pause();
    } catch (e) { this.destroy(e); }
  }
  _read() { this.raw.resume(); }
  _write(c, e, cb) { if (this.raw.write(this.chunk(c))) cb(); else this.raw.once('drain', cb); }
  _final(cb) { try { this.raw.end(); } catch (e) { } cb(); }
  _destroy(err, cb) { try { this.raw.destroy(); } catch (e) { } cb(err); }
}

function ssHeader(host, port) {
  const pb = Buffer.from([port >> 8, port & 255]);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return Buffer.concat([Buffer.from([1, ...host.split('.').map(Number)]), pb]);
  const hb = Buffer.from(host, 'ascii'); return Buffer.concat([Buffer.from([3, hb.length]), hb, pb]);
}

const DIRECT_UP = { type: DIRECT, host: '', port: 0, ms: 0, fails: 0, key: 'direct://' };

function isGoogleHost(h) {
  h = h.toLowerCase();
  return ['youtube.com', 'youtu.be', 'googlevideo.com', 'ytimg.com', 'ggpht.com', 'youtube-nocookie.com', 'google.com',
    'gstatic.com', 'googleapis.com', 'googleusercontent.com'].some(d => h === d || h.endsWith('.' + d));
}
const isVideoHost = h => /(^|\.)googlevideo\.com$/i.test(h);

function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
const sleep = ms => new Promise(r => setTimeout(r, ms));

function fetchText(url, timeout = 10000, headers = {}) {
  return new Promise(resolve => {
    try {
      const req = https.get(url, { timeout, headers: Object.assign({ 'User-Agent': 'Mozilla/5.0' }, headers) }, res => {
        if (res.statusCode !== 200) { res.resume(); return resolve(null); }
        const chunks = []; let n = 0;
        res.on('data', c => { n += c.length; if (n < (4 << 20)) chunks.push(c); });
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', () => resolve(null));
      });
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.on('error', () => resolve(null));
    } catch (e) { resolve(null); }
  });
}

/** Socket'dan aniq N bayt yoki sarlavha oxirigacha o'qish uchun kichik yordamchi. */
class Reader {
  constructor(sock) {
    this.sock = sock; this.buf = Buffer.alloc(0); this.wait = null; this.err = null;
    this.onData = d => { this.buf = Buffer.concat([this.buf, d]); this.kick(); };
    this.onEnd = () => { this.err = this.err || new Error('eof'); this.kick(); };
    sock.on('data', this.onData); sock.on('end', this.onEnd); sock.on('error', this.onEnd); sock.on('close', this.onEnd);
  }
  kick() { if (this.wait) { const w = this.wait; this.wait = null; w(); } }
  async exact(n) {
    while (this.buf.length < n) { if (this.err) throw this.err; await new Promise(r => { this.wait = r; }); }
    const out = this.buf.subarray(0, n); this.buf = this.buf.subarray(n); return out;
  }
  async head() {
    for (;;) {
      const i = this.buf.indexOf('\r\n\r\n');
      if (i >= 0) { const out = this.buf.subarray(0, i + 4).toString('latin1'); this.buf = this.buf.subarray(i + 4); return out; }
      if (this.buf.length > 16384) throw new Error('head');
      if (this.err) throw this.err;
      await new Promise(r => { this.wait = r; });
    }
  }
  detach() {
    const s = this.sock;
    s.off('data', this.onData); s.off('end', this.onEnd); s.off('error', this.onEnd); s.off('close', this.onEnd);
    return this.buf;
  }
}

function connect(host, port, timeout) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    s.setNoDelay(true);
    const t = setTimeout(() => { s.destroy(); reject(new Error('timeout')); }, timeout);
    s.once('connect', () => { clearTimeout(t); resolve(s); });
    s.once('error', e => { clearTimeout(t); reject(e); });
  });
}

class Engine extends EventEmitter {
  constructor(dataDir) {
    super();
    this.dir = dataDir;
    this.good = []; this.pending = []; this.seen = new Set(); this.byKey = new Map(); this.dns = new Map();
    this.primary = null; this.stickyKey = null; this.stickyTesting = false;
    this.own = []; this.running = false; this.ready = false; this.searching = false; this.readyScheduled = false;
    this.tested = 0; this.total = 0; this.lastReport = 0; this.port = 0; this.server = null;
    this.loading = false; this.directYt = null; this.directFails = 0; this.directVideo = null; this.videoStalls = 0; this.healthFails = 0;
  }

  /** O'z serverlaringiz (ss://... — har qatorda bittadan). Ular bo'lsa va ishlasa — ochiq proksilar umuman ishlatilmaydi. */
  setServers(text) {
    const list = String(text || '').split(/\s+/).map(parseSS).filter(Boolean);
    const seen = new Set(); this.own = list.filter(u => !seen.has(u.key) && seen.add(u.key));
    for (const u of this.own) this.byKey.set(u.key, u);
    if (this.running) {
      this.good = this.good.filter(g => g.type !== SS); if (this.primary && this.primary.type === SS) this.primary = null;
      this.ready = this.ready && !!this.good.length; if (!this.ready) { this.readyScheduled = false; this.stickyTesting = false; }
      this.search();
    }
  }
  hasOwnGood() { return this.good.some(g => g.type === SS); }

  async searchOwn() {
    await Promise.all(this.own.map(async u => { const ms = await this.test(u); this.tested++; this.report(false); if (ms > 0) { u.ms = ms; this.addGood(u); } }));
    this.report(true);
    return this.hasOwnGood();
  }

  cacheFile() { return path.join(this.dir, 'proxies_good.txt'); }
  current() { return this.primary ? this.primary.host : ''; }
  isReady() { return this.ready; }
  youtubeReady() { return this.ready || (this.port > 0 && this.directYt === true); }
  directOk() { return this.directYt === true; }
  directChecked() { return this.directYt !== null; }

  async start() {
    if (this.running) { if (this.ready) this.emit('ready', this.port); else this.report(true); return; }
    this.running = true;
    try {
      await this.openServer();
      this.prewarmDns();
      this.checkDirect();
      this.search();
    } catch (e) {
      this.running = false;
      this.emit('error', 'Proksi tizimi ishga tushmadi: ' + e.message);
    }
  }

  stop() { this.running = false; try { this.server && this.server.close(); } catch (e) { } clearTimeout(this.healthT); }

  /** Sahifa ochilmadi — hozirgi proksini tashlab, keyingisiga o'tamiz. */
  rotate() { const p = this.primary; if (p) { p.fails = 99; this.drop(p); } }

  // ------------------------------------------------------------ qidiruv
  async search() {
    if (this.searching || !this.running) return;
    this.searching = true;
    try {
      if (this.own.length && await this.searchOwn()) return;
      let remote = null;
      if (!this.pending.length) { this.loadCached(); remote = this.loadRemote(); }
      this.total = this.tested + this.pending.length;
      this.report(true);
      if (this.stickyKey && !this.ready) { this.stickyTesting = true; this.trySticky(); }
      const worker = async () => {
        while (this.running && this.good.length < WANT && (this.pending.length || this.loading)) {
          if (!this.pending.length) { await sleep(150); continue; }
          const u = this.pending.shift();
          const ms = await this.test(u);
          this.tested++;
          if (ms > 0) { u.ms = ms; this.addGood(u); }
          this.report(false);
        }
      };
      await Promise.all(Array.from({ length: PARALLEL }, worker));
      if (remote) await remote;
    } finally { this.searching = false; }
    this.saveGood();
    this.report(true);
    if (this.running && !this.good.length)
      this.emit('error', "Ishlaydigan proksi topilmadi. Internetni tekshirib, ilovani qayta oching.");
  }

  async trySticky() {
    try {
      const u = this.byKey.get(this.stickyKey);
      if (!u) return;
      const i = this.pending.indexOf(u); if (i < 0) return; this.pending.splice(i, 1);
      for (let k = 0; k < 2 && this.running; k++) {
        const ms = await this.test(u); this.tested++;
        if (ms > 0) { u.ms = ms; this.primary = u; if (!this.good.includes(u)) this.addGood(u); return; }
      }
    } finally { this.stickyTesting = false; }
  }

  addCandidates(list) { for (const u of list) if (!this.seen.has(u.key)) { this.seen.add(u.key); this.pending.push(u); this.byKey.set(u.key, u); } }

  loadCached() {
    let cached = [];
    try { cached = parse(fs.readFileSync(this.cacheFile(), 'utf8'), SOCKS5); } catch (e) { }
    if (cached.length && !this.stickyKey) this.stickyKey = cached[0].key;
    this.addCandidates(cached);
  }

  async loadRemote() {
    this.loading = true;
    try {
      let list = parse(await fetchText(SITE_LIST + '?t=' + Math.floor(Date.now() / 900000)), SOCKS5);
      if (list.length < 40) {
        const parts = await Promise.all(SOURCES.map(async ([url, type, tier, take]) => ({ tier, items: shuffle(parse(await fetchText(url, 20000), type)).slice(0, take) })));
        for (const tier of [1, 2]) list = list.concat(shuffle([].concat(...parts.filter(p => p.tier === tier).map(p => p.items))));
      }
      this.addCandidates(list);
      this.total = this.tested + this.pending.length;
    } finally { this.loading = false; }
  }

  addGood(u) {
    if (this.good.includes(u)) return;
    this.good.push(u);
    this.good.sort((a, b) => ((b.type === SS) - (a.type === SS)) || (a.ms - b.ms));
    if (this.ready && !this.primary) this.primary = u;
    if (!this.ready && !this.readyScheduled) {
      this.readyScheduled = true;
      const fire = () => {
        if (this.stickyTesting) return setTimeout(fire, 700);
        if (!this.primary && this.good.length) this.primary = this.good[0];
        this.ready = true;
        this.saveGood();
        this.emit('ready', this.port);
        this.healthT = setTimeout(() => this.health(), HEALTH_MS);
      };
      setTimeout(fire, 1500);
    }
  }

  drop(u) {
    this.good = this.good.filter(x => x !== u);
    if (this.primary === u) {
      this.primary = this.good[0] || null;
      this.saveGood();
      this.emit('switch', this.primary ? this.primary.host : '');
    }
    if (this.good.length < 4 && this.running && !this.searching) this.search();
  }

  /** Har 45 soniyada asosiy proksi tekshiriladi; 2 marta javob bermasa — oldindan almashtiramiz. */
  async health() {
    if (!this.running) return;
    for (const u of this.own) {
      if (this.good.includes(u)) continue;
      const ms = await this.test(u);
      if (ms > 0) { u.ms = ms; this.addGood(u); if (this.primary && this.primary.type !== SS) { this.primary = u; this.emit('switch', u.host); } }
    }
    const p = this.primary;
    if (p) {
      const ms = await this.test(p);
      if (ms > 0) { p.ms = ms; this.healthFails = 0; }
      else if (++this.healthFails >= 2) { this.healthFails = 0; p.fails = 99; this.drop(p); }
    }
    this.healthT = setTimeout(() => this.health(), HEALTH_MS);
  }

  report(force) {
    const now = Date.now();
    if (!force && now - this.lastReport < 300) return;
    this.lastReport = now;
    this.emit('search', this.tested, Math.max(this.total, this.tested), this.good.length);
  }

  saveGood() {
    const keys = [];
    if (this.primary && this.primary.type !== SS) keys.push(this.primary.key);
    for (const u of this.good) if (u !== this.primary && u.type !== SS) keys.push(u.key);
    if (!keys.length) return;
    try { fs.writeFileSync(this.cacheFile(), keys.join('\n') + '\n'); } catch (e) { }
  }

  async checkDirect() {
    let ok = false;
    for (let i = 0; i < 2 && this.running && !ok; i++) ok = (await this.test(DIRECT_UP, 'www.youtube.com')) > 0;
    this.directYt = ok;
    this.emit('direct', ok);
  }

  async prewarmDns() {
    for (const h of ['www.instagram.com', 'static.cdninstagram.com', 'i.instagram.com', 'www.youtube.com', 'i.ytimg.com'])
      await this.resolve(h);
  }

  /** Haqiqiy yo'l bilan tekshiruv: ichki proksi → tashqi proksi → sayt (TLS + HTTP javob). */
  test(u, host = TEST_HOST) {
    return new Promise(resolve => {
      const t0 = Date.now();
      let done = false, sock = null, tsock = null;
      const finish = v => { if (done) return; done = true; clearTimeout(timer); try { tsock && tsock.destroy(); } catch (e) { } try { sock && sock.destroy(); } catch (e) { } resolve(v); };
      const timer = setTimeout(() => finish(-1), TEST_TIMEOUT + 1500);
      (async () => {
        sock = await connect('127.0.0.1', this.port, 2000);
        sock.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\nX-Lenta-Up: ${u.key}\r\n\r\n`);
        const rd = new Reader(sock);
        const head = await rd.head();
        rd.detach();
        if (!head.startsWith('HTTP/1.1 200')) return finish(-1);
        // sertifikat va domen tekshiriladi — soxta (MITM) proksilar o'tmaydi
        tsock = tls.connect({ socket: sock, servername: host, rejectUnauthorized: true });
        tsock.on('error', () => finish(-1));
        tsock.once('secureConnect', () => {
          tsock.write(`HEAD / HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: Mozilla/5.0\r\nConnection: close\r\n\r\n`);
        });
        tsock.once('data', d => finish(d.toString('latin1').startsWith('HTTP/1.') ? Math.max(1, Date.now() - t0) : -1));
      })().catch(() => finish(-1));
    });
  }

  // ------------------------------------------------------------ ichki proksi
  /** Doimiy port (18765) — tizim sozlamasidagi PAC manzili o'zgarmasin; band bo'lsa — tasodifiy. */
  openServer(prefer = 18765) {
    return new Promise((resolve, reject) => {
      const listen = p => {
        this.server = net.createServer(c => this.handle(c).catch(() => c.destroy()));
        this.server.once('error', e => { if (p && e.code === 'EADDRINUSE') listen(0); else reject(e); });
        this.server.listen(p, '127.0.0.1', () => { this.port = this.server.address().port; resolve(); });
      };
      listen(prefer);
    });
  }

  /**
   * PAC fayl: brauzerlar (Safari, Chrome) qaysi saytni qaysi yo'l bilan ochishni shundan biladi.
   * "PROXY ...; DIRECT" — Lenta yopiq bo'lsa, brauzer o'zi oddiy internetga qaytadi (internet uzilmaydi).
   */
  pac() {
    const direct = ['localhost', '*.local', '*.ru', '*.xn--p1ai', '*.su', '*.yandex.net', '*.yandex.com', '*.vk.com', 'vk.com',
      '*.mail.ru', '*.ok.ru', '*.apple.com', '*.icloud.com', '*.mzstatic.com'];
    return `function FindProxyForURL(url, host) {
  if (url.substring(0, 5) === "http:") return "DIRECT";
  if (isPlainHostName(host) || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(host)) return "DIRECT";
  var d = ${JSON.stringify(direct)};
  for (var i = 0; i < d.length; i++) if (shExpMatch(host, d[i])) return "DIRECT";
  return "PROXY 127.0.0.1:${this.port}; DIRECT";
}
`;
  }

  async handle(c) {
    c.setNoDelay(true);
    c.on('error', () => { });
    const rd = new Reader(c);
    const head = await rd.head();
    const leftover = rd.detach();
    c.pause(); // tunnel tayyor bo'lguncha ma'lumot yo'qolmasin
    const [method, hp] = head.split('\r\n')[0].split(' ');
    if (method === 'GET' && /^\/proxy\.pac(\?|$)/.test(hp || '')) {
      const body = this.pac();
      c.end('HTTP/1.1 200 OK\r\nContent-Type: application/x-ns-proxy-autoconfig\r\nCache-Control: no-cache\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\nConnection: close\r\n\r\n' + body);
      return;
    }
    if (method !== 'CONNECT' || !hp) { c.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n'); return; }
    const ci = hp.lastIndexOf(':');
    const host = ci > 0 ? hp.slice(0, ci) : hp;
    const port = ci > 0 ? +hp.slice(ci + 1) : 443;
    // xavfsizlik: faqat veb-portlar — ichki proksidan boshqa maqsadda foydalanib bo'lmaydi
    if (port !== 443 && port !== 80) { c.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    const fl = head.split('\r\n').find(l => /^x-lenta-up:/i.test(l));
    const forced = fl ? fl.slice(fl.indexOf(':') + 1).trim() : null;

    const order = [];
    if (forced) { const f = forced === DIRECT_UP.key ? DIRECT_UP : this.byKey.get(forced); if (f) order.push(f); }
    else {
      const video = isVideoHost(host);
      if (isGoogleHost(host) && this.directYt !== false && !(video && this.directVideo === false) && !this.hasOwnGood()) order.push(DIRECT_UP);
      if (this.primary) order.push(this.primary);
      for (const g of this.good) if (g !== this.primary && order.length < 5) order.push(g);
    }
    const won = await this.race(order, host, port, !!forced);
    const up = won && won.up, used = won && won.used;
    if (up) {
      const u = used;
      if (u === DIRECT_UP) this.directFails = 0;
      else {
        u.fails = 0;
        const p = this.primary;
        if (!forced && u !== p && (!p || !this.good.includes(p))) { this.primary = u; this.saveGood(); this.emit('switch', u.host); }
      }
    }
    if (!up) { c.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); return; }
    up.on('error', () => { });
    c.write('HTTP/1.1 200 Connection established\r\n\r\n');
    let down = 0, sent = 0;
    const closeBoth = () => { c.destroy(); up.destroy(); };
    up.on('data', d => { down += d.length; if (!c.write(d)) { up.pause(); c.once('drain', () => up.resume()); } });
    up.on('close', closeBoth); c.on('close', closeBoth);
    let first = true;
    const onClient = async d => {
      sent += d.length;
      if (first) {
        first = false;
        // birinchi TLS paketi (ichida sayt nomi bor) bo'laklab yuboriladi — DPI nomni ko'rmasin
        if (d.length > 6 && d[0] === 0x16) {
          c.pause();
          const idx = d.indexOf(Buffer.from(host, 'ascii'));
          const cut = idx > 0 ? idx + Math.max(1, host.length >> 1) : Math.min(d.length - 1, 40);
          up.write(d.subarray(0, 1)); await sleep(3);
          up.write(d.subarray(1, cut)); await sleep(3);
          up.write(d.subarray(cut));
          c.resume();
          return;
        }
      }
      if (!up.write(d)) { c.pause(); up.once('drain', () => c.resume()); }
    };
    c.on('data', d => { onClient(d).catch(closeBoth); });
    if (leftover && leftover.length) onClient(leftover).catch(closeBoth);
    c.resume(); up.resume();
    if (used === DIRECT_UP && isVideoHost(host)) {
      // "osilib qolgan" to'g'ridan-to'g'ri video ulanishi — sekinlashtirish (DPI); 2 marta bo'lsa proksiga o'tamiz
      setTimeout(() => {
        if (!c.destroyed && sent > 2500 && down < 96 * 1024) {
          if (++this.videoStalls >= 2) this.directVideo = false;
          closeBoth();
        }
      }, 8000);
    }
  }

  noteFail(u, forced) {
    if (u === DIRECT_UP) { if (!forced && ++this.directFails >= 4) this.directYt = false; return; }
    if (!forced && ++u.fails >= (u === this.primary ? 4 : 2)) this.drop(u);
  }

  /** Birinchi yo'l STAGGER_MS ichida ulanmasa — keyingisi parallel ishga tushadi; kim birinchi ulansa, o'sha yutadi. */
  race(order, host, port, forced) {
    return new Promise(resolve => {
      let idx = 0, active = 0, done = false, timer = null;
      const launch = () => {
        if (done || idx >= order.length) return;
        const u = order[idx++]; active++;
        this.tunnel(u, host, port, forced ? TEST_TIMEOUT : (u === DIRECT_UP ? 5000 : 8000)).then(s => {
          active--;
          if (done) { s.destroy(); return; }
          done = true; clearTimeout(timer); resolve({ up: s, used: u });
        }, () => {
          active--; this.noteFail(u, forced);
          if (done) return;
          if (idx < order.length) launch(); else if (!active) { done = true; clearTimeout(timer); resolve(null); }
        });
        clearTimeout(timer);
        if (idx < order.length) timer = setTimeout(launch, STAGGER_MS);
      };
      if (!order.length) return resolve(null);
      launch();
    });
  }

  /** Tashqi proksi (SOCKS5/SOCKS4/HTTP) yoki to'g'ridan-to'g'ri ulanish. */
  async tunnel(u, host, port, timeout) {
    if (u.type === SS) { const raw = await connect(u.host, u.port, Math.min(timeout, 5000)); return new SSConn(raw, u.m, u.mkey, ssHeader(host, port)); }
    const ip = await this.resolve(host);
    if (u.type === DIRECT) return connect(ip || host, port, Math.min(timeout, 5000));
    const s = await connect(u.host, u.port, Math.min(timeout, 5000));
    const t = setTimeout(() => s.destroy(), timeout);
    const rd = new Reader(s);
    try {
      if (u.type === SOCKS5) {
        s.write(Buffer.from([5, 1, 0]));
        const r = await rd.exact(2);
        if (r[0] !== 5 || r[1] !== 0) throw new Error('socks auth');
        const hb = Buffer.from(host, 'ascii');
        const addr = ip ? Buffer.from([1, ...ip.split('.').map(Number)]) : Buffer.concat([Buffer.from([3, hb.length]), hb]);
        s.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, Buffer.from([port >> 8, port & 255])]));
        const rep = await rd.exact(4);
        if (rep[1] !== 0) throw new Error('socks connect');
        const skip = rep[3] === 1 ? 4 : rep[3] === 4 ? 16 : (await rd.exact(1))[0];
        await rd.exact(skip + 2);
      } else if (u.type === SOCKS4) {
        const parts = [Buffer.from([4, 1, port >> 8, port & 255])];
        parts.push(ip ? Buffer.from(ip.split('.').map(Number)) : Buffer.from([0, 0, 0, 1]));
        parts.push(Buffer.from([0]));
        if (!ip) parts.push(Buffer.from(host + '\0', 'ascii'));
        s.write(Buffer.concat(parts));
        const rep = await rd.exact(8);
        if (rep[1] !== 0x5A) throw new Error('socks4 connect');
      } else {
        const target = (ip || host) + ':' + port;
        s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
        const head = await rd.head();
        if (!/^HTTP\/1\.[01] 200/.test(head)) throw new Error('http connect');
      }
      clearTimeout(t);
      const rest = rd.detach();
      s.pause();
      if (rest.length) s.unshift(rest);
      return s;
    } catch (e) {
      clearTimeout(t); rd.detach(); s.destroy(); throw e;
    }
  }

  // ------------------------------------------------------------ DNS-over-HTTPS
  resolve(host) {
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return Promise.resolve(host);
    const c = this.dns.get(host);
    if (c && (c.ip || Date.now() - c.t < 20000)) return Promise.resolve(c.ip || null);
    if (c && c.p) return c.p;
    const p = (async () => {
      let ip = null;
      for (const url of [`https://dns.google/resolve?type=A&name=${host}`, `https://cloudflare-dns.com/dns-query?type=A&name=${host}`]) {
        const body = await fetchText(url, 3500, { Accept: 'application/dns-json' });
        const m = body && /"data"\s*:\s*"(\d{1,3}(?:\.\d{1,3}){3})"/.exec(body);
        if (m) { ip = m[1]; break; }
      }
      this.dns.set(host, { ip, t: Date.now() });
      return ip;
    })();
    this.dns.set(host, { ip: null, t: 0, p });
    return p;
  }
}

module.exports = { Engine, parse, parseSS, SSConn, ssHeader, SS, isGoogleHost, isVideoHost, SOCKS4, SOCKS5, HTTP };
