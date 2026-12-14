// CC Hub の MCP サーバーのツール定義(説明文・入力スキーマ・入力の検証・処理)。
// 呼び出し元の claude は自分が誰かを名乗らないため、セッション / プロジェクトは引数の cwd(作業フォルダ)から推定する。
// (ヘッダー X-CC-Hub-Session が展開済みで届いた場合はそれを優先する)
import fs from 'node:fs';
import path from 'node:path';
import { SESSION_MODELS } from '@cc-hub/shared';
import type { Preview360, AppLauncher, DeployJob, FolderProject, ModePreset, RepoInfo, ServerInfo, SessionInfo, StartSessionRequest } from '@cc-hub/shared';
import type { DeployService } from '../deploy/service';
import type { FirebaseInfoService } from '../firebase/info';
import { infoSummary } from '../firebase/info';
import { FIREBASE_TARGETS } from '../firebase/config';
import type { InstructionsService, ProjectKey } from '../project/instructions';
import { HttpError } from '../util';
import { launchUnity, unityStatus } from '../unity/launcher';
import { LAUNCHER_COMMAND_MAX, LAUNCHER_LABEL_MAX, LAUNCHER_MAX, unityMessage } from '../session/launchers';
import { IMAGES_MAX, IMAGE_MAX_BYTES } from '../notify/images';
import { folderKey } from '../project/folders';
import { mediaKind } from '../media';

export class ToolInputError extends Error {}

type PropSpec =
  | { type: 'string'; description: string; maxLength?: number; enum?: string[] }
  | { type: 'boolean'; description: string }
  /** items = 選べる値(省略時は任意の文字列) */
  | { type: 'array'; description: string; items?: string[]; maxItems?: number };

export interface ToolDef {
  name: string;
  description: string;
  props: Record<string, PropSpec>;
  required: string[];
  /** 読み取りのみのツールか(MCP の annotations) */
  readOnly: boolean;
}

const CWD_PROP: PropSpec = {
  type: 'string',
  description: 'あなた(Claude)の現在の作業ディレクトリの絶対パス。CC Hub はこれでセッションとプロジェクトを特定します。必ず渡してください。',
  maxLength: 1000,
};

