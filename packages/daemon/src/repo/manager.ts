// RepoManager: リポジトリの登録(gh repo clone)・設定変更・登録解除と、worktree でのセッション起動 / 解放(design §7)。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { HistoryEntry, RebaseResult, RegisterRepoRequest, ReleaseMode, RescanResult, RepoInfo, RepoKind, SessionInfo, StartSessionRequest, WorktreeInfo, WorktreeLocker, MainViewOpen, MainViewStatus } from '@cc-hub/shared';
import { bus } from '../bus';
import type { HubConfig } from '../config';
import type { Store } from '../store/db';
import type { SessionManager } from '../session/manager';
import { sessionModel } from '../session/model';
import { HttpError, clampInt } from '../util';
import { git, gitOk, normPath, overlaps, tail } from './exec';
import { isInside } from '../project/parse';
import { ghRun } from '../github/gh';
import { defaultKeepDirs, detectKind } from './kind';
import { WorktreePool, baseOf, DISK_WARN_PREFIX } from './pool';
import { sessionsInside } from './worktree-ops';
import { generateSlug, sanitizeSlug } from './slug';
import { FILE_MANAGER, cloneDir, openFolder } from '../platform';
import { checkStartAttachments, instructionWithAttachments } from '../session/attach';
import { launchUnity } from '../unity/launcher';

const CLONE_TIMEOUT = 60 * 60_000;
const GH_TIMEOUT = 30_000;

