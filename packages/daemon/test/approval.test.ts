// 承認検出のテスト(実際の画面から採ったフィクスチャ)。
// 実行: npm run test -w @cc-hub/daemon
import assert from 'node:assert/strict';
import { approvalKeys, detectApproval, detectInputPrompt } from '../src/session/approval';

const pad = (n: number) => Array.from({ length: n }, () => '');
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

// AskUserQuestion: 選択肢の下に空行が 20 行以上あり、最下行にセッション名の罫線がある(末尾 25 行だけでは見えない)
const askUser = [
  ' ▐▛███▛█   Claude Code v2.1.295',
  '❯ AskUserQuestion ツールを使って、赤と青のどちらが好きか私に質問してください。',
  '─'.repeat(100),
  ' ☐ 好きな色 ',
  '',
  '赤と青、どちらが好きですか？',
  '',
  '❯ 1. 赤',
  '     赤を選びます',
  '  2. 青',
  '     青を選びます',
  '  3. Type something.',
  '─'.repeat(100),
  '  4. Chat about this',
  '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
  ...pad(22),
  '─'.repeat(70) + ' ask-user-red-or-blue-preference ─',
];

test('AskUserQuestion の選択肢と質問文を取り出す', () => {
  const a = detectApproval(askUser, 'D:\\WorkTree\\x\\wt-01');
  assert.ok(a, '検出されない');
  assert.equal(a.question, '赤と青、どちらが好きですか？');
  assert.deepEqual(
    a.options.map((o) => o.label),
    ['赤', '青', 'Type something.', 'Chat about this'],
  );
  assert.deepEqual(approvalKeys(a, '2'), ['2']);
});

// スマホの狭い画面: 質問文が折り返して何行にもなる。全文をつなげて取り出し、上の見出しのタブは入れない
test('AskUserQuestion: 折り返した質問文をつなげる(見出しのタブは入れない)', () => {
  const narrow = [
    '─'.repeat(40),
    '←  ☐ 見る端末  ☐ 開き方  ✔ Submit  →',
    '',
    'CC Hub での 360 度の映像のプレビュー',
    'は、どの端末で見られるようにしますか?',
    '(外部のサービスには上げません)',
    '',
    '❯ 1. PC とスマホの両方',
    '     両方で見る',
    '  2. PC 版だけ',
    '  3. Type something.',
    '─'.repeat(40),
    '  4. Chat about this',
    '',
    'Enter to select · ↑/↓ to navigate · Esc to cancel',
  ];
  const a = detectApproval(narrow, 'D:\\x');
  assert.ok(a);
  assert.equal(a.question, 'CC Hub での 360 度の映像のプレビューは、どの端末で見られるようにしますか?(外部のサービスには上げません)');
  const en = [...narrow];
  en.splice(3, 3, 'Which devices should be able to', 'preview the 360 video?');
  assert.equal(detectApproval(en, 'D:\\x')!.question, 'Which devices should be able to preview the 360 video?');
});

const trust = [
  '─'.repeat(100),
  ' Accessing workspace:',
  ' D:\\WorkTree\\is-odd\\wt-01',
  " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source",
  " Claude Code'll be able to read, edit, and execute files here.",
  ' Security guide',
  ' ❯ No, exit',
  '   Yes, I trust this folder',
  ' Enter to confirm · Esc to cancel',
  ...pad(30),
];

test('信頼ダイアログ(番号なし)を検出し、Yes はカーソル移動 + Enter', () => {
  const a = detectApproval(trust, 'D:\\WorkTree\\is-odd\\wt-01');
  assert.ok(a);
  assert.match(a.question, /信頼/);
  assert.equal(a.numbered, false);
  assert.deepEqual(approvalKeys(a, 'y'), ['\x1b[B', '\r']);
});

const permission = [
  '╭' + '─'.repeat(60) + '╮',
  '│ Bash command                                               │',
  '│   npm test -- --watch=false                                │',
  '│ Do you want to proceed?                                    │',
  '│ ❯ 1. Yes                                                   │',
  "│   2. Yes, and don't ask again for npm test commands        │",
  '│   3. No, and tell Claude what to do differently (esc)      │',
  '╰' + '─'.repeat(60) + '╯',
];

test('許可プロンプト(枠付き)を検出する', () => {
  const a = detectApproval(permission, 'C:\\x');
  assert.ok(a);
  assert.equal(a.question, 'Do you want to proceed?');
  assert.equal(a.options.length, 3);
});

