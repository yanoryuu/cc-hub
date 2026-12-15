// デスクトップの左(セッション一覧)・右パネルの幅をドラッグで変える。幅は端末ごとに保存する。
// 縦長の画面では右パネルをターミナルの下に置き、その高さを変える(bottom)。
// ダブルクリックで元の大きさに戻す。キーボードでは矢印キーで 16px ずつ動かせる
import { useCallback, useEffect, useRef, useState } from 'react';
import { readLocal, writeLocal } from '../util';

export const SIDE_DEFAULT = 296;
export const RIGHT_DEFAULT = 340;
const SIDE_MIN = 200;
const SIDE_MAX = 560;
const RIGHT_MIN = 240;
const RIGHT_MAX = 760;
export const BOTTOM_DEFAULT = 340;
const BOTTOM_MIN = 160;
const BOTTOM_MAX = 1400;
/** 真ん中(ターミナル)に最低これだけは残す(幅・縦長のときの高さ) */
const CENTER_MIN = 360;
const CENTER_MIN_H = 260;

type Which = 'side' | 'right' | 'bottom';
const KEY: Record<Which, string> = { side: 'cchub_side_w', right: 'cchub_right_w', bottom: 'cchub_bottom_h' };
const DEF: Record<Which, number> = { side: SIDE_DEFAULT, right: RIGHT_DEFAULT, bottom: BOTTOM_DEFAULT };

function readW(w: Which): number {
  const n = parseInt(readLocal(KEY[w], ''), 10);
  return Number.isFinite(n) ? n : DEF[w];
}

/** 画面の幅(bottom は高さ)に収まるように丸める */
function clampW(w: Which, v: number, other: number, total: number): number {
  const [min, max] = w === 'side' ? [SIDE_MIN, SIDE_MAX] : w === 'right' ? [RIGHT_MIN, RIGHT_MAX] : [BOTTOM_MIN, BOTTOM_MAX];
  const room = total > 0 ? total - other - (w === 'bottom' ? CENTER_MIN_H : CENTER_MIN) : max;
  return Math.round(Math.max(min, Math.min(max, room, v)));
}

/**
 * 左右の幅と、縦長の画面での下のパネルの高さ(CSS 変数として desk-body に渡す)。
 * portrait のときは右パネルが下にあるので、左の幅は右パネルの幅を引かずに丸める
 */
export function usePanelWidths(hasRight: boolean, portrait = false) {
  const [side, setSide] = useState(() => readW('side'));
  const [right, setRight] = useState(() => readW('right'));
  const [bottom, setBottom] = useState(() => readW('bottom'));
  const bodyRef = useRef<HTMLDivElement>(null);

  const set = useCallback((w: Which, v: number, save = true) => {
    const total = bodyRef.current?.clientWidth ?? 0;
    if (w === 'side') {
      setSide((_) => {
        const n = clampW('side', v, hasRightRef.current && !portraitRef.current ? rightRef.current : 0, total);
        if (save) writeLocal(KEY.side, String(n));
        return n;
      });
    } else if (w === 'bottom') {
      setBottom((_) => {
        const n = clampW('bottom', v, 0, bodyRef.current?.clientHeight ?? 0);
        if (save) writeLocal(KEY.bottom, String(n));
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
  const bottomRef = useRef(bottom);
  const hasRightRef = useRef(hasRight);
  const portraitRef = useRef(portrait);
  sideRef.current = side;
  rightRef.current = right;
  bottomRef.current = bottom;
  hasRightRef.current = hasRight;
  portraitRef.current = portrait;

  useEffect(() => {
    const fit = () => {
      set('side', sideRef.current, false);
      if (!hasRightRef.current) return;
      if (portraitRef.current) set('bottom', bottomRef.current, false);
      else set('right', rightRef.current, false);
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [set, hasRight, portrait]);

  const style = { '--side-w': `${side}px`, '--right-w': `${right}px`, '--bottom-h': `${bottom}px` } as React.CSSProperties;
  return { bodyRef, style, side, right, bottom, set };
}

/** 境目のつまみ。side は左パネルの右端、right は右パネルの左端、bottom は下のパネルの上端に置く */
export function PanelHandle({ which, width, set }: { which: Which; width: number; set: (w: Which, v: number, save?: boolean) => void }) {
  const [drag, setDrag] = useState(false);
  const start = useRef<{ x: number; w: number } | null>(null);
  const vertical = which === 'bottom';
  /** つまみを動かした量から新しい大きさを出す(左は右へ、右と下は左・上へ動かすと大きくなる) */
  const next = (s: { x: number; w: number }, e: PointerEvent) => {
    const d = (vertical ? e.clientY : e.clientX) - s.x;
    return which === 'side' ? s.w + d : s.w - d;
  };

  useEffect(() => {
    if (!drag) return;
    const move = (e: PointerEvent) => {
      const s = start.current;
      if (!s) return;
      set(which, next(s, e), false);
    };
    const up = (e: PointerEvent) => {
      const s = start.current;
      if (s) set(which, next(s, e), true);
      start.current = null;
      setDrag(false);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    const cls = vertical ? ['panel-resizing', 'row-resizing'] : ['panel-resizing'];
    document.body.classList.add(...cls);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      document.body.classList.remove(...cls);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag, which, set]);

  const label = which === 'side' ? 'セッション一覧の幅' : which === 'right' ? '右パネルの幅' : '下のパネルの高さ';
  return (
    <div
      className={`panel-handle ${which} ${drag ? 'dragging' : ''}`}
      role="separator"
      aria-orientation={vertical ? 'horizontal' : 'vertical'}
      aria-label={label}
      aria-valuenow={width}
      tabIndex={0}
      title={`ドラッグで${label}を変えます(ダブルクリックで元に戻す)`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        start.current = { x: vertical ? e.clientY : e.clientX, w: width };
        setDrag(true);
      }}
      onDoubleClick={() => set(which, DEF[which], true)}
      onKeyDown={(e) => {
        const [dec, inc] = vertical ? ['ArrowDown', 'ArrowUp'] : which === 'side' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowRight', 'ArrowLeft'];
        if (e.key !== dec && e.key !== inc) return;
        e.preventDefault();
        set(which, width + (e.key === inc ? 16 : -16), true);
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
