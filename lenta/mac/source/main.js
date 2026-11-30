'use strict';
const { app, BrowserWindow, ipcMain, Menu, Tray, nativeImage } = require('electron');
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const { Engine } = require('./engine');

let win = null, engine, prefFile, pref = { sound: true, wasOn: false };
let state = 'off'; // off | searching | on | error
let info = { tested: 0, total: 0, found: 0, proxy: '', yt: -1, msg: '' };

const send = (name, data) => { if (win && !win.isDestroyed()) win.webContents.send('ev', name, data); };
const setState = (s, extra) => { state = s; Object.assign(info, extra || {}); send('state', { state, info }); };
function loadPref() { try { pref = Object.assign(pref, JSON.parse(fs.readFileSync(prefFile, 'utf8'))); } catch (e) { } }
function savePref() { try { fs.writeFileSync(prefFile, JSON.stringify(pref)); } catch (e) { } }

// ---------------------------------------------------------------- macOS tizim proksisi (PAC)
function run(cmd, args) {
  return new Promise(res => execFile(cmd, args, { timeout: 20000 }, (err, out) => res(err ? '' : String(out))));
}
async function services() {
  const out = await run('/usr/sbin/networksetup', ['-listallnetworkservices']);
  return out.split('\n').slice(1).map(s => s.trim()).filter(s => s && !s.startsWith('*'));
}
const sh = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
/** Barcha tarmoq xizmatlariga (Wi-Fi, Ethernet...) PAC manzilini yozadi; parol bir marta so'raladi. */
async function systemProxy(on) {
  const list = await services();
  if (!list.length) return false;
  const url = 'http://127.0.0.1:' + engine.port + '/proxy.pac';
  const cmds = list.map(s => on
    ? `/usr/sbin/networksetup -setautoproxyurl ${sh(s)} ${sh(url)} && /usr/sbin/networksetup -setautoproxystate ${sh(s)} on`
    : `/usr/sbin/networksetup -setautoproxystate ${sh(s)} off`).join(' ; ');
  const script = 'do shell script ' + JSON.stringify(cmds) + ' with administrator privileges with prompt ' +
    JSON.stringify(on ? 'Lenta VPN Safari va boshqa brauzerlarni ulash uchun ruxsat so‘rayapti.' : 'Lenta VPN o‘chirilmoqda.');
  return new Promise(res => execFile('/usr/bin/osascript', ['-e', script], { timeout: 120000 }, err => res(!err)));
}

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
  // PAC tizimda allaqachon shu port bilan yozilgan bo'lsa — parol qayta so'ralmaydi
  if (pref.wasOn && pref.port === engine.port) return setState('on', { proxy: engine.current() });
  const ok = await systemProxy(true);
  if (!ok) { wantOn = false; return setState('error', { msg: "Ruxsat berilmadi — Mac paroli kiritilmadi." }); }
  pref.wasOn = true; pref.port = engine.port; savePref();
  setState('on', { proxy: engine.current() });
}
async function turnOff() {
  wantOn = false;
  if (pref.wasOn) await systemProxy(false);
  pref.wasOn = false; savePref();
  setState('off');
}

function wireEngine() {
  engine.on('search', (t, tot, f) => { info.tested = t; info.total = tot; info.found = f; if (state === 'searching') send('state', { state, info }); });
  engine.on('ready', () => onReady());
  engine.on('switch', h => { info.proxy = h; send('state', { state, info }); });
  engine.on('direct', ok => { info.yt = ok ? 1 : 0; send('state', { state, info }); });
  engine.on('error', msg => { if (state === 'searching') { wantOn = false; setState('error', { msg }); } else { info.msg = msg; send('state', { state, info }); } });
}

function createWindow() {
  win = new BrowserWindow({
    width: 400, height: 640, resizable: false, maximizable: false, fullscreenable: false, title: 'Lenta VPN',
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

app.whenReady().then(() => {
  prefFile = path.join(app.getPath('userData'), 'pref.json');
  loadPref();
  engine = new Engine(app.getPath('userData'));
  wireEngine();
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu', label: 'Lenta VPN' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
  createWindow();
  // oldingi safar yoqiq qolgan bo'lsa — PAC hali tizimda; ilova ochilishi bilan o'zi ulanadi (parolsiz)
  if (pref.wasOn) turnOn();
});

// Oyna yopilsa ham VPN ishlayveradi (Dock'da qoladi); to'liq chiqish — Cmd+Q
app.on('window-all-closed', () => { });
app.on('activate', () => { if (!win) createWindow(); else win.show(); });
app.on('before-quit', () => { try { engine.stop(); } catch (e) { } });
