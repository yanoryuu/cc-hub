// 新規セッションダイアログ(プロジェクトから(worktree)/ フォルダで直接 / 履歴から再開)
import { useEffect, useMemo, useRef, useState } from 'react';
import type { HistoryEntry, SessionDraft, SessionInfo, SessionMode, StartSessionRequest } from '@cc-hub/shared';
import { DEFAULT_SESSION_MODEL, isSessionModel, SESSION_MODELS } from '@cc-hub/shared';
import { useModes } from '../modes';
import { api, draftApi, errText, pick, repoApi, sessionApi } from '../api';
import { useHub } from '../store';
import { fmtAgo, fmtDate, projectLabel } from '../util';
import { matchQuery, useProjectCatalog, useRecentProjects } from '../home';
import { normPath } from '../project';
import { FolderInput, NewFolderRow, parentDir } from './FolderPicker';
import { KIND_LABEL, poolCounts, useRepoList, useWorktreesByRepo } from '../repo';
import { Spinner } from './RepoCommon';
import { fileToBase64 } from '../composer';

type Tab = 'repo' | 'folder' | 'history';

export function NewSessionDialog() {
  const open = useHub((s) => s.newSessionOpen);
  const setOpen = useHub((s) => s.setNewSessionOpen);
  if (!open) return null;
  return <Dialog onClose={() => setOpen(false)} />;
}

/** モード(設定 → モード で編集)。モデルを決めているモードは、選んだときにモデルもそれに合わせる */
function ModeSeg({ mode, setMode, setModel }: { mode: SessionMode; setMode: (m: SessionMode) => void; setModel: (m: string) => void }) {
  const modes = useModes();
  const cur = modes.find((m) => m.id === mode);
  return (
    <div className="field">
      <span>モード</span>
      <div className="seg small mode-seg" role="radiogroup" aria-label="モード">
        {modes.map((m) => (
          <button
            type="button"
            role="radio"
            aria-checked={mode === m.id}
            key={m.id}
            className={mode === m.id ? 'on' : ''}
            title={m.description}
            onClick={() => {
              setMode(m.id);
              if (m.model) setModel(m.model);
            }}
          >
            {m.label}
          </button>
        ))}
      </div>
      {cur ? (
        cur.description && <span className="hint">{cur.description}</span>
      ) : (
        <span className="hint warn-text">このモードは設定から消されています。別のモードを選んでください</span>
      )}
    </div>
  );
}

/** 指示欄の案内(モードごと) */
function instructionHint(mode: SessionMode, fallback: string): string {
  if (mode === 'commander') return '/commander に渡す指示(例: ログイン後のリダイレクトを直して)';
  if (mode === 'review') return '見直す対象(空なら今の変更。PR 番号や観点も書けます)';
  if (mode === 'fix') return '不具合の内容(例: 保存ボタンを押しても保存されない)';
  if (mode === 'marketing') return '依頼(例: ストアページを ASO の観点で点検して)';
  return fallback;
}

