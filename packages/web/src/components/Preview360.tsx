// 360 度の映像のプレビュー: Claude が MCP の preview_360 で送った映像を、セッションの画面の帯から開いて見回す。
// メディアの一覧(全画面の表示)からも「360°」で開ける
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Preview360, SessionInfo } from '@cc-hub/shared';
import { mediaRawUrl } from '../media';
import { readLocal, writeLocal } from '../util';
import type { PanoHandle } from '../pano360';

export interface PanoSource {
  sessionId: string;
  path: string;
  kind: 'video' | 'image';
  title: string;
}

/** スマホは軽い版(lightPath)があればそちらを使う */
export function panoSource(sessionId: string, p: Preview360, mobile: boolean): PanoSource {
  return { sessionId, path: mobile && p.lightPath ? p.lightPath : p.path, kind: p.kind, title: p.title };
}

const SEEK_STEP = 5;

function fmtTime(s: number): string {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
}

/** 全画面の 360 度ビューアー(Esc で閉じる / Space で再生・一時停止 / ← → で 5 秒) */
export function Pano360Viewer({ src, onClose }: { src: PanoSource; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const media = useRef<HTMLVideoElement | HTMLImageElement | null>(null);
  const handle = useRef<PanoHandle | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [dur, setDur] = useState(0);
  const url = mediaRawUrl(src.sessionId, src.path);
  const video = src.kind === 'video';

  useEffect(() => {
    let alive = true;
    const el = video ? document.createElement('video') : new Image();
    media.current = el;
    if (el instanceof HTMLVideoElement) {
      el.playsInline = true;
      el.preload = 'auto';
      el.addEventListener('loadedmetadata', () => setDur(el.duration));
      el.addEventListener('timeupdate', () => setTime(el.currentTime));
      el.addEventListener('play', () => setPlaying(true));
      el.addEventListener('pause', () => setPlaying(false));
      el.addEventListener('ended', () => setPlaying(false));
      el.addEventListener('error', () => alive && setErr('この動画は、このブラウザでは再生できませんでした(H.265 に対応していない端末では、H.264 の mp4 にすると再生できます)'));
    } else {
      el.addEventListener('error', () => alive && setErr('画像を読み込めませんでした'));
    }
    const start = () => {
      if (!alive || !box.current || handle.current) return;
      import('../pano360')
        .then(({ createPano }) => {
          if (!alive || !box.current) return;
          handle.current = createPano(box.current, el);
          setReady(true);
        })
        .catch(() => alive && setErr('360 度の表示を準備できませんでした'));
    };
    if (el instanceof HTMLVideoElement) el.addEventListener('loadeddata', start, { once: true });
    else el.addEventListener('load', start, { once: true });
    el.src = url;
    return () => {
      alive = false;
      handle.current?.dispose();
      handle.current = null;
      if (el instanceof HTMLVideoElement) {
        el.pause();
        el.removeAttribute('src');
        el.load();
      }
      media.current = null;
    };
  }, [url, video]);

  const toggle = () => {
    const v = media.current;
    if (!(v instanceof HTMLVideoElement)) return;
    if (v.paused) void v.play().catch(() => {});
    else v.pause();
  };
  const seek = (t: number) => {
    const v = media.current;
    if (!(v instanceof HTMLVideoElement) || !Number.isFinite(v.duration)) return;
    v.currentTime = Math.max(0, Math.min(v.duration, t));
    setTime(v.currentTime);
  };

  // 閉じたら開く前にフォーカスがあった要素へ戻す
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    return () => prev?.focus?.();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (!video || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault();
        e.stopPropagation();
        toggle();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        const v = media.current as HTMLVideoElement | null;
        if (v) seek(v.currentTime + (e.key === 'ArrowLeft' ? -SEEK_STEP : SEEK_STEP));
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [video, onClose]);

  return createPortal(
    <div className="p360" role="dialog" aria-modal="true" aria-label={`360° プレビュー: ${src.title}`}>
      <div className="p360-head">
        <span className="p360-badge">360°</span>
        <span className="p360-title" title={src.path}>
          {src.title}
        </span>
        <button className="btn ghost sm" onClick={() => handle.current?.reset()} title="正面に戻す">
          正面
        </button>
        <a className="btn ghost sm" href={url} download title="ファイルを保存">
          保存
        </a>
        <button className="btn sm" onClick={onClose} title="閉じる(Esc)" autoFocus>
          閉じる
        </button>
      </div>
      <div className="p360-stage" ref={box}>
        {err ? (
          <div className="p360-msg form-error" role="alert">
            {err}
          </div>
        ) : (
          !ready && <div className="p360-msg muted">読み込み中…</div>
        )}
        {ready && <div className="p360-hint">ドラッグで見回す</div>}
      </div>
      {video && (
        <div className="p360-ctl">
          <button className="btn sm p360-play" onClick={toggle} disabled={!ready} aria-label={playing ? '一時停止' : '再生'} title="再生 / 一時停止(Space)">
            {playing ? '❚❚' : '▶'}
          </button>
          <button className="btn ghost sm" onClick={() => seek(time - SEEK_STEP)} disabled={!ready} title="5 秒戻す(←)">
            −5秒
          </button>
          <button className="btn ghost sm" onClick={() => seek(time + SEEK_STEP)} disabled={!ready} title="5 秒送る(→)">
            +5秒
          </button>
          <input
            className="p360-seek"
            type="range"
            min={0}
            max={dur || 0}
            step={0.1}
            value={Math.min(time, dur || 0)}
            disabled={!ready || !dur}
            onChange={(e) => seek(Number(e.target.value))}
            aria-label="再生位置"
          />
          <span className="p360-time mono">
            {fmtTime(time)} / {fmtTime(dur)}
          </span>
        </div>
      )}
    </div>,
    document.body,
  );
}

/** セッションの画面の帯: Claude が送った 360 度の映像を開く。× で隠すと、次に新しいものが届くまで出さない */
export function Preview360Bar({ session, mobile }: { session: SessionInfo; mobile: boolean }) {
  const items = session.previews360 ?? [];
  const key = `cchub_p360_hidden_${session.id}`;
  const [hidden, setHidden] = useState(() => readLocal(key, ''));
  const [pick, setPick] = useState(0);
  const [open, setOpen] = useState<PanoSource | null>(null);
  const latest = items[0];
  useEffect(() => setPick(0), [latest?.id]);
  if (!latest) return open ? <Pano360Viewer src={open} onClose={() => setOpen(null)} /> : null;
  const cur = items[Math.min(pick, items.length - 1)];
  return (
    <>
      {hidden !== latest.id && (
        <div className="p360-bar" role="region" aria-label="360° プレビュー">
          <span className="p360-badge">360°</span>
          {items.length > 1 ? (
            <select className="p360-pick" value={pick} onChange={(e) => setPick(Number(e.target.value))} aria-label="見る映像">
              {items.map((p, i) => (
                <option key={p.id} value={i}>
                  {p.title}
                </option>
              ))}
            </select>
          ) : (
            <span className="p360-bar-title" title={cur.path}>
              {cur.title}
            </span>
          )}
          <button className="btn primary sm" onClick={() => setOpen(panoSource(session.id, cur, mobile))}>
            見る
          </button>
          <button
            className="icon-btn p360-bar-x"
            onClick={() => {
              writeLocal(key, latest.id);
              setHidden(latest.id);
            }}
            aria-label="この帯を隠す"
            title="隠す(新しい映像が届いたらまた出ます。メディアの一覧の「360°」からも開けます)"
          >
            ×
          </button>
        </div>
      )}
      {open && <Pano360Viewer src={open} onClose={() => setOpen(null)} />}
    </>
  );
}
