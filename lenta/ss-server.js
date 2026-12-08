'use strict';
/**
 * Lenta uchun Shadowsocks serveri (Node.js, qo'shimcha paket kerak emas).
 * Ishga tushirish:  node ss-server.js PORT PAROL
 * Faqat root bo'lmagan/apt yo'q serverlar uchun zaxira variant; oddiy VPS'da server.sh shadowsocks-libev o'rnatadi.
 */
const net = require('net'), crypto = require('crypto');
const PORT = +process.argv[2] || 8388, PW = process.argv[3] || process.env.SS_PASSWORD || '';
if (!PW) { console.error('Ishlatish: node ss-server.js PORT PAROL'); process.exit(1); }
const KEY = 32, ALG = 'aes-256-gcm';
function evpKey(pw, len) { let out = Buffer.alloc(0), prev = Buffer.alloc(0); while (out.length < len) { prev = crypto.createHash('md5').update(Buffer.concat([prev, Buffer.from(pw)])).digest(); out = Buffer.concat([out, prev]); } return out.subarray(0, len); }
const MASTER = evpKey(PW, KEY);
class Cr {
  constructor(salt) { this.sub = Buffer.from(crypto.hkdfSync('sha1', MASTER, salt, 'ss-subkey', KEY)); this.n = Buffer.alloc(12); }
  inc() { for (let i = 0; i < 12; i++) { this.n[i] = (this.n[i] + 1) & 255; if (this.n[i]) break; } }
  enc(b) { const c = crypto.createCipheriv(ALG, this.sub, this.n, { authTagLength: 16 }); const ct = Buffer.concat([c.update(b), c.final()]); const t = c.getAuthTag(); this.inc(); return Buffer.concat([ct, t]); }
  dec(b) { const d = crypto.createDecipheriv(ALG, this.sub, this.n, { authTagLength: 16 }); d.setAuthTag(b.subarray(b.length - 16)); const p = Buffer.concat([d.update(b.subarray(0, b.length - 16)), d.final()]); this.inc(); return p; }
}
const PRIVATE = /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|::1$|fc|fd|fe80)/i;
function parseAddr(b) {
  if (b.length < 1) return null; let host, o;
  if (b[0] === 1) { if (b.length < 7) return null; host = [...b.subarray(1, 5)].join('.'); o = 5; }
  else if (b[0] === 3) { if (b.length < 2 || b.length < 2 + b[1] + 2) return null; host = b.toString('ascii', 2, 2 + b[1]); o = 2 + b[1]; }
  else if (b[0] === 4) { if (b.length < 19) return null; const p = []; for (let i = 0; i < 16; i += 2) p.push(b.readUInt16BE(1 + i).toString(16)); host = p.join(':'); o = 17; }
  else return null;
  return { host, port: b.readUInt16BE(o), rest: b.subarray(o + 2) };
}
net.createServer(c => {
  c.setNoDelay(true); c.on('error', () => { });
  let dec = null, buf = Buffer.alloc(0), plen = -1, up = null, enc = null, addrBuf = Buffer.alloc(0), queue = [], ready = false;
  const kill = () => { c.destroy(); if (up) up.destroy(); };
  const sendBack = d => {
    const parts = []; if (!enc) { const salt = crypto.randomBytes(KEY); enc = new Cr(salt); parts.push(salt); }
    for (let o = 0; o < d.length; o += 0x3fff) { const p = d.subarray(o, Math.min(d.length, o + 0x3fff)); const l = Buffer.alloc(2); l.writeUInt16BE(p.length); parts.push(enc.enc(l), enc.enc(p)); }
    if (!c.write(Buffer.concat(parts))) up.pause();
  };
  const onPlain = p => {
    if (up) { if (ready) { if (!up.write(p)) c.pause(); } else queue.push(p); return; }
    addrBuf = Buffer.concat([addrBuf, p]); const a = parseAddr(addrBuf); if (!a) return;
    if (PRIVATE.test(a.host) && !process.env.SS_ALLOW_PRIVATE) return kill();
    queue = a.rest.length ? [a.rest] : [];
    up = net.connect(a.port, a.host, () => { ready = true; for (const q of queue) up.write(q); queue = []; });
    up.setNoDelay(true); up.on('error', kill); up.on('close', kill); up.on('data', sendBack);
    c.on('drain', () => up && up.resume()); up.on('drain', () => c.resume());
  };
  c.on('data', d => {
    try {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (!dec) { if (buf.length < KEY) return; dec = new Cr(buf.subarray(0, KEY)); buf = buf.subarray(KEY); }
        if (plen < 0) { if (buf.length < 18) return; plen = dec.dec(buf.subarray(0, 18)).readUInt16BE(0) & 0x3fff; buf = buf.subarray(18); }
        if (buf.length < plen + 16) return;
        const p = dec.dec(buf.subarray(0, plen + 16)); buf = buf.subarray(plen + 16); plen = -1; onPlain(p);
      }
    } catch (e) { kill(); }
  });
  c.on('close', kill); c.setTimeout(300000, kill);
}).listen(PORT, '0.0.0.0', () => console.log('Lenta SS server ' + PORT + '-portda ishlayapti'));
