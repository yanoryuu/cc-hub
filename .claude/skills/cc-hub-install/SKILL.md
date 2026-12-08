---
name: cc-hub-install
description: CC Hub を Windows / macOS の PC に入れる手順書(配布版のインストーラー・Homebrew と、ソースからの開発版の両方)。前提ソフトの確認、インストール、Claude Code との連携の確認、更新・アンインストールまでを扱う。ユーザーが「CC Hub をインストールして」「Mac に CC Hub を入れたい」「Windows に入れたい」「別の PC にセットアップして」「ソースから動かしたい」「CC Hub を更新・削除したい」などと言ったときに使う。
---

# CC Hub のインストール(Windows / macOS)

CC Hub は「デーモン(Node.js のサーバー)+ 画面(web)+ デスクトップアプリ(Electron)」の 3 つでできている。
入れ方は 2 通りある。ユーザーが特に言わなければ **配布版** を勧める。

| | 配布版(普通に使う人) | ソースからの開発版(CC Hub を直す人) |
|---|---|---|
| Windows | `CC-Hub-Setup-<版>.exe` | `npm run build` + `scripts\install.ps1` |
| macOS | Homebrew の cask(または dmg) | `npm run build` + `scripts/install-mac.sh` |

## 0. 始める前に

1. OS を確かめる(`process.platform` / `uname`)。Mac は Apple Silicon(M1 以降)が前提。Intel の Mac 用の配布版は無い(ソースから作る)。
2. どちらの入れ方にするかユーザーに確かめる(わからなければ配布版)。
3. 守ること
   - インストーラーや dmg のダウンロード・実行、`brew install`、ログイン(`claude` / `gh auth login` / `firebase login`)は **ユーザーの了解を取ってから**。ログインやパスワードの入力はユーザー本人にしてもらう(`! <コマンド>` で実行してもらう)。
   - PIN・トークン(`config.json` の `pin`、`local-token`、`mcp-token`、連携のトークン)は会話やログに出さない。場所だけ伝える。
   - 既に CC Hub が動いている PC では、上書きの前に動いているもの(ポート・データフォルダ)を確かめる。データフォルダは消さない。

## 1. 前提のソフト

どちらの OS でも **Claude Code**(一度 `claude` を起動してログイン済み)と **Git** が要る。PR の機能を使うなら **GitHub CLI**(`gh auth login` 済み)。

まず入っているか確かめる:

```sh
claude --version
git --version
gh --version        # 任意
gh auth status      # 任意
```

足りないものだけ入れる。

### Windows