export const TOOLS: ToolDef[] = [
  {
    name: 'list_servers',
    description:
      'CC Hub に登録されているアップロード先のサーバー(レンタルサーバーなどの FTP / FTPS / SFTP)の一覧を返します。' +
      '名前・公開 URL・アップロード先フォルダ・既定のアップロード元フォルダ・ビルドコマンドを含みます(パスワードなどの秘密は含みません)。' +
      'request_deploy の前に、送り先の名前と既定のフォルダを確認するのに使ってください。',
    props: {},
    required: [],
    readOnly: true,
  },
  {
    name: 'add_server',
    description:
      'アップロード先のサーバー(レンタルサーバーなどの FTP / FTPS / SFTP)を CC Hub に新しく登録します。ユーザーに頼まれたときだけ使ってください。' +
      'パスワードはこのツールでは受け取りません(会話に残さないため)。パスワード認証なら、登録後にユーザーへ「CC Hub の設定 → サーバーでパスワードを入力して接続テストしてください」と伝えてください。' +
      'パスワードを会話でユーザーに聞かないでください。SFTP の鍵認証なら keyPath に秘密鍵ファイルの絶対パスを渡します(鍵の中身は渡さない)。' +
      '既に同じ名前のサーバーがあるとエラーになります(登録済みのサーバーの変更・削除は CC Hub の画面で行います)。' +
      'リモートの余分なファイルを消す設定(deleteExtra)は、ここでは常にオフで登録します。登録後は request_deploy でこのサーバーへのアップロードを申請できます。',
    props: {
      cwd: CWD_PROP,
      name: { type: 'string', description: 'サーバーの表示名(例: 「ポートフォリオ本番」)。request_deploy でこの名前を使います', maxLength: 100 },
      protocol: { type: 'string', description: '接続方式', enum: ['ftp', 'ftps', 'sftp'] },
      host: { type: 'string', description: 'ホスト名(例: sv1234.xserver.jp)', maxLength: 255 },
      port: { type: 'string', description: 'ポート番号(省略時は SFTP 22 / FTP・FTPS 21)', maxLength: 5 },
      username: { type: 'string', description: 'ログインのユーザー名', maxLength: 200 },
      keyPath: { type: 'string', description: 'SFTP の鍵認証にするときの秘密鍵ファイルの絶対パス(省略時はパスワード認証)', maxLength: 1000 },
      remoteDir: { type: 'string', description: 'アップロード先のフォルダ(例: /home/user/example.com/public_html/portfolio)', maxLength: 1000 },
      publicUrl: { type: 'string', description: '公開 URL(例: https://example.com/portfolio/)', maxLength: 1000 },
      defaultLocalDir: { type: 'string', description: '既定のアップロード元のフォルダ(ビルド出力なら dist など。相対パスは cwd 基準)', maxLength: 1000 },
      buildCommand: { type: 'string', description: 'アップロード前に実行するビルドコマンド(例: npm run build。アップロード元のプロジェクトのフォルダで実行)', maxLength: 1000 },
      exclude: { type: 'array', description: '送らないもの(例: ["*.map", "drafts/"]。.git・node_modules・.cc-hub は常に除外)', maxItems: 100 },
      note: { type: 'string', description: 'メモ(用途など)', maxLength: 2000 },
    },
    required: ['cwd', 'name', 'protocol', 'host', 'username', 'remoteDir'],
    readOnly: false,
  },
  {
    name: 'request_deploy',
    description:
      'サーバーへのアップロード(デプロイ)を申請します。このツールはすぐには送信しません。' +
      'CC Hub の承認キューに申請が入り、ユーザーが CC Hub の画面で承認するとビルド → 差分計算 → 送信が自動で行われます。' +
      '呼び出した後は「CC Hub で承認してください」とユーザーに伝え、必要なら get_deploy_status で結果を確認してください。' +
      '同じ内容の申請を何度も出さないでください。localDir を省略するとサーバーの既定のフォルダを使います(相対パスは cwd 基準)。' +
      'note には何を・なぜ公開するのかを日本語で 1〜3 文で書いてください(ユーザーが承認の判断に使います)。',
    props: {
      server: { type: 'string', description: 'サーバーの名前または ID(list_servers で確認)', maxLength: 200 },
      localDir: { type: 'string', description: 'アップロード元のフォルダ(省略時はサーバーの既定)。ビルド出力ならその出力フォルダ', maxLength: 1000 },
      note: { type: 'string', description: '申請理由(必須)。例: 「トップページの文言修正を公開します」', maxLength: 2000 },
      cwd: CWD_PROP,
    },
    required: ['server', 'note'],
    readOnly: false,
  },
  {
    name: 'get_deploy_status',
    description:
      'request_deploy / request_firebase_deploy で出したデプロイの状態を返します。state: pending_approval(承認待ち)/ planning(ビルド・差分計算中)/ ' +
      'uploading / preview_ready(Firebase: プレビュー URL に公開済み。ユーザーが本番に反映するのを待っています)/ done(完了。url が公開 URL)/ ' +
      'failed(error に理由)/ rejected(却下)/ cancelled。' +
      '承認待ちのあいだ短い間隔で何度も呼ばないでください。',
    props: { deployId: { type: 'string', description: 'request_deploy / request_firebase_deploy が返した deployId', maxLength: 100 } },
    required: ['deployId'],
    readOnly: true,
  },
  {
    name: 'list_sessions',
    description:
      'CC Hub が把握している Claude Code のセッションの一覧(名前・作業フォルダ・状態・ブランチ・作業内容の要約)を返します。読み取りのみです。',
    props: {},
    required: [],
    readOnly: true,
  },
  {
    name: 'get_session',
    description: 'CC Hub のセッション 1 件の詳細(状態・作業フォルダ・ブランチ・直近の発言の要約など)を返します。読み取りのみです。',
    props: { id: { type: 'string', description: 'セッション ID(list_sessions の id)', maxLength: 100 } },
    required: ['id'],
    readOnly: true,
  },
  {
    name: 'firebase_status',
    description:
      'cwd のフォルダ(または上位)にある Firebase のプロジェクトの状況を返します: プロジェクト ID(.firebaserc の default)・ログイン中のアカウント・' +
      'firebase.json に設定のあるサービス(デプロイできる対象)・Hosting の本番 URL・公開中のプレビューチャンネルの URL・Functions の一覧。読み取りのみです。' +
      'request_firebase_deploy の前に、対象とプロジェクトを確認するのに使ってください。error があればその内容をユーザーに伝えてください(例: firebase login が必要)。',
    props: { cwd: CWD_PROP },
    required: ['cwd'],
    readOnly: true,
  },
  {
    name: 'request_firebase_deploy',
    description:
      'Firebase へのデプロイを申請します(承認制)。このツールはすぐにはデプロイしません。CC Hub の承認キューに申請が入り、ユーザーが承認すると実行されます。\n' +
      '- Hosting は、承認後まずプレビューチャンネル(7 日で消える一時的な URL)に公開されます。本番(live)への反映は、ユーザーがプレビューを確認してから CC Hub で行います\n' +
      '- Hosting と functions などを一緒に申請した場合、functions などは本番に反映するときにまとめてデプロイされます\n' +
      '- Hosting 以外だけ(functions / firestore:rules / firestore:indexes / storage)の申請や preview: false は、承認後すぐ本番にデプロイされます\n' +
      '呼び出した後は「CC Hub で承認してください」とユーザーに伝え、必要なら get_deploy_status で状態(preview_ready ならプレビュー URL)を確認してください。' +
      'ビルドが必要なら申請の前に自分でビルドしておいてください(firebase.json の predeploy は CLI が実行します)。同じ内容の申請を何度も出さないでください。' +
      'note には何を・なぜデプロイするのかを日本語で 1〜3 文で書いてください。',
    props: {
      cwd: CWD_PROP,
      targets: { type: 'array', items: [...FIREBASE_TARGETS], description: `デプロイする対象(1 つ以上): ${FIREBASE_TARGETS.join(' / ')}。firebase.json に設定のあるものだけ` },
      note: { type: 'string', description: '申請理由(必須)。例: 「お知らせページを追加したので公開します」', maxLength: 2000 },
      preview: { type: 'boolean', description: 'Hosting をまずプレビューに出すか(既定 true。false は本番へ直接。特に理由が無ければ省略してください)' },
    },
    required: ['cwd', 'targets', 'note'],
    readOnly: false,
  },
  {
    name: 'get_project_instructions',
    description:
      'このプロジェクトの「共通の指示」を返します。共通の指示は、CC Hub がこのプロジェクトで起動するすべてのセッションに自動で渡すルール集です' +
      '(このセッションにも既に渡されている場合があります)。update_project_instructions で書き換える前に必ず現在の内容を読んでください。',
    props: { cwd: CWD_PROP },
    required: [],
    readOnly: true,
  },
  {
    name: 'update_project_instructions',
    description:
      'このプロジェクトの「共通の指示」を全文置き換えます。ユーザーに頼まれたときだけ使ってください。書き方のルール:\n' +
      '- 先に get_project_instructions で現在の内容を読み、頼まれていない既存の内容は残す(消す・書き換えるのは依頼された部分だけ)\n' +
      '- 200 行以内(できるだけ短く)。1 行 1 ルールの簡潔な箇条書き(「- 」)で、必要なら短い見出しで分ける\n' +
      '- 日本語・命令形で書く。説明や経緯は書かない。重複や矛盾はまとめる\n' +
      '- パスワード・トークン・個人情報などの秘密は書かない\n' +
      '200 行を超えても保存されますが warning が返るので、その場合は要点を絞って書き直してください。' +
      '変更は次に起動するセッションから反映されます。',
    props: {
      content: { type: 'string', description: '新しい指示の全文(Markdown)', maxLength: 200_000 },
      cwd: CWD_PROP,
    },
    required: ['content'],
    readOnly: false,
  },
  {
    name: 'unity_status',
    description:
      'cwd のフォルダ(またはその上位)の Unity プロジェクトについて、エディタのバージョン(ProjectVersion.txt)・そのバージョンがインストール済みか・' +
      'いまエディタで開いているか(runningPid)を返します。読み取りのみです。',
    props: { cwd: CWD_PROP },
    required: ['cwd'],
    readOnly: true,
  },
  {
    name: 'launch_unity',
    description:
      'cwd のフォルダ(またはその上位)の Unity プロジェクトを、ProjectVersion.txt のバージョンの Unity エディタで開きます。' +
      '既にこのプロジェクトを開いているエディタがあれば何もしません(launched: false)。' +
      'エディタでの確認・Unity の MCP(unity-editor-mcp など)での操作が必要なとき、またはユーザーに頼まれたときに使ってください。' +
      '起動直後はインポートやコンパイルで数十秒〜数分かかるので、エディタに接続する操作は少し待ってから行ってください。' +
      'バージョンがインストールされていなければエラーになるので、その場合は Unity Hub でのインストールをユーザーに頼んでください。',
    props: { cwd: CWD_PROP },
    required: ['cwd'],
    readOnly: false,
  },
  {
    name: 'set_app_launcher',
    description:
      'このセッションに「アプリを開く」ボタンを登録します。ユーザーが CC Hub のボタンからいつでも起動できるようにする。' +
      "Unity プロジェクトなら kind: 'unity'(command は不要。そのフォルダの Unity プロジェクトを Unity エディタで開きます)。" +
      "自作ツールならそのツールを起動するコマンド(kind: 'command'。例: npm run tool / python tools\\map_editor.py / \"C:\\Tools\\Viewer.exe\" \"{cwd}\\out\")。" +
      '{cwd} は作業フォルダ(このセッションの worktree)に置き換わり、コマンドは作業フォルダで切り離して起動されます(終了は待ちません)。' +
      `同じ label のボタンがあれば上書きします。label は短い表示名(${LAUNCHER_LABEL_MAX} 文字まで)、ボタンは 1 セッション ${LAUNCHER_MAX} 個まで。` +
      'ツールを作った・起動方法が決まったときに登録し、登録したことをユーザーに伝えてください。結果は登録後のボタンの一覧です。',
    props: {
      cwd: CWD_PROP,
      label: { type: 'string', description: `ボタンの表示名(例: 「Unity」「マップエディタ」)。${LAUNCHER_LABEL_MAX} 文字まで`, maxLength: LAUNCHER_LABEL_MAX + 20 },
      kind: { type: 'string', description: "'command'(既定。command を実行)か 'unity'(Unity エディタで開く)", enum: ['command', 'unity'] },
      command: {
        type: 'string',
        description: `kind 'command' のとき必須。起動するコマンドライン(1 行、${LAUNCHER_COMMAND_MAX} 文字まで)。{cwd} は作業フォルダに置き換わります`,
        maxLength: LAUNCHER_COMMAND_MAX,
      },
    },
    required: ['cwd', 'label'],
    readOnly: false,
  },
  {
    name: 'remove_app_launcher',
    description: 'set_app_launcher で登録した「アプリを開く」ボタンを label で削除します。ユーザーに頼まれたとき、またはツールが無くなったときに使ってください。',
    props: {
      cwd: CWD_PROP,
      label: { type: 'string', description: '削除するボタンの表示名', maxLength: LAUNCHER_LABEL_MAX + 20 },
    },
    required: ['cwd', 'label'],
    readOnly: false,
  },
  {
    name: 'list_projects',
    description:
      'CC Hub に登録されているプロジェクトの一覧を返します: リポジトリ(id・名前・状態。セッションは専用の worktree で動く)と、フォルダのプロジェクト(そのフォルダで直接動く)。' +
      'あわせて start_session で選べるモード(mode)とモデル(model)も返します。読み取りのみです。start_session / register_project の前に確認してください。',
    props: {},
    required: [],
    readOnly: true,
  },
  {
    name: 'register_project',
    description:
      'フォルダを CC Hub の「フォルダのプロジェクト」として登録し、ホームとサイドバーにいつも出るようにします(Git が無くてもよい。フォルダの中身には触れません)。' +
      'path を省略すると cwd を登録します。既に登録済みのフォルダや、登録済みのリポジトリの中なら何もしません。' +
      'ユーザーに頼まれたとき、または新しく作ったプロジェクトを CC Hub から使えるようにしたいときに使ってください。GitHub のリポジトリの登録(クローン)はこのツールではできません(CC Hub の画面で行います)。',
    props: {
      cwd: CWD_PROP,
      path: { type: 'string', description: '登録するフォルダの絶対パス(省略時は cwd)', maxLength: 1000 },
    },
    required: ['cwd'],
    readOnly: false,
  },
  {
    name: 'start_session',
    description:
      'CC Hub で新しい Claude Code のセッションを起動し、instruction を最初の指示として渡します。起動したセッションは CC Hub の一覧に出て、ユーザーが画面から操作できます。' +
      'project にはリポジトリの id(list_projects)かフォルダの絶対パスを渡します。省略するとこのセッションと同じプロジェクトで起動します。' +
      'リポジトリなら専用の worktree とブランチ(feat/…)を用意してから起動します(数十秒かかることがあります)。フォルダならそのフォルダで直接起動します。' +
      'ユーザーに頼まれたときだけ使ってください。自分の作業を手分けするためにむやみに起動しないでください(短い時間に起動できる数には上限があります)。' +
      '起動したらセッションの名前をユーザーに伝えてください。',
    props: {
      cwd: CWD_PROP,
      instruction: { type: 'string', description: '新しいセッションに渡す最初の指示(日本語で具体的に)', maxLength: 20_000 },
      project: { type: 'string', description: 'リポジトリの id(例: owner/name)か、フォルダの絶対パス。省略時はこのセッションと同じプロジェクト', maxLength: 1000 },
      name: { type: 'string', description: 'セッションの表示名(省略時は自動)', maxLength: 80 },
      mode: { type: 'string', description: 'モードの id(list_projects の modes。省略時は plain)', maxLength: 40 },
      model: { type: 'string', description: 'モデルの id(list_projects の models。省略時はモードか CC Hub の既定)', maxLength: 40 },
    },
    required: ['cwd', 'instruction'],
    readOnly: false,
  },
  {
    name: 'send_images',
    description:
      '画像(スクリーンショット・モック・生成した図など)を Discord に送って、ユーザーに見てもらいます。' +
      'すぐには送りません。このターンが終わったとき(入力待ちの通知)に、その通知のスレッドにまとめて投稿します。' +
      `png / jpg / gif / webp、1 ターン ${IMAGES_MAX} 枚まで、1 枚 ${IMAGE_MAX_BYTES / 1024 / 1024}MB まで。何度か呼ぶと足されます。` +
      '画面やデザインをユーザーに確認してほしいとき、ユーザーに画像を送るよう頼まれたときに使ってください。' +
      '画像はファイルに保存してからパスを渡してください(相対パスは cwd 基準)。caption には何の画像か・何を確認してほしいかを日本語で短く書いてください。',
    props: {
      cwd: CWD_PROP,
      paths: { type: 'array', description: `送る画像ファイルのパス(${IMAGES_MAX} 個まで)`, maxItems: IMAGES_MAX },
      caption: { type: 'string', description: '画像に添える説明(例: 「ログイン画面のモック。ボタンの色を見てください」)', maxLength: 1500 },
    },
    required: ['cwd', 'paths'],
    readOnly: false,
  },
  {
    name: 'preview_360',
    description:
      '360 度の映像(equirectangular 2:1 の動画 mp4 / mov / webm、または静止画 jpg / png)を、CC Hub の画面(PC とスマホ)でユーザーに見回してもらいます。' +
      'セッションの画面に「360° プレビュー」の帯が出て、ユーザーが開くとドラッグで見回せます(動画は再生・シーク・← → で 5 秒送り)。' +
      'ファイルは外部には送りません(ユーザーの PC から CC Hub の画面に配信するだけ)。' +
      '書き出しが終わって確かめてほしいときに使ってください。ファイルはこのセッションの作業フォルダの中に置いてください(相対パスは cwd 基準)。' +
      '本番のファイルが重い(数 GB など)ときは、確認用の軽い版(4K など)を light_path に渡すと、スマホではそちらを使います。',
    props: {
      cwd: CWD_PROP,
      path: { type: 'string', description: '360 度の映像のファイルのパス', maxLength: 1000 },
      light_path: { type: 'string', description: 'スマホ用の軽い版のパス(省略可。例: 確認用の 4K 版)', maxLength: 1000 },
      title: { type: 'string', description: '何の映像か(例: 「v12 歌詞入り・確認用」)。省略時はファイル名', maxLength: 120 },
    },
    required: ['cwd', 'path'],
    readOnly: false,
  },
];

