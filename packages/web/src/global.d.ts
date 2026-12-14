// Electron preload が公開する API(packages/desktop の preload と合わせること)
export {};

declare global {
  interface Window {
    ccHub?: {
      isDesktop: true;
      /** トースト通知クリックなどで「このセッションを開いて」と要求されたとき */
      onSelectSession(cb: (sid: string) => void): void;
      /** Windows のフォルダ選択ダイアログ(キャンセルで null)。古いデスクトップ版には無い */
      pickFolder?: () => Promise<string | null>;
      /** セッションを別ウィンドウで開く(以下 3 つは古いデスクトップ版には無い) */
      popout?: (sid: string, screenX?: number, screenY?: number) => void;
      /** 別ウィンドウを閉じて親のウィンドウに戻す */
      closePopout?: (sid: string) => void;
      /** 別ウィンドウに出しているセッションの一覧(変わるたびに呼ばれる)。戻り値で解除 */
      onPopouts?: (cb: (ids: string[]) => void) => () => void;
      /** このウィンドウを全画面にする / 戻す(古いデスクトップ版には無い) */
      setFullscreen?: (on: boolean) => void;
      /** 全画面の状態が変わったとき。戻り値で解除 */
      onFullscreen?: (cb: (on: boolean) => void) => () => void;
    };
  }
}
