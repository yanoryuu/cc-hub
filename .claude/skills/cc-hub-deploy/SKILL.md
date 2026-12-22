---
name: cc-hub-deploy
description: CC Hub の作業ブランチ(D:\WorkTree の worktree)をコミットして master に入れ、本番(このPCの CC Hub)にデプロイしてアプリを再起動し、必要なら版の番号も上げる手順書。ユーザーが「コミットしてマスターに入れて」「マージしてデプロイして再起動」「本番に反映して」「版も上げて」などと言ったときに使う。GitHub へのリリース(dmg・インストーラー)は cc-hub-release を使う。
---

# CC Hub の変更を master に入れて本番に反映する

リポジトリ: `C:\Users\yanor\cc-hub`(master)。作業ブランチは `D:\WorkTree\cc-hub-*` の worktree にある。
本番: デーモンはポート 7860(データは `%APPDATA%\cc-hub`)、アプリはリポジトリから動かしている Electron。

## 守ること

- ユーザーが頼んだ範囲だけやる。「プッシュ」「リリース」と言われていなければ、GitHub には送らない(最後に聞く)
- コミットのメールは `79313727+yanoryuu@users.noreply.github.com`。メッセージの最後に Co-Authored-By の行を付ける
- `packages/*/dist-test` はコミットしない(`git add packages/<pkg>/src ...` のように場所を指定して足す)
- prettier は使わない(設定が無く、ファイル全体が書き換わる)。改行は LF
- デプロイするとデーモンが再起動し、**このセッションもいったん止まる**。報告は先に済ませてから最後に起動する

## 1. 作業ブランチをコミットする

worktree ごとに:

```sh
cd /d/WorkTree/<worktree> && git status --short      # dist-test 以外の変更を確かめる
git add packages/<pkg>/src packages/<pkg>/test ...
git -c user.email=79313727+yanoryuu@users.noreply.github.com commit -m "<日本語の要約>" -m "- 変更点..." -m "Co-Authored-By: ..."
```

## 2. master に入れて確かめる

```sh
cd /c/Users/yanor/cc-hub && git status --short     # master がきれいなこと
git merge --no-ff feat/<a> -m "Merge branch 'feat/<a>'"
```

- `packages/web/src/features.css` は各ブランチが末尾に足すので、よく衝突する。両方を残すなら衝突の印の行だけ消して `git add` → `git commit --no-edit`
- 型検査: `packages/daemon`・`packages/web`・`packages/desktop` で `npx tsc --noEmit -p .`
- デーモンを変えたときはテスト: `cd packages/daemon && npm test`(FAIL が無いこと)

## 3. 版を上げる(頼まれたとき)

3 か所を同じ値にする:

| ファイル | 場所 |
|---|---|
| `packages/desktop/package.json` | `"version"`(4 行目あたり) |
| `package-lock.json` | `"packages/desktop"` の `"version"`(9300 行目あたり) |
| `packages/daemon/src/main.ts` | `const VERSION`(44 行目あたり) |

デーモンとアプリの版がずれると、アプリが起動のたびにデーモンを再起動してしまう。版を上げたら必ずデプロイまでする。
コミットのメッセージは `0.x.y: <主な変更>`。

## 4. 本番にデプロイしてアプリを再起動する

このセッションから切り離して起動する(PowerShell):

```powershell
$s = 'C:\Users\yanor\cc-hub\scripts\deploy-restart.ps1'
Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$s`"" }
```

- 起動したらすぐ報告する(数十秒後にこのセッションが止まり、CC Hub が自動で再開する)
- 再開したら結果を確かめる:
  - `%TEMP%\cc-hub-deploy-restart.log` に「起動しました」と `deploy exit: 0` と `DONE`
  - `curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:7860/` が 200
  - 版は `%APPDATA%\cc-hub\daemon.log` の最後の `CC Hub daemon v<版>` の行で確かめる

## 5. 最後に聞くこと

- master を GitHub にプッシュするか
- 配布版(Windows のインストーラー・Mac の dmg)を出すか → 出すなら cc-hub-release の手順
