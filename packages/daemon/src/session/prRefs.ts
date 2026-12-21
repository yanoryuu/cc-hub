// セッションが作った PR を hooks(PostToolUse)から拾う。
// gh pr create は作った PR の URL を出力するので、コマンドに "pr create" を含むシェルの実行結果から URL を取り出す
const PR_URL_RE = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g;
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/** 1 つのセッションに覚えておく PR の数の上限(古いものから捨てる) */
export const PR_REFS_MAX = 20;

/** PostToolUse の body から、作った PR の id("owner/name#N")を取り出す。無ければ空 */
export function createdPrRefs(b: any): string[] {
  if (!b || b.hook_event_name !== 'PostToolUse' || !SHELL_TOOLS.has(String(b.tool_name))) return [];
  const cmd = String(b.tool_input?.command ?? '');
  if (!/\bpr\s+create\b/.test(cmd)) return [];
  const r = b.tool_response;
  const out = typeof r === 'string' ? r : [r?.stdout, r?.stderr, r?.output].filter((x) => typeof x === 'string').join('\n');
  const ids: string[] = [];
  for (const m of out.matchAll(PR_URL_RE)) {
    const id = `${m[1]}/${m[2]}#${m[3]}`;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** 覚えている一覧に足す(重複は後ろへ移す・上限を超えたら古いものを捨てる)。変わらなければ null */
export function mergePrRefs(prev: string[] | undefined, add: string[]): string[] | null {
  if (!add.length) return null;
  const cur = prev ?? [];
  if (add.every((id) => cur.includes(id))) return null;
  const next = [...cur.filter((id) => !add.includes(id)), ...add];
  return next.slice(-PR_REFS_MAX);
}
