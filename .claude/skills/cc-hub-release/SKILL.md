---
name: cc-hub-release
description: CC Hub の配布版を新しい版にして出す手順書(版の番号の上げ方、Mac の dmg → GitHub Release → Homebrew の Cask の更新、Windows のインストーラーの作成)。ユーザーが「配布版を更新して」「Mac 版をリリースして」「新しい版を出して」「brew で入れられるようにして」「0.x.y を出して」などと言ったときに使う。
---

# CC Hub の配布版を出す(Mac / Windows)

配布物はすべて **yanoryuu/cc-hub**(Windows と Mac を 1 つにまとめたリポジトリ)から出す。
古い yanoryuu/cc-hub-mac は使わない(中身は取り込み済み)。

| | 作る場所 | できるもの | 置き場所 |
|---|---|---|---|
| macOS | **Mac でしか作れない** | `release/CC-Hub-<版>-arm64.dmg` | GitHub Release `mac-v<版>` + Homebrew の Cask(yanoryuu/homebrew-tap) |
| Windows | Windows | `release\CC-Hub-Setup-<版>.exe` | GitHub Release `v<版>` |

## 守ること

- リリース(GitHub Release への公開、tap の更新、push)は **ユーザーに頼まれたときだけ**。公開されるので、実行前に版の番号と対象の OS を一言確かめる。
- `gh` のログインやトークンの値は会話に出さない。ログインはユーザー本人に `! gh auth login` でしてもらう。
- 今いる OS で作れない配布物(Windows から Mac の dmg など)は作ろうとしない。版を上げてプッシュするところまでして、その OS で打つコマンドをユーザーに渡す。

## 1. 版の番号を上げる(どちらの OS でもできる)

次の 3 か所を **同じ版** にする(デーモンとアプリの版が違うと、アプリが起動のたびに「古いデーモン」とみなして再起動してしまう。`release-mac.sh` は一致しないと止まる)。

1. `packages/desktop/package.json` の `"version"`
2. `package-lock.json` の `"packages/desktop"` の `"version"`
3. `packages/daemon/src/main.ts` の `const VERSION = '<版>';`

コミットしてプッシュする(`release-mac.sh` はコミットしていない変更があると止まる)。

```sh
git add packages/desktop/package.json package-lock.json packages/daemon/src/main.ts
git commit -m "<版>: <主な変更>"
git push origin master
```

## 2A. Mac 版を出す(Mac のターミナルで)

前提: Apple Silicon の Mac、Node.js 22 以降(**nodejs.org の公式版**。Homebrew の node だと dmg の作成でつまずくことがある)、`gh auth status` で yanoryuu としてログイン済み。

```sh
# リポジトリ(初回は clone、2 回目からは pull)
cd ~
git clone https://github.com/yanoryuu/cc-hub.git   # 既にあれば: cd ~/cc-hub && git pull
cd cc-hub
npm install

# ビルド → dmg → GitHub Release(mac-v<版>)→ Homebrew の Cask を更新
./scripts/release-mac.sh
#   dmg がもうあって作り直さないなら: ./scripts/release-mac.sh --skip-build

# 自分の Mac を入れ替える
brew update
brew upgrade --cask cc-hub
```

`release-mac.sh` がすること:

1. `npm run build` と `npm run dist:mac -w @cc-hub/desktop` で dmg を作る
2. HEAD を push し、GitHub Release `mac-v<版>` を作って dmg を上げる(同じタグがあれば dmg を差し替える)
3. yanoryuu/homebrew-tap の `Casks/cc-hub.rb` を新しい版・URL・sha256 に書き換えて push する

確かめ方:

- `gh release view mac-v<版> --repo yanoryuu/cc-hub` に dmg がある
- `gh api repos/yanoryuu/homebrew-tap/contents/Casks/cc-hub.rb --jq .content | base64 -d` の version と url が新しい版・yanoryuu/cc-hub を指している
- `brew info --cask cc-hub` が新しい版

## 2B. Windows 版を出す(Windows で)

```powershell
npm install
npm run dist          # → release\CC-Hub-Setup-<版>.exe(node.exe とネイティブモジュールを同梱)
gh release create v<版> release\CC-Hub-Setup-<版>.exe --repo yanoryuu/cc-hub --title "CC Hub <版>" --notes "<変更点>"
```

自分の PC に反映するだけなら配布版は要らない。`scripts\deploy.ps1` で足りる(デーモンの再起動を伴うので、ユーザーに頼まれたときだけ)。

## 3. 出したあと

- 使う人の Claude Code のセッションは、起動し直すと新しい MCP のツールが一覧に出る
- うまくいかないとき
  - 「デーモンの VERSION を…合わせてください」: 1. の 3 か所が揃っていない
  - 「コミットしていない変更があります」: `git status` を見てコミットする(ビルドでできたファイルなら .gitignore を確かめる)
  - `brew upgrade` で古い版のまま: `brew update` を先に。tap の Cask が更新されたか上の確かめ方で見る
  - Mac で「壊れているため開けません」: `xattr -dr com.apple.quarantine "/Applications/CC Hub.app"`

## 参考

- インストールの手順: スキル `cc-hub-install`
- Mac の詳しい説明: `docs/mac.md`、スクリプト: `scripts/release-mac.sh`、Windows の同梱: `scripts/stage-hub.cjs`