/** MCP の tools/list に返す形 */
export function listToolsResult(): { tools: unknown[] } {
  return {
    tools: TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(
          Object.entries(t.props).map(([k, p]) => {
            if (p.type === 'array') {
              const items = p.items ? { type: 'string', enum: p.items } : { type: 'string' };
              return [k, { type: 'array', description: p.description, items, minItems: 1, ...(p.maxItems ? { maxItems: p.maxItems } : {}), uniqueItems: true }];
            }
            if (p.type === 'boolean') return [k, { type: 'boolean', description: p.description }];
            return [k, { type: p.type, description: p.description, ...(p.maxLength ? { maxLength: p.maxLength } : {}), ...(p.enum ? { enum: p.enum } : {}) }];
          }),
        ),
        required: t.required,
        additionalProperties: false,
      },
      annotations: { readOnlyHint: t.readOnly, destructiveHint: false, openWorldHint: false },
    })),
  };
}

/** 検証済みの引数(文字列 / 真偽値 / 文字列の配列) */
export type ToolArgs = Record<string, any>;

/** 入力の検証。未知の引数・型違い・必須の欠け・長すぎる値・選べない値はエラー */
export function validateArgs(name: string, args: unknown): ToolArgs {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new ToolInputError(`不明なツールです: ${name}`);
  const a = args == null ? {} : args;
  if (typeof a !== 'object' || Array.isArray(a)) throw new ToolInputError('引数はオブジェクトで指定してください');
  const out: ToolArgs = {};
  for (const [k, v] of Object.entries(a as Record<string, unknown>)) {
    const p = t.props[k];
    if (!p) throw new ToolInputError(`不明な引数です: ${k}(使える引数: ${Object.keys(t.props).join(', ') || 'なし'})`);
    if (v == null) continue;
    if (p.type === 'boolean') {
      if (typeof v !== 'boolean') throw new ToolInputError(`${k} は true / false で指定してください`);
      out[k] = v;
      continue;
    }
    if (p.type === 'array') {
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new ToolInputError(`${k} は文字列の配列で指定してください(例: ["hosting"])`);
      const bad = p.items ? v.find((x) => !p.items!.includes(x)) : undefined;
      if (bad !== undefined) throw new ToolInputError(`${k} に使えない値です: ${bad}(使えるもの: ${p.items!.join(', ')})`);
      if (p.maxItems && v.length > p.maxItems) throw new ToolInputError(`${k} は ${p.maxItems} 個までです`);
      out[k] = [...new Set(v as string[])];
      continue;
    }
    if (typeof v !== 'string') throw new ToolInputError(`${k} は文字列で指定してください`);
    if (p.maxLength && v.length > p.maxLength) throw new ToolInputError(`${k} が長すぎます(${p.maxLength} 文字まで)`);
    if (p.enum && !p.enum.includes(v)) throw new ToolInputError(`${k} に使えない値です: ${v}(使えるもの: ${p.enum.join(', ')})`);
    out[k] = v;
  }
  for (const k of t.required) {
    const v = out[k];
    if (v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length)) throw new ToolInputError(`${k} を指定してください`);
  }
  if (out.cwd != null && !path.isAbsolute(out.cwd)) throw new ToolInputError('cwd は絶対パスで指定してください');
  return out;
}

