// 画面のデザインの切り替え。
//   classic: Windows 版の画面(styles.css + hig.css)
//   glass:   A: Liquid Glass(styles-mac.css + mac.css + design-glass.css)
//   native:  C: ネイティブ macOS(styles-mac.css + mac.css + design-native.css)
// 既定はデーモンの OS で決める(Windows → classic、macOS → native)。デーモンが index.html に <html data-host> を付ける。
// 選んだものはこの画面(ブラウザ / アプリ)ごとに localStorage に覚える。
// Windows と Mac で土台の CSS(色・文字・部品の形)が違うので、CSS は import せずに文字列で持ち、選んだものだけを <style> に入れる。
import { useSyncExternalStore } from 'react';
import { readLocal, writeLocal } from './util';
import stylesWin from './styles.css?inline';
import higCss from './hig.css?inline';
import stylesMac from './styles-mac.css?inline';
import macCss from './mac.css?inline';
import glassCss from './design-glass.css?inline';
import nativeCss from './design-native.css?inline';
import featuresCss from './features.css?inline';

export type Design = 'classic' | 'glass' | 'native';
export const DESIGNS: { id: Design; label: string; desc: string }[] = [
  {
    id: 'classic',
    label: 'Windows 標準',
    desc: 'Windows 版の画面。ダークの開発ツール風で、文字は大きめ',
  },
  {
    id: 'glass',
    label: 'A: Liquid Glass',
    desc: '半透明のガラスのパネルが浮く、macOS 26 らしい見た目。操作する部分だけガラスで、会話は不透明のまま',
  },
  {
    id: 'native',
    label: 'C: ネイティブ macOS',
    desc: 'Xcode や Mail のような純正アプリ風。半透明のサイドバー、ツールバー、右側のインスペクタ',
  },
];
const KEY = 'cchub.design';

/** デーモンが動いている OS(index.html の data-host。開発サーバーなど無いときは Electron / ブラウザの OS で代用) */
export function hostPlatform(): string {
  const h = document.documentElement.dataset.host;
  if (h) return h;
  const hub = (window as unknown as { ccHub?: { platform?: string } }).ccHub;
  if (hub?.platform) return hub.platform;
  return /Mac/i.test(navigator.platform) ? 'darwin' : 'win32';
}

function defaultDesign(): Design {
  return hostPlatform() === 'darwin' ? 'native' : 'classic';
}

function read(): Design {
  const v = readLocal(KEY, '');
  return v === 'classic' || v === 'glass' || v === 'native' ? v : defaultDesign();
}

let current: Design = read();
const listeners = new Set<() => void>();

const SHEETS: Record<Design, string[]> = {
  classic: [stylesWin, higCss, featuresCss],
  glass: [stylesMac, macCss, glassCss, featuresCss],
  native: [stylesMac, macCss, nativeCss, featuresCss],
};

function applySheets(d: Design): void {
  let el = document.getElementById('cchub-design-css') as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement('style');
    el.id = 'cchub-design-css';
    document.head.appendChild(el);
  }
  el.textContent = SHEETS[d].join('\n');
}

export function setDesign(d: Design): void {
  current = d;
  writeLocal(KEY, d);
  document.documentElement.dataset.design = d;
  applySheets(d);
  for (const l of listeners) l();
}

/** 起動時に一度呼ぶ: デザインの CSS を入れ、OS のライト / ダークを html に付ける(切り替わったら追従する) */
export function initDesign(): void {
  const html = document.documentElement;
  html.dataset.design = current;
  applySheets(current);
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const sync = () => {
    html.dataset.scheme = mq.matches ? 'dark' : 'light';
  };
  sync();
  mq.addEventListener('change', sync);
}

export function useDesign(): Design {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
  );
}
