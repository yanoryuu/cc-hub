// xterm.js でセッションのターミナルを表示する。
// - term.snapshot → reset + write / term.data → write
// - 表示時・コンテナのリサイズ時に fit して POST /resize(デバウンス)
// - サーバーから term.resize が来たらローカルもそのサイズに合わせる(最後に書いた端末が勝つ)
// - タッチスクロールは SGR マウスホイールシーケンスに変換(Claude Code はオルタネートスクリーン + マウス追跡)
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { onTerm } from '../termBus';
import { subscribe } from '../ws';
import { sessionApi } from '../api';
import { isMod } from '../util';
import { copyByTextarea, copyText } from '../clipboard';

/** ターミナルの中身を文字にする(折り返した行はつなぐ。末尾の空行は落とす) */
function bufferText(term: Terminal): string {
  const buf = term.buffer.active;
  const out: string[] = [];
  for (let i = 0; i < buf.length; i++) {
    const line = buf.getLine(i);
    if (!line) continue;
    const s = line.translateToString(true);
    if (line.isWrapped && out.length > 0) out[out.length - 1] += s;
    else out.push(s);
  }
  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop();
  return out.join('\n');
}

/** リンクを新しいタブで開く(デスクトップ版は既定のブラウザで開く) */
function openLink(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  window.open(url, '_blank', 'noopener,noreferrer');
}

export interface TerminalHandle {
  /** 正 = 下へ、負 = 上へ(行数) */
  scroll(lines: number): void;
  /** 1 画面の 1/3 程度(最低 5 行) */
  pageLines(): number;
  scrollToBottom(): void;
  focus(): void;
}

interface Props {
  sessionId: string;
  fontSize: number;
  /** false のときは入力を送らない(停止中など) */
  interactive: boolean;
  /** 入力・リサイズの送り先(既定: セッション。PowerShell では shellApi を渡す) */
  io?: TerminalIo;
}

export interface TerminalIo {
  input(id: string, data: string): Promise<unknown>;
  resize(id: string, cols: number, rows: number): Promise<unknown>;
}

// styles.css の --term-bg と合わせる(ライトの画面でもターミナルは暗いまま)
const THEME = {
  background: '#0c0c0e',
  foreground: '#ededef',
  cursor: '#ededef',
  cursorAccent: '#0c0c0e',
  selectionBackground: 'rgba(111, 199, 212, 0.28)',
  black: '#1f1f23',
  red: '#f0717d',
  green: '#7fd18b',
  yellow: '#e6b450',
  blue: '#6ea8fe',
  magenta: '#c49cff',
  cyan: '#5fd4d4',
  white: '#d5d9e0',
  brightBlack: '#8a92a2', // 薄い文字(dim)も読めるように明るめ
  brightRed: '#ff8b95',
  brightGreen: '#9be3a5',
  brightYellow: '#f2c86d',
  brightBlue: '#8fbcff',
  brightMagenta: '#d6b8ff',
  brightCyan: '#80e5e5',
  brightWhite: '#f0f2f5',
};

