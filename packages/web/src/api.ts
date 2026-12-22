// REST ヘルパー。401 を受けたら PIN 画面を出し、ログイン成功後に同じリクエストを再試行する。
import type { AppLauncher, BranchInfo, CreateRepoRequest, HubState, NewRepoInspect, RebaseResult, SessionInfo, McpServerInfo, MergeMethod, PrDetail, PrReviewEvent, RegisterRepoRequest, RescanResult, ReleaseMode, RepoInfo, SessionDraft, SessionGroupMap, SessionGroupOp, SessionMode, ShellInfo, SkillInfo, WorktreeLocker } from '@cc-hub/shared';

export class AuthError extends Error {
  constructor() {
    super('unauthorized');
  }
}

/** API エラー(HTTP ステータス付き。409 = 状態の競合 など) */
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

type AuthWaiter = () => void;
let authWaiters: AuthWaiter[] = [];
let onNeedAuth: () => void = () => {};

/** store 側から「PIN 画面を出す」処理を登録する */
export function setNeedAuthHandler(fn: () => void): void {
  onNeedAuth = fn;
}

/** PIN ログイン成功時に呼ぶ: 待っていたリクエストを再開させる */
export function resolveAuthWaiters(): void {
  const w = authWaiters;
  authWaiters = [];
  for (const f of w) f();
}

function waitForAuth(): Promise<void> {
  return new Promise((resolve) => authWaiters.push(resolve));
}

export interface ApiOptions {
  /** true なら 401 時に再ログインを待たずに AuthError を投げる */
  noRetry?: boolean;
  /** 省略時は body があれば POST、なければ GET */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
}

