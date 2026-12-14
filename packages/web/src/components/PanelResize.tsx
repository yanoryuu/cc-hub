// デスクトップの左(セッション一覧)・右パネルの幅をドラッグで変える。幅は端末ごとに保存する。
// ダブルクリックで元の幅に戻す。キーボードでは ← → で 16px ずつ動かせる
import { useCallback, useEffect, useRef, useState } from 'react';
import { readLocal, writeLocal } from '../util';

export const SIDE_DEFAULT = 296;
export const RIGHT_DEFAULT = 340;
const SIDE_MIN = 200;
const SIDE_MAX = 560;
const RIGHT_MIN = 240;
const RIGHT_MAX = 760;
/** 真ん中(ターミナル)に最低これだけは残す */
const CENTER_MIN = 360;

type Which = 'side' | 'right';
const KEY: Record<Which, string> = { side: 'cchub_side_w', right: 'cchub_right_w' };
const DEF: Record<Which, number> = { side: SIDE_DEFAULT, right: RIGHT_DEFAULT };

function readW(w: Which): number {
  const n = parseInt(readLocal(KEY[w], ''), 10);
  return Number.isFinite(n) ? n : DEF[w];
}

/** 画面の幅に収まるように丸める */
function clampW(w: Which, v: number, other: number, total: number): number {
  const [min, max] = w === 'side' ? [SIDE_MIN, SIDE_MAX] : [RIGHT_MIN, RIGHT_MAX];
  const room = total > 0 ? total - other - CENTER_MIN : max;
  return Math.round(Math.max(min, Math.min(max, room, v)));
}

