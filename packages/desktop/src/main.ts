// CC Hub デスクトップシェル(Electron)
// デーモンを必要に応じて起動し、Web UI を表示する。終了してもデーモンは止めない。
// インストール版(app.isPackaged): デーモン一式は resources/hub(同梱の cc-hub-node[.exe] で動かす)。
//   ログイン時にトレイで起動し、デーモンが落ちていれば起こし直す(開発版の watchdog / スタートアップ登録の代わり)。
//   初回(とバージョンが変わったとき)は Claude Code に hooks・MCP・スキルを登録する(setup.ts)
import {
  app, BrowserWindow, Tray, Menu, Notification, globalShortcut, shell, session, nativeImage, ipcMain, dialog,
} from 'electron';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as http from 'node:http';
import WebSocket from 'ws';
import type { NotifyEvent } from '@cc-hub/shared';
import { runSetup, setupDone, type SetupPaths, type SetupResult } from './setup';
import { brewPath, fetchReleases, openBrewUpgrade, pickUpdate, readState, runWindowsInstaller, writeState, type UpdateInfo } from './updater';

const DEFAULT_PORT = 7861;
const dataDir = process.env.CC_HUB_DATA_DIR || path.join(process.env.APPDATA || app.getPath('appData'), 'cc-hub');
const repoRoot = path.resolve(__dirname, '..', '..', '..'); // dist → desktop → packages → repo
/** デーモン一式のルート(インストール版は resources/hub、開発版はリポジトリ) */
const hubRoot = app.isPackaged ? path.join(process.resourcesPath, 'hub') : repoRoot;
const daemonEntry = path.join(hubRoot, 'packages', 'daemon', 'dist', 'main.js');
/** デーモンを動かす node(インストール版は同梱、開発版は PATH の node) */
const IS_MAC = process.platform === 'darwin';
const nodeExe = app.isPackaged ? path.join(hubRoot, IS_MAC ? 'cc-hub-node' : 'cc-hub-node.exe') : 'node';
/** 検証用(CC_HUB_DATA_DIR を指定)の起動では、ログイン時の起動を登録しない */
const isolated = !!process.env.CC_HUB_DATA_DIR;
/** ログイン時の起動(--hidden)ではウィンドウを出さずにトレイに置く */
const startHidden = process.argv.includes('--hidden');
const WATCH_MS = 30_000;
/** package.json の build.appId と同じ */
const APP_ID = 'com.yanoryuu.cchub';
// 開発版は前からの userData(%APPDATA%\@cc-hub\desktop)を使う。package.json の productName(CC Hub)に任せると、
// 画面の保存内容(localStorage など)が新しいフォルダに移って消えたように見え、インストール版と二重起動の判定もぶつかる
// 検証用(CC_HUB_DATA_DIR を指定)の起動は、そのデータフォルダの中を使う(普段使いのアプリと画面の保存内容・二重起動の判定を分ける)
if (isolated) app.setPath('userData', path.join(dataDir, 'desktop-userdata'));
else if (!app.isPackaged) app.setPath('userData', path.join(app.getPath('appData'), '@cc-hub', 'desktop'));
const logPath = path.join(dataDir, 'daemon.log');
const boundsPath = path.join(dataDir, 'desktop-window.json');

let win: BrowserWindow | null = null;
/** 別ウィンドウに出したセッション(セッションの id → ウィンドウ)。閉じると親のウィンドウに戻す */
const popouts = new Map<string, BrowserWindow>();
let tray: Tray | null = null;
let quitting = false;
let ws: WebSocket | null = null;
let wsTimer: NodeJS.Timeout | null = null;
let port = DEFAULT_PORT;
let token = '';

function readJson<T>(p: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) as T; } catch { return fallback; }
}

function loadConfig(): void {
  const cfg = readJson<{ port?: number }>(path.join(dataDir, 'config.json'), {});
  port = typeof cfg.port === 'number' ? cfg.port : DEFAULT_PORT;
  try { token = fs.readFileSync(path.join(dataDir, 'local-token'), 'utf8').trim(); } catch { token = ''; }
}

