# CC Hub

複数の Claude Code セッションを 1 つの画面でまとめて扱うアプリです。Windows と macOS で動きます(1 つのリポジトリで両方を作っています)。

画面の見た目は 設定 →「外観」で選べます。既定は Windows では「Windows 標準」、macOS では「C: ネイティブ macOS」です。

## できること(主なもの)

- セッションの起動・一覧・切り替え。プロジェクトから作業ツリー(worktree)を切って起動するか、フォルダで直接起動するかを選べます。
  フォルダで直接起動するときは、その場で新しいフォルダを作れます
- 承認待ちへの回答(許可の確認・Claude の質問。複数選択の質問にも答えられます)を、PC・スマホ・Discord から
- 画面の中のターミナル。URL はクリックで開けます
- サーバーへのアップロードや Firebase へのデプロイを、Claude からの申請 → ユーザーの承認で行う
  (アップロード先のサーバーは Claude からも登録できます。パスワードは CC Hub の画面でユーザーが入力します)
- スマホのブラウザ(PWA)からの操作

## インストール

Claude Code に任せるときは、このリポジトリのフォルダで Claude Code を起動して「CC Hub をインストールして」と頼んでください。
スキル [`cc-hub-install`](.claude/skills/cc-hub-install/SKILL.md) の手順(Windows / macOS、配布版とソースからの両方)で進めます。

### Windows

1. 先に次の 2 つを入れておきます。
   - **Claude Code**: PowerShell で `irm https://claude.ai/install.ps1 | iex` を実行し、一度 `claude` を起動してログインします。
   - **Git**: [Git for Windows](https://git-scm.com/download/win) を既定の設定のまま入れます。
   - (任意)PR の機能を使うなら [GitHub CLI](https://cli.github.com/) を入れて `gh auth login` しておきます。
2. Releases から `CC-Hub-Setup-<バージョン>.exe` をダウンロードして実行します。
   - 署名していないため「Windows によって PC が保護されました」と出ることがあります。「詳細情報」→「実行」で進めてください。
3. インストールが終わると CC Hub が起動し、Claude Code との連携を自動で設定します。

Node.js のインストールや、コマンドでの設定は要りません。

### macOS

Apple Silicon の Mac(M1 以降)で動きます。Claude Code・Git(・GitHub CLI)を入れてから:

```sh
brew tap yanoryuu/tap
brew trust yanoryuu/tap   # Homebrew 6 以降: 公式以外の tap は一度だけ信頼の登録が要る
brew install --cask yanoryuu/tap/cc-hub
```

前提のソフトの入れ方、dmg からの入れ方、Windows 版との違いは [docs/mac.md](docs/mac.md) にあります。

### インストール時に自動で行うこと

- CC Hub 本体(デーモン)の起動と、ログイン時の自動起動(トレイ / メニューバーの「ログイン時に起動」で切り替え)
- 本体が止まったときの自動の起こし直し
- Claude Code への登録
  - mod「cc-hub」(下記)。入れられなかったときは、今までどおり `~/.claude/settings.json` に hooks を登録します(書き換える前にバックアップを作ります)
  - MCP サーバー「cc-hub」
  - スキル `hub-commander`

設定の記録は、データフォルダ(Windows: `%APPDATA%\cc-hub`、macOS: `~/Library/Application Support/cc-hub`)の `setup.log` にあります。

## mod「cc-hub」(Claude Code のセッションの中で動く部分)

Claude Code のどのセッション(ターミナル・VS Code・CC Hub から起動したもの)でも、次のことができます。

- CC Hub へのイベントの送信(ターミナルや VS Code のセッションも CC Hub に表示されます)
- 入力欄の上の帯: ほかのセッションの承認待ち、同じ作業ツリーで動いている別のセッション
- `/hub`(状況)、`/hub pane`(パネル。承認待ちにボタンで答えられる)、`/hub new <指示>`(新しいセッション)
- ステータスライン(作業中・承認待ちの数)と、ほかのセッションが承認待ち・終わった・エラーになったときの短い知らせ
- 見張り: CC Hub の作業ツリーで既定のブランチへの切り替え・作業ツリーの削除・ほかの作業ツリーの編集を止め、
  `firebase deploy` や `scp` などの直接のデプロイを CC Hub の承認に回す(`/plugin configure cc-hub@cc-hub` で切り替え)
- プロジェクトの共通の指示を、CC Hub から起動していないセッションにも渡す

インストーラーを使わずに mod だけ入れるときは、ターミナルの Claude Code で:

```
/plugin install cc-hub --marketplace yanoryuu/cc-hub
```

## アンインストール

- Windows: 「設定」→「アプリ」→「CC Hub」→「アンインストール」。Claude Code に登録した hooks と MCP も外します。
  セッションの記録や設定(`%APPDATA%\cc-hub`)は残ります。
- macOS: `brew uninstall --cask cc-hub`(設定やデータごと消すなら `--zap`)

## 開発者向け

```
npm install
npm run build
npm run daemon                # デーモンだけ動かす
npm run desktop               # Electron で開く
npm test -w @cc-hub/daemon    # テスト
```

- ソースから入れてログイン時に起動する: Windows は `scripts\install.ps1`、macOS は `scripts/install-mac.sh`
- 直したコードを反映する(ビルドしてデーモンを再起動): Windows は `scripts\deploy.ps1`、macOS は `scripts/deploy.sh`
- OS ごとの違いは `packages/daemon/src/platform.ts` にまとめています。画面の CSS は Windows が `styles.css` + `hig.css`、
  macOS が `styles-mac.css` + `mac.css`(+ 外観ごとの `design-*.css`)、両方で使うものは `features.css` です

### 配布物の作り方

- Windows: `npm run dist` → `release\CC-Hub-Setup-<バージョン>.exe`。ビルドに使った node.exe とネイティブモジュールをそのまま同梱します(`scripts\stage-hub.cjs`)
- macOS: `packages/desktop/package.json` の version を上げてコミットしてから `./scripts/release-mac.sh`
  (dmg を作り、GitHub Release `mac-v<バージョン>` に上げ、Homebrew の cask を更新します。詳しくは [docs/mac.md](docs/mac.md))

設計は `docs/design.md`、要件は `docs/requirements.md` にあります。