export const TerminalView = forwardRef<TerminalHandle, Props>(function TerminalView(
  { sessionId, fontSize, interactive, io = sessionApi },
  ref,
) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const interactiveRef = useRef(interactive);
  interactiveRef.current = interactive;
  const [showBottomBtn, setShowBottomBtn] = useState(false);
  // コピーの結果の表示(ok / ng)。数秒で消す
  const [copied, setCopied] = useState<'ok' | 'ng' | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>();
  const flashCopied = (ok: boolean) => {
    setCopied(ok ? 'ok' : 'ng');
    clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(null), ok ? 1500 : 4000);
  };
  // 文字で表示して選ぶ画面(スマホなど、ターミナルの上で文字を選べないとき)
  const [textView, setTextView] = useState<string | null>(null);
  const textRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (textView !== null && textRef.current) textRef.current.scrollTop = textRef.current.scrollHeight;
  }, [textView]);
  /** 直近の fit / リサイズ要求(外部から呼べるように ref に置く) */
  const fitNowRef = useRef<(force: boolean) => void>(() => {});

  const sendInput = (data: string) => {
    if (!interactiveRef.current) return;
    io.input(sessionId, data).catch(() => {});
  };

  const scrollView = (lines: number) => {
    const term = termRef.current;
    if (!term || lines === 0) return;
    if (term.modes.mouseTrackingMode !== 'none') {
      // 64 = wheel up, 65 = wheel down(SGR 形式)
      const btn = lines < 0 ? 64 : 65;
      const x = Math.max(1, Math.floor(term.cols / 2));
      const y = Math.max(1, Math.floor(term.rows / 2));
      const n = Math.min(40, Math.abs(lines));
      sendInput(`\x1b[<${btn};${x};${y}M`.repeat(n));
    } else {
      term.scrollLines(lines);
    }
  };

  useImperativeHandle(ref, () => ({
    scroll: scrollView,
    pageLines: () => Math.max(5, Math.floor((termRef.current?.rows ?? 24) / 3)),
    scrollToBottom: () => termRef.current?.scrollToBottom(),
    focus: () => termRef.current?.focus(),
  }));

  // ターミナル本体の生成と購読
  useEffect(() => {
    const host = hostRef.current!;
    const wrap = wrapRef.current!;
    const term = new Terminal({
      fontSize,
      fontFamily: '"Cascadia Mono", Consolas, "BIZ UDGothic", "Courier New", monospace',
      theme: THEME,
      // 薄い色(dim など)の文字も背景とのコントラスト比 4.5 以上に自動で持ち上げる
      minimumContrastRatio: 4.5,
      lineHeight: 1.1,
      scrollback: 5000,
      allowProposedApi: true,
      cursorBlink: false,
      // Claude Code が出すリンク(OSC 8)も確認なしで開く
      linkHandler: { activate: (_e, url) => openLink(url) },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    // 画面の中の URL をクリックで開けるようにする
    term.loadAddon(new WebLinksAddon((_e, url) => openLink(url)));
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;

    // ⌘1..9 / ⌘⇧A(Windows は Ctrl)はアプリのショートカットなので xterm に渡さない
    term.attachCustomKeyEventHandler((e) => {
      if (isMod(e) && !e.altKey && /^[0-9]$/.test(e.key)) return false;
      if (isMod(e) && e.shiftKey && (e.key === 'A' || e.key === 'a')) return false;
      // コピー: 選択があれば Ctrl+C / ⌘C / Ctrl+Shift+C / Ctrl+Insert でコピーする(Claude Code に中断を送らない)。
      // 選択が無い Ctrl+C はこれまでどおり中断として送る
      const k = e.key.toLowerCase();
      const copyKey = (isMod(e) && !e.altKey && k === 'c') || (e.ctrlKey && k === 'insert');
      if (copyKey && term.hasSelection()) {
        if (e.type === 'keydown') {
          e.preventDefault();
          copySelection();
        }
        return false;
      }
      if (e.ctrlKey && e.shiftKey && k === 'c') return false;
      return true;
    });

    const copySelection = () => {
      const text = term.getSelection();
      if (!text) return;
      void copyText(text).then((ok) => {
        flashCopied(ok);
        if (ok) term.clearSelection();
      });
    };

    // Claude Code はマウスの操作を受け取るので、そのままドラッグしても文字を選べない。
    // 左ボタンのドラッグは Shift を押したことにして、いつでも文字を選べるようにする(ホイールのスクロールはそのまま)
    const onMouseDownCapture = (e: MouseEvent) => {
      if (!e.isTrusted || e.button !== 0 || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
      if (term.modes.mouseTrackingMode === 'none') return;
      if (!(e.target instanceof Element) || !e.target.closest('.xterm-screen')) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      term.clearSelection(); // Shift+クリックは「選択を広げる」になるので、前の選択を消しておく
      e.target.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
          detail: e.detail,
          screenX: e.screenX,
          screenY: e.screenY,
          clientX: e.clientX,
          clientY: e.clientY,
          button: 0,
          buttons: e.buttons,
          shiftKey: true,
        }),
      );
      term.focus();
    };
    host.addEventListener('mousedown', onMouseDownCapture, { capture: true });
    // 選択しているときの右クリックはコピー(Windows Terminal と同じ)
    const onContextMenu = (e: MouseEvent) => {
      if (!term.hasSelection()) return;
      e.preventDefault();
      copySelection();
    };
    host.addEventListener('contextmenu', onContextMenu);

    const dataSub = term.onData((d) => sendInput(d));
    const updateBtn = () => {
      const buf = term.buffer.active;
      setShowBottomBtn(buf.viewportY < buf.baseY);
    };
    const scrollSub = term.onScroll(updateBtn);
    const parsedSub = term.onWriteParsed(updateBtn);

    // サーバーが知っている PTY サイズ
    let serverCols = 0;
    let serverRows = 0;
    let gotSnapshot = false;
    let postTimer: ReturnType<typeof setTimeout> | undefined;

    const visible = () => wrap.offsetWidth > 0 && wrap.offsetHeight > 0 && document.visibilityState === 'visible';

    // fit してサイズが変わっていれば(force なら常に)サーバーへ通知
    const fitNow = (force: boolean) => {
      if (!visible()) return;
      const dims = fit.proposeDimensions();
      if (!dims || !dims.cols || !dims.rows || !isFinite(dims.cols) || !isFinite(dims.rows)) return;
      const cols = Math.max(20, dims.cols);
      const rows = Math.max(5, dims.rows);
      if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows);
      if (!gotSnapshot) return; // スナップショット前はサーバーへ送らない
      if (!force && cols === serverCols && rows === serverRows) return;
      if (postTimer) clearTimeout(postTimer);
      postTimer = setTimeout(() => {
        serverCols = cols;
        serverRows = rows;
        if (interactiveRef.current) io.resize(sessionId, cols, rows).catch(() => {});
      }, 150);
    };
    fitNowRef.current = fitNow;

    const offTerm = onTerm(sessionId, (e) => {
      if (e.t === 'snapshot') {
        if (e.cols > 0 && e.rows > 0) {
          serverCols = e.cols;
          serverRows = e.rows;
          term.resize(e.cols, e.rows);
        }
        // term.reset() は同期処理で、未処理の write キューより先に走ってしまう(スナップショットが二重になる)。
        // RIS(ESC c)を書き込みキューに入れて順序を保つ
        term.write('\x1bc' + (e.data || ''));
        const first = !gotSnapshot;
        gotSnapshot = true;
        // 表示中の端末が自分のサイズを主張する
        requestAnimationFrame(() => fitNow(first));
      } else if (e.t === 'data') {
        term.write(e.data);
      } else if (e.t === 'resize') {
        serverCols = e.cols;
        serverRows = e.rows;
        if (e.cols > 0 && e.rows > 0 && (term.cols !== e.cols || term.rows !== e.rows)) term.resize(e.cols, e.rows);
      }
    });
    const unsub = subscribe(`term:${sessionId}`);

    // コンテナのリサイズ → fit(デバウンス)
    let roTimer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      if (roTimer) clearTimeout(roTimer);
      roTimer = setTimeout(() => fitNow(false), 120);
    });
    ro.observe(wrap);

    // 端末に戻ってきたら(フォーカス / タブ復帰)このサイズを主張し直す
    const claim = () => setTimeout(() => fitNow(true), 50);
    const onVis = () => {
      if (document.visibilityState === 'visible') claim();
    };
    window.addEventListener('focus', claim);
    // 画面を回したら文字の幅を測り直す(回転中に測った幅が残ると、文字の間隔が空いて見える)
    const onOrient = () =>
      setTimeout(() => {
        const fs0 = term.options.fontSize ?? 14;
        term.options.fontSize = fs0 + 1;
        term.options.fontSize = fs0;
        fitNow(true);
      }, 400);
    window.addEventListener('orientationchange', onOrient);
    screen.orientation?.addEventListener?.('change', onOrient);
    document.addEventListener('visibilitychange', onVis);

    // タッチスクロール(xterm 内部のジェスチャに横取りされないよう capture で捕捉)
    let lastY: number | null = null;
    let acc = 0;
    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        lastY = null;
        return;
      }
      lastY = e.touches[0].clientY;
      acc = 0;
    };
    const onTouchMove = (e: TouchEvent) => {
      if (lastY === null) return;
      e.preventDefault();
      e.stopPropagation();
      const y = e.touches[0].clientY;
      acc += lastY - y;
      lastY = y;
      const lineHeight = wrap.clientHeight / Math.max(1, term.rows);
      const lines = Math.trunc(acc / lineHeight);
      if (lines !== 0) {
        scrollView(lines);
        acc -= lines * lineHeight;
      }
    };
    const onTouchEnd = () => {
      lastY = null;
    };
    wrap.addEventListener('touchstart', onTouchStart, { passive: true, capture: true });
    wrap.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
    wrap.addEventListener('touchend', onTouchEnd, { passive: true, capture: true });

    return () => {
      host.removeEventListener('mousedown', onMouseDownCapture, { capture: true });
      host.removeEventListener('contextmenu', onContextMenu);
      unsub();
      offTerm();
      ro.disconnect();
      window.removeEventListener('orientationchange', onOrient);
      screen.orientation?.removeEventListener?.('change', onOrient);
      if (roTimer) clearTimeout(roTimer);
      if (postTimer) clearTimeout(postTimer);
      window.removeEventListener('focus', claim);
      document.removeEventListener('visibilitychange', onVis);
      wrap.removeEventListener('touchstart', onTouchStart, { capture: true });
      wrap.removeEventListener('touchmove', onTouchMove, { capture: true });
      wrap.removeEventListener('touchend', onTouchEnd, { capture: true });
      dataSub.dispose();
      scrollSub.dispose();
      parsedSub.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // sessionId ごとに作り直す(親で key を付けている)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // フォントサイズ変更
  useEffect(() => {
    const term = termRef.current;
    if (!term || term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    requestAnimationFrame(() => fitNowRef.current(false));
  }, [fontSize]);

  const copySelected = () => {
    // 文字の画面で選んだ部分(無ければ全部)をコピー。安全でないページでも動くよう同期の方法を先に使う
    const sel = window.getSelection()?.toString() ?? '';
    const text = sel || textView || '';
    const ok = copyByTextarea(text);
    if (ok) flashCopied(true);
    else void copyText(text).then(flashCopied);
  };

  return (
    <div className="term-wrap" ref={wrapRef}>
      <div className="term-host" ref={hostRef} />
      <button
        className="term-text-btn"
        title="ターミナルの文字を選んでコピーする画面を開く(ドラッグでも選べます。選んで Ctrl+C か右クリックでコピー)"
        aria-label="文字を選んでコピー"
        onClick={() => termRef.current && setTextView(bufferText(termRef.current))}
      >
        ⧉ 文字を選ぶ
      </button>
      {copied && (
        <div className={`term-copied ${copied}`} role="status">
          {copied === 'ok' ? 'コピーしました' : 'コピーできませんでした。「文字を選ぶ」から選んでコピーしてください'}
        </div>
      )}
      {textView !== null && (
        <div className="term-textview" role="dialog" aria-label="ターミナルの文字">
          <div className="term-textview-bar">
            <span className="term-textview-hint">選んでコピーできます(選ばずに押すと全部)</span>
            <span className="spacer" />
            <button className="btn sm" onClick={copySelected}>
              コピー
            </button>
            <button className="btn sm ghost" onClick={() => setTextView(null)}>
              閉じる
            </button>
          </div>
          <pre className="term-textview-body" ref={textRef}>
            {textView}
          </pre>
        </div>
      )}
      {showBottomBtn && (
        <button
          className="term-bottom-btn"
          onClick={() => {
            termRef.current?.scrollToBottom();
            setShowBottomBtn(false);
          }}
        >
          最下部へ
        </button>
      )}
    </div>
  );
});