/** GET /api/state が 200 なら正常 */
function healthy(): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/api/state', timeout: 2000, headers: { Authorization: `Bearer ${token}` } },
      (res) => { res.resume(); resolve(res.statusCode === 200); },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function spawnDaemon(): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const fd = fs.openSync(logPath, 'a');
  const child = spawn(nodeExe, [daemonEntry], {
    detached: true, windowsHide: true, stdio: ['ignore', fd, fd], cwd: hubRoot,
  });
  child.on('error', (e) => fs.appendFileSync(logPath, `[desktop] spawn failed: ${e.message}\n`));
  child.unref();
}

async function ensureDaemon(): Promise<boolean> {
  if (await healthy()) return true;
  loadConfig(); // 起動後に token が生成される場合に備えて再読込
  spawnDaemon();
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    loadConfig();
    if (await healthy()) return true;
  }
  return false;
}

function errorPage(): string {
  const html = `<meta charset="utf-8"><body style="font-family:sans-serif;background:#1e1e1e;color:#eee;padding:2em">
<h2>デーモンに接続できません</h2><p>ポート ${port} が応答しません。ログを確認してください。</p>
<p><code>${logPath.replace(/\\/g, '/')}</code></p></body>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

function saveBounds(): void {
  if (!win || win.isDestroyed() || win.isMinimized()) return;
  try { fs.writeFileSync(boundsPath, JSON.stringify({ ...win.getBounds(), max: win.isMaximized() })); } catch { /* 無視 */ }
}

function showWindow(): void {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function toggleWindow(): void {
  if (win && win.isVisible() && win.isFocused()) win.hide();
  else showWindow();
}

async function load(): Promise<void> {
  if (!win) return;
  loadConfig();
  if (!(await ensureDaemon())) {
    await win.loadURL(errorPage());
    return;
  }
  await session.defaultSession.cookies.set({
    url: `http://127.0.0.1:${port}`, name: 'hub_local', value: token, path: '/', httpOnly: true,
  });
  await win.loadURL(`http://127.0.0.1:${port}/`);
  connectWs();
  if (app.isPackaged) void firstRunSetup();
}