// ------------------------------------------------------------ 処理
export interface McpDeps {
  deploy: DeployService;
  /** Firebase の状況(無ければ firebase_status はエラー) */
  firebase?: FirebaseInfoService | null;
  sessions: () => Record<string, SessionInfo>;
  instructions: InstructionsService;
  /** cwd がプールのリポジトリ(.base / worktree)なら repoId */
  repoIdForCwd: (cwd: string) => string | null;
  /** 「アプリを開く」ボタンの登録 / 削除(SessionManager)。無ければ set_app_launcher はエラー */
  launchers?: {
    upsert: (sessionId: string, spec: { label: string; kind: string; command: string | null }) => AppLauncher[];
    remove: (sessionId: string, label: string) => AppLauncher[];
  } | null;
  /** Discord に送る画像を預ける(NotifyService)。戻り値 = このターンで預かっている枚数。無ければ send_images はエラー */
  images?: { queue: (sessionId: string, paths: string[], cwd: string | null, caption: string) => number } | null;
  /** 360 度の映像のプレビューを足す(SessionManager)。無ければ preview_360 はエラー */
  previews360?: { add: (sessionId: string, p: Omit<Preview360, 'id' | 'at'>) => Preview360 } | null;
  /** プロジェクトの一覧・フォルダの登録・セッションの起動。無ければ list_projects などはエラー */
  projects?: {
    repos: () => RepoInfo[];
    folders: () => FolderProject[];
    addFolder: (p: string) => FolderProject[];
    modes: () => ModePreset[];
    /** repoId があればリポジトリの worktree、無ければ cwd のフォルダで起動 */
    start: (req: StartSessionRequest) => SessionInfo;
  } | null;
}

