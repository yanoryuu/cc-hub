// クリップボードへのコピー。
// navigator.clipboard は https か localhost(安全なページ)でしか使えない。
// 他の端末から http で開いたときは、隠したテキスト欄を選んで document.execCommand('copy') でコピーする
// (クリックやキー操作の中で呼ぶこと。ブラウザはユーザーの操作の中でしかコピーを許さない)

/** text をクリップボードに入れる。できたら true */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* 許可が無いときなどは下の方法で試す */
    }
  }
  return copyByTextarea(text);
}

/** 安全でないページでも使える方法(同期。ユーザーの操作の中で呼ぶ) */
export function copyByTextarea(text: string): boolean {
  const active = document.activeElement as HTMLElement | null;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  // iOS で画面がずれたり拡大したりしないよう、画面の中に小さく置く
  ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;font-size:16px;';
  document.body.appendChild(ta);
  ta.focus({ preventScroll: true });
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  active?.focus?.({ preventScroll: true });
  return ok;
}