- Claude Code: PowerShell で `irm https://claude.ai/install.ps1 | iex` → `claude` を起動してログイン
- Git: [Git for Windows](https://git-scm.com/download/win)(既定の設定のまま)
- GitHub CLI(任意): [cli.github.com](https://cli.github.com/) → `gh auth login`

### macOS

```sh
# Homebrew(まだ無ければ)
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
# Claude Code(入れたら一度 claude を起動してログイン)
curl -fsSL https://claude.ai/install.sh | bash
# Git と GitHub CLI
brew install git gh && gh auth login
```

使うプロジェクトによっては次も: Git LFS(`brew install git-lfs && git lfs install`)、Unity Hub とエディタ、Firebase CLI(`brew install firebase-cli && firebase login`。Windows は `npm i -g firebase-tools`)。

## 2A. 配布版を入れる

### Windows

1. [Releases](https://github.com/yanoryuu/cc-hub/releases) から `CC-Hub-Setup-<版>.exe` を落として実行する(ユーザーに実行してもらう)。
   署名していないので「Windows によって PC が保護されました」が出たら「詳細情報」→「実行」。
2. 終わると CC Hub が起動し、Claude Code との連携(下の 3. の内容)を自動で設定する。Node.js は要らない(同梱)。

### macOS

```sh
brew tap yanoryuu/tap
brew trust yanoryuu/tap   # Homebrew 6 以降は公式以外の tap の信頼の登録が一度要る
brew install --cask yanoryuu/tap/cc-hub
```

- Homebrew を使わないなら Releases の `CC-Hub-<版>-arm64.dmg` を開いて `CC Hub.app` を「アプリケーション」へ。
  署名していないので初回は Finder で右クリック →「開く」(または `xattr -dr com.apple.quarantine "/Applications/CC Hub.app"`)。
- 起動: `open -a "CC Hub"`。初回の起動で連携を設定し、次からはログイン時に自動で起動する。
  ウィンドウを閉じてもメニューバーに残る。完全に止めるのはメニューバーのアイコン →「終了」。

## 2B. ソースから入れる(開発版)

Node.js 22 以降が要る(`node -v`)。Mac で配布物(dmg)を作るなら Homebrew の node ではなく nodejs.org の公式の node を使う。

```sh
git clone https://github.com/yanoryuu/cc-hub.git
cd cc-hub
npm install
npm run build          # web → daemon → desktop の dist を作る
```

ログイン時の自動起動と、落ちたときの起こし直しを登録する:

- Windows(PowerShell): `.\scripts\install.ps1`(内容だけ見るなら `-WhatIf`、外すなら `-Uninstall`)
  - スタートアップに `cc-hub.vbs`、タスク スケジューラに「CC Hub Watchdog」(5 分ごと)を登録する
  - リポジトリのパスに空白があると使えない(`C:\Users\<名前>\cc-hub` や `D:\cc-hub` などに置く)
- macOS: `./scripts/install-mac.sh`(`--what-if` / `--uninstall`)
  - launchd(`~/Library/LaunchAgents/com.yanoryuu.cchub.daemon.plist`)に登録する

すぐ動かすだけなら `npm run daemon`(デーモン)と `npm run desktop`(Electron の画面)。

コードを直したあとの反映: Windows は `scripts\deploy.ps1`(ビルドを省くなら `-SkipBuild`)、macOS は `./scripts/deploy.sh`(`--skip-build`)。
デーモンを再起動すると、CC Hub から起動したセッションは `--resume` で自動で再開される。

## 3. 入ったかを確かめる

1. データフォルダとポート
   - Windows: `%APPDATA%\cc-hub`、macOS: `~/Library/Application Support/cc-hub`
   - ポートは `config.json` の `port`(無ければ既定の 7861)
2. デーモンが応答するか: `http://127.0.0.1:<port>/` を開く(API は認証が要るので 401 が返れば動いている)
   - Windows: `Invoke-WebRequest -UseBasicParsing http://127.0.0.1:<port>/ | Select-Object StatusCode`
   - macOS: `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:<port>/`
3. ブラウザで開くと PIN を聞かれる。PIN は `config.json` の `pin`(**値を会話に書かない**。ユーザーに場所だけ伝える)
4. Claude Code との連携(配布版は初回の起動で自動。記録はデータフォルダの `setup.log`)
   - mod「cc-hub」(入らなかったときは `~/.claude/settings.json` の hooks)
   - MCP サーバー「cc-hub」(`claude mcp list` に出る)
   - スキル `hub-commander`
   - mod だけ入れ直すなら、Claude Code で `/plugin install cc-hub --marketplace yanoryuu/cc-hub`
5. ターミナルや VS Code の Claude Code は、起動し直したものから CC Hub の一覧に出る

## 4. うまくいかないとき

- 画面が開かない: デーモンのログを見る(macOS は `daemon.log` / `daemon.err.log`、両 OS とも `setup.log`)。ポートを別のプロセスが使っていないか確かめる
  (Windows: `Get-NetTCPConnection -LocalPort <port> -State Listen`、macOS: `lsof -nP -iTCP:<port> -sTCP:LISTEN`)
- 「claude が見つからない」: `claude` を一度起動してログインしたか、PATH に入っているかを確かめる(macOS の launchd は `~/.local/bin` と `/opt/homebrew/bin` を PATH に入れている)
- Mac で「壊れているため開けません」: quarantine を外す(2A の `xattr`)
- 繋がらない・落ちた: ユーザーのグローバルのスキル `cc-remote-recover` があればそれを使う

## 5. 更新・アンインストール

- Windows 配布版: 新しい `CC-Hub-Setup-<版>.exe` をそのまま実行して更新。削除は「設定」→「アプリ」→「CC Hub」→「アンインストール」(Claude Code に登録した hooks / MCP も外す。データフォルダは残る)
- macOS 配布版: `brew upgrade --cask cc-hub` / `brew uninstall --cask cc-hub`(データごと消すなら `--zap`。**消す前にユーザーに確認**)
- 開発版: `git pull && npm install` のあと deploy スクリプト。自動起動を外すのは `install.ps1 -Uninstall` / `install-mac.sh --uninstall`

## 参考

- Windows の説明: `README.md`、macOS の説明と Windows との違い: `docs/mac.md`
- 配布物の作り方: Windows は `npm run dist`(`release\CC-Hub-Setup-<版>.exe`)、macOS は `packages/desktop/package.json` の version を上げてから `./scripts/release-mac.sh`(dmg → GitHub Release `mac-v<版>` → `yanoryuu/homebrew-tap` の cask を更新)