/** start_session の回数制限(呼び出し元ごと、START_WINDOW_MS のあいだに START_MAX 回まで) */
export const START_MAX = 5;
export const START_WINDOW_MS = 10 * 60_000;
const startLog = new Map<string, number[]>();
export function resetStartLog(): void {
  startLog.clear();
}

function launcherSummary(l: AppLauncher) {
  return { label: l.label, kind: l.kind, command: l.command, addedBy: l.addedBy, lastRunAt: l.lastRunAt ? new Date(l.lastRunAt).toISOString() : null, lastError: l.lastError };
}

export interface CallContext {
  /** ヘッダー X-CC-Hub-Session(展開済みで、存在するセッションのときだけ) */
  sessionId: string | null;
}

function serverSummary(s: ServerInfo) {
  return {
    id: s.id,
    name: s.name,
    protocol: s.protocol,
    host: s.host,
    port: s.port,
    username: s.username,
    auth: s.auth.type,
    /** パスワード / 鍵が設定済みか(false ならユーザーが CC Hub の画面で入力する必要がある) */
    hasSecret: s.auth.type === 'key' ? true : s.auth.hasSecret,
    remoteDir: s.remoteDir,
    publicUrl: s.publicUrl,
    defaultLocalDir: s.defaultLocalDir,
    buildCommand: s.buildCommand,
    deleteExtra: s.deleteExtra,
    note: s.note || undefined,
    lastDeployAt: s.lastDeployAt ? new Date(s.lastDeployAt).toISOString() : null,
  };
}

function sessionSummary(s: SessionInfo) {
  return {
    id: s.id,
    name: s.name,
    cwd: s.cwd,
    status: s.status,
    managed: s.managed,
    repoId: s.repoId,
    branch: s.branch,
    task: s.task ?? null,
    lastMessage: s.lastMessage,
    lastEventAt: new Date(s.lastEventAt).toISOString(),
  };
}

