// フォルダの選択: パス入力欄 + 「参照…」。デスクトップ版(Electron)は Windows のフォルダ選択ダイアログ、
// ブラウザ / スマホは /api/fs/dirs を使ったアプリ内のフォルダブラウザを開く
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DirEntry } from '@cc-hub/shared';
import { api, errText } from '../api';
import { Spinner } from './RepoCommon';

interface DirList {
  path: string;
  parent: string | null;
  dirs: DirEntry[];
}

async function fetchDirs(path: string): Promise<DirList> {
  const r = await api<{ path?: string; parent?: string | null; dirs?: DirEntry[] }>(
    `/api/fs/dirs${path ? `?path=${encodeURIComponent(path)}` : ''}`,
  );
  return { path: r.path ?? path, parent: r.parent ?? null, dirs: r.dirs ?? [] };
}

/** parent の中に name のフォルダを作り、そのパスを返す */
export async function createFolder(parent: string, name: string): Promise<string> {
  const r = await api<{ path: string }>('/api/fs/mkdir', { parent, name });
  return r.path;
}

/** ひとつ上のフォルダ("D:\\a\\b" → "D:\\a"、"D:\\a" → "D:\\") */
export function parentDir(p: string): string {
  const t = p.trim().replace(/[\\/]+$/, '');
  const i = Math.max(t.lastIndexOf('\\'), t.lastIndexOf('/'));
  if (i < 0) return '';
  const up = t.slice(0, i);
  return /^[a-z]:$/i.test(up) ? `${up}\\` : up || '/';
}

const PARENT_KEY = 'cc-hub.newFolderParent';

/** 「新しいフォルダを作る」: 作る場所 + 名前 → 作ったフォルダを onCreated に渡す */
export function NewFolderRow({ guessParent, onCreated }: { guessParent: string; onCreated: (path: string) => void }) {
  const [open, setOpen] = useState(false);
  const [parent, setParent] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [made, setMade] = useState<string | null>(null);

  const start = () => {
    let saved = '';
    try {
      saved = localStorage.getItem(PARENT_KEY) ?? '';
    } catch {
      /* 使えない環境 */
    }
    setParent(saved || guessParent);
    setName('');
    setErr(null);
    setOpen(true);
  };

  const create = async () => {
    if (busy) return;
    if (!parent.trim()) return setErr('作る場所を選んでください');
    if (!name.trim()) return setErr('フォルダ名を入力してください');
    setBusy(true);
    setErr(null);
    try {
      const p = await createFolder(parent.trim(), name.trim());
      try {
        localStorage.setItem(PARENT_KEY, parent.trim());
      } catch {
        /* 使えない環境 */
      }
      onCreated(p);
      setMade(p);
      setOpen(false);
    } catch (e) {
      setErr(errText(e, 'フォルダを作れませんでした'));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <div className="nf-row">
        <button type="button" className="link-btn" onClick={start}>
          ＋ 新しいフォルダを作る
        </button>
        {made && <span className="muted small nf-made">作成しました: <span className="mono">{made}</span></span>}
      </div>
    );
  }
  return (
    <div className="nf-box">
      <div className="nf-head">
        <b>新しいフォルダを作る</b>
        <button type="button" className="btn sm ghost" onClick={() => setOpen(false)}>
          やめる
        </button>
      </div>
      <label className="nf-label">作る場所</label>
      <FolderInput value={parent} onChange={setParent} label="新しいフォルダを作る場所" />
      <label className="nf-label" htmlFor="nf-name">
        フォルダ名
      </label>
      <div className="nf-name">
        <input
          id="nf-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="例: my-new-app"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoFocus
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void create();
            }
          }}
        />
        <button type="button" className="btn primary" disabled={busy || !name.trim() || !parent.trim()} onClick={() => void create()}>
          {busy ? <Spinner /> : null}作成
        </button>
      </div>
      {parent.trim() && name.trim() && (
        <div className="muted small mono nf-preview">{`${parent.trim().replace(/[\\/]+$/, '')}${parent.includes('/') && !parent.includes('\\') ? '/' : '\\'}${name.trim()}`}</div>
      )}
      {err && <div className="form-error">{err}</div>}
    </div>
  );
}

