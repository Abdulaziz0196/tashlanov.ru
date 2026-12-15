'use strict';
const { app, BrowserWindow, ipcMain, Menu, session, shell } = require('electron');
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const { Engine } = require('./engine');

let win = null, bwin = null, engine, prefFile;
let pref = { sound: true, wasOn: false, system: false, auto: false, servers: '' };
let state = 'off'; // off | searching | on | error
let info = { tested: 0, total: 0, found: 0, proxy: '', yt: -1, msg: '' };

const send = (name, data) => { if (win && !win.isDestroyed()) win.webContents.send('ev', name, data); };
const push = () => send('state', { state, info, pref });
const setState = (s, extra) => { state = s; Object.assign(info, extra || {}); push(); };
function loadPref() { try { pref = Object.assign(pref, JSON.parse(fs.readFileSync(prefFile, 'utf8'))); } catch (e) { } }
function savePref() { try { fs.writeFileSync(prefFile, JSON.stringify(pref)); } catch (e) { } }

// ---------------------------------------------------------------- ixtiyoriy: macOS tizim proksisi (Safari/Chrome uchun; parol so'raydi)
function run(cmd, args) {
  return new Promise(res => execFile(cmd, args, { timeout: 20000 }, (err, out) => res(err ? '' : String(out))));
}
async function services() {
  const out = await run('/usr/sbin/networksetup', ['-listallnetworkservices']);
  return out.split('\n').slice(1).map(s => s.trim()).filter(s => s && !s.startsWith('*'));
}
const sh = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
async function systemProxy(on) {
  const list = await services();
  if (!list.length) return false;
  const url = 'http://127.0.0.1:' + engine.port + '/proxy.pac';
  const cmds = list.map(s => on
    ? `/usr/sbin/networksetup -setautoproxyurl ${sh(s)} ${sh(url)} && /usr/sbin/networksetup -setautoproxystate ${sh(s)} on`
    : `/usr/sbin/networksetup -setautoproxystate ${sh(s)} off`).join(' ; ');
  const script = 'do shell script ' + JSON.stringify(cmds) + ' with administrator privileges with prompt ' +
    JSON.stringify(on ? 'Lenta VPN Safari va boshqa brauzerlarni ulash uchun ruxsat so‘rayapti.' : 'Lenta VPN tizim sozlamasini tiklamoqda.');
  return new Promise(res => execFile('/usr/bin/osascript', ['-e', script], { timeout: 120000 }, err => res(!err)));
}

