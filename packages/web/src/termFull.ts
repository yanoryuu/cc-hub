// ターミナルだけの全画面モード: 上部のバー・左右のパネル・入力欄を隠して、ターミナルを画面いっぱいに出す。
// デスクトップ版はウィンドウも全画面にする(HTML の全画面は Esc で抜けてしまい、Claude Code の Esc と衝突するので使わない)。
// ブラウザでは HTML の全画面を使う(こちらは Esc でも戻る)。F11 で入る / 戻る
import { useSyncExternalStore } from 'react';

let on = false;
/** いまターミナルを表示しているか(表示していないときは入らない) */
let available = false;
export function setTermFullAvailable(v: boolean): void {
  available = v;
  if (!v) exitTermFull();
}
const subs = new Set<() => void>();
function set(v: boolean): void {
  if (on === v) return;
  on = v;
  for (const f of subs) f();
}

export function useTermFull(): boolean {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => on,
  );
}

export function enterTermFull(): void {
  if (on || !available) return;
  set(true);
  if (window.ccHub?.setFullscreen) window.ccHub.setFullscreen(true);
  else if (!document.fullscreenElement) void document.documentElement.requestFullscreen?.().catch(() => {});
}

export function exitTermFull(): void {
  if (!on) return;
  set(false);
  if (window.ccHub?.setFullscreen) window.ccHub.setFullscreen(false);
  else if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
}

export function toggleTermFull(): void {
  if (on) exitTermFull();
  else enterTermFull();
}

// ウィンドウの全画面が OS の操作などで解けたら、ターミナルだけの表示も解く
let wired = false;
export function wireTermFull(): void {
  if (wired) return;
  wired = true;
  window.ccHub?.onFullscreen?.((v) => {
    if (!v) set(false);
  });
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && !window.ccHub?.setFullscreen) set(false);
  });
  // F11: 入る / 戻る(ターミナルにフォーカスがあっても効くように capture で拾う)
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'F11' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      toggleTermFull();
    },
    true,
  );
}