function deploySummary(j: DeployJob) {
  return {
    deployId: j.id,
    server: j.serverName,
    state: j.state,
    localDir: j.localDir,
    url: j.url,
    error: j.error,
    plan: j.plan ? { upload: j.plan.upload.length, delete: j.plan.delete.length, unchanged: j.plan.unchanged, totalBytes: j.plan.totalBytes } : null,
    progress: j.progress,
    logTail: j.log.slice(-10),
    ...(j.firebase
      ? {
          firebase: {
            projectId: j.firebase.projectId,
            targets: j.firebase.targets,
            preview: j.firebase.preview,
            channel: j.firebase.channel,
            previewUrl: j.firebase.previewUrl,
            previewExpiresAt: j.firebase.previewExpiresAt ? new Date(j.firebase.previewExpiresAt).toISOString() : null,
            promoted: j.firebase.promoted,
          },
        }
      : {}),
  };
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent).toLowerCase(), path.resolve(child).toLowerCase());
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/** cwd からセッションを推定する(cwd がいちばん近い = 深い、動いているもの優先、新しいもの優先) */
export function sessionForCwd(all: SessionInfo[], cwd: string): SessionInfo | null {
  const cands = all.filter((s) => !!s.cwd && isInside(s.cwd, cwd));
  if (!cands.length) return null;
  const live = (s: SessionInfo) => (s.status === 'stopped' || s.status === 'error' ? 0 : 1);
  cands.sort((a, b) => b.cwd.length - a.cwd.length || live(b) - live(a) || b.lastEventAt - a.lastEventAt);
  return cands[0];
}