/** GET / POST を JSON で(失敗は null) */
function apiJson<T>(method: 'GET' | 'POST', p: string, body?: unknown): Promise<T | null> {
  return new Promise((resolve) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1', port, path: p, method, timeout: 3000,
        headers: { Authorization: `Bearer ${token}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
      },
      (res) => {
        let s = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (s += c));
        res.on('end', () => { try { resolve(JSON.parse(s) as T); } catch { resolve(null); } });
      },
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end(data);
  });
}

/**
 * アプリを更新したのに古いデーモンが動き続けている(更新の前に止まらなかった)ときは、作業が終わってから再起動してもらう。
 * brew upgrade を CC Hub のセッションの中から実行すると、pkill は親にあたるデーモンを止めないため起きる
 */
let restartRequestedFor: string | null = null;
async function restartIfOutdated(): Promise<void> {
  const st = await apiJson<{ state?: { daemon?: { version?: string } }; daemon?: { version?: string } }>('GET', '/api/state');
  const running = st?.state?.daemon?.version ?? st?.daemon?.version;
  if (!running || running === app.getVersion() || restartRequestedFor === running) return;
  restartRequestedFor = running;
  fs.appendFileSync(logPath, `[desktop] デーモン ${running} がアプリ ${app.getVersion()} と違うので、作業が終わったら再起動します\n`);
  await apiJson('POST', '/api/restart', { when: 'idle', build: false });
}

// ---- アップデートの確認(インストール版) ----
/** 開発版で確かめるとき: CC_HUB_UPDATE_CHECK=1 で確認を動かし、CC_HUB_FAKE_VERSION で今の版を偽る */
const forceUpdateCheck = process.env.CC_HUB_UPDATE_CHECK === '1';
const updateEnabled = (app.isPackaged && !isolated) || forceUpdateCheck;
const currentVersion = (): string => process.env.CC_HUB_FAKE_VERSION || app.getVersion();
const updateStatePath = (): string => path.join(app.getPath('userData'), 'update.json');
let updateBusy = false;

/** CC Hub で動いているセッションの数(アップデートで止まるもの) */
async function liveSessionCount(): Promise<number> {
  const st = await apiJson<{ state?: { sessions?: Record<string, { managed?: boolean; status?: string }> } }>('GET', '/api/state');
  const list = Object.values(st?.state?.sessions ?? {});
  return list.filter((s) => s.managed && ['starting', 'running', 'awaiting_approval', 'awaiting_input', 'idle'].includes(String(s.status))).length;
}

function logUpdate(text: string): void {
  try { fs.appendFileSync(logPath, `[desktop] アップデート: ${text}\n`); } catch { /* 無視 */ }
}

/**
 * GitHub Release に新しい版があればアップデートするか聞く。
 * manual = トレイの「アップデートを確認」から(スキップした版も聞く・最新なら最新と伝える・失敗も伝える)
 */
async function checkForUpdates(manual: boolean): Promise<void> {
  if (updateBusy) return;
  updateBusy = true;
  try {
    let u: UpdateInfo | null;
    try {
      u = pickUpdate(await fetchReleases(), process.platform, process.arch, currentVersion());
    } catch (e) {
      logUpdate(`確認に失敗: ${(e as Error).message}`);
      if (manual) await messageBox({ type: 'warning', title: 'CC Hub', message: 'アップデートを確認できませんでした', detail: (e as Error).message });
      return;
    }
    if (!u) {
      logUpdate(`最新です(${currentVersion()})`);
      if (manual) await messageBox({ type: 'info', title: 'CC Hub', message: `CC Hub は最新です(${currentVersion()})` });
      return;
    }
    const state = readState(updateStatePath());
    if (!manual && state.skipped === u.version) {
      logUpdate(`${u.version} はスキップする設定なので聞きません`);
      return;
    }
    logUpdate(`${u.version} があります(今は ${currentVersion()})`);
    const live = await liveSessionCount();
    const mac = process.platform === 'darwin';
    const how = mac
      ? brewPath()
        ? 'ターミナルを開いて Homebrew で入れ替えます(brew upgrade --cask cc-hub)。'
        : '新しい版の dmg をブラウザでダウンロードします。'
      : '新しい版のインストーラーをダウンロードして実行します。CC Hub はいったん終了し、入れ替えが終わると起動し直します。';
    const warn = live > 0 ? `\n\n動いているセッションが ${live} 件あります。入れ替えのときにデーモンが止まるので、セッションも止まります(会話は後から再開できます)。` : '';
    const notes = u.notes ? `\n\n${u.notes.slice(0, 600)}${u.notes.length > 600 ? '…' : ''}` : '';
    const r = await messageBox({
      type: 'info',
      title: 'CC Hub のアップデート',
      message: `CC Hub ${u.version} が出ています(今は ${currentVersion()})。アップデートしますか?`,
      detail: `${how}${warn}${notes}`,
      buttons: ['アップデートする', 'あとで', 'この版をスキップ'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (r.response === 2) {
      writeState(updateStatePath(), { ...state, skipped: u.version });
      logUpdate(`${u.version} をスキップ`);
      return;
    }
    if (r.response !== 0) return;
    if (state.skipped) writeState(updateStatePath(), { ...state, skipped: undefined });
    await applyUpdate(u);
  } finally {
    updateBusy = false;
  }
}

async function applyUpdate(u: UpdateInfo): Promise<void> {
  if (process.platform === 'darwin') {
    const brew = brewPath();
    if (brew) {
      logUpdate(`brew upgrade で ${u.version} に入れ替えます`);
      openBrewUpgrade(brew);
      await messageBox({ type: 'info', title: 'CC Hub', message: 'ターミナルでアップデートしています', detail: '終わると CC Hub が新しい版で開きます。' });
    } else if (u.asset) {
      logUpdate(`dmg をブラウザで開きます: ${u.asset.browser_download_url}`);
      void shell.openExternal(u.asset.browser_download_url);
    } else {
      void shell.openExternal(u.page);
    }
    return;
  }
  try {
    logUpdate(`${u.version} のインストーラーをダウンロードします`);
    tray?.setToolTip('CC Hub: アップデートをダウンロード中…');
    await runWindowsInstaller(u, (p) => win?.setProgressBar(p));
    logUpdate('インストーラーを起動しました。アプリを終了します');
    quitting = true;
    app.quit();
  } catch (e) {
    win?.setProgressBar(-1);
    tray?.setToolTip('CC Hub');
    logUpdate(`入れ替えに失敗: ${(e as Error).message}`);
    const r = await messageBox({
      type: 'error',
      title: 'CC Hub',
      message: 'アップデートをダウンロードできませんでした',
      detail: `${(e as Error).message}\n\nリリースのページから手動で入れ替えられます。`,
      buttons: ['リリースのページを開く', '閉じる'],
      defaultId: 0,
      cancelId: 1,
    });
    if (r.response === 0) void shell.openExternal(u.page);
  }
}

// ---- インストール版 ----
const setupPaths = (): SetupPaths => ({ hubRoot, node: nodeExe, dataDir, version: app.getVersion() });
let settingUp = false;

/** 初回(とバージョンが変わったとき)に Claude Code へつなぐ。前提が足りなければ案内する */
/**
 * macOS: /Applications(か ~/Applications)の外で動いているアプリ(ビルド用フォルダ・dmg の中など)では連携を設定しない。
 * Claude Code に登録する mod の取得元がこのアプリの場所になるので、あとで消える場所から登録すると mod が読み込めなくなる(cache-miss)
 */
function installedLocation(): boolean {
  if (!IS_MAC) return true;
  return /^(\/Applications|\/Users\/[^/]+\/Applications)\//.test(process.execPath);
}

/**
 * ダイアログはウィンドウに付けて出す。macOS では親の無いダイアログが閉じられるまでアプリ全体の処理を止める
 * (デーモンの見張り・版の確認・終了ができなくなる)。ウィンドウに付けるとシートになり、止めない
 */
function messageBox(o: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
  return win && !win.isDestroyed() ? dialog.showMessageBox(win, o) : dialog.showMessageBox(o);
}

async function firstRunSetup(): Promise<void> {
  if (settingUp || setupDone(setupPaths())) return;
  if (!installedLocation()) {
    fs.appendFileSync(logPath, `[desktop] /Applications の外で動いているので、Claude Code との連携は設定しません: ${process.execPath}\n`);
    return;
  }
  settingUp = true;
  // 前のバージョンで設定済みなら更新(知らせは出さない)。初めてのときだけ「連携しました」を出す
  const upgrading = fs.existsSync(path.join(dataDir, 'setup.json'));
  try {
    const r = runSetup(setupPaths());
    if (r.missing.length) await showMissing(r.missing);
    else if (r.errors.length) {
      await messageBox({
        type: 'warning', title: 'CC Hub', message: 'Claude Code との連携の設定で失敗したものがあります',
        detail: `${r.errors.join('\n')}\n\n詳しくは ${path.join(dataDir, 'setup.log')} を見てください。次に起動したときにもう一度試します。`,
      });
    } else if (!upgrading) {
      await messageBox({
        type: 'info', title: 'CC Hub', message: 'Claude Code と連携しました',
        detail: 'CC Hub から起動したセッションに加えて、ターミナルや VS Code で使っている Claude Code もここに表示されます(起動し直したものから)。',
      });
    }
  } finally {
    settingUp = false;
  }
}

async function showMissing(missing: SetupResult['missing']): Promise<void> {
  const r = await messageBox({
    type: 'warning', title: 'CC Hub', message: `${missing.map((m) => m.name).join(' と ')} が見つかりません`,
    detail: `${missing.map((m) => `■ ${m.name}\n${m.how}`).join('\n\n')}\n\nインストールしたら、トレイの「再読み込み」か CC Hub の起動し直しで設定を続けます。`,
    buttons: [...missing.map((m) => `${m.name} の入手方法を開く`), '閉じる'],
    cancelId: missing.length,
  });
  const m = missing[r.response];
  if (m) void shell.openExternal(m.url);
}

/** デーモンが落ちていたら起こし直す(開発版は watchdog.ps1 がやるので、インストール版だけ) */
function watchDaemon(): void {
  let restarting = false;
  setTimeout(() => void restartIfOutdated(), 5000);
  setInterval(async () => {
    void restartIfOutdated();
    if (quitting || restarting || (await healthy())) return;
    loadConfig();
    if (await healthy()) return;
    restarting = true;
    try {
      fs.appendFileSync(logPath, `[desktop] ${new Date().toISOString()} デーモンが応答しないので起動し直します\n`);
      if ((await ensureDaemon()) && win) void load();
    } finally {
      restarting = false;
    }
  }, WATCH_MS).unref();
}

function loginItemEnabled(): boolean {
  return app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin;
}

function setLoginItem(on: boolean): void {
  // name = レジストリ(HKCU\...\Run)の値の名前。アンインストール時に installer.nsh が消す
  app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'], name: 'CC Hub' });
}

/** 初めて起動したときだけ、ログイン時の起動を有効にする(あとはトレイのメニューで切り替える) */
function initLoginItem(): void {
  const flag = path.join(dataDir, 'desktop-login-item');
  if (fs.existsSync(flag)) return;
  setLoginItem(true);
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(flag, '1');
  } catch { /* 無視 */ }
}

function createWindow(): void {
  const b = readJson<{ x?: number; y?: number; width?: number; height?: number; max?: boolean }>(boundsPath, {});
  win = new BrowserWindow({
    width: b.width ?? 1280, height: b.height ?? 800, x: b.x, y: b.y,
    show: false, title: 'CC Hub', autoHideMenuBar: true,
    // macOS: タイトルバーを画面に重ね(信号機だけ残す)、サイドバーとタイトルバーをウィンドウの vibrancy で透かす
    ...(IS_MAC
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 16, y: 15 },
          vibrancy: 'sidebar' as const,
          visualEffectState: 'followWindow' as const,
          backgroundColor: '#00000000',
          minWidth: 980,
          minHeight: 600,
        }
      : { backgroundColor: '#1e1e1e' }),
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  if (b.max) win.maximize();
  win.once('ready-to-show', () => { if (!startHidden) win?.show(); });
  // 前面かどうかをデーモンに知らせる(表示中のセッションの通知を Discord などにも出さないため。セッションは画面側が送る)
  win.on('focus', scheduleFocusReport);
  win.on('blur', scheduleFocusReport);
  win.on('hide', scheduleFocusReport);
  win.on('resize', saveBounds);
  win.on('move', saveBounds);
  win.on('close', (e) => {
    saveBounds();
    if (!quitting) { e.preventDefault(); win?.hide(); } // トレイに格納
  });
  guardLinks(win);
  watchFullscreen(win);
  // 読み込み直したら、別ウィンドウに出しているセッションを伝え直す
  win.webContents.on('did-finish-load', sendPopouts);
  void load();
}

/** 全画面になった / 戻ったことを画面に伝える(OS の操作で戻ったときもターミナルだけの表示を解く) */
function watchFullscreen(w: BrowserWindow): void {
  const send = (on: boolean) => { if (!w.isDestroyed()) w.webContents.send('hub:fullscreen', on); };
  w.on('enter-full-screen', () => send(true));
  w.on('leave-full-screen', () => send(false));
}

/** 外部リンクは既定ブラウザで開く(ウィンドウの中では開かない) */
function guardLinks(w: BrowserWindow): void {
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`http://127.0.0.1:${port}`) && !url.startsWith('data:')) {
      e.preventDefault();
      if (/^https?:/i.test(url)) void shell.openExternal(url);
    }
  });
}

