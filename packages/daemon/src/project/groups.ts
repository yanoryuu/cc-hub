// プロジェクトの中のセッションのグループ(「UI」「バグ修正」など)。デーモンに保存して、どの端末からも同じに見せる。
// グループの開閉は端末ごと(Web の localStorage)。ここではグループの名前・並びと、どのセッションがどこに入っているかだけを持つ。
import type { ProjectSessionGroups, SessionGroupMap, SessionGroupOp } from '@cc-hub/shared';
import type { Store } from '../store/db';
import { HttpError } from '../util';

const KEY = 'session_groups';
export const GROUP_NAME_MAX = 40;
export const GROUPS_PER_PROJECT_MAX = 30;
const MEMBERS_PER_PROJECT_MAX = 2000;
const PROJECTS_MAX = 500;

/** プロジェクトのキー(repo:ID / cwd:パス)。中身は Web が作るので、形だけ確かめる */
function projectKey(v: unknown): string {
  const k = typeof v === 'string' ? v : '';
  if (!/^(repo|cwd):./.test(k) || k.length > 1100) throw new HttpError(400, 'project の形が正しくありません');
  return k;
}

function groupName(v: unknown): string {
  const n = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  if (!n) throw new HttpError(400, 'グループの名前が空です');
  if (n.length > GROUP_NAME_MAX) throw new HttpError(400, `グループの名前は ${GROUP_NAME_MAX} 文字までです`);
  return n;
}

function sessionId(v: unknown): string {
  const id = typeof v === 'string' ? v.trim() : '';
  if (!id || id.length > 200) throw new HttpError(400, 'session が正しくありません');
  return id;
}

/** 保存済みの値を整える(壊れた値は捨てる) */
export function normalizeGroupMap(v: unknown): SessionGroupMap {
  const out: SessionGroupMap = {};
  if (!v || typeof v !== 'object') return out;
  for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Partial<ProjectSessionGroups>;
    const groups = Array.isArray(r.groups) ? [...new Set(r.groups.filter((g): g is string => typeof g === 'string' && !!g))] : [];
    const members: Record<string, string> = {};
    if (r.members && typeof r.members === 'object') {
      for (const [sid, g] of Object.entries(r.members)) if (typeof g === 'string' && groups.includes(g)) members[sid] = g;
    }
    if (groups.length) out[k] = { groups, members };
  }
  return out;
}

/** 操作を当てた結果を返す(map は書き換えない) */
export function applyGroupOp(map: SessionGroupMap, input: unknown): SessionGroupMap {
  const op = (input ?? {}) as Partial<SessionGroupOp> & Record<string, unknown>;
  const project = projectKey(op.project);
  const cur = map[project] ?? { groups: [], members: {} };
  let groups = [...cur.groups];
  let members = { ...cur.members };
  const need = (name: string) => {
    if (!groups.includes(name)) throw new HttpError(404, `グループ「${name}」がありません`);
  };
  const add = (name: string) => {
    if (groups.includes(name)) return;
    if (groups.length >= GROUPS_PER_PROJECT_MAX) throw new HttpError(400, `グループは 1 つのプロジェクトに ${GROUPS_PER_PROJECT_MAX} 個までです`);
    groups.push(name);
  };
  switch (op.op) {
    case 'create': {
      const name = groupName(op.name);
      if (groups.includes(name)) throw new HttpError(409, `グループ「${name}」はもうあります`);
      add(name);
      break;
    }
    case 'rename': {
      const name = groupName(op.name);
      const to = groupName(op.to);
      need(name);
      if (to !== name) {
        if (groups.includes(to)) throw new HttpError(409, `グループ「${to}」はもうあります`);
        groups = groups.map((g) => (g === name ? to : g));
        for (const [sid, g] of Object.entries(members)) if (g === name) members[sid] = to;
      }
      break;
    }
    case 'delete': {
      const name = groupName(op.name);
      need(name);
      groups = groups.filter((g) => g !== name);
      members = Object.fromEntries(Object.entries(members).filter(([, g]) => g !== name));
      break;
    }
    case 'assign': {
      const sid = sessionId(op.session);
      if (op.name === null || op.name === undefined || op.name === '') {
        delete members[sid];
      } else {
        const name = groupName(op.name);
        add(name);
        delete members[sid]; // 入れ直すと新しい順の末尾になる(古いものから捨てるため)
        members[sid] = name;
        const keys = Object.keys(members);
        if (keys.length > MEMBERS_PER_PROJECT_MAX) for (const k of keys.slice(0, keys.length - MEMBERS_PER_PROJECT_MAX)) delete members[k];
      }
      break;
    }
    case 'reorder': {
      if (!Array.isArray(op.groups)) throw new HttpError(400, 'groups は配列で指定してください');
      const want = op.groups.filter((g): g is string => typeof g === 'string' && groups.includes(g));
      groups = [...new Set([...want, ...groups])];
      break;
    }
    default:
      throw new HttpError(400, 'op が正しくありません(create / rename / delete / assign / reorder)');
  }
  const next = { ...map };
  if (groups.length) next[project] = { groups, members };
  else delete next[project];
  const keys = Object.keys(next);
  if (keys.length > PROJECTS_MAX) throw new HttpError(400, 'グループを持つプロジェクトが多すぎます');
  return next;
}

export class SessionGroups {
  constructor(
    private readonly store: Store,
    private readonly onChange: (map: SessionGroupMap) => void = () => {},
  ) {}

  all(): SessionGroupMap {
    return normalizeGroupMap(this.store.getSetting<unknown>(KEY));
  }

  apply(input: unknown): SessionGroupMap {
    const next = applyGroupOp(this.all(), input);
    this.store.setSetting(KEY, next);
    this.onChange(next);
    return next;
  }
}
