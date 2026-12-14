// プリロード: レンダラーに ccHub API だけを公開する
import { contextBridge, ipcRenderer } from 'electron';

let selectCb: ((sid: string) => void) | null = null;
let pending: string | null = null; // コールバック登録前に届いた選択要求

ipcRenderer.on('hub:select-session', (_e, sid: string) => {
  if (selectCb) selectCb(sid);
  else pending = sid;
});

/** 別ウィンドウに出しているセッション(最後に届いたもの。登録前に届いても渡せるように覚えておく) */
let popouts: string[] = [];
const popoutCbs = new Set<(ids: string[]) => void>();
ipcRenderer.on('hub:popouts', (_e, ids: unknown) => {
  popouts = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
  for (const cb of popoutCbs) cb([...popouts]);
});

/** ウィンドウが全画面かどうか(OS の操作で戻ったときも届く) */
const fullCbs = new Set<(on: boolean) => void>();
ipcRenderer.on('hub:fullscreen', (_e, on: unknown) => {
  for (const cb of fullCbs) cb(on === true);
});

/** main と合わせる。ここに無いチャンネルは呼ばない */
const IPC_PICK_FOLDER = 'hub:pick-folder';
const IPC_POPOUT = 'hub:popout';
const IPC_POPOUT_CLOSE = 'hub:popout-close';
const IPC_SET_FULLSCREEN = 'hub:set-fullscreen';

contextBridge.exposeInMainWorld('ccHub', {
  isDesktop: true,
  /** 'darwin' なら画面がタイトルバーとサイドバーの透過を使う */
  platform: process.platform,
  /** フォルダ選択ダイアログ。キャンセルなら null */
  async pickFolder(): Promise<string | null> {
    const r: unknown = await ipcRenderer.invoke(IPC_PICK_FOLDER);
    return typeof r === 'string' && r ? r : null;
  },
  onSelectSession(cb: (sid: string) => void): void {
    selectCb = cb;
    if (pending) {
      const s = pending;
      pending = null;
      cb(s);
    }
  },
  /** セッションを別ウィンドウで開く(screenX / screenY はウィンドウを置く位置。開いていれば前に出す) */
  popout(sid: string, screenX?: number, screenY?: number): void {
    ipcRenderer.send(IPC_POPOUT, String(sid), screenX, screenY);
  },
  /** 別ウィンドウを閉じて、親のウィンドウに戻す */
  closePopout(sid: string): void {
    ipcRenderer.send(IPC_POPOUT_CLOSE, String(sid));
  },
  /** 別ウィンドウに出しているセッションの一覧が変わったとき(登録するとすぐ今の一覧も渡す)。戻り値で解除 */
  onPopouts(cb: (ids: string[]) => void): () => void {
    popoutCbs.add(cb);
    cb([...popouts]);
    return () => popoutCbs.delete(cb);
  },
  /** このウィンドウを全画面にする / 戻す(Esc はターミナルに渡したいので、HTML の全画面は使わない) */
  setFullscreen(on: boolean): void {
    ipcRenderer.send(IPC_SET_FULLSCREEN, on === true);
  },
  /** 全画面の状態が変わったとき。戻り値で解除 */
  onFullscreen(cb: (on: boolean) => void): () => void {
    fullCbs.add(cb);
    return () => fullCbs.delete(cb);
  },
});