/** 起動するモデル(既定は Opus) */
function ModelSeg({ model, setModel }: { model: string; setModel: (m: string) => void }) {
  return (
    <div className="field">
      <span>モデル</span>
      <div className="seg small" role="radiogroup" aria-label="モデル">
        {SESSION_MODELS.map((m) => (
          <button type="button" role="radio" aria-checked={model === m.id} key={m.id} className={model === m.id ? 'on' : ''} onClick={() => setModel(m.id)}>
            {m.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** 下書きのモデル(無い・古い値なら既定) */
const draftModel = (d: SessionDraft | null): string => (d && isSessionModel(d.model) ? d.model : DEFAULT_SESSION_MODEL);

function Dialog({ onClose }: { onClose: () => void }) {
  // 指定が無ければ、開いている管理画面のプロジェクトを最初から選んでおく
  const [{ presetRepo, presetCwd }] = useState(() => {
    const st = useHub.getState();
    if (st.newSessionRepo || st.newSessionCwd) return { presetRepo: st.newSessionRepo, presetCwd: st.newSessionCwd };
    if (st.deskView === 'project' || st.mobileProject) {
      return { presetRepo: st.project?.repoId ?? null, presetCwd: st.project?.repoId ? null : st.project?.cwd ?? null };
    }
    return { presetRepo: null, presetCwd: null };
  });
  const repos = useRepoList();
  const readyRepos = repos.filter((r) => r.status === 'ready');
  // 管理画面の「+ セッション」(フォルダ)から開いたときは「フォルダを指定」をそのパスで
  const [tab, setTab] = useState<Tab>(() => (presetCwd ? 'folder' : presetRepo || readyRepos.length > 0 ? 'repo' : 'folder'));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /** 「自動で止めない」(起動後にセッションへ設定する) */
  const [keep, setKeep] = useState(false);
  // 下書き: 一覧(デーモンに保存)・開いている下書き・フォームの作り直し用のキー
  const [drafts, setDrafts] = useState<SessionDraft[] | null>(null);
  const [draft, setDraft] = useState<SessionDraft | null>(null);
  const [formKey, setFormKey] = useState(0);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  /** 今のフォームの内容を返す関数(タブが登録する)と、最後に保存した内容 */
  const fieldsRef = useRef<(() => DraftFields) | null>(null);
  const savedRef = useRef<string>('');
  const startedRef = useRef(false);

  useEffect(() => {
    draftApi
      .list()
      .then((r) => setDrafts(r.drafts ?? []))
      .catch(() => setDrafts([]));
  }, []);

  const saveDraft = async (silent = false): Promise<void> => {
    const f = fieldsRef.current?.();
    if (!f || !(f.instruction.trim() || f.name.trim() || f.branchSlug.trim())) {
      if (!silent) setErr('指示を入力してから保存してください');
      return;
    }
    const sig = JSON.stringify(f);
    if (silent && sig === savedRef.current) return;
    try {
      const r = await draftApi.put(draft?.id ?? null, f);
      const d = r.draft;
      if (d) {
        setDraft(d);
        setDrafts((list) => [d, ...(list ?? []).filter((x) => x.id !== d.id)]);
      }
      savedRef.current = sig;
      if (!silent) {
        setErr(null);
        setSavedNote('下書きに保存しました(どの端末からでも開けます)');
      }
    } catch (e) {
      if (!silent) setErr(errText(e, '下書きを保存できませんでした'));
    }
  };

  // 閉じるとき、書きかけの指示があれば下書きに残す(起動した場合は残さない)
  const close = () => {
    if (!startedRef.current) void saveDraft(true);
    onClose();
  };

  const loadDraft = (d: SessionDraft) => {
    setDraft(d);
    setTab(d.kind);
    setErr(null);
    setSavedNote(null);
    savedRef.current = JSON.stringify(toFields(d));
    setFormKey((k) => k + 1);
  };

  const removeDraft = async (d: SessionDraft) => {
    if (!window.confirm('この下書きを削除しますか?')) return;
    try {
      await draftApi.remove(d.id);
      setDrafts((list) => (list ?? []).filter((x) => x.id !== d.id));
      if (draft?.id === d.id) setDraft(null);
    } catch (e) {
      setErr(errText(e, '下書きを削除できませんでした'));
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const start = async (req: StartSessionRequest) => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api('/api/sessions', req);
      const s = pick<SessionInfo>(r, 'session');
      const st = useHub.getState();
      if (s && s.id) {
        st.upsertSession(s);
        st.open(s.id);
        if (keep) void sessionApi.keep(s.id, true).catch(() => {});
      }
      startedRef.current = true;
      // 下書きから起動したら、その下書きは消す
      if (draft) void draftApi.remove(draft.id).catch(() => {});
      onClose();
    } catch (e) {
      setErr(errText(e, '起動に失敗しました'));
    } finally {
      setBusy(false);
    }
  };

  const tabBtn = (t: Tab, label: string) => (
    <button
      role="tab"
      aria-selected={tab === t}
      className={tab === t ? 'on' : ''}
      onClick={() => {
        setTab(t);
        setErr(null);
        setSavedNote(null);
      }}
    >
      {label}
    </button>
  );

  const tabProps = {
    busy,
    keep,
    setKeep,
    err,
    setErr: (e: string | null) => {
      setErr(e);
      if (e) setSavedNote(null);
    },
    start,
    onClose: close,
    fieldsRef,
    onSaveDraft: () => void saveDraft(),
    savedNote,
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="ns-title">
        <div className="modal-head">
          <h2 id="ns-title">新規セッション</h2>
          <button className="icon-btn" onClick={close} aria-label="閉じる">
            ✕
          </button>
        </div>
        {drafts && drafts.length > 0 && tab !== 'history' && (
          <DraftList drafts={drafts} current={draft} onLoad={loadDraft} onRemove={(d) => void removeDraft(d)} />
        )}
        <div className="seg ns-tabs" role="tablist" aria-label="始め方">
          {tabBtn('repo', 'プロジェクトから(worktree)')}
          {tabBtn('folder', 'フォルダで直接')}
          {tabBtn('history', '履歴から再開')}
        </div>

        {tab === 'repo' ? (
          <RepoTab
            key={`r${formKey}`}
            preset={draft?.kind === 'repo' ? draft.repoId : presetRepo}
            draft={draft?.kind === 'repo' ? draft : null}
            {...tabProps}
          />
        ) : tab === 'folder' ? (
          <FolderTab
            key={`f${formKey}`}
            preset={draft?.kind === 'folder' ? draft.cwd : presetCwd}
            draft={draft?.kind === 'folder' ? draft : null}
            {...tabProps}
          />
        ) : (
          <HistoryTab onClose={close} />
        )}
      </div>
    </div>
  );
}

interface TabProps {
  busy: boolean;
  err: string | null;
  setErr: (e: string | null) => void;
  start: (req: StartSessionRequest) => Promise<void>;
  onClose: () => void;
  /** 下書き: 開いた下書き(フォームの初期値)・今の内容を返す関数の登録先・保存 */
  draft: SessionDraft | null;
  fieldsRef: React.MutableRefObject<(() => DraftFields) | null>;
  onSaveDraft: () => void;
  savedNote: string | null;
  keep: boolean;
  setKeep: (v: boolean) => void;
}

// ---------------------------------------------------------------- 最初の指示に付けるファイル

const START_ATTACH_MAX = 5;
const START_ATTACH_BYTES = 10 * 1024 * 1024;

/** 貼り付けた画像などは名前が "image.png" だけなので、時刻を付けて区別する */
function fileName(f: File): string {
  return f.name || `file.${(f.type.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '')}`;
}

/** 選んだファイルを足す(数と大きさを確かめる)。だめならエラー文を返す */
function addFiles(cur: File[], add: File[]): { files: File[]; err: string | null } {
  let err: string | null = null;
  const out = [...cur];
  for (const f of add) {
    if (f.size > START_ATTACH_BYTES) {
      err = `${fileName(f)} は 10MB を超えているので添付できません`;
      continue;
    }
    if (out.length >= START_ATTACH_MAX) {
      err = `添付は ${START_ATTACH_MAX} 個までです`;
      break;
    }
    out.push(f);
  }
  return { files: out, err };
}

/** 起動リクエストに添付を入れる */
async function withFiles(req: StartSessionRequest, files: File[]): Promise<StartSessionRequest> {
  if (!files.length) return req;
  const attachments = await Promise.all(
    files.map(async (f) => ({ name: fileName(f), mime: f.type || 'application/octet-stream', dataBase64: await fileToBase64(f) })),
  );
  return { ...req, attachments };
}

/** 添付の欄(ボタン・一覧)。指示欄への貼り付け・ドロップは onPasteFiles で受ける */
function StartAttach({ files, setFiles, setErr }: { files: File[]; setFiles: (f: File[]) => void; setErr: (e: string | null) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <div className="field ns-attach">
      <span>添付(任意)</span>
      <div className="ns-attach-row">
        <button type="button" className="btn sm" onClick={() => inputRef.current?.click()} disabled={files.length >= START_ATTACH_MAX}>
          📎 ファイルを選ぶ
        </button>
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          accept="image/*,text/*,.md,.markdown,.txt,.log,.csv,.tsv,.json,.yaml,.yml,.toml,.xml,.html,.pdf,.zip"
          onChange={(e) => {
            const r = addFiles(files, Array.from(e.target.files ?? []));
            setFiles(r.files);
            setErr(r.err);
            e.target.value = '';
          }}
        />
        {files.map((f, i) => (
          <span key={`${f.name}-${i}`} className="chip static ns-attach-chip" title={`${fileName(f)}(${Math.ceil(f.size / 1024)} KB)`}>
            {fileName(f)}
            <button type="button" className="icon-btn" aria-label={`${fileName(f)} を外す`} onClick={() => setFiles(files.filter((_, j) => j !== i))}>
              ×
            </button>
          </span>
        ))}
      </div>
      <span className="hint">画像・テキスト(.md など)・PDF・zip。{START_ATTACH_MAX} 個・各 10MB まで。指示欄への貼り付けやドロップでも足せます(下書きには残りません)</span>
    </div>
  );
}

/** 指示欄に貼り付け・ドロップされたファイルを添付にする */
function fileHandlers(files: File[], setFiles: (f: File[]) => void, setErr: (e: string | null) => void) {
  const take = (list: FileList | null | undefined, e: React.SyntheticEvent) => {
    const add = Array.from(list ?? []);
    if (!add.length) return;
    e.preventDefault();
    const r = addFiles(files, add);
    setFiles(r.files);
    setErr(r.err);
  };
  return {
    onPaste: (e: React.ClipboardEvent) => take(e.clipboardData?.files, e),
    onDragOver: (e: React.DragEvent) => {
      if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
    },
    onDrop: (e: React.DragEvent) => take(e.dataTransfer?.files, e),
  };
}

/** 「自動で止めない」(設定の「使っていないセッションを自動で止める」の対象から外す) */
function KeepCheck({ keep, setKeep }: { keep: boolean; setKeep: (v: boolean) => void }) {
  return (
    <label className="check-inline" title="何時間使っていなくても、このセッションは自動で止めません(あとからセッションの詳細でも変えられます)">
      <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
      自動で止めない
    </label>
  );
}

type DraftFields = Omit<SessionDraft, 'id' | 'updatedAt'>;

function toFields(d: SessionDraft): DraftFields {
  const { id: _id, updatedAt: _u, ...f } = d;
  return f;
}

/** 下書きの見出し(指示の 1 行目) */
function draftLabel(d: SessionDraft): string {
  const line = d.instruction
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  return line || d.name || (d.branchSlug ? `feat/${d.branchSlug}` : '(無題)');
}

/** 下書きの一覧(開く / 削除) */
function DraftList({
  drafts,
  current,
  onLoad,
  onRemove,
}: {
  drafts: SessionDraft[];
  current: SessionDraft | null;
  onLoad: (d: SessionDraft) => void;
  onRemove: (d: SessionDraft) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="ns-drafts">
      <button type="button" className="ns-drafts-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> 下書き <span className="count-pill">{drafts.length}</span>
        {current && <span className="muted small ns-drafts-cur">「{draftLabel(current)}」を編集中</span>}
      </button>
      {open && (
        <ul className="ns-draft-list">
          {drafts.map((d) => (
            <li key={d.id} className={`ns-draft ${current?.id === d.id ? 'on' : ''}`}>
              <button
                type="button"
                className="ns-draft-open"
                onClick={() => {
                  onLoad(d);
                  setOpen(false);
                }}
                title={d.instruction}
              >
                <span className="ns-draft-title">{draftLabel(d)}</span>
                <span className="ns-draft-sub muted small">
                  {d.kind === 'repo' ? (d.repoId ?? 'プロジェクト未選択') : d.cwd ? projectLabel(d.cwd) : 'フォルダ未選択'} · {d.mode} · {SESSION_MODELS.find((m) => m.id === draftModel(d))?.label} ·{' '}
                  {fmtAgo(d.updatedAt)}
                </span>
              </button>
              <button type="button" className="icon-btn" onClick={() => onRemove(d)} aria-label="この下書きを削除" title="削除">
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** フッター左: 下書きに保存 */
function DraftButton({ onSaveDraft, busy }: { onSaveDraft: () => void; busy: boolean }) {
  return (
    <button
      type="button"
      className="btn ghost ns-draft-save"
      onClick={onSaveDraft}
      disabled={busy}
      title="指示などを下書きに保存します(閉じたときも自動で残ります)。どの端末からでも開けます"
    >
      下書きに保存
    </button>
  );
}

// ---------------------------------------------------------------- リポジトリから

function RepoTab({ preset, busy, err, setErr, start, onClose, draft, fieldsRef, onSaveDraft, savedNote, keep, setKeep }: TabProps & { preset: string | null }) {
  const repos = useRepoList();
  const wtByRepo = useWorktreesByRepo();
  const openRepos = useHub((s) => s.openRepos);
  const ready = repos.filter((r) => r.status === 'ready');
  const [q, setQ] = useState('');
  const [repoId, setRepoId] = useState<string>(() => {
    if (preset && ready.some((r) => r.id === preset)) return preset;
    // 選択中のセッションと同じリポジトリを優先
    const st = useHub.getState();
    const cur = st.selectedId ? st.sessions[st.selectedId]?.repoId : null;
    if (cur && ready.some((r) => r.id === cur)) return cur;
    return ready[0]?.id ?? '';
  });
  const [mode, setMode] = useState<SessionMode>(draft?.mode ?? 'commander');
  const [model, setModel] = useState(() => draftModel(draft));
  const [instruction, setInstruction] = useState(draft?.instruction ?? '');
  const [name, setName] = useState(draft?.name ?? '');
  const [slug, setSlug] = useState(draft?.branchSlug ?? '');
  const [slugEdited, setSlugEdited] = useState(!!draft?.branchSlug);
  const [files, setFiles] = useState<File[]>([]);
  // 下書き用に今の内容を渡す(ブランチ名は自分で編集したときだけ残す)
  fieldsRef.current = () => ({ kind: 'repo', repoId: repoId || null, cwd: null, instruction, name, branchSlug: slugEdited ? slug.trim() : '', mode, model });
  const [slugLoading, setSlugLoading] = useState(false);
  /** 候補の取得待ち(入力直後〜応答まで)。この間に起動したら slug は送らずデーモンに任せる */
  const [slugPending, setSlugPending] = useState(false);
  const seq = useRef(0);

  // 指示の入力が止まって 800ms 後にブランチ名の候補を取る(ユーザーが編集したら上書きしない)
  useEffect(() => {
    if (slugEdited) return;
    const text = instruction.trim();
    const my = ++seq.current;
    if (!text) {
      setSlug('');
      setSlugPending(false);
      setSlugLoading(false);
      return;
    }
    setSlugPending(true);
    const t = setTimeout(() => {
      setSlugLoading(true);
      repoApi
        .slug(text)
        .then((r) => {
          if (my !== seq.current) return;
          const v = pick<string>(r, 'slug');
          if (typeof v === 'string') setSlug(v.replace(/^feat\//, ''));
        })
        .catch(() => {
          /* 候補が取れなくても起動はできる(デーモンが生成する) */
        })
        .finally(() => {
          if (my !== seq.current) return;
          setSlugLoading(false);
          setSlugPending(false);
        });
    }, 800);
    return () => clearTimeout(t);
  }, [instruction, slugEdited]);

  if (ready.length === 0) {
    const preparing = repos.filter((r) => r.status === 'cloning');
    return (
      <div className="modal-body">
        <div className="rp-empty in-modal">
          {preparing.length > 0 ? (
            <p>
              <Spinner /> {preparing.map((r) => r.name).join(', ')} をクローンしています。完了するとここから起動できます。
            </p>
          ) : (
            <p>利用できるリポジトリがありません。</p>
          )}
          <button
            className="btn primary"
            onClick={() => {
              onClose();
              openRepos({ page: 'register' });
            }}
          >
            + リポジトリを登録
          </button>
        </div>
      </div>
    );
  }

  const repo = ready.find((r) => r.id === repoId) ?? ready[0];
  const counts = poolCounts(wtByRepo[repo.id] ?? []);
  const slugClean = slug.trim().replace(/^feat\//, '');
  const slugInvalid = slugClean !== '' && !/^[a-z0-9][a-z0-9._/-]*$/i.test(slugClean);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const text = instruction.trim();
    if (!text && !slugClean) {
      setErr('指示を入力してください(ブランチ名の生成にも使います)');
      return;
    }
    if (slugInvalid) {
      setErr('ブランチ名は英数字と - _ . / だけにしてください');
      return;
    }
    const req: StartSessionRequest = { cwd: '', repoId: repo.id, mode, model };
    if (text) req.instruction = text;
    if (name.trim()) req.name = name.trim();
    // ユーザーが編集した値か、取得済みの候補があるときだけ送る(取得待ちならデーモンに生成を任せる)
    if (slugClean && (slugEdited || !slugPending)) req.branchSlug = slugClean;
    void withFiles(req, files)
      .then(start)
      .catch((er: unknown) => setErr(errText(er, 'ファイルを読み込めませんでした')));
  };

  return (
    <form className="modal-body form" onSubmit={submit}>
      <div className="field">
        <span className="ns-step">
          <b>1</b> プロジェクトを選ぶ
          <span className="muted small">(登録リポジトリ。空いている worktree で始めるので並行作業できます)</span>
        </span>
        {ready.length > 4 && (
          <input
            type="search"
            className="ns-search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="リポジトリを検索"
            aria-label="リポジトリを検索"
          />
        )}
        <div className="repo-pick ns-pick" role="radiogroup" aria-label="リポジトリ">
          {ready.filter((r) => r.id === repo.id || matchQuery(q, r.id, r.baseDir)).map((r) => {
            const c = poolCounts(wtByRepo[r.id] ?? []);
            return (
              <button
                type="button"
                role="radio"
                aria-checked={r.id === repo.id}
                key={r.id}
                className={`repo-opt ${r.id === repo.id ? 'on' : ''}`}
                onClick={() => setRepoId(r.id)}
                title={r.id}
              >
                <span className="repo-opt-name">
                  {r.name} <span className="muted small">{r.owner}</span>
                </span>
                <span className="repo-opt-sub">
                  {KIND_LABEL[r.kind]} · 待機 <b className={c.idle === 0 ? 'zero' : ''}>{c.idle}</b>
                  {c.preparing > 0 && ` · 準備中 ${c.preparing}`}
                </span>
              </button>
            );
          })}
        </div>
        <span className="hint">
          フォルダでそのまま始めるなら「フォルダで直接」、新しいリポジトリは{' '}
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              onClose();
              openRepos({ page: 'register' });
            }}
          >
            GitHub のリポジトリを追加
          </button>
        </span>
        {counts.idle === 0 ? (
          <span className="pool-warn">
            待機中の worktree がありません。作成してから起動します
            {counts.preparing > 0 ? `(準備中 ${counts.preparing} 本)` : ''}
          </span>
        ) : (
          <span className="hint">
            待機中の worktree {counts.idle} 本 — すぐに起動できます(<span className="mono">origin/{repo.defaultBranch}</span> から)
          </span>
        )}
        {repo.error && <span className="pool-warn">⚠ {repo.error}</span>}
      </div>
      <label className="field">
        <span className="ns-step">
          <b>2</b> 指示
        </span>
        <textarea
          rows={4}
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          {...fileHandlers(files, setFiles, setErr)}
          placeholder={instructionHint(mode, '最初のプロンプト')}
        />
      </label>
      <StartAttach files={files} setFiles={setFiles} setErr={setErr} />
      <div className="field">
        <span>ブランチ</span>
        <div className="branch-input">
          <span className="branch-prefix mono">feat/</span>
          <input
            className="mono"
            value={slug}
            onChange={(e) => {
              const v = e.target.value;
              setSlug(v);
              setSlugEdited(v.trim() !== '');
            }}
            placeholder={slugLoading ? '候補を生成中…' : '指示から自動生成'}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label="ブランチ名(feat/ の後ろ)"
          />
          {slugLoading && <Spinner label="ブランチ名を生成中" />}
        </div>
        <span className={`hint ${slugInvalid ? 'warn-text' : ''}`}>
          {slugInvalid
            ? '英数字と - _ . / だけにしてください'
            : slugEdited
              ? '編集した名前を使います(空にすると自動生成に戻ります)'
              : '指示の入力が止まると候補を出します。編集もできます'}
        </span>
      </div>
      <ModeSeg mode={mode} setMode={setMode} setModel={setModel} />
      <ModelSeg model={model} setModel={setModel} />
      <KeepCheck keep={keep} setKeep={setKeep} />
      <label className="field">
        <span>名前(任意)</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="省略時はブランチ名" />
      </label>
      {err && <div className="form-error">{err}</div>}
      {savedNote && !err && <div className="form-ok">{savedNote}</div>}
      <div className="modal-foot">
        <DraftButton onSaveDraft={onSaveDraft} busy={busy} />
        <button type="button" className="btn" onClick={onClose}>
          キャンセル
        </button>
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? '起動中…' : counts.idle === 0 ? '作成して起動' : '起動'}
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- フォルダで直接

function FolderTab({ preset, busy, err, setErr, start, onClose, draft, fieldsRef, onSaveDraft, savedNote, keep, setKeep }: TabProps & { preset: string | null }) {
  const cat = useProjectCatalog();
  const recent = useRecentProjects();
  const [cwd, setCwd] = useState(preset ?? '');
  const [q, setQ] = useState('');
  const [mode, setMode] = useState<SessionMode>(draft?.mode ?? 'commander');
  const [model, setModel] = useState(() => draftModel(draft));
  const [name, setName] = useState(draft?.name ?? '');
  const [instruction, setInstruction] = useState(draft?.instruction ?? '');
  const [files, setFiles] = useState<File[]>([]);
  fieldsRef.current = () => ({ kind: 'folder', repoId: null, cwd: cwd.trim() || null, instruction, name, branchSlug: '', mode, model });

  // 候補: ホームのフォルダ(セッションのあるフォルダ + 最近のプロジェクト)。先頭を自動選択はしない
  // (意図しない実プロジェクトで起動してしまうのを防ぐ)
  const options = useMemo(() => {
    const seen = new Set<string>();
    const out: { path: string; last: number; active: number }[] = [];
    const add = (p: string, last: number, active: number) => {
      const k = normPath(p);
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ path: p, last, active });
    };
    for (const f of cat.folders) add(f.path, f.lastActivity, f.active.length);
    for (const p of recent ?? []) add(p.path, p.lastUsed, 0);
    return out.filter((o) => matchQuery(q, o.path)).slice(0, 20);
  }, [cat.folders, recent, q]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const c = cwd.trim();
    if (!c) {
      setErr('作業ディレクトリを指定してください');
      return;
    }
    const req: StartSessionRequest = { cwd: c, mode, model };
    if (name.trim()) req.name = name.trim();
    if (instruction.trim()) req.instruction = instruction.trim();
    void withFiles(req, files)
      .then(start)
      .catch((er: unknown) => setErr(errText(er, 'ファイルを読み込めませんでした')));
  };

  return (
    <form className="modal-body form" onSubmit={submit}>
      <div className="field">
        <span className="ns-step">
          <b>1</b> フォルダを選ぶ
          <span className="muted small">(worktree は使わず、このフォルダで直接動きます)</span>
        </span>
        <FolderInput value={cwd} onChange={setCwd} label="作業ディレクトリ" />
        <NewFolderRow
          guessParent={cwd.trim() ? parentDir(cwd) : options[0] ? parentDir(options[0].path) : ''}
          onCreated={(p) => {
            setCwd(p);
            setErr(null);
          }}
        />
        <input
          type="search"
          className="ns-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="最近のフォルダを検索"
          aria-label="最近のフォルダを検索"
        />
        <div className="ns-folders" role="radiogroup" aria-label="最近のフォルダ">
          {recent === null && options.length === 0 ? (
            <span className="muted small">読み込み中…</span>
          ) : options.length === 0 ? (
            <span className="muted small">{q ? '一致するフォルダがありません' : '最近のフォルダはありません。「参照…」から選べます'}</span>
          ) : (
            options.map((o) => {
              const on = normPath(cwd) === normPath(o.path);
              return (
                <button
                  type="button"
                  role="radio"
                  aria-checked={on}
                  key={o.path}
                  className={`of-row ${on ? 'on' : ''}`}
                  onClick={() => setCwd(o.path)}
                  title={o.path}
                >
                  <span className="of-name">{projectLabel(o.path)}</span>
                  <span className="of-path mono">{o.path}</span>
                  <span className="of-time muted">
                    {o.active > 0 ? `${o.active} 件動作中 · ` : ''}
                    {o.last ? fmtAgo(o.last) : ''}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
      <label className="field">
        <span className="ns-step">
          <b>2</b> 指示
        </span>
        <textarea
          rows={3}
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          {...fileHandlers(files, setFiles, setErr)}
          placeholder={instructionHint(mode, '最初のプロンプト(任意)')}
        />
      </label>
      <StartAttach files={files} setFiles={setFiles} setErr={setErr} />
      <ModeSeg mode={mode} setMode={setMode} setModel={setModel} />
      <ModelSeg model={model} setModel={setModel} />
      <KeepCheck keep={keep} setKeep={setKeep} />
      <label className="field">
        <span>名前(任意)</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="例: login-fix" />
      </label>
      {err && <div className="form-error">{err}</div>}
      {savedNote && !err && <div className="form-ok">{savedNote}</div>}
      <div className="modal-foot">
        <DraftButton onSaveDraft={onSaveDraft} busy={busy} />
        <button type="button" className="btn" onClick={onClose}>
          キャンセル
        </button>
        <button type="submit" className="btn primary" disabled={busy || !cwd.trim()}>
          {busy ? '起動中…' : '起動'}
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- 履歴から再開(最近の数件 + 履歴画面へのリンク)

function HistoryTab({ onClose }: { onClose: () => void }) {
  const [history, setHistory] = useState<HistoryEntry[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const setTopView = useHub((s) => s.setTopView);
  useEffect(() => {
    api('/api/history?limit=8')
      .then((r) => setHistory(pick<HistoryEntry[]>(r, 'sessions') ?? []))
      .catch(() => setHistory([]));
  }, []);
  const resume = async (h: HistoryEntry) => {
    setBusy(h.id);
    setErr(null);
    try {
      const r = await api(`/api/history/${encodeURIComponent(h.id)}/open`, { target: 'hub' });
      const s = pick<SessionInfo>(r, 'session');
      const st = useHub.getState();
      if (s && s.id) {
        st.upsertSession(s);
        st.open(s.id);
      }
      onClose();
    } catch (e) {
      setErr(errText(e, '再開できませんでした'));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="modal-body">
      <div className="ns-hist-head">
        <span className="muted small">最近の会話(タップで CC Hub で再開)</span>
        <button
          className="btn sm"
          onClick={() => {
            onClose();
            setTopView('history');
          }}
        >
          すべての履歴を見る →
        </button>
      </div>
      {history === null ? (
        <div className="empty">読み込み中…</div>
      ) : history.length === 0 ? (
        <div className="empty">履歴がありません</div>
      ) : (
        <div className="hist-list">
          {history.map((h) => (
            <button key={h.id} className="hist-item" disabled={!!busy} onClick={() => void resume(h)}>
              <span className="hist-title">{busy === h.id ? '再開中…' : h.title || '(無題)'}</span>
              <span className="hist-sub">
                <span className="chip static">{projectLabel(h.cwd)}</span>
                {fmtDate(h.mtime)}
              </span>
            </button>
          ))}
        </div>
      )}
      {err && <div className="form-error">{err}</div>}
    </div>
  );
}
