// プロジェクトの中のセッションのグループのテスト。
// 実行: npm run test -w @cc-hub/daemon
import assert from 'node:assert/strict';
import { SessionGroups, applyGroupOp, normalizeGroupMap } from '../src/project/groups';

let passed = 0;
function test(name: string, fn: () => void): void {
  try {
    fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    console.log(`FAIL ${name}\n     ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

const P = 'repo:abc';

test('作る・入れる・名前を変える・消す', () => {
  let m = applyGroupOp({}, { op: 'create', project: P, name: ' UI ' });
  assert.deepEqual(m[P], { groups: ['UI'], members: {} });
  m = applyGroupOp(m, { op: 'assign', project: P, session: 's1', name: 'UI' });
  m = applyGroupOp(m, { op: 'assign', project: P, session: 's2', name: 'バグ' }); // 無い名前は作る
  assert.deepEqual(m[P].groups, ['UI', 'バグ']);
  m = applyGroupOp(m, { op: 'rename', project: P, name: 'UI', to: '画面' });
  assert.deepEqual(m[P], { groups: ['画面', 'バグ'], members: { s1: '画面', s2: 'バグ' } });
  m = applyGroupOp(m, { op: 'delete', project: P, name: '画面' });
  assert.deepEqual(m[P], { groups: ['バグ'], members: { s2: 'バグ' } });
  m = applyGroupOp(m, { op: 'assign', project: P, session: 's2', name: null });
  assert.deepEqual(m[P], { groups: ['バグ'], members: {} });
  m = applyGroupOp(m, { op: 'delete', project: P, name: 'バグ' });
  assert.equal(m[P], undefined);
});

test('並べ替え: 書かなかったグループは後ろ、無い名前は無視', () => {
  let m = {};
  for (const n of ['a', 'b', 'c']) m = applyGroupOp(m, { op: 'create', project: P, name: n });
  m = applyGroupOp(m, { op: 'reorder', project: P, groups: ['c', 'x', 'a'] });
  assert.deepEqual((m as any)[P].groups, ['c', 'a', 'b']);
});

test('おかしな入力は断る', () => {
  assert.throws(() => applyGroupOp({}, { op: 'create', project: 'foo', name: 'a' }), /project/);
  assert.throws(() => applyGroupOp({}, { op: 'create', project: P, name: '  ' }), /空/);
  assert.throws(() => applyGroupOp({}, { op: 'create', project: P, name: 'x'.repeat(41) }), /40/);
  const m = applyGroupOp({}, { op: 'create', project: P, name: 'a' });
  assert.throws(() => applyGroupOp(m, { op: 'create', project: P, name: 'a' }), /もうあります/);
  assert.throws(() => applyGroupOp(m, { op: 'rename', project: P, name: 'z', to: 'y' }), /ありません/);
  assert.throws(() => applyGroupOp(m, { op: 'nope', project: P }), /op/);
});

test('保存して通知する。壊れた保存値は捨てる', () => {
  const mem = new Map<string, unknown>();
  const store = { getSetting: (k: string) => (mem.get(k) ?? null) as any, setSetting: (k: string, v: unknown) => void mem.set(k, v) } as any;
  let sent = 0;
  const g = new SessionGroups(store, () => sent++);
  g.apply({ op: 'assign', project: P, session: 's1', name: 'UI' });
  assert.equal(sent, 1);
  assert.deepEqual(g.all(), { [P]: { groups: ['UI'], members: { s1: 'UI' } } });
  assert.deepEqual(normalizeGroupMap({ [P]: { groups: ['a', 'a', 3], members: { s: 'zz', t: 'a' } }, x: 5 }), { [P]: { groups: ['a'], members: { t: 'a' } } });
});

console.log(`\n${passed} passed`);
