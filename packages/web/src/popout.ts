// デスクトップ版(Electron)の別ウィンドウ: セッションを左の一覧からウィンドウの外へドラッグすると、
// そのセッションだけの別ウィンドウで開く。別ウィンドウの × で閉じると親のウィンドウに戻る
import { useEffect, useState } from 'react';

/** このウィンドウが別ウィンドウなら、表示するセッションの id(?popout=<id>) */
export const POPOUT_ID: string | null = (() => {
  try {
    return new URLSearchParams(window.location.search).get('popout') || null;
  } catch {
    return null;
  }
})();

/** 別ウィンドウを開けるか(デスクトップ版の新しいもの) */
export function canPopout(): boolean {
  return typeof window.ccHub?.popout === 'function';
}

export function popoutSession(id: string, screenX?: number, screenY?: number): void {
  window.ccHub?.popout?.(id, screenX, screenY);
}

export function closePopout(id: string): void {
  if (window.ccHub?.closePopout) window.ccHub.closePopout(id);
  else window.close();
}

/** 別ウィンドウに出しているセッションの id(親のウィンドウで使う) */
export function usePoppedOut(): string[] {
  const [ids, setIds] = useState<string[]>([]);
  useEffect(() => window.ccHub?.onPopouts?.((v) => setIds(v)), []);
  return ids;
}

/** ポインターがウィンドウの外にあるか(ドラッグをウィンドウの外で離したか) */
export function outsideWindow(e: { clientX: number; clientY: number }): boolean {
  const m = 2;
  return e.clientX < -m || e.clientY < -m || e.clientX > window.innerWidth + m || e.clientY > window.innerHeight + m;
}