// ---- 別ウィンドウ(左の一覧のセッションをウィンドウの外へドラッグしたとき) ----
function sendPopouts(): void {
  if (win && !win.isDestroyed()) win.webContents.send('hub:popouts', [...popouts.keys()]);
}

/** セッションを別ウィンドウで開く(開いていれば前に出す)。x, y はドロップした画面上の位置 */
function openPopout(sid: string, x?: number, y?: number): void {
  const open = popouts.get(sid);
  if (open && !open.isDestroyed()) {
    if (open.isMinimized()) open.restore();
    open.show();
    open.focus();
    return;
  }
  const pos = x !== undefined && y !== undefined ? { x: Math.round(x - 160), y: Math.round(y - 16) } : {};
  const w = new BrowserWindow({
    width: 960, height: 680, ...pos, minWidth: 480, minHeight: 320,
    show: false, title: 'CC Hub', autoHideMenuBar: true,
    ...(IS_MAC ? {} : { backgroundColor: '#1e1e1e' }),
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  popouts.set(sid, w);
  guardLinks(w);
  watchFullscreen(w);
  w.once('ready-to-show', () => w.show());
  w.on('focus', scheduleFocusReport);
  w.on('blur', scheduleFocusReport);
  // × で閉じたら親のウィンドウに戻す(そのセッションを開いて前に出す)
  w.on('closed', () => {
    if (popouts.get(sid) === w) popouts.delete(sid);
    sendPopouts();
    scheduleFocusReport();
    if (quitting || !win || win.isDestroyed()) return;
    showWindow();
    win.webContents.send('hub:select-session', sid);
  });
  void w.loadURL(`http://127.0.0.1:${port}/?popout=${encodeURIComponent(sid)}`);
  sendPopouts();
}

function closePopout(sid: string): void {
  const w = popouts.get(sid);
  if (w && !w.isDestroyed()) w.close();
}

/** このアプリのどれかのウィンドウが前面か */
function anyFocused(): boolean {
  if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) return true;
  for (const w of popouts.values()) if (!w.isDestroyed() && w.isFocused()) return true;
  return false;
}

/** ウィンドウ間でフォーカスが移る途中(一瞬どれも前面でない)は知らせないよう、少し待ってから伝える */
let focusTimer: NodeJS.Timeout | null = null;
let lastFocus: boolean | null = null;
function scheduleFocusReport(): void {
  if (focusTimer) clearTimeout(focusTimer);
  focusTimer = setTimeout(() => {
    focusTimer = null;
    const f = anyFocused();
    if (f === lastFocus) return;
    lastFocus = f;
    reportFocus(f);
  }, 150);
}

function createTray(): void {
  const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png')).resize({ width: 16, height: 16 });
  // macOS のメニューバーはテンプレート画像(黒 + 透明)なので、通常の色アイコンは使わず白黒に自動で合わせる
  if (IS_MAC) icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('CC Hub');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '表示', click: showWindow },
    { label: '再読み込み', click: () => { showWindow(); void load(); } },
    { label: 'デーモンのログを開く', click: () => { void shell.openPath(logPath); } },
    ...(updateEnabled ? [{ label: 'アップデートを確認', click: () => { void checkForUpdates(true); } }] : []),
    ...(app.isPackaged && !isolated
      ? [{ label: 'ログイン時に起動', type: 'checkbox' as const, checked: loginItemEnabled(), click: (i: Electron.MenuItem) => setLoginItem(i.checked) }]
      : []),
    { type: 'separator' },
    { label: '終了', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', showWindow);
}

/** POST /api/client/focus {focused}(失敗は無視) */
function reportFocus(focused: boolean): void {
  const body = JSON.stringify({ focused });
  const req = http.request({
    host: '127.0.0.1', port, path: '/api/client/focus', method: 'POST', timeout: 2000,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  }, (res) => res.resume());
  req.on('error', () => { /* 無視 */ });
  req.on('timeout', () => req.destroy());
  req.end(body);
}

// ---- 通知(WS) ----
function connectWs(): void {
  if (ws) { try { ws.removeAllListeners(); ws.close(); } catch { /* 無視 */ } ws = null; }
  if (wsTimer) { clearTimeout(wsTimer); wsTimer = null; }
  // client=desktop: デーモンはこの接続がある間だけ Windows 通知をアプリに任せる(無ければデーモンが自分で出す)
  const sock = new WebSocket(`ws://127.0.0.1:${port}/ws?client=desktop`, {
    headers: { Authorization: `Bearer ${token}`, 'X-CC-Hub-Client': 'desktop' },
  });
  ws = sock;
  sock.on('open', () => sock.send(JSON.stringify({ t: 'sub', topics: ['state'] })));
  sock.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString()) as { t: string; event?: NotifyEvent };
      if (msg.t === 'notify' && msg.event) onNotify(msg.event);
    } catch { /* 不正メッセージは無視 */ }
  });
  const retry = (): void => {
    if (ws !== sock || quitting) return;
    ws = null;
    wsTimer = setTimeout(() => { loadConfig(); connectWs(); }, 3000);
  };
  sock.on('close', retry);
  sock.on('error', () => { /* close で再接続 */ });
}