export async function api<T = any>(path: string, body?: unknown, opts: ApiOptions = {}): Promise<T> {
  for (;;) {
    const res = await fetch(path, {
      method: opts.method ?? (body !== undefined ? 'POST' : 'GET'),
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    if (res.status === 401) {
      onNeedAuth();
      if (opts.noRetry) throw new AuthError();
      await waitForAuth();
      continue;
    }
    const j = (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as any;
    if (!res.ok && j && j.ok !== false) j.ok = false;
    if (j && j.ok === false) throw new ApiError(j.error || `HTTP ${res.status}`, res.status);
    return j as T;
  }
}

export async function login(pin: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch('/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin }),
    credentials: 'same-origin',
  });
  const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  return { ok: !!j.ok, error: j.error || (j.ok ? undefined : `ログインに失敗しました (HTTP ${res.status})`) };
}

/** GET /api/state のレスポンスは HubState 直 / {ok, state} / {ok, data} のどれでも受ける */
export function pickState(r: any): HubState | null {
  if (!r || typeof r !== 'object') return null;
  // repos / worktrees はフェーズ 2 以降のデーモンのみ。無ければ store 側で {} 扱い
  if (r.sessions && r.agents) return r as HubState;
  if (r.state?.sessions) return r.state as HubState;
  if (r.data?.sessions) return r.data as HubState;
  return null;
}

/** {ok, key: X} / {ok, data: {key: X}} / {ok, data: X} のどれでも key を取り出す */
export function pick<T>(r: any, key: string): T | undefined {
  if (!r) return undefined;
  if (r[key] !== undefined) return r[key] as T;
  if (r.data && r.data[key] !== undefined) return r.data[key] as T;
  if (r.data !== undefined) return r.data as T;
  return undefined;
}

// セッション操作ショートカット
/** 新規セッションの下書き(デーモンに保存。どの端末からも開ける) */
export const draftApi = {
  list: () => api<{ drafts?: SessionDraft[] }>('/api/drafts'),
  /** id = null なら新規 */
  put: (id: string | null, d: Omit<SessionDraft, 'id' | 'updatedAt'>) =>
    api<{ draft?: SessionDraft }>(`/api/drafts/${encodeURIComponent(id ?? 'new')}`, d, { method: 'PUT' }),
  remove: (id: string) => api(`/api/drafts/${encodeURIComponent(id)}`, undefined, { method: 'DELETE' }),
};

/** CC Hub から開く PowerShell(ほかの端末からコマンドを打つ用) */
export const shellApi = {
  start: (cwd?: string) => api<{ shell?: ShellInfo }>('/api/shells', cwd ? { cwd } : {}),
  input: (id: string, data: string, submit = false) =>
    api(`/api/shells/${encodeURIComponent(id)}/input`, submit ? { data, submit: true } : { data }),
  resize: (id: string, cols: number, rows: number) => api(`/api/shells/${encodeURIComponent(id)}/resize`, { cols, rows }),
  rename: (id: string, name: string) => api(`/api/shells/${encodeURIComponent(id)}/rename`, { name }),
  close: (id: string) => api(`/api/shells/${encodeURIComponent(id)}/close`, {}),
};

/** プロジェクトの中のセッションのグループ(結果は WebSocket の groups でも届く) */
export const groupApi = {
  op: async (op: SessionGroupOp): Promise<SessionGroupMap> => (await api<{ ok: true; groups: SessionGroupMap }>('/api/session-groups', op)).groups,
};

export const sessionApi = {
  input: (id: string, data: string, submit = false) =>
    api(`/api/sessions/${encodeURIComponent(id)}/input`, submit ? { data, submit: true } : { data }),
  resize: (id: string, cols: number, rows: number) =>
    api(`/api/sessions/${encodeURIComponent(id)}/resize`, { cols, rows }),
  control: (id: string, action: 'stop' | 'restart' | 'remove') =>
    api(`/api/sessions/${encodeURIComponent(id)}/control`, { action }),
  approve: (id: string, option: string) => api(`/api/sessions/${encodeURIComponent(id)}/approve`, { option }),
  rename: (id: string, name: string) => api(`/api/sessions/${encodeURIComponent(id)}/rename`, { name }),
  /** 「自動で止めない」の切り替え */
  keep: (id: string, on: boolean) => api(`/api/sessions/${encodeURIComponent(id)}/keep`, { on }),
  interrupt: (id: string) => api(`/api/sessions/${encodeURIComponent(id)}/interrupt`, {}),
  revive: (id: string) => api(`/api/sessions/${encodeURIComponent(id)}/revive`, {}),
  /** CC Hub の PTY を止めて、PowerShell の新しいウィンドウで続きを開く */
  openTerminal: (id: string) => api(`/api/sessions/${encodeURIComponent(id)}/open-terminal`, {}),
  /** 外部 / PowerShell のセッションを CC Hub で引き取る。相手が実行中なら force なしは 409 */
  takeover: (id: string, force = false) =>
    api(`/api/sessions/${encodeURIComponent(id)}/takeover`, force ? { force: true } : {}),
  /** 画像などを cwd\.cc-hub\attachments\ に保存し、cwd からの相対パスを返す */
  attach: async (id: string, file: { name: string; mime: string; dataBase64: string }): Promise<string> => {
    const r = await api(`/api/sessions/${encodeURIComponent(id)}/attach`, file);
    const p = pick<string>(r, 'path');
    if (typeof p !== 'string' || !p) throw new Error('保存先のパスが返りませんでした');
    return p;
  },
};

// ---------------------------------------------------------------- アプリを開くボタン

/** 保存用の 1 件(新規は id を空にする。デーモンが採番する) */
export type LauncherEdit = Omit<AppLauncher, 'id'> & { id?: string };

export const launcherApi = {
  /** 一覧をまとめて保存 → 保存後のセッション(返らなければ undefined) */
  save: async (sessionId: string, launchers: LauncherEdit[]): Promise<SessionInfo | undefined> => {
    const r = await api(`/api/sessions/${encodeURIComponent(sessionId)}/launchers`, { launchers }, { method: 'PUT' });
    const s = r?.session ?? r?.data?.session;
    return s && typeof s.id === 'string' ? (s as SessionInfo) : undefined;
  },
  /** 起動(切り離して起動するので終了は待たない)→ 表示用メッセージ */
  run: async (sessionId: string, launcherId: string): Promise<string> => {
    const r = await api(`/api/sessions/${encodeURIComponent(sessionId)}/launchers/${encodeURIComponent(launcherId)}/run`, {});
    return typeof r?.message === 'string' && r.message ? r.message : '起動しました';
  },
};

// ---------------------------------------------------------------- スキル / MCP

const cwdQuery = (cwd: string | null | undefined) => (cwd ? `cwd=${encodeURIComponent(cwd)}` : '');

export const extApi = {
  skills: async (cwd: string | null): Promise<SkillInfo[]> =>
    pick<SkillInfo[]>(await api(`/api/skills?${cwdQuery(cwd)}`), 'skills') ?? [],
  mcp: async (cwd: string | null, refresh = false): Promise<{ servers: McpServerInfo[]; checkedAt: number | null }> => {
    const q = [cwdQuery(cwd), refresh ? 'refresh=1' : ''].filter(Boolean).join('&');
    const r = await api(`/api/mcp${q ? `?${q}` : ''}`);
    const servers = pick<McpServerInfo[]>(r, 'servers') ?? [];
    const checkedAt = (r && (r.checkedAt ?? r.data?.checkedAt)) as number | undefined;
    return { servers: Array.isArray(servers) ? servers : [], checkedAt: typeof checkedAt === 'number' ? checkedAt : null };
  },
};

// ---------------------------------------------------------------- フェーズ 2: リポジトリ / worktree プール

/** :id の "/" と "#" をエスケープ */
const enc = encodeURIComponent;

export type RepoPatch = Partial<
  Pick<RepoInfo, 'poolMin' | 'poolMax' | 'installCmd' | 'keepDirs' | 'seedLibraryFrom' | 'trusted'>
>;

export const repoApi = {
  register: (req: RegisterRepoRequest) => api('/api/repos', req),
  /** 新しく作る: GitHub にリポジトリを作れる場所(先頭が自分) */
  owners: async (): Promise<string[]> => pick<string[]>(await api('/api/repos/new/owners'), 'owners') ?? [],
  /** 新しく作る: フォルダの中身を調べる(フォルダには書き込まない) */
  inspectNew: async (path: string): Promise<NewRepoInspect | null> =>
    pick<NewRepoInspect>(await api('/api/repos/new/inspect', { path }), 'inspect') ?? null,
  create: (req: CreateRepoRequest) => api('/api/repos/new', req),
  patch: (id: string, patch: RepoPatch) => api(`/api/repos/${enc(id)}`, patch, { method: 'PATCH' }),
  remove: (id: string, purge: boolean) =>
    api(`/api/repos/${enc(id)}${purge ? '?purge=1' : ''}`, undefined, { method: 'DELETE' }),
  refill: (id: string) => api(`/api/repos/${enc(id)}/refill`, {}),
  rescan: (id: string, addWorktrees = 0) => api<RescanResult>(`/api/repos/${enc(id)}/rescan`, addWorktrees ? { addWorktrees } : {}),
  rebuildWorktree: (id: string) => api(`/api/worktrees/${enc(id)}/rebuild`, {}),
  deleteWorktree: (id: string) => api(`/api/worktrees/${enc(id)}`, undefined, { method: 'DELETE' }),
  /** フォルダをつかんでいるプロセス(Unity エディタなど)。調べられなければ null */
  worktreeLockers: async (id: string): Promise<WorktreeLocker[] | null> => {
    const l = pick<WorktreeLocker[] | null>(await api(`/api/worktrees/${enc(id)}/lockers`), 'lockers');
    return Array.isArray(l) ? l : null;
  },
  /** 最新の origin/<default> に rebase(使用中は 409。衝突したら元に戻して conflict を返す) */
  rebaseWorktree: async (id: string): Promise<RebaseResult> => {
    const r = pick<RebaseResult>(await api(`/api/worktrees/${enc(id)}/rebase`, {}), 'rebase');
    if (!r || typeof r !== 'object' || !('result' in r)) throw new Error('rebase の結果が返りませんでした');
    return { ...r, conflicts: Array.isArray(r.conflicts) ? r.conflicts : [] };
  },
  release: (sessionId: string, mode: ReleaseMode) => api(`/api/sessions/${enc(sessionId)}/release`, { mode }),
  slug: (instruction: string) => api('/api/slug', { instruction }),
};

// ---------------------------------------------------------------- フェーズ 3: ブランチ / PR

/** PR の API パス: /api/prs/<encodeURIComponent("o/r")>/<n> */
const prPath = (repoId: string, n: number) => `/api/prs/${enc(repoId)}/${n}`;

export interface FixRequest {
  comments?: boolean;
  checks?: boolean;
  note?: string;
}

export const prApi = {
  refresh: () => api('/api/prs/refresh', {}, { noRetry: true }),
  detail: async (repoId: string, n: number): Promise<PrDetail | undefined> => pick<PrDetail>(await api(prPath(repoId, n)), 'pr'),
  fix: (repoId: string, n: number, req: FixRequest) => api(`${prPath(repoId, n)}/fix`, req),
  openSession: (repoId: string, n: number, req: { instruction?: string; mode?: SessionMode }) =>
    api(`${prPath(repoId, n)}/open-session`, req),
  merge: (repoId: string, n: number, method: MergeMethod) => api(`${prPath(repoId, n)}/merge`, { method }),
  close: (repoId: string, n: number) => api(`${prPath(repoId, n)}/close`, {}),
  review: (repoId: string, n: number, event: PrReviewEvent, body: string) => api(`${prPath(repoId, n)}/review`, { event, body }),
  aiReview: (repoId: string, n: number, req: { post: boolean; note?: string; mode?: SessionMode }) => api(`${prPath(repoId, n)}/ai-review`, req),
  resolveConflicts: (repoId: string, n: number, req: { note?: string; mode?: SessionMode }) =>
    api(`${prPath(repoId, n)}/resolve-conflicts`, req),
  createPr: (sessionId: string, draft: boolean) => api(`/api/sessions/${enc(sessionId)}/create-pr`, { draft }),
  branches: async (repoId: string): Promise<BranchInfo[]> =>
    pick<BranchInfo[]>(await api(`/api/repos/${enc(repoId)}/branches`), 'branches') ?? [],
  cleanup: (repoId: string, names: string[]) => api(`/api/repos/${enc(repoId)}/branches/cleanup`, { names }),
};

/** レスポンスから起動 / 送信先のセッション id を取り出す({session} / {sessionId} のどちらでも) */
export function pickSessionId(r: any): string | null {
  if (!r) return null;
  const s = r.session ?? r.data?.session;
  if (s && typeof s.id === 'string') return s.id;
  const id = r.sessionId ?? r.data?.sessionId;
  return typeof id === 'string' ? id : null;
}

/** エラーを表示用の文字列にする */
export function errText(e: unknown, fallback = '失敗しました'): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

/** 409(状態の競合: 実行中 / 使用中 など)か */
export function isConflict(e: unknown): boolean {
  return e instanceof ApiError && e.status === 409;
}