/** 左右の幅(CSS 変数として desk-body に渡す)と、つまみの部品 */
export function usePanelWidths(hasRight: boolean) {
  const [side, setSide] = useState(() => readW('side'));
  const [right, setRight] = useState(() => readW('right'));
  const bodyRef = useRef<HTMLDivElement>(null);

  const set = useCallback((w: Which, v: number, save = true) => {
    const total = bodyRef.current?.clientWidth ?? 0;
    if (w === 'side') {
      setSide((_) => {
        const n = clampW('side', v, hasRightRef.current ? rightRef.current : 0, total);
        if (save) writeLocal(KEY.side, String(n));
        return n;
      });
    } else {
      setRight((_) => {
        const n = clampW('right', v, sideRef.current, total);
        if (save) writeLocal(KEY.right, String(n));
        return n;
      });
    }
  }, []);

  const sideRef = useRef(side);
  const rightRef = useRef(right);
  const hasRightRef = useRef(hasRight);
  sideRef.current = side;
  rightRef.current = right;
  hasRightRef.current = hasRight;

  useEffect(() => {
    const fit = () => {
      set('side', sideRef.current, false);
      if (hasRightRef.current) set('right', rightRef.current, false);
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [set, hasRight]);

  const style = { '--side-w': `${side}px`, '--right-w': `${right}px` } as React.CSSProperties;
  return { bodyRef, style, side, right, set };
}

/** 境目のつまみ。side は左パネルの右端、right は右パネルの左端に置く */
export function PanelHandle({ which, width, set }: { which: Which; width: number; set: (w: Which, v: number, save?: boolean) => void }) {
  const [drag, setDrag] = useState(false);
  const start = useRef<{ x: number; w: number } | null>(null);

  useEffect(() => {
    if (!drag) return;
    const move = (e: PointerEvent) => {
      const s = start.current;
      if (!s) return;
      const dx = e.clientX - s.x;
      set(which, which === 'side' ? s.w + dx : s.w - dx, false);
    };
    const up = (e: PointerEvent) => {
      const s = start.current;
      if (s) {
        const dx = e.clientX - s.x;
        set(which, which === 'side' ? s.w + dx : s.w - dx, true);
      }
      start.current = null;
      setDrag(false);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    document.body.classList.add('panel-resizing');
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      document.body.classList.remove('panel-resizing');
    };
  }, [drag, which, set]);

  const label = which === 'side' ? 'セッション一覧の幅' : '右パネルの幅';
  return (
    <div
      className={`panel-handle ${which} ${drag ? 'dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      tabIndex={0}
      title={`ドラッグで${label}を変えます(ダブルクリックで元に戻す)`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        start.current = { x: e.clientX, w: width };
        setDrag(true);
      }}
      onDoubleClick={() => set(which, DEF[which], true)}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        const d = (e.key === 'ArrowRight' ? 16 : -16) * (which === 'side' ? 1 : -1);
        set(which, width + d, true);
      }}
    />
  );
}

// ---------------------------------------------------------------- 左パネルの上下(セッション一覧 / プロジェクト)
const SPLIT_KEY = 'cchub_side_repos_h';
/** プロジェクトの欄の高さの下限と、セッション一覧に最低残す高さ */
const REPOS_MIN = 56;
const SESSIONS_MIN = 120;

/**
 * セッション一覧とプロジェクトの間の境目。上下にドラッグしてプロジェクトの欄の高さを変える
 * (高さは端末ごとに保存。ダブルクリックで元に戻す。キーボードでは ↑ ↓ で 16px ずつ)
 */
export function SideSplitHandle() {
  const ref = useRef<HTMLDivElement>(null);
  const [h, setH] = useState<number | null>(() => {
    const n = parseInt(readLocal(SPLIT_KEY, ''), 10);
    return Number.isFinite(n) ? n : null;
  });
  const [drag, setDrag] = useState(false);
  const start = useRef<{ y: number; h: number } | null>(null);

  const sidebar = () => ref.current?.closest<HTMLElement>('.sidebar') ?? null;
  const repos = () => sidebar()?.querySelector<HTMLElement>('.side-repos') ?? null;
  /** サイドバーの高さに収まるように丸める */
  const clamp = (v: number): number => {
    const sb = sidebar();
    const el = repos();
    if (!sb || !el) return Math.round(v);
    // プロジェクトの欄以外(見出し・セッション一覧の最低限・PR・下のナビ・つまみ)を引いた残りが上限
    const others = sb.clientHeight - el.offsetHeight;
    const slist = sb.querySelector<HTMLElement>('.slist')?.offsetHeight ?? 0;
    const max = sb.clientHeight - (others - slist) - SESSIONS_MIN;
    return Math.round(Math.max(REPOS_MIN, Math.min(Math.max(REPOS_MIN, max), v)));
  };
  const apply = (v: number | null) => {
    const sb = sidebar();
    if (!sb) return;
    if (v === null) {
      sb.style.removeProperty('--side-repos-h');
      sb.style.removeProperty('--side-repos-max');
    } else {
      sb.style.setProperty('--side-repos-h', `${v}px`);
      sb.style.setProperty('--side-repos-max', 'none');
    }
  };
  const set = (v: number | null, save: boolean) => {
    const n = v === null ? null : clamp(v);
    setH(n);
    apply(n);
    if (save) writeLocal(SPLIT_KEY, n === null ? '' : String(n));
  };

  // 保存した高さを当てる。ウィンドウの高さが変わったら収まるように丸め直す
  useEffect(() => {
    apply(h === null ? null : clamp(h));
    if (h === null) return;
    const fit = () => apply(clamp(h));
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [h]);

  useEffect(() => {
    if (!drag) return;
    const move = (e: PointerEvent) => {
      const s = start.current;
      if (s) set(s.h - (e.clientY - s.y), false);
    };
    const up = (e: PointerEvent) => {
      const s = start.current;
      if (s) set(s.h - (e.clientY - s.y), true);
      start.current = null;
      setDrag(false);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    document.body.classList.add('panel-resizing', 'row-resizing');
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      document.body.classList.remove('panel-resizing', 'row-resizing');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag]);

  const current = () => h ?? repos()?.offsetHeight ?? 160;
  return (
    <div
      ref={ref}
      className={`side-split ${drag ? 'dragging' : ''}`}
      role="separator"
      aria-orientation="horizontal"
      aria-label="セッション一覧とプロジェクトの境目"
      aria-valuenow={h ?? undefined}
      tabIndex={0}
      title="ドラッグでセッション一覧とプロジェクトの高さを変えます(ダブルクリックで元に戻す)"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        start.current = { y: e.clientY, h: current() };
        setDrag(true);
      }}
      onDoubleClick={() => set(null, true)}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        e.preventDefault();
        set(current() + (e.key === 'ArrowUp' ? 16 : -16), true);
      }}
    />
  );
}