const transcript = [
  '● 手順は次のとおりです。',
  '  1. 依存を入れる',
  '  2. テストを走らせる',
  '  3. コミットする',
  '',
  '─'.repeat(100),
  '❯ ',
  '─'.repeat(100),
  ...pad(20),
];

test('会話中の番号付きリストは承認と誤検知しない', () => {
  assert.equal(detectApproval(transcript, 'C:\\x'), null);
});

const answeredLater = [
  '❯ 1. 赤',
  '  2. 青',
  '● 青ですね。',
  '',
  '─'.repeat(100),
  '❯ ',
  '─'.repeat(100),
];

test('ヒントも質問文もない「❯ 1.」の残骸は検出しない', () => {
  assert.equal(detectApproval(answeredLater, 'C:\\x'), null);
});

test('入力欄: 罫線 2 本に挟まれた ❯ を見つける(起動中から入力待ちへの保険)', () => {
  const rule = '─'.repeat(40);
  assert.equal(detectInputPrompt(['✻ done', `${rule} name ─`, '❯ ', rule, '⏵⏵ auto mode on']), true);
  assert.equal(detectInputPrompt([rule, '❯ 複数行の', '  入力', rule]), true);
  // 起動中の画面・承認の選択肢(❯ 1. Yes)は入力欄ではない
  assert.equal(detectInputPrompt(['Do you want to proceed?', '❯ 1. Yes', '  2. No']), false);
  assert.equal(detectInputPrompt(['❯ ', rule]), false);
  assert.equal(detectInputPrompt([rule, '❯ 1. Yes', '  2. No']), false);
  assert.equal(detectInputPrompt([rule, '❯ 1. Yes', '  2. No', rule]), false);
});

// 複数選択の AskUserQuestion(v2.1.336 の画面): 数字はチェックの切り替え、送るのは番号の無い「Submit」行
const multi = (cursorOnSubmit: boolean) => [
  '─'.repeat(100),
  '←  ☐ 果物  ✔ Submit  →',
  '',
  '好きな果物は？(複数可)',
  '',
  `${cursorOnSubmit ? '  ' : '❯ '}1. [✔] りんご`,
  '     りんご',
  '  2. [ ] みかん',
  '     みかん',
  '  3. [ ] ぶどう',
  '     ぶどう',
  '  4. [ ] Type something',
  `${cursorOnSubmit ? '❯ ' : '     '}Submit`,
  '─'.repeat(100),
  '  5. Chat about this',
  '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
];

test('複数選択: Submit 行を選択肢に入れ、矢印で移って Enter で送る', () => {
  const a = detectApproval(multi(false), 'C:\\x')!;
  assert.deepEqual(
    a.options.map((o) => o.n + (o.selected ? '*' : '')),
    ['1*', '2', '3', '4', 'submit', '5'],
  );
  assert.equal(a.options[4].label, 'Submit');
  assert.deepEqual(approvalKeys(a, 'submit'), ['\x1b[B', '\x1b[B', '\x1b[B', '\x1b[B', '\r']);
  // チェックの切り替えは今までどおり数字
  assert.deepEqual(approvalKeys(a, '2'), ['2']);
  const b = detectApproval(multi(true), 'C:\\x')!;
  assert.equal(b.options.find((o) => o.selected)?.n, 'submit');
  assert.deepEqual(approvalKeys(b, 'submit'), ['\r']);
  // 送ったあとの確認画面(操作ヒントが無い)
  const review = detectApproval(
    [
      '─'.repeat(100),
      '←  ☒ 果物  ✔ Submit  →',
      'Review your answers',
      ' ● 好きな果物は？(複数可)',
      '   → みかん, ぶどう',
      '❯ 1. Submit answers',
      '  2. Cancel',
      '─'.repeat(70) + ' ms-test2 ─',
    ],
    'C:\\x',
  )!;
  assert.equal(review.question, '回答の確認: 好きな果物は？(複数可) → みかん, ぶどう');
  assert.deepEqual(review.options.map((o) => o.label), ['Submit answers', 'Cancel']);
  // 単一選択の質問には Submit を足さない
  assert.ok(!detectApproval(askUser, 'C:\\x')!.options.some((o) => o.n === 'submit'));
});

console.log(`\n${passed} passed`);
