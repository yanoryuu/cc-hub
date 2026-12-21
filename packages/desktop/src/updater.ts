// 起動時のアップデート確認(インストール版)。GitHub Release(yanoryuu/cc-hub)に新しい版があれば、アップデートするか聞く。
// - Windows: タグ v<版> の CC-Hub-Setup-<版>.exe を落としてきて起動し、アプリを終了する
//   (インストーラーがデーモンを止めてファイルを置き換え、終わったらアプリを起動し直す)
// - macOS: タグ mac-v<版>。Homebrew で入れていればターミナルで brew upgrade、そうでなければ dmg をブラウザで落とす
// 「この版をスキップ」を選んだ版は、手動で確認したとき以外は聞かない
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';

export const RELEASES_URL = 'https://api.github.com/repos/yanoryuu/cc-hub/releases?per_page=30';
const UA = 'CC-Hub-Updater';

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
}
export interface Release {
  tag_name: string;
  name?: string | null;
  body?: string | null;
  html_url: string;
  draft?: boolean;
  prerelease?: boolean;
  assets: ReleaseAsset[];
}
export interface UpdateInfo {
  version: string;
  tag: string;
  notes: string;
  page: string;
  asset: ReleaseAsset | null;
}

/** "0.2.10" → [0, 2, 10]。数字でなければ null */
export function parseVersion(v: string): number[] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  return m ? m.slice(1).map(Number) : null;
}

/** a > b なら正 */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a) ?? [0, 0, 0];
  const y = parseVersion(b) ?? [0, 0, 0];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** この OS 向けの一番新しいリリースが current より新しければ返す */
export function pickUpdate(releases: Release[], platform: NodeJS.Platform, arch: string, current: string): UpdateInfo | null {
  const mac = platform === 'darwin';
  const prefix = mac ? 'mac-v' : 'v';
  let best: UpdateInfo | null = null;
  for (const r of releases) {
    if (r.draft || r.prerelease || !r.tag_name.startsWith(prefix)) continue;
    const version = r.tag_name.slice(prefix.length);
    if (!parseVersion(version) || compareVersions(version, current) <= 0) continue;
    if (best && compareVersions(version, best.version) <= 0) continue;
    const asset = mac
      ? (r.assets.find((a) => a.name.endsWith(`-${arch}.dmg`)) ?? r.assets.find((a) => a.name.endsWith('.dmg')) ?? null)
      : (r.assets.find((a) => /^CC-Hub-Setup-.*\.exe$/i.test(a.name)) ?? null);
    // 配布物が無いリリースは飛ばす(Windows 向けの exe がまだ無い等)
    if (!asset) continue;
    best = { version, tag: r.tag_name, notes: (r.body ?? '').trim(), page: r.html_url, asset };
  }
  return best;
}

function getJson<T>(url: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' }, timeout: 15_000 }, (res) => {
      if ((res.statusCode ?? 0) >= 300) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (s += d));
      res.on('end', () => {
        try {
          resolve(JSON.parse(s) as T);
        } catch (e) {
          reject(e as Error);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('タイムアウト')));
    req.on('error', reject);
  });
}

export function fetchReleases(): Promise<Release[]> {
  return getJson<Release[]>(RELEASES_URL);
}

/** リダイレクトをたどってファイルに保存する。onProgress は 0〜1 */
export function download(url: string, dest: string, onProgress: (p: number) => void, hops = 0): Promise<void> {
  return new Promise((resolve, reject) => {
    if (hops > 5) return reject(new Error('リダイレクトが多すぎます'));
    const req = https.get(url, { headers: { 'User-Agent': UA }, timeout: 60_000 }, (res) => {
      const code = res.statusCode ?? 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        download(new URL(res.headers.location, url).toString(), dest, onProgress, hops + 1).then(resolve, reject);
        return;
      }
      if (code !== 200) {
        res.resume();
        reject(new Error(`HTTP ${code}`));
        return;
      }
      const total = Number(res.headers['content-length'] || 0);
      let got = 0;
      const tmp = `${dest}.part`;
      const out = fs.createWriteStream(tmp);
      res.on('data', (d: Buffer) => {
        got += d.length;
        if (total) onProgress(got / total);
      });
      res.pipe(out);
      out.on('finish', () => {
        out.close(() => {
          try {
            fs.renameSync(tmp, dest);
            resolve();
          } catch (e) {
            reject(e as Error);
          }
        });
      });
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('タイムアウト')));
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------- 状態(スキップした版)
interface UpdateState {
  skipped?: string;
}
export function readState(file: string): UpdateState {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as UpdateState;
  } catch {
    return {};
  }
}
export function writeState(file: string, s: UpdateState): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(s));
  } catch {
    /* 保存できなくても動きは変えない */
  }
}

// ---------------------------------------------------------------- 入れ替え
/** Windows: インストーラーを落としてきて起動する(呼び出し側はすぐアプリを終了する) */
export async function runWindowsInstaller(u: UpdateInfo, onProgress: (p: number) => void): Promise<void> {
  if (!u.asset) throw new Error('インストーラーが見つかりません');
  const dir = path.join(os.tmpdir(), 'cc-hub-update');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, u.asset.name);
  await download(u.asset.browser_download_url, file, onProgress);
  const st = fs.statSync(file);
  if (u.asset.size && st.size !== u.asset.size) throw new Error('ダウンロードしたファイルの大きさが合いません');
  const child = spawn(file, [], { detached: true, stdio: 'ignore' });
  child.unref();
}

/** macOS: Homebrew の Cask で入れているか */
export function brewPath(): string | null {
  for (const p of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) {
    if (!fs.existsSync(p)) continue;
    const r = spawnSync(p, ['list', '--cask', 'cc-hub'], { stdio: 'ignore', timeout: 20_000 });
    if (r.status === 0) return p;
  }
  return null;
}

/** macOS: ターミナルを開いて brew upgrade する */
export function openBrewUpgrade(brew: string): void {
  const cmd = `${brew} update && ${brew} upgrade --cask cc-hub && open -a "CC Hub"`;
  const script = `tell application "Terminal"\nactivate\ndo script "${cmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\nend tell`;
  spawn('osascript', ['-e', script], { detached: true, stdio: 'ignore' }).unref();
}