// ---------------------------------------------------------------- ilova ichidagi brauzer (parolsiz, faqat shu oyna VPN orqali)
const OK_URL = /^https:\/\/[^/]+/i;
async function openBrowser(url) {
  if (state !== 'on' || !OK_URL.test(url)) return;
  const ses = session.fromPartition('persist:lenta');
  await ses.setProxy({ pacScript: 'http://127.0.0.1:' + engine.port + '/proxy.pac' });
  if (!bwin || bwin.isDestroyed()) {
    ses.setPermissionRequestHandler((wc, perm, cb) => cb(perm === 'fullscreen'));
    bwin = new BrowserWindow({
      width: 1180, height: 780, minWidth: 700, minHeight: 500, title: 'Lenta', backgroundColor: '#000000',
      webPreferences: { partition: 'persist:lenta', contextIsolation: true, sandbox: true, nodeIntegration: false }
    });
    const ua = bwin.webContents.getUserAgent().replace(/\s+Electron\/\S+/, '').replace(/\s+lenta-vpn\/\S+/i, '').replace(/\s+Lenta[^\s]*\/\S+/i, '');
    bwin.webContents.setUserAgent(ua);
    // yangi oynalar ochilmaydi — shu oynaning o'zida ochiladi; https bo'lmagan manzillar bloklanadi
    bwin.webContents.setWindowOpenHandler(({ url: u }) => { if (OK_URL.test(u) && bwin) bwin.loadURL(u); return { action: 'deny' }; });
    bwin.webContents.on('will-navigate', (e, u) => { if (!/^https?:\/\//i.test(u)) e.preventDefault(); });
    bwin.on('closed', () => { bwin = null; });
  }
  bwin.show();
  bwin.loadURL(url).catch(() => { });
}
const nav = fn => () => { if (bwin && !bwin.isDestroyed()) fn(bwin.webContents); };

// ---------------------------------------------------------------- yoqish / o'chirish
let wantOn = false;
async function turnOn() {
  wantOn = true;
  setState('searching', { msg: '' });
  engine.start();
  if (engine.isReady()) onReady();
}
async function onReady() {
  if (!wantOn || state === 'on') return;
  pref.auto = true; savePref();
  if (!pref.system) return setState('on', { proxy: engine.current() }); // parolsiz rejim
  // tizim PAC'i shu port bilan allaqachon yozilgan bo'lsa — parol qayta so'ralmaydi
  if (pref.wasOn && pref.port === engine.port) return setState('on', { proxy: engine.current() });
  const ok = await systemProxy(true);
  if (!ok) { pref.system = false; savePref(); return setState('on', { proxy: engine.current() }); } // parol berilmadi — ilova ichidagi brauzer baribir ishlaydi
  pref.wasOn = true; pref.port = engine.port; savePref();
  setState('on', { proxy: engine.current() });
}
async function turnOff() {
  wantOn = false; pref.auto = false;
  if (bwin && !bwin.isDestroyed()) bwin.close();
  if (pref.wasOn) await systemProxy(false);
  pref.wasOn = false; savePref();
  setState('off');
}

function wireEngine() {
  engine.on('search', (t, tot, f) => { info.tested = t; info.total = tot; info.found = f; if (state === 'searching') push(); });
  engine.on('ready', () => onReady());
  engine.on('switch', h => { info.proxy = h; push(); });
  engine.on('direct', ok => { info.yt = ok ? 1 : 0; push(); });
  engine.on('error', msg => { if (state === 'searching') { wantOn = false; setState('error', { msg }); } else { info.msg = msg; push(); } });
}

function createWindow() {
  win = new BrowserWindow({
    width: 400, height: 740, resizable: false, maximizable: false, fullscreenable: false, title: 'Lenta VPN',
    backgroundColor: '#000000', titleBarStyle: 'hiddenInset', show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true }
  });
  win.loadFile(path.join(__dirname, 'assets', 'vpn.html'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; });
}

ipcMain.on('state', e => { e.returnValue = JSON.stringify({ state, info, pref }); });
ipcMain.on('toggle', () => { if (state === 'off' || state === 'error') turnOn(); else turnOff(); });
ipcMain.on('pref', (e, k, v) => { if (k === 'sound') { pref.sound = !!v; savePref(); } });
ipcMain.on('servers', (e, txt) => { pref.servers = String(txt || '').slice(0, 4000); savePref(); engine.setServers(pref.servers); push(); });
ipcMain.on('open', (e, u) => { openBrowser(String(u)); });
ipcMain.on('system', async (e, v) => {
  pref.system = !!v; savePref();
  if (state === 'on') {
    if (pref.system) {
      const ok = await systemProxy(true);
      if (ok) { pref.wasOn = true; pref.port = engine.port; } else pref.system = false;
    } else if (pref.wasOn) { await systemProxy(false); pref.wasOn = false; }
    savePref();
  }
  push();
});

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); } });

app.whenReady().then(() => {
  prefFile = path.join(app.getPath('userData'), 'pref.json');
  loadPref();
  if (pref.wasOn) pref.system = true; // oldingi versiyada tizim proksisi yoqilgan — shunday qoladi
  engine = new Engine(app.getPath('userData'));
  engine.setServers(pref.servers || '');
  wireEngine();
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu', label: 'Lenta VPN' },
    { role: 'editMenu' },
    { label: 'Sayt', submenu: [
      { label: 'YouTube', accelerator: 'CmdOrCtrl+1', click: () => openBrowser('https://www.youtube.com/') },
      { label: 'Instagram', accelerator: 'CmdOrCtrl+2', click: () => openBrowser('https://www.instagram.com/') },
      { type: 'separator' },
      { label: 'Orqaga', accelerator: 'CmdOrCtrl+[', click: nav(w => w.goBack()) },
      { label: 'Oldinga', accelerator: 'CmdOrCtrl+]', click: nav(w => w.goForward()) },
      { label: 'Yangilash', accelerator: 'CmdOrCtrl+R', click: nav(w => w.reload()) }
    ] },
    { role: 'windowMenu' }
  ]));
  createWindow();
  if (pref.wasOn || pref.auto) turnOn(); // oxirgi safar yoqiq bo'lsa — o'zi ulanadi
});

// Oyna yopilsa ham VPN ishlayveradi (Dock'da qoladi); to'liq chiqish — Cmd+Q
app.on('window-all-closed', () => { });
app.on('activate', () => { if (!win) createWindow(); else win.show(); });
app.on('before-quit', () => { try { engine.stop(); } catch (e) { } });