/** "D:\WorkTree\shop-web" → [["D:\", "D:\"], ["WorkTree", "D:\WorkTree"], ["shop-web", "D:\WorkTree\shop-web"]] */
function crumbs(p: string): [string, string][] {
  const t = p.replace(/[\\/]+$/, '');
  if (!t) return [];
  const sep = t.includes('\\') || /^[a-z]:/i.test(t) ? '\\' : '/';
  const parts = t.split(/[\\/]+/);
  const out: [string, string][] = [];
  let acc = '';
  parts.forEach((part, i) => {
    if (i === 0) {
      acc = /^[a-z]:$/i.test(part) ? `${part}\\` : part === '' ? '/' : part;
      out.push([acc, acc]);
      return;
    }
    acc = acc.endsWith(sep) ? `${acc}${part}` : `${acc}${sep}${part}`;
    out.push([part, acc]);
  });
  return out;
}

/** 「参照…」: Electron のダイアログがあればそれ、なければアプリ内のブラウザ */
export function BrowseButton({
  value,
  onPick,
  className = 'btn',
}: {
  value: string;
  onPick: (path: string) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const browse = async () => {
    const native = window.ccHub?.pickFolder;
    if (native) {
      try {
        const p = await native();
        if (p) onPick(p);
        return;
      } catch {
        /* 失敗したらアプリ内のブラウザで */
      }
    }
    setOpen(true);
  };
  return (
    <>
      <button type="button" className={className} onClick={() => void browse()} title="フォルダを選ぶ">
        参照…
      </button>
      {open && (
        <FolderBrowserModal
          initial={value}
          onPick={(p) => {
            onPick(p);
            setOpen(false);
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** パスの入力欄 + 「参照…」 */
export function FolderInput({
  value,
  onChange,
  placeholder = 'C:\\Users\\yanor\\project',
  autoFocus,
  label,
  onEnter,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  autoFocus?: boolean;
  label?: string;
  onEnter?: () => void;
}) {
  return (
    <div className="folder-input">
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="mono"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        autoFocus={autoFocus}
        aria-label={label ?? 'フォルダのパス'}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && onEnter) {
            e.preventDefault();
            onEnter();
          }
        }}
      />
      <BrowseButton value={value} onPick={onChange} />
    </div>
  );
}

/** アプリ内のフォルダブラウザ(/api/fs/dirs)。ドライブとホームのショートカット / パンくず / 上へ / 絞り込み */
export function FolderBrowserModal({
  initial,
  onPick,
  onClose,
}: {
  initial?: string;
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  const [path, setPath] = useState<string>(initial?.trim() ?? '');
  const [data, setData] = useState<DirList | null>(null);
  const [roots, setRoots] = useState<DirEntry[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('');
  // 新しいフォルダ(null = 閉じている)
  const [mk, setMk] = useState<string | null>(null);
  const [mkErr, setMkErr] = useState<string | null>(null);
  const [mkBusy, setMkBusy] = useState(false);
  const mkOpen = useRef(false);
  mkOpen.current = mk !== null;

  // ドライブ / ホーム(ショートカット用)
  useEffect(() => {
    fetchDirs('')
      .then((r) => setRoots(r.dirs))
      .catch(() => setRoots([]));
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);
    fetchDirs(path)
      .then((r) => {
        if (!alive) return;
        setData(r);
        setFilter('');
      })
      .catch((e) => {
        if (!alive) return;
        setErr(errText(e, 'フォルダを読み込めませんでした'));
        // 最初に渡されたパスが無ければドライブ一覧から
        if (!data && path) setPath('');
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  // Esc はこのダイアログだけを閉じる(下のダイアログまで閉じないように捕捉段階で止める)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      // 新しいフォルダの入力中なら、それだけを閉じる
      if (mkOpen.current) {
        setMk(null);
        setMkErr(null);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const cur = data?.path ?? '';
  const list = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const dirs = data?.dirs ?? [];
    return q ? dirs.filter((d) => d.name.toLowerCase().includes(q)) : dirs;
  }, [data, filter]);

  const mkCreate = async () => {
    if (mk === null || !mk.trim() || !cur || mkBusy) return;
    setMkBusy(true);
    setMkErr(null);
    try {
      const p = await createFolder(cur, mk.trim());
      setMk(null);
      setPath(p); // 作ったフォルダの中へ移る
    } catch (e) {
      setMkErr(errText(e, 'フォルダを作れませんでした'));
    } finally {
      setMkBusy(false);
    }
  };

  return createPortal(
    <div className="modal-backdrop fb-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal fb-modal" role="dialog" aria-modal="true" aria-labelledby="fb-title">
        <div className="modal-head">
          <h2 id="fb-title">フォルダを選ぶ</h2>
          <button className="icon-btn" onClick={onClose} aria-label="閉じる">
            ✕
          </button>
        </div>
        <div className="modal-body fb-body">
          {roots.length > 0 && (
            <div className="fb-roots" aria-label="ドライブとホーム">
              {roots.map((r) => (
                <button
                  type="button"
                  key={r.path}
                  className={`chip ${cur === r.path ? 'on' : ''}`}
                  onClick={() => setPath(r.path)}
                  title={r.path}
                >
                  {/^[a-z]:\\?$/i.test(r.path) ? `◫ ${r.name}` : `⌂ ${r.name}`}
                </button>
              ))}
            </div>
          )}
          <div className="fb-nav">
            <button
              type="button"
              className="btn sm"
              disabled={!cur}
              onClick={() => setPath(data?.parent ?? '')}
              aria-label="ひとつ上のフォルダへ"
              title="ひとつ上へ"
            >
              ↑ 上へ
            </button>
            <nav className="fb-crumbs mono" aria-label="現在のフォルダ">
              {cur ? (
                crumbs(cur).map(([label, p], i, a) => (
                  <span key={p} className="fb-crumb">
                    {i > 0 && <span className="fb-sep" aria-hidden="true">›</span>}
                    {i === a.length - 1 ? (
                      <span className="fb-here" aria-current="location">
                        {label}
                      </span>
                    ) : (
                      <button type="button" className="link-btn" onClick={() => setPath(p)}>
                        {label}
                      </button>
                    )}
                  </span>
                ))
              ) : (
                <span className="muted">ドライブとホーム</span>
              )}
            </nav>
            <button
              type="button"
              className="btn sm fb-mk"
              disabled={!cur || mk !== null}
              onClick={() => {
                setMk('');
                setMkErr(null);
              }}
              title={cur ? `${cur} の中に新しいフォルダを作る` : 'フォルダを開いてから作れます'}
            >
              ＋ 新しいフォルダ
            </button>
          </div>
          {mk !== null && (
            <div className="fb-mkdir">
              <input
                value={mk}
                onChange={(e) => setMk(e.target.value)}
                placeholder="新しいフォルダの名前"
                aria-label="新しいフォルダの名前"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void mkCreate();
                  }
                }}
              />
              <button type="button" className="btn sm primary" disabled={!mk.trim() || mkBusy} onClick={() => void mkCreate()}>
                {mkBusy ? <Spinner /> : null}作成
              </button>
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => {
                  setMk(null);
                  setMkErr(null);
                }}
              >
                やめる
              </button>
            </div>
          )}
          {mkErr && <div className="form-error">{mkErr}</div>}
          <input
            className="fb-filter"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="このフォルダ内を絞り込み"
            aria-label="フォルダ名で絞り込み"
          />
          <div className="fb-list" role="list">
            {loading && !data ? (
              <div className="empty">
                <Spinner /> 読み込み中…
              </div>
            ) : err ? (
              <div className="form-error">{err}</div>
            ) : list.length === 0 ? (
              <div className="empty">{filter ? '一致するフォルダがありません' : 'サブフォルダはありません'}</div>
            ) : (
              list.map((d) => (
                <div key={d.path} className="fb-row" role="listitem">
                  <button type="button" className="fb-open" onClick={() => setPath(d.path)} title={`${d.path} を開く`}>
                    <span className="fb-ico" aria-hidden="true">
                      ▸
                    </span>
                    <span className="fb-name">{d.name}</span>
                    {d.isGitRepo && <span className="fb-badge git">Git</span>}
                    {d.hasClaude && <span className="fb-badge claude">Claude</span>}
                  </button>
                  <button type="button" className="btn sm ghost" onClick={() => onPick(d.path)} aria-label={`${d.name} を選ぶ`}>
                    選ぶ
                  </button>
                </div>
              ))
            )}
          </div>
          <div className="modal-foot">
            <span className="fb-cur mono muted" title={cur}>
              {cur || '—'}
            </span>
            <button type="button" className="btn" onClick={onClose}>
              キャンセル
            </button>
            <button type="button" className="btn primary" disabled={!cur} onClick={() => onPick(cur)}>
              このフォルダを選ぶ
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
