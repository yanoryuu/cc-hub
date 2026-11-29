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