/** https / git@ / ssh:// / "owner/name" を {owner, name} にする。不正なら null */
export function normalizeRepoUrl(input: string): { owner: string; name: string } | null {
  const s = String(input ?? '').trim();
  const pats = [
    /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s?#]+?)(?:\.git)?\/?(?:[?#].*)?$/i,
    /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
    /^ssh:\/\/git@github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
    /^(?:github\.com\/)?([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?$/,
  ];
  for (const re of pats) {
    const m = re.exec(s);
    if (!m) continue;
    const owner = m[1];
    const name = m[2];
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') return null;
    return { owner, name };
  }
  return null;
}

/** 複製元の .git/lfs/objects を base にコピーする(無ければ何もしない。失敗してもチェックアウトでネットから取るので続ける) */
function copyLfsObjects(source: string, base: string): void {
  const r = spawnSync('git', ['-C', source, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' });
  if (r.status !== 0) return;
  const common = path.resolve(source, r.stdout.trim());
  const src = path.join(common, 'lfs', 'objects');
  if (!fs.existsSync(src)) return;
  const dst = path.join(base, '.git', 'lfs', 'objects');
  fs.mkdirSync(dst, { recursive: true });
  const ok = cloneDir(src, dst);
  console.log(`[repo] LFS のファイルを複製元からコピー${ok ? 'しました' : 'できませんでした(ネットから取ります)'}: ${src}`);
}

export class RepoManager {
  private readonly repos = new Map<string, RepoInfo>();
  /** 登録処理中の ID(二重登録防止) */
  private readonly registering = new Set<string>();
  /** rebase 後に変更状況(ahead / behind)を取り直す(main.ts が GitStatWatcher を設定する) */
  private gitStatRefresh: ((worktreeId: string) => void) | null = null;
  readonly pool: WorktreePool;

  constructor(
    private readonly cfg: HubConfig,
    private readonly store: Store,
    private readonly dataDir: string,
    private readonly sessions: SessionManager,
  ) {
    for (const r of store.loadRepos()) this.repos.set(r.id, r);
    this.pool = new WorktreePool({
      cfg,
      store,
      dataDir,
      getRepo: (id) => this.repos.get(id),
      setRepoError: (id, error) => {
        const r = this.repos.get(id);
        if (r && r.error !== error) this.update(r, { error });
      },
      sessionExists: (id) => !!sessions.info(id),
      sessionLive: (id) => sessions.isRunning(id),
      sessionsInside: (dir, exceptId) => sessionsInside(dir, exceptId, Object.values(sessions.all()), (id) => sessions.isRunning(id)),
    });
    // セッションが動き出した / 止まったら、その worktree の inUse を配信し直す
    sessions.onLiveChange((id) => this.pool.republishForSession(id));
    sessions.setRepoHooks({
      isTrustedPath: (cwd) => {
        const w = this.pool.byPath(cwd);
        return !!w && !!this.repos.get(w.repoId)?.trusted;
      },
      holdsWorktree: (info) => {
        if (!info.worktreeId) return false;
        const w = this.pool.get(info.worktreeId);
        return !!w && w.sessionId === info.id && w.state === 'assigned';
      },
    });
    sessions.setRepoResolver((cwd) => this.linkedRepoFor(cwd)?.id ?? null);
  }

  /** cwd が登録リポジトリの linkedDirs(クローン済みのフォルダなど)の中ならそのリポジトリ */
  linkedRepoFor(cwd: string): RepoInfo | null {
    if (!cwd) return null;
    for (const r of this.repos.values()) if ((r.linkedDirs ?? []).some((d) => isInside(d, cwd))) return r;
    return null;
  }

  /** cwd がリポジトリの置き場所(.base / worktree)か linkedDirs の中ならそのリポジトリ */
  repoForCwd(cwd: string): RepoInfo | null {
    if (!cwd) return null;
    for (const r of this.repos.values()) if (isInside(r.baseDir, cwd)) return r;
    return this.linkedRepoFor(cwd);
  }

  // ================================================================ 状態
  all(): Record<string, RepoInfo> {
    const out: Record<string, RepoInfo> = {};
    for (const [id, r] of this.repos) out[id] = { ...r, keepDirs: [...r.keepDirs] };
    return out;
  }

  list(): { repos: RepoInfo[]; worktrees: WorktreeInfo[] } {
    return { repos: Object.values(this.all()), worktrees: this.pool.list() };
  }

  /** ID(大文字小文字は区別しない)でリポジトリを引く。無ければ 404 */
  require(id: string): RepoInfo {
    const r = this.repos.get(id) ?? [...this.repos.values()].find((x) => x.id.toLowerCase() === String(id).toLowerCase());
    if (!r) throw new HttpError(404, 'リポジトリが見つかりません');
    return r;
  }

  private update(r: RepoInfo, patch: Partial<RepoInfo>): void {
    Object.assign(r, patch);
    if (this.repos.get(r.id) !== r) return;
    this.store.saveRepo(r);
    bus.state({ t: 'repo.upsert', repo: { ...r, keepDirs: [...r.keepDirs] } });
  }

  private logFile(r: RepoInfo): string {
    return path.join(this.dataDir, 'worktree-logs', `${r.id.replace(/[\\/]/g, '__')}_base.log`);
  }

  // ================================================================ 起動
  /** デーモン起動時: クローン途中だったものはやり直し、ready のものは DB とディスクを突き合わせる */
  init(): void {
    for (const r of this.repos.values()) {
      if (r.status === 'cloning') void this.clone(r);
      else if (r.status === 'ready') this.pool.recover(r.id).catch((e) => console.error(`[repo] recover ${r.id}`, e));
    }
    this.pool.start();
  }

  stop(): void {
    this.pool.stop();
  }

  // ================================================================ 登録
  async register(req: RegisterRepoRequest): Promise<RepoInfo> {
    const local = req?.localPath ? await this.inspectLocal(String(req.localPath)) : null;
    const parsed = local ? local.parsed : normalizeRepoUrl(req?.url);
    if (!parsed) throw new HttpError(400, 'GitHub のリポジトリ URL(https / git@ / owner/name)を指定してください');
    if (req.trusted !== true) throw new HttpError(400, 'リポジトリを信頼することの確認(trusted: true)が必要です');
    let id = `${parsed.owner}/${parsed.name}`;
    const dup = () => [...this.repos.keys(), ...this.registering].find((x) => x.toLowerCase() === id.toLowerCase());
    if (dup()) throw new HttpError(409, `既に登録されています: ${dup()}`);
    const key = id;
    this.registering.add(key);
    try {
      // 存在確認 + 正式な名前と既定ブランチ
      const view = await ghRun(['repo', 'view', id, '--json', 'nameWithOwner,defaultBranchRef,url'], { timeout: GH_TIMEOUT });
      if (view.code !== 0) throw new HttpError(400, `リポジトリを取得できません: ${tail(view, 200)}`);
      let defaultBranch = 'main';
      let url = `https://github.com/${id}`;
      try {
        const j = JSON.parse(view.stdout);
        if (typeof j.nameWithOwner === 'string' && j.nameWithOwner.includes('/')) id = j.nameWithOwner;
        if (j.defaultBranchRef?.name) defaultBranch = String(j.defaultBranchRef.name);
        if (typeof j.url === 'string') url = j.url;
      } catch {
        /* 既定値のまま */
      }
      if (this.repos.has(id)) throw new HttpError(409, `既に登録されています: ${id}`);
      const [owner, name] = id.split('/');
      // クローン前に Unity かどうかを判定する(置き場所のドライブが変わるため)
      const unity = await ghRun(['api', `repos/${id}/contents/ProjectSettings/ProjectVersion.txt`, '--silent'], { timeout: GH_TIMEOUT });
      const kind: RepoKind = unity.code === 0 ? 'unity' : 'other';
      const root = kind === 'unity' ? this.cfg.worktreeRoots.unity : this.cfg.worktreeRoots.default;
      let baseDir = path.join(root, name);
      if ([...this.repos.values()].some((r) => normPath(r.baseDir) === normPath(baseDir))) baseDir = path.join(root, `${owner}-${name}`);
      // 元のフォルダと置き場所が重なる(D:\WorkTree\name にクローン済みなど)なら別の名前にする
      if (local && overlaps(local.dir, baseDir)) baseDir = path.join(root, `${name}-hub`);
      const poolMax = this.cfg.defaultPoolMax;
      const repo: RepoInfo = {
        id,
        url,
        owner,
        name,
        baseDir,
        defaultBranch,
        kind,
        installCmd: null,
        keepDirs: defaultKeepDirs(kind),
        // Unity: 元のフォルダの Library を worktree の初期データに使う(インポートの待ち時間を省く)
        seedLibraryFrom: local && kind === 'unity' && fs.existsSync(path.join(local.dir, 'Library')) ? path.join(local.dir, 'Library') : null,
        poolMin: clampInt(req.poolMin ?? this.cfg.defaultPoolMin, 0, poolMax),
        poolMax,
        trusted: true,
        linkedDirs: local ? [local.dir] : [],
        status: 'cloning',
        error: null,
        createdAt: Date.now(),
      };
      this.repos.set(id, repo);
      this.update(repo, {});
      console.log(`[repo] 登録: ${id} (${kind}) → ${baseDir}${local ? `(複製元: ${local.dir})` : ''}`);
      void this.clone(repo, local?.dir ?? null);
      // 元のフォルダで動いていたセッションをこのリポジトリに紐付ける
      if (local) void this.rescan(repo.id).catch((e) => console.warn(`[repo] ${repo.id}: 再スキャンに失敗: ${(e as Error).message}`));
      return { ...repo };
    } finally {
      this.registering.delete(key);
    }
  }

  /** クローン済みのフォルダを調べる: git の作業ツリーで、origin が GitHub のリポジトリであること */
  private async inspectLocal(input: string): Promise<{ dir: string; parsed: { owner: string; name: string } }> {
    const p = input.trim().replace(/^"(.*)"$/, '$1');
    if (!p || !path.isAbsolute(p)) throw new HttpError(400, 'クローン済みのフォルダを絶対パスで指定してください');
    if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new HttpError(400, `フォルダが見つかりません: ${p}`);
    const top = await git(['-C', p, 'rev-parse', '--show-toplevel']);
    if (top.code !== 0) throw new HttpError(400, `Git のリポジトリではありません: ${p}`);
    const dir = path.normalize(top.stdout.trim());
    const origin = await git(['-C', dir, 'remote', 'get-url', 'origin']);
    if (origin.code !== 0) throw new HttpError(400, 'このフォルダには origin(GitHub のリモート)がありません');
    const parsed = normalizeRepoUrl(origin.stdout.trim());
    if (!parsed) throw new HttpError(400, `origin が GitHub のリポジトリではありません: ${origin.stdout.trim()}`);
    return { dir, parsed };
  }

  /**
   * gh repo clone(既に同じリポジトリのクローンがあれば取り込む)→ 種別判定 → ready → プール作成。
   * localSource があればそこからローカルで複製し、origin を GitHub に向け直す(元のフォルダには書き込まない)
   */
  private async clone(repo: RepoInfo, localSource: string | null = null): Promise<void> {
    const base = baseOf(repo);
    const logFile = this.logFile(repo);
    this.update(repo, { status: 'cloning', error: null });
    try {
      let adopt = false;
      if (fs.existsSync(base)) {
        const r = await git(['-C', base, 'remote', 'get-url', 'origin']);
        const o = r.code === 0 ? normalizeRepoUrl(r.stdout.trim()) : null;
        const same = !!o && `${o.owner}/${o.name}`.toLowerCase() === repo.id.toLowerCase();
        if (!same) throw new Error(`既存のディレクトリが別のリポジトリです: ${base}`);
        const head = await git(['-C', base, 'rev-parse', '--verify', 'HEAD']);
        if (head.code === 0) adopt = true;
        else {
          // 途中で止まったクローン → 消してやり直す
          await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 3 });
        }
      }
      if (adopt) {
        console.log(`[repo] 既存のクローンを使います: ${base}`);
        await gitOk(['-C', base, 'fetch', 'origin', '--prune'], { logFile });
      } else if (localSource) {
        fs.mkdirSync(repo.baseDir, { recursive: true });
        console.log(`[repo] クローン済みのフォルダから複製します: ${localSource} → ${base}`);
        const r = await git(['clone', '--no-checkout', '-c', 'core.longpaths=true', localSource, base], { timeout: CLONE_TIMEOUT, logFile });
        if (r.code !== 0) throw new Error(`フォルダからの複製に失敗しました: ${tail(r)}`);
        await gitOk(['-C', base, 'remote', 'set-url', 'origin', `https://github.com/${repo.id}.git`]);
        await gitOk(['-C', base, 'fetch', 'origin', '--prune'], { logFile, timeout: CLONE_TIMEOUT });
        // Git LFS: 複製元にある LFS のファイルを先に持ってくる(無いとチェックアウトで全部ネットから取り直し、大きな Unity プロジェクトでは時間切れになる)
        copyLfsObjects(localSource, base);
        // 複製元の作業中のブランチではなく、既定ブランチを origin に合わせて置く(gh repo clone と同じ状態にする)
        const cur = await git(['-C', base, 'symbolic-ref', '--short', 'HEAD']);
        await gitOk(['-C', base, 'checkout', '-B', repo.defaultBranch, `origin/${repo.defaultBranch}`], { logFile, timeout: CLONE_TIMEOUT });
        await gitOk(['-C', base, 'branch', `--set-upstream-to=origin/${repo.defaultBranch}`], { logFile });
        const prev = cur.code === 0 ? cur.stdout.trim() : '';
        if (prev && prev !== repo.defaultBranch) await git(['-C', base, 'branch', '-D', prev]);
        await git(['-C', base, 'remote', 'set-head', 'origin', '--auto']);
      } else {
        fs.mkdirSync(repo.baseDir, { recursive: true });
        const r = await ghRun(['repo', 'clone', repo.id, base, '--', '-c', 'core.longpaths=true'], { timeout: CLONE_TIMEOUT, logFile });
        if (r.code !== 0) throw new Error(`gh repo clone に失敗しました: ${tail(r)}`);
      }
      await gitOk(['-C', base, 'config', 'core.longpaths', 'true']);
      // 既定ブランチ(登録時に取れなかった場合の保険)
      if (!repo.defaultBranch) {
        const r = await git(['-C', base, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
        repo.defaultBranch = r.code === 0 ? r.stdout.trim().replace(/^origin\//, '') : 'main';
      }
      const v = await git(['-C', base, 'rev-parse', '--verify', `origin/${repo.defaultBranch}`]);
      if (v.code !== 0) throw new Error(`origin/${repo.defaultBranch} が見つかりません`);
      // クローン後のファイルで種別を確定(Unity 判定はクローン前の結果を優先)
      const kind = repo.kind === 'unity' ? 'unity' : detectKind(base);
      const patch: Partial<RepoInfo> = { status: 'ready', error: null, kind };
      if (kind !== repo.kind) patch.keepDirs = defaultKeepDirs(kind);
      this.update(repo, patch);
      console.log(`[repo] ${repo.id} の準備ができました (${kind}, ${repo.defaultBranch})`);
      await this.pool.recover(repo.id);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[repo] ${repo.id} のクローンに失敗: ${msg}`);
      this.update(repo, { status: 'error', error: msg.slice(0, 500) });
    }
  }

  // ================================================================ 設定変更・登録解除・補充
  patch(id: string, body: any): RepoInfo {
    const r = this.require(id);
    const p: Partial<RepoInfo> = {};
    if (!body || typeof body !== 'object') throw new HttpError(400, 'bad request');
    if (body.poolMax !== undefined) p.poolMax = clampInt(body.poolMax, 1, 50);
    const max = p.poolMax ?? r.poolMax;
    if (body.poolMin !== undefined) p.poolMin = clampInt(body.poolMin, 0, max);
    else if (r.poolMin > max) p.poolMin = max;
    if (body.installCmd !== undefined) p.installCmd = body.installCmd === null ? null : String(body.installCmd).slice(0, 1000);
    if (body.keepDirs !== undefined) {
      if (!Array.isArray(body.keepDirs)) throw new HttpError(400, 'keepDirs は配列で指定してください');
      p.keepDirs = body.keepDirs.map((x: unknown) => String(x).trim()).filter((x: string) => x && !/^[-]/.test(x)).slice(0, 20);
    }
    if (body.seedLibraryFrom !== undefined) {
      p.seedLibraryFrom = body.seedLibraryFrom === null || body.seedLibraryFrom === '' ? null : String(body.seedLibraryFrom);
    }
    if (body.trusted !== undefined) p.trusted = body.trusted === true;
    this.update(r, p);
    this.pool.kick(r.id);
    return { ...r };
  }

  async remove(id: string, purge: boolean): Promise<void> {
    const r = this.require(id);
    const used = this.pool.inUse(r.id);
    if (used.length) throw new HttpError(409, `使用中の worktree があります: ${used.map((w) => w.name).join(', ')}`);
    if (r.status === 'cloning') throw new HttpError(409, 'クローン中です。完了してから登録解除してください');
    await this.pool.removeRepo(r.id);
    this.repos.delete(r.id);
    this.store.deleteRepo(r.id);
    bus.state({ t: 'repo.remove', id: r.id });
    console.log(`[repo] 登録解除: ${r.id}${purge ? '(.base も削除)' : ''}`);
    if (purge) {
      try {
        await fs.promises.rm(baseOf(r), { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
        if (fs.existsSync(r.baseDir) && fs.readdirSync(r.baseDir).length === 0) fs.rmdirSync(r.baseDir);
      } catch (e) {
        throw new HttpError(500, `.base の削除に失敗しました: ${(e as Error).message}`);
      }
    }
  }

  /**
   * 再スキャン: 同じリポジトリ(origin が同じ)のフォルダを探して linkedDirs に加え、その中のセッションを紐付ける。
   * 探す場所: 既存の linkedDirs / 紐付いていないセッションの cwd / Library の複製元 / それぞれの git worktree list。
   * addWorktrees > 0 なら待機 worktree の目標本数(poolMin)をその分増やして補充する
   */
  async rescan(id: string, opts: { addWorktrees?: unknown } = {}): Promise<RescanResult> {
    const r = this.require(id);
    const sessions = Object.values(this.sessions.all());
    const candidates = new Set<string>();
    for (const d of r.linkedDirs ?? []) candidates.add(d);
    for (const s of sessions) if (s.cwd && (!s.repoId || s.repoId === r.id) && !s.worktreeId) candidates.add(s.cwd);
    if (r.seedLibraryFrom && path.basename(r.seedLibraryFrom).toLowerCase() === 'library') candidates.add(path.dirname(r.seedLibraryFrom));

    const found = new Map<string, string>(); // normPath → 表示用のパス
    const checked = new Set<string>();
    const inspect = async (dir: string, expand: boolean): Promise<void> => {
      if (!dir || !fs.existsSync(dir)) return;
      const top = await git(['-C', dir, 'rev-parse', '--show-toplevel'], { timeout: 30_000 });
      if (top.code !== 0) return;
      const t = path.normalize(top.stdout.trim());
      const key = normPath(t);
      if (checked.has(key)) return;
      checked.add(key);
      // CC Hub の置き場所(.base / プールの worktree)はプールが管理するので含めない
      if (isInside(r.baseDir, t)) return;
      const origin = await git(['-C', t, 'remote', 'get-url', 'origin'], { timeout: 30_000 });
      const o = origin.code === 0 ? normalizeRepoUrl(origin.stdout.trim()) : null;
      if (!o || `${o.owner}/${o.name}`.toLowerCase() !== r.id.toLowerCase()) return;
      found.set(key, t);
      if (!expand) return;
      // 同じクローンの別の worktree
      const wl = await git(['-C', t, 'worktree', 'list', '--porcelain'], { timeout: 30_000 });
      if (wl.code !== 0) return;
      for (const line of wl.stdout.split(/\r?\n/)) {
        const m = /^worktree (.+)$/.exec(line.trim());
        if (m) await inspect(path.normalize(m[1]), false);
      }
    };
    for (const c of candidates) {
      try {
        await inspect(c, true);
      } catch (e) {
        console.warn(`[repo] 再スキャン: ${c}: ${(e as Error).message}`);
      }
    }

    const before = new Set((r.linkedDirs ?? []).map(normPath));
    const dirs = [...found.values()].sort((a, b) => a.localeCompare(b));
    const addedDirs = dirs.filter((d) => !before.has(normPath(d)));
    const patch: Partial<RepoInfo> = { linkedDirs: dirs };
    const add = clampInt(opts.addWorktrees ?? 0, 0, 20);
    if (add > 0) patch.poolMin = Math.min(r.poolMin + add, r.poolMax);
    this.update(r, patch);
    if (add > 0) this.refill(r.id);

    // 見つかったフォルダの中のセッションを紐付ける(ブランチは今の HEAD)
    let linkedSessions = 0;
    const branchOf = new Map<string, string | null>();
    for (const s of sessions) {
      if (s.repoId || !s.cwd) continue;
      const dir = dirs.find((d) => isInside(d, s.cwd));
      if (!dir) continue;
      if (!branchOf.has(dir)) {
        const b = await git(['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 30_000 });
        const name = b.code === 0 ? b.stdout.trim() : '';
        branchOf.set(dir, name && name !== 'HEAD' ? name : null);
      }
      if (this.sessions.linkRepo(s.id, r.id, branchOf.get(dir) ?? null)) linkedSessions++;
    }
    console.log(`[repo] 再スキャン: ${r.id} フォルダ ${dirs.length} 件(新規 ${addedDirs.length})/ セッション ${linkedSessions} 件を紐付け${add ? ` / 待機の目標 +${add}` : ''}`);
    return { repo: { ...r }, addedDirs, linkedSessions };
  }

  /** 補充を即時実行。エラーのリポジトリはクローンからやり直す */
  refill(id: string): RepoInfo {
    const r = this.require(id);
    if (r.status === 'error') {
      void this.clone(r);
    } else {
      if (r.error?.startsWith(DISK_WARN_PREFIX)) this.update(r, { error: null });
      this.pool.kick(r.id);
    }
    return { ...r };
  }

  // ================================================================ セッション
  /**
   * repoId 指定のセッション起動。セッションはすぐ返し(starting)、slug 生成・worktree 割当・ブランチ作成は裏で行う。
   * 上限に達しているなど、すぐ判定できる失敗だけ例外にする。
   */
  startSession(req: StartSessionRequest): SessionInfo {
    const repo = this.require(String(req.repoId));
    if (repo.status !== 'ready') throw new HttpError(409, `リポジトリの準備ができていません(${repo.status})`);
    if (req.resume) throw new HttpError(400, 'repoId と resume は同時に指定できません');
    this.pool.checkAvailable(repo.id);
    const userSlug = req.branchSlug ? sanitizeSlug(req.branchSlug) : '';
    const name = String(req.name || '').trim();
    const info = this.sessions.createPending({
      name: name || userSlug || repo.name,
      mode: this.sessions.modes.resolve(req.mode).id,
      repoId: repo.id,
      cwd: repo.baseDir,
      task: req.instruction,
      model: sessionModel(req.model),
    });
    void this.prepare(info.id, repo, req, userSlug, !name);
    return info;
  }

  private async prepare(sid: string, repo: RepoInfo, req: StartSessionRequest, userSlug: string, nameFromSlug: boolean): Promise<void> {
    try {
      let slug = userSlug;
      if (!slug) {
        this.sessions.progress(sid, 'ブランチ名を生成しています…');
        const g = await generateSlug(String(req.instruction ?? ''), this.cfg.claudePath);
        slug = g.slug;
        console.log(`[repo] slug: ${slug} (${g.source})`);
      }
      if (nameFromSlug) this.sessions.setPendingName(sid, slug);
      const wt = await this.pool.acquire(repo.id, sid, slug, (t) => this.sessions.progress(sid, t));
      this.sessions.bindWorktree(sid, wt.id, wt.path, wt.branch);
      // 添付は worktree ができてから、その中に保存して指示に付ける
      const atts = checkStartAttachments(req.attachments);
      if (atts.length) this.sessions.progress(sid, `添付ファイル ${atts.length} 個を保存しています…`);
      const instruction = await instructionWithAttachments(wt.path, req.instruction, atts);
      req.attachments = undefined; // 大きなデータを持ち続けない
      this.sessions.launchPending(sid, { cwd: wt.path, worktreeId: wt.id, branch: wt.branch, instruction });
      console.log(`[repo] セッション開始: ${repo.id} ${wt.name} ${wt.branch}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[repo] セッションの準備に失敗: ${msg}`);
      this.sessions.failPending(sid, msg);
    }
  }

  // ================================================================ フェーズ 3: PR のブランチでセッション
  /**
   * プールの worktree を割り当て、worktree 内で gh pr checkout N してから claude を起動する。
   * instruction は起動時のプロンプト(commander なら前置きが付く)。長い指示は worktree 内のファイルに書いて参照させる
   */
  startPrSession(o: {
    repoId: string;
    number: number;
    headRefName: string;
    mode?: string;
    instruction?: string;
    name?: string;
    /** 読むだけ(レビュー): ブランチを作らず PR の先頭を detached で checkout する。PR のブランチが別の worktree で使われていても動く */
    detach?: boolean;
  }): SessionInfo {
    const repo = this.require(o.repoId);
    if (repo.status !== 'ready') throw new HttpError(409, `リポジトリの準備ができていません(${repo.status})`);
    this.pool.checkAvailable(repo.id);
    const info = this.sessions.createPending({
      name: String(o.name || '').trim() || `PR #${o.number}`,
      mode: o.mode === 'commander' ? 'commander' : 'plain',
      repoId: repo.id,
      cwd: repo.baseDir,
      task: o.instruction,
    });
    void this.preparePr(info.id, repo, o);
    return info;
  }

  private async preparePr(sid: string, repo: RepoInfo, o: { number: number; headRefName: string; instruction?: string; detach?: boolean }): Promise<void> {
    try {
      const wt = await this.pool.acquire(repo.id, sid, '', (t) => this.sessions.progress(sid, t), async (w, logFile) => {
        if (o.detach) {
          // レビュー用: PR の先頭を detached で見る(ブランチは作らない。解放でブランチを消すこともない)
          this.sessions.progress(sid, `PR #${o.number} の最新の内容を取得しています…`);
          await gitOk(['-C', w.path, 'fetch', 'origin', `pull/${o.number}/head`], { logFile, timeout: 5 * 60_000 });
          await gitOk(['-C', w.path, 'switch', '--detach', 'FETCH_HEAD'], { logFile });
          return '';
        }
        this.sessions.progress(sid, `gh pr checkout ${o.number} を実行しています…`);
        console.log(`[repo] gh pr checkout ${o.number} --repo ${repo.id} (${w.path})`);
        const r = await ghRun(['pr', 'checkout', String(o.number), '--repo', repo.id], { cwd: w.path, logFile, timeout: 5 * 60_000 });
        if (r.code !== 0) throw new Error(prCheckoutError(tail(r), o.headRefName, this.sessions.all()));
        const b = (await gitOk(['-C', w.path, 'rev-parse', '--abbrev-ref', 'HEAD'])).trim();
        return b && b !== 'HEAD' ? b : o.headRefName;
      });
      this.sessions.bindWorktree(sid, wt.id, wt.path, wt.branch || null);
      const instruction = o.instruction ? deliverInstruction(repo, wt.path, `pr-${o.number}`, o.instruction) : undefined;
      this.sessions.launchPending(sid, { cwd: wt.path, worktreeId: wt.id, branch: wt.branch || null, instruction });
      console.log(`[repo] PR セッション開始: ${repo.id} #${o.number} ${wt.name} ${wt.branch || '(detached)'}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[repo] PR セッションの準備に失敗: ${msg}`);
      this.sessions.failPending(sid, msg);
    }
  }

  /** セッション停止後、worktree を初期化してプールに戻す */
  async release(sessionId: string, mode: ReleaseMode): Promise<WorktreeInfo> {
    if (mode !== 'keep' && mode !== 'discard') throw new HttpError(400, "mode は 'keep' か 'discard' です");
    const info = this.sessions.info(sessionId);
    if (!info) throw new HttpError(404, 'セッションが見つかりません');
    if (!info.worktreeId) throw new HttpError(400, 'worktree で動いているセッションではありません');
    if (this.sessions.isHandedOffLive(sessionId)) {
      throw new HttpError(409, 'PowerShell のウィンドウで動作中です。claude を終了するか、CC Hub に戻して停止してから解放してください');
    }
    if (this.sessions.isRunning(sessionId)) throw new HttpError(409, 'セッションが実行中です。先に停止してください');
    const w = await this.pool.release(info.worktreeId, mode, sessionId);
    this.sessions.markReleased(sessionId, mode);
    const { installHash: _h, failCount: _f, ...pub } = w;
    // 変更状況は assigned の間だけ見せる(契約どおり。解放後に古い数字を返さない)
    return { ...pub, git: null };
  }

  /**
   * 解放済み(ブランチを残した)セッションを復活させる: 空いている worktree に残したブランチを checkout し、
   * 同じ会話を --resume で再開する。なるべく前と同じ worktree を使う(会話の記録の場所が変わらないように)
   */
  revive(sessionId: string): SessionInfo {
    const info = this.sessions.info(sessionId);
    if (!info) throw new HttpError(404, 'セッションが見つかりません');
    if (!info.managed) throw new HttpError(409, 'CC Hub で動かしているセッションではありません');
    if (!info.repoId || !info.worktreeId) throw new HttpError(400, 'worktree で動いていたセッションではありません');
    const w = this.pool.get(info.worktreeId);
    if (w && w.sessionId === info.id && w.state === 'assigned') throw new HttpError(409, 'このセッションの worktree は解放されていません');
    if (this.sessions.isRunning(sessionId)) throw new HttpError(409, 'セッションが実行中です');
    const branch = info.branch;
    if (!branch) throw new HttpError(409, 'ブランチを残さずに解放したセッションなので復活できません');
    const repo = this.require(info.repoId);
    if (repo.status !== 'ready') throw new HttpError(409, `リポジトリの準備ができていません(${repo.status})`);
    this.pool.checkAvailable(repo.id);
    this.sessions.beginRevive(sessionId, `ブランチ ${branch} を作業ツリーに戻しています…`);
    void this.prepareRevive(sessionId, repo, branch, info.worktreeId, info.cwd);
    return this.sessions.info(sessionId) ?? info;
  }

  /**
   * 履歴から開くとき、プールの worktree で動いていた会話ならブランチを作業ツリーに戻して再開する(revive)。
   * - CC Hub にあるセッション: worktree を解放済みでブランチが残っていれば revive
   * - CC Hub に無い会話: 会話の cwd がプールの worktree で、会話のブランチ(gitBranch)がわかれば、セッションとして登録して revive
   * 当てはまらなければ null(呼び出し側はいつもどおり --resume で開く)
   */
  reviveForHistory(claudeId: string, entry: HistoryEntry | null): SessionInfo | null {
    const hubId = this.sessions.hubIdFor(claudeId);
    if (hubId) {
      const info = this.sessions.info(hubId);
      if (!info || !info.managed || !info.repoId || !info.worktreeId || !info.branch) return null;
      if (this.sessions.isRunning(hubId)) return null;
      const w = this.pool.get(info.worktreeId);
      if (w && w.sessionId === info.id && w.state === 'assigned') return null; // まだ worktree を持っている → いつもの再開
      return this.revive(hubId);
    }
    const branch = entry?.gitBranch?.trim();
    if (!entry || !branch || branch === 'HEAD') return null;
    const w = this.pool.list().find((x) => isInside(x.path, entry.cwd));
    if (!w) return null;
    const repo = this.repos.get(w.repoId);
    if (!repo || branch === repo.defaultBranch) return null;
    // 同じブランチのセッションが今その worktree を使っているなら、そこでいつもどおり開く
    if (w.state === 'assigned' && w.sessionId && this.sessions.info(w.sessionId)?.branch === branch) return null;
    const title = String(entry.title || '').replace(/\s+/g, ' ').trim();
    const name = (title && !title.startsWith('(') ? title.slice(0, 40) : '') || branch;
    this.sessions.adoptForRevive(claudeId, { name, cwd: entry.cwd, repoId: repo.id, worktreeId: w.id, branch });
    return this.revive(claudeId.toLowerCase());
  }

  private async prepareRevive(sid: string, repo: RepoInfo, branch: string, prevWt: string, prevCwd: string): Promise<void> {
    const base = baseOf(repo);
    try {
      const wt = await this.pool.acquire(
        repo.id,
        sid,
        '',
        (t) => this.sessions.progress(sid, t),
        async (w, logFile) => {
          const used = await branchWorktree(base, branch);
          if (used && normPath(used) !== normPath(w.path)) throw new Error(`ブランチ ${branch} は別の作業ツリーで使われています: ${used}`);
          // GitHub 側の最新を取ってくる(PR に後から積まれたコミットなど)。無ければ手元のブランチだけで続ける
          this.sessions.progress(sid, `origin から ${branch} を取得しています…`);
          await git(['-C', base, 'fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { logFile, timeout: 5 * 60_000 });
          const local = (await git(['-C', base, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;
          const remote = (await git(['-C', base, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`])).code === 0;
          if (local) {
            await gitOk(['-C', w.path, 'switch', branch], { logFile });
            if (remote) {
              // 手元とずれていても壊さない: 早送りできるときだけ取り込む
              const ff = await git(['-C', w.path, 'merge', '--ff-only', `origin/${branch}`], { logFile });
              if (ff.code !== 0) this.sessions.progress(sid, `origin/${branch} と手元のブランチが分かれているため、取り込まずに手元のまま再開します`);
            }
          } else {
            if (!remote) throw new Error(`ブランチ ${branch} が見つかりません(削除済みの可能性があります)`);
            await gitOk(['-C', w.path, 'switch', '-c', branch, '--track', `origin/${branch}`], { logFile });
          }
          return branch;
        },
        { prefer: prevWt, keepBranchOnFail: true },
      );
      this.sessions.bindWorktree(sid, wt.id, wt.path, wt.branch || branch);
      this.sessions.finishRevive(sid, { cwd: wt.path, prevCwd });
      console.log(`[repo] セッションを復活: ${repo.id} ${wt.name} ${branch}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[repo] セッションの復活に失敗: ${msg}`);
      this.sessions.failRevive(sid, msg);
    }
  }

  // ================================================================ worktree 個別操作
  rebuildWorktree(id: string): void {
    this.pool.rebuild(id);
  }

  setGitStatRefresher(fn: (worktreeId: string) => void): void {
    this.gitStatRefresh = fn;
  }

  /** 使用中でなければ削除する。割り当て済み(セッション停止中)ならブランチは残し、セッションは解放済みにする */
  async removeWorktree(id: string): Promise<void> {
    const sessionId = await this.pool.remove(id);
    if (sessionId) this.sessions.markReleased(sessionId, 'keep');
  }

  /** 閲覧用の main の状態 */
  mainStatus(repoId: string): Promise<MainViewStatus> {
    return this.pool.mainStatus(repoId);
  }

  /**
   * 閲覧用の main を最新に合わせてから開く(unity = Unity エディタ、folder = エクスプローラー、none = 合わせるだけ)。
   * 時間がかかる(初回の Library のコピーなど)ので待たずに今の状態を返す。進み具合は GET で見る
   */
  async openMain(repoId: string, open: MainViewOpen): Promise<MainViewStatus> {
    const repo = this.repos.get(repoId);
    if (!repo) throw new HttpError(404, 'リポジトリが見つかりません');
    if (open === 'unity' && repo.kind !== 'unity') throw new HttpError(400, 'Unity のプロジェクトではありません');
    void this.pool.updateMain(repoId).then(async (st) => {
      if (st.phase !== 'ready' || open === 'none') return;
      try {
        if (open === 'unity') {
          const u = await launchUnity(st.path);
          this.pool.setMainOpened(repoId, open, u.launched ? `Unity ${u.editorVersion ?? ''} で開いています` : 'すでに Unity で開いています(最新の内容は Unity に戻ると読み込まれます)');
        } else {
          openFolder(st.path);
          this.pool.setMainOpened(repoId, open, `${FILE_MANAGER}で開きました`);
        }
      } catch (e) {
        this.pool.setMainOpened(repoId, open, `開けませんでした: ${(e as Error).message}`);
      }
    }).catch(() => undefined);
    // 処理が始まって状態が「更新中」になってから返す
    await new Promise((r) => setImmediate(r));
    return this.pool.mainStatus(repoId);
  }

  /** worktree のフォルダをつかんでいるプロセス(Unity エディタなど)。調べられなければ null */
  worktreeLockers(id: string): Promise<WorktreeLocker[] | null> {
    return this.pool.lockers(id);
  }

  /** 使用中でなければ最新の origin/<default> を取り込む */
  async rebaseWorktree(id: string): Promise<RebaseResult> {
    const r = await this.pool.rebase(id);
    try {
      this.gitStatRefresh?.(id);
    } catch {
      /* 次の定期更新で取り直す */
    }
    return r;
  }
}

/** ブランチを checkout している worktree のパス(無ければ null) */
async function branchWorktree(base: string, branch: string): Promise<string | null> {
  const r = await git(['-C', base, 'worktree', 'list', '--porcelain']);
  if (r.code !== 0) return null;
  let cur: string | null = null;
  for (const line of r.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) cur = line.slice(9).trim();
    else if (line.trim() === `branch refs/heads/${branch}`) return cur;
  }
  return null;
}

/** gh pr checkout の失敗を分かりやすくする(PR のブランチが別の worktree で使われている場合など) */
export function prCheckoutError(out: string, branch: string, sessions: Record<string, SessionInfo>): string {
  const m = /is already (?:used|checked out) by worktree at '([^']+)'/.exec(out);
  if (m) {
    const at = normPath(m[1]);
    const s = Object.values(sessions).find((x) => x.cwd && normPath(x.cwd) === at);
    const who = s ? `セッション「${s.name}」` : m[1];
    return `PR のブランチ ${branch} は ${who} の作業ツリーで使われています。そのセッションで作業するか、停止して解放してからやり直してください`;
  }
  return `gh pr checkout に失敗しました: ${out}`;
}

/** これより長い指示は PTY に直接打ち込まず、worktree 内のファイルに書いて読ませる */
export const INLINE_MAX = 2000;

/**
 * 指示文を送れる形にする。短ければそのまま(改行は空白に)、長ければ <worktree>\.cc-hub\<tag>.md に書いて
 * 「このファイルを読んで従って」という短い指示を返す。.cc-hub は .git/info/exclude に入れてコミットされないようにする
 * (解放時の git clean -fdx で消える)
 */
export function deliverInstruction(repo: RepoInfo, wtPath: string, tag: string, text: string): string {
  if (text.length <= INLINE_MAX) return text.replace(/\r?\n+/g, ' ');
  const dir = path.join(wtPath, '.cc-hub');
  const file = path.join(dir, `${tag.replace(/[^\w.-]/g, '_')}-${Date.now()}.md`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, text);
  try {
    const exclude = path.join(baseOf(repo), '.git', 'info', 'exclude');
    const cur = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
    if (!/^\/?\.cc-hub\/?$/m.test(cur)) {
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.appendFileSync(exclude, `${cur && !cur.endsWith('\n') ? '\n' : ''}# CC Hub: セッションへの指示ファイル\n/.cc-hub/\n`);
    }
  } catch {
    /* 除外できなくても致命的ではない */
  }
  const first = text.split(/\r?\n/)[0].slice(0, 200);
  return `${first} 詳細(レビューコメント・失敗ログ)はファイル ${file} に書きました。まずこのファイルを読み、その指示に従って作業してください(このファイル自体はコミットしないこと)。`;
}