function onNotify(ev: NotifyEvent): void {
  if (anyFocused()) return; // フォーカス中は出さない
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: ev.title, body: ev.body });
  n.on('click', () => {
    // 別ウィンドウに出しているセッションなら、そのウィンドウを前に出す
    if (ev.sessionId && popouts.has(ev.sessionId)) return openPopout(ev.sessionId);
    showWindow();
    win?.webContents.send('hub:select-session', ev.sessionId);
  });
  n.show();
}

// ---- レンダラーからの呼び出し(preload の ccHub.* 経由) ----
/** 公開するチャンネル(preload と合わせる) */
const IPC_PICK_FOLDER = 'hub:pick-folder';
const IPC_POPOUT = 'hub:popout';
const IPC_POPOUT_CLOSE = 'hub:popout-close';
const IPC_SET_FULLSCREEN = 'hub:set-fullscreen';
/** セッションの id として受け付ける形 */
const SID_RE = /^[\w.:-]{1,200}$/;

/** 自分のウィンドウ(デーモンの画面)からの呼び出しか */
function fromOurPage(e: Electron.IpcMainEvent): boolean {
  const ours = (win && !win.isDestroyed() && e.sender === win.webContents) || [...popouts.values()].some((w) => !w.isDestroyed() && w.webContents === e.sender);
  return !!ours && !!e.senderFrame?.url.startsWith(`http://127.0.0.1:${port}`);
}