export async function callTool(name: string, rawArgs: unknown, d: McpDeps, ctx: CallContext): Promise<unknown> {
  const a = validateArgs(name, rawArgs);
  const all = () => Object.values(d.sessions());
  const caller = (): SessionInfo | null => {
    if (ctx.sessionId) {
      const s = d.sessions()[ctx.sessionId];
      if (s) return s;
    }
    return a.cwd ? sessionForCwd(all(), a.cwd) : null;
  };
  const projectKey = (): ProjectKey => {
    const s = ctx.sessionId ? d.sessions()[ctx.sessionId] : null;
    const cwd = a.cwd ?? s?.cwd ?? null;
    if (!cwd) throw new ToolInputError('cwd(あなたの現在の作業ディレクトリの絶対パス)を指定してください');
    // プールの worktree / .base ならリポジトリの指示
    const repoId = s?.repoId ?? d.repoIdForCwd(cwd);
    if (repoId) return { repoId, cwd: null };
    return d.instructions.keyForCwd(cwd);
  };
  switch (name) {
    case 'list_servers':
      return { servers: d.deploy.serverList().map(serverSummary) };
    case 'add_server': {
      if (d.deploy.findServer(a.name)) throw new ToolInputError(`同じ名前のサーバーがあります: ${a.name}(変更は CC Hub の画面で行います。別のサーバーなら別の名前にしてください)`);
      let defaultLocalDir: string | null = a.defaultLocalDir ? String(a.defaultLocalDir).trim() : null;
      if (defaultLocalDir && !path.isAbsolute(defaultLocalDir)) defaultLocalDir = path.resolve(a.cwd, defaultLocalDir);
      const s = await d.deploy.createServer({
        name: a.name,
        protocol: a.protocol,
        host: String(a.host).trim(),
        port: a.port ? String(a.port).trim() : null,
        username: a.username,
        auth: a.keyPath ? { type: 'key', keyPath: String(a.keyPath).trim() } : { type: 'password' },
        remoteDir: a.remoteDir,
        publicUrl: a.publicUrl ?? null,
        defaultLocalDir,
        buildCommand: a.buildCommand ?? null,
        exclude: a.exclude ?? [],
        deleteExtra: false,
        note: a.note ?? '',
      });
      const needSecret = s.auth.type === 'password';
      return {
        server: serverSummary(s),
        message:
          `サーバー「${s.name}」を CC Hub に登録しました。` +
          (needSecret
            ? 'パスワードはまだ設定されていません。ユーザーに「CC Hub の設定 → サーバーで、このサーバーのパスワードを入力して接続テストしてください」と伝えてください(パスワードを会話で聞かないでください)。'
            : 'ユーザーに CC Hub の設定 → サーバーで接続テストをしてもらってください。') +
          'その後 request_deploy でアップロードを申請できます。',
      };
    }
    case 'request_deploy': {
      const s = caller();
      let localDir = a.localDir ?? null;
      if (localDir && !path.isAbsolute(localDir)) {
        if (!a.cwd) throw new ToolInputError('localDir を相対パスで指定するときは cwd も指定してください');
        localDir = path.resolve(a.cwd, localDir);
      }
      const job = d.deploy.requestFromClaude({ server: a.server, localDir, note: a.note, sessionId: s?.id ?? null });
      return {
        deployId: job.id,
        state: job.state,
        server: job.serverName,
        localDir: job.localDir,
        message:
          'アップロードを申請しました。まだ送信されていません。ユーザーが CC Hub の画面で承認すると、ビルド → 差分計算 → 送信が自動で行われます。' +
          'ユーザーに「CC Hub で承認してください」と伝えてください。結果は get_deploy_status で確認できます。',
      };
    }
    case 'firebase_status': {
      if (!d.firebase) throw new ToolInputError('Firebase の機能は使えません');
      return infoSummary(await d.firebase.get(a.cwd));
    }
    case 'request_firebase_deploy': {
      const s = caller();
      const job = d.deploy.requestFirebaseFromClaude({ cwd: a.cwd, targets: a.targets, note: a.note, preview: a.preview ?? null, sessionId: s?.id ?? null });
      const fb = job.firebase!;
      const previewFirst = fb.preview && fb.targets.includes('hosting');
      return {
        deployId: job.id,
        state: job.state,
        projectId: fb.projectId,
        projectDir: fb.projectDir,
        targets: fb.targets,
        preview: previewFirst,
        message:
          'Firebase へのデプロイを申請しました。まだデプロイされていません。ユーザーに「CC Hub で承認してください」と伝えてください。' +
          (previewFirst
            ? '承認されると Hosting はまずプレビュー URL に公開されます(state: preview_ready)。本番への反映はユーザーがプレビューを確認してから CC Hub で行います' +
              (fb.targets.length > 1 ? '(Hosting 以外の対象もそのときにデプロイされます)。' : '。')
            : '承認されるとすぐ本番にデプロイされます。') +
          '結果は get_deploy_status で確認できます。',
      };
    }
    case 'get_deploy_status': {
      const j = d.deploy.job(a.deployId);
      if (!j) throw new ToolInputError(`アップロードが見つかりません: ${a.deployId}`);
      return deploySummary(j);
    }
    case 'list_sessions':
      return { sessions: all().sort((x, y) => y.lastEventAt - x.lastEventAt).map(sessionSummary) };
    case 'get_session': {
      const s = d.sessions()[a.id];
      if (!s) throw new ToolInputError(`セッションが見つかりません: ${a.id}`);
      return sessionSummary(s);
    }
    case 'get_project_instructions': {
      const k = projectKey();
      const ins = d.instructions.get(k);
      return { project: k.repoId ?? k.cwd, content: ins.content, lineCount: ins.lineCount, limit: ins.limit, warning: ins.warning, updatedAt: ins.updatedAt, updatedBy: ins.updatedBy };
    }
    case 'update_project_instructions': {
      const k = projectKey();
      const ins = d.instructions.put(k, a.content, 'claude');
      return {
        project: k.repoId ?? k.cwd,
        lineCount: ins.lineCount,
        limit: ins.limit,
        ...(ins.warning ? { warning: ins.warning } : {}),
        message: ins.warning ? `保存しました。${ins.warning}` : '保存しました。次に起動するセッションから反映されます。',
      };
    }
    case 'unity_status':
      return await unityStatus(a.cwd);
    case 'launch_unity': {
      const r = await launchUnity(a.cwd);
      return { ...r, message: unityMessage(r) };
    }
    case 'set_app_launcher':
    case 'remove_app_launcher': {
      if (!d.launchers) throw new ToolInputError('アプリを開くボタンの機能は使えません');
      const s = caller();
      if (!s) throw new ToolInputError(`この作業フォルダの CC Hub のセッションが見つかりません: ${a.cwd}(CC Hub で起動したセッションから呼んでください)`);
      if (name === 'remove_app_launcher') {
        const list = d.launchers.remove(s.id, a.label);
        return { session: s.name, launchers: list.map(launcherSummary), message: `ボタン「${String(a.label).trim()}」を削除しました。` };
      }
      const kind = a.kind ?? 'command';
      const list = d.launchers.upsert(s.id, { label: a.label, kind, command: kind === 'command' ? (a.command ?? null) : null });
      return {
        session: s.name,
        launchers: list.map(launcherSummary),
        message: `CC Hub のセッション「${s.name}」に「${String(a.label).trim()}」ボタンを登録しました。ユーザーはこのボタンからいつでも起動できます。`,
      };
    }
    case 'list_projects': {
      const p = needProjects(d);
      const folders = p.folders();
      return {
        repos: p.repos().map((r) => ({ id: r.id, name: r.name, status: r.status, baseDir: r.baseDir, kind: r.kind })),
        folders: folders.map((f) => ({ path: f.path, addedAt: new Date(f.addedAt).toISOString() })),
        modes: p.modes().map((m) => ({ id: m.id, label: m.label, description: m.description })),
        models: SESSION_MODELS.map((m) => ({ id: m.id, label: m.label })),
      };
    }
    case 'register_project': {
      const p = needProjects(d);
      const raw = a.path ? String(a.path).trim() : a.cwd;
      if (!path.isAbsolute(raw)) throw new ToolInputError('path は絶対パスで指定してください');
      const target = path.resolve(raw);
      const repoId = d.repoIdForCwd(target);
      if (repoId) return { registered: false, repoId, message: `このフォルダは登録済みのリポジトリ ${repoId} の中です。登録しなおす必要はありません。` };
      const before = p.folders().some((f) => folderKey(f.path) === folderKey(target));
      const list = p.addFolder(target);
      return {
        registered: !before,
        path: target,
        folders: list.map((f) => f.path),
        message: before ? `${target} は登録済みです。` : `${target} を CC Hub のプロジェクトに登録しました。ホームとサイドバーに出ます。`,
      };
    }
    case 'start_session': {
      const p = needProjects(d);
      const s = caller();
      // 回数制限(呼び出し元ごと)
      const who = s?.id ?? `cwd:${folderKey(a.cwd)}`;
      const now = Date.now();
      const recent = (startLog.get(who) ?? []).filter((t) => now - t < START_WINDOW_MS);
      if (recent.length >= START_MAX) {
        throw new ToolInputError(`短い時間にセッションを起動しすぎています(${START_WINDOW_MS / 60_000} 分に ${START_MAX} 回まで)。少し待つか、ユーザーに CC Hub の画面から起動してもらってください`);
      }
      const repos = p.repos();
      let repoId: string | null = null;
      let folder: string | null = null;
      const proj = a.project ? String(a.project).trim() : '';
      if (proj) {
        const lc = proj.toLowerCase();
        const byId = repos.find((r) => r.id.toLowerCase() === lc);
        const byName = byId ? [] : repos.filter((r) => r.name.toLowerCase() === lc);
        if (byId) repoId = byId.id;
        else if (byName.length === 1) repoId = byName[0].id;
        else if (byName.length > 1) throw new ToolInputError(`同じ名前のリポジトリが複数あります: ${byName.map((r) => r.id).join(', ')}(id で指定してください)`);
        else if (path.isAbsolute(proj)) {
          repoId = d.repoIdForCwd(proj);
          if (!repoId) folder = path.resolve(proj);
        } else throw new ToolInputError(`プロジェクトが見つかりません: ${proj}(list_projects のリポジトリの id か、フォルダの絶対パスを指定してください)`);
      } else {
        repoId = s?.repoId ?? d.repoIdForCwd(a.cwd);
        if (!repoId) folder = path.resolve(s && !s.worktreeId ? s.cwd : a.cwd);
      }
      const started = p.start({
        cwd: folder ?? '',
        ...(repoId ? { repoId } : {}),
        name: a.name,
        mode: a.mode ?? 'plain',
        model: a.model,
        instruction: a.instruction,
      });
      recent.push(now);
      startLog.set(who, recent);
      return {
        sessionId: started.id,
        name: started.name,
        status: started.status,
        project: repoId ?? folder,
        message:
          `CC Hub で新しいセッション「${started.name}」を起動しました(${repoId ? `リポジトリ ${repoId} の新しい worktree で準備中` : folder})。` +
          'ユーザーは CC Hub の一覧から開けます。状態は get_session で確認できます。',
      };
    }
    case 'send_images': {
      if (!d.images) throw new ToolInputError('画像を送る機能は使えません');
      const s = caller();
      if (!s) throw new ToolInputError(`この作業フォルダの CC Hub のセッションが見つかりません: ${a.cwd}(CC Hub で起動したセッションから呼んでください)`);
      const n = d.images.queue(s.id, a.paths, a.cwd ?? null, a.caption ?? '');
      return {
        session: s.name,
        queued: n,
        message:
          `画像を預かりました(このターンで ${n} 枚)。このターンが終わったとき、Discord の入力待ちの通知のスレッドに投稿します。` +
          'ユーザーには「Discord に画像を送ります」と伝えてください。',
      };
    }
    case 'preview_360': {
      if (!d.previews360) throw new ToolInputError('360 度のプレビューは使えません');
      const s = caller();
      if (!s) throw new ToolInputError(`この作業フォルダの CC Hub のセッションが見つかりません: ${a.cwd}(CC Hub で起動したセッションから呼んでください)`);
      const rel = (p: unknown, label: string): { rel: string; kind: 'video' | 'image' } => {
        const raw = String(p ?? '').trim();
        if (!raw) throw new ToolInputError(`${label}を指定してください`);
        const abs = path.resolve(a.cwd ?? s.cwd, raw);
        if (!isInside(s.cwd, abs)) throw new ToolInputError(`${label}はセッションの作業フォルダ(${s.cwd})の中に置いてください: ${abs}`);
        const kind = mediaKind(abs);
        if (kind !== 'video' && kind !== 'image') throw new ToolInputError(`${label}は動画(mp4 / mov / webm)か画像(jpg / png)にしてください: ${abs}`);
        let st: fs.Stats;
        try {
          st = fs.statSync(abs);
        } catch {
          throw new ToolInputError(`${label}が見つかりません: ${abs}`);
        }
        if (!st.isFile()) throw new ToolInputError(`${label}がファイルではありません: ${abs}`);
        return { rel: path.relative(s.cwd, abs).split(path.sep).join('/'), kind };
      };
      const main = rel(a.path, 'path ');
      const light = a.light_path ? rel(a.light_path, 'light_path ') : null;
      if (light && light.kind !== main.kind) throw new ToolInputError('path と light_path は同じ種類(動画どうし / 画像どうし)にしてください');
      const title = String(a.title ?? '').trim() || main.rel.slice(main.rel.lastIndexOf('/') + 1);
      d.previews360.add(s.id, { path: main.rel, ...(light ? { lightPath: light.rel } : {}), kind: main.kind, title });
      return {
        session: s.name,
        title,
        message:
          `CC Hub のセッション「${s.name}」の画面に 360° プレビュー「${title}」を出しました。` +
          'ユーザーには「CC Hub のセッションの画面の 360° プレビューから見られます」と伝えてください。' +
          (main.kind === 'video' ? '再生できない場合は、ブラウザで再生できる形式(H.264 / H.265 の mp4)か確かめてください。' : ''),
      };
    }
  }
  throw new ToolInputError(`不明なツールです: ${name}`);
}

function needProjects(d: McpDeps): NonNullable<McpDeps['projects']> {
  if (!d.projects) throw new ToolInputError('プロジェクトの機能は使えません');
  return d.projects;
}

/** 例外をツールのエラー文にする */
export function toolErrorMessage(e: unknown): string {
  if (e instanceof ToolInputError || e instanceof HttpError) return e.message;
  return `内部エラー: ${String((e as Error)?.message ?? e).slice(0, 300)}`;
}