function registerIpc(): void {
  // フォルダ選択ダイアログ。自分のウィンドウ(デーモンの画面)からの呼び出しだけ受ける
  ipcMain.handle(IPC_PICK_FOLDER, async (e): Promise<string | null> => {
    if (!win || e.sender !== win.webContents) return null;
    if (!e.senderFrame?.url.startsWith(`http://127.0.0.1:${port}`)) return null;
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'フォルダを選択' });
    return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0];
  });
  // セッションを別ウィンドウで開く / 閉じて親のウィンドウに戻す
  ipcMain.on(IPC_POPOUT, (e, sid: unknown, x: unknown, y: unknown) => {
    if (!fromOurPage(e) || typeof sid !== 'string' || !SID_RE.test(sid)) return;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    openPopout(sid, num(x), num(y));
  });
  ipcMain.on(IPC_POPOUT_CLOSE, (e, sid: unknown) => {
    if (!fromOurPage(e) || typeof sid !== 'string') return;
    closePopout(sid);
  });
  // ターミナルだけの全画面: 呼んだウィンドウを全画面にする / 戻す
  ipcMain.on(IPC_SET_FULLSCREEN, (e, on: unknown) => {
    if (!fromOurPage(e) || typeof on !== 'boolean') return;
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w && !w.isDestroyed() && w.isFullScreen() !== on) w.setFullScreen(on);
  });
}

// ---- 起動 ----
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  // macOS: Dock のアイコンを押したらウィンドウを出す
  app.on('activate', showWindow);
  // インストール版はインストーラーが作るショートカットの AppUserModelId(= appId)と合わせる(合わないと Windows の通知が出ない)
  app.setAppUserModelId(app.isPackaged ? APP_ID : 'CC Hub');
  app.whenReady().then(() => {
    registerIpc();
    if (app.isPackaged) {
      if (!isolated) initLoginItem();
      watchDaemon();
    }
    createWindow();
    createTray();
    // 起動して少し落ち着いてから確認する(ログイン時の起動の直後に回線が無いこともある)
    if (updateEnabled) setTimeout(() => void checkForUpdates(false), forceUpdateCheck ? 3_000 : 20_000);
    globalShortcut.register(IS_MAC ? 'Command+Shift+Space' : 'Control+Shift+Space', toggleWindow);
  });
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => { /* トレイ常駐 */ });
}
