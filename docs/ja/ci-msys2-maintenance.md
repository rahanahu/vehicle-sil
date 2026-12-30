# Windows CI のツールチェーン保守

[設定](../../.github/msys2-ci.json) · [週次ワークフロー](../../.github/workflows/msys2-weekly.yml) · [オフライン検査](../../scripts/ci_msys2.py)

## 概要

Windows CI は MSYS2 UCRT64 の推移依存を含む全パッケージを公式 `https://repo.msys2.org` の URL、SHA-256 チェックサム、PGP `.sig` 署名で直接固定します。GHCR でのバイナリ再配布や GitHub Releases は使用しません。採用済みロックファイル（`lock.json`）と保持履歴（`history.json`）はメタデータ専用の orphan ブランチ `ci-data/msys2-lock` に保存します。

## 採用前に検証する

初期設定は `publish_enabled: false`、`schedule_enabled: false`、`ci_source: cache`、`lock_branch: ci-data/msys2-lock`、`retention_count: 3` です。初回ロックファイル作成前も既存の CI はそのまま動作します。リポジトリのルートで手動検証を開始します。

```sh
gh workflow run msys2-weekly.yml --ref main -f action=validate
```

必要な権限はリポジトリ内容の読み取りだけです。

- `plan` は `.github/msys2-ci.json` の検証、オフライン単体試験、現行 `ci-data/msys2-lock` の確認を行い、公式の最新 `msys2-base-x86_64-*.tar.zst` と SHA-256 を両構成共通で 1 回だけ解決します。
- `discover` はクリーンな Windows ランナーで UCRT64 の両構成（`release` は Python `jsonschema`、`control` は共有 `gRPC`）を `https://repo.msys2.org` のみから更新・導入し、ベースと最終の `pacman -Q` 一覧、削除されたベースパッケージ（`removed_base_packages`）、ダウンロード済み `.pkg.tar.zst` の SHA-256 と同期 DB を照合し、バイナリを含まない小さな JSON 候補だけを保存します。
- `compare` は両構成を結合して候補 `lock.json` を作成し、`env_id`、`packages_hash`、`lock_hash` を算出します。
- `verify` は `cache-restore: false`、`save-cache: false` のクリーンな Windows ランナーで `repo.msys2.org` からのコールド再現（`LocalFileSigLevel = Required` と `pacman -Q` 完全一致検査）を実証し、[Windows のビルド検証](../../.github/actions/windows-verify/action.yml)を実行します。
- `validate-reuse` は別のコールド再現 Windows ランナーへ検証済み `.ccache` artifact を復元し、同一 SHA とランチャーのソースファイル 1 件に定数を一時追加した場合の ccache ヒット数・ミス数・ビルド時間を比較します。検証では `ci-data/msys2-lock` にも共有 Actions Cache にも書き込みません。

## 段階的に有効化する

1. 承認後、レビューを経て `main` で `publish_enabled` だけを有効にします。設定変更の承認ごとに[MSYS2 の試験](../../tests/scripts/test_ci_msys2.py)と[ワークフローの試験](../../tests/scripts/test_ci_workflow.py)の初期値アサーションも更新します。`main` から `action=bootstrap` を初回のみ実行します。既に `ci-data/msys2-lock` が存在する場合は停止します。Release と Control の両方がコールド検証を通過した後にのみ、`adopt` が `lock.json` と `history.json` だけを `refs/heads/ci-data/msys2-lock` へ fast-forward push します。
2. `ci_source` を `lockfile` に切り替える前に、`main`、同一リポジトリ PR、fork PR のすべてから読み取り専用の `git fetch --depth=1 https://github.com/rahanahu/vehicle-sil.git refs/heads/ci-data/msys2-lock` が通ることを確認します。`lockfile` モードで Windows ジョブが実行される場合、`changes` が実行開始時に `ci-data/msys2-lock` を固定コミット SHA へ 1 回だけ解決し、`read-lock` で検証して両 Windows ジョブへ渡すため、Release と Control の世代が混在しません。[環境準備アクション](../../.github/actions/msys2-env/action.yml)は Actions Cache キー `msys64-ucrt64-lock-v1-<profile>-<lock_hash>` を復元し、ヒット時は `pacman -Q` 一致を検査（破損時は破棄してコールド導入へフォールバック）し、ミス時は固定済み `repo.msys2.org` URL のみから厳格導入します（`update: true` やミラーへのフォールバックは禁止）。またキャッシュ復元ランナーとコールド再現ランナーの間で ccache を共有できるよう `CCACHE_COMPILERCHECK=content` を設定します。
3. `main` と小変更 PR で MSYS2 キャッシュ再利用、ccache 再利用、所要時間、従来のビルド検証を確認してから `schedule_enabled` を有効にします。実行時刻は日曜 03:17 JST（土曜 18:17 UTC）です。緊急時は `action=update` を使います。週次更新には公開とスケジュールの両方の有効化が必要です。

比較では推移依存を含むソート済み `pacman -Q`（ヘッダのみの更新も検出）、構成、`MSYSTEM`、`recipe_version`、ベース tarball の SHA-256 を検査します。構築手順を変更する際は `recipe_version` を上げます。Release・Control・ベース SHA-256・`recipe_version` がすべて採用済みロックファイルと一致する場合は `verify` と `adopt` を省略します。`ci-data/msys2-lock` の取得失敗や通信障害は「差分なし」や「未作成」とみなさず失敗させます。

## キャッシュ容量と保存コスト

従来の `cache` 方式では `msys64-ucrt64-v1-<runner_image>-<pkg_hash>` と `ccache-<preset>-<pkg_hash>-<compiler_hash>-<cpp_hash>` を維持します。`lockfile` 方式でも MSYS2 の Actions Cache スロットは統一 10 GB 予算（`10,000,000,000` バイト、余裕 `200 MB`）内で `msys64-ucrt64-lock-v1-<profile>-<lock_hash>` として配分され、Windows のコンパイラキャッシュは `ccache-msys2-v2-<preset>-<env_id>-<compiler_hash>-<cpp_hash>` を使用します。`main` で新規構築した MSYS2 は予算許可と圧縮サイズ上限を満たす場合のみ保存します。

無効な定期実行は処理を省略します。`publish_enabled` が `false` の状態で手動の `bootstrap`、`update`、`rollback` を指定するとエラーになります。`adopt` は `refs/heads/main` でのみ動作し、`validate-adopt-guard` で `origin/main == GITHUB_SHA` とライブの `ci-data/msys2-lock` 先端を再検証してから、強制 push なしの通常 fast-forward push で `refs/heads/ci-data/msys2-lock` を更新します。

`history.json` は直近 `retention_count`（既定 `3`）世代の完全なロックファイルを保持するため、外部アーカイブなしで即時にロールバックできます。

## 障害対応と旧版復帰

Actions の失敗通知を購読し、失敗したジョブと採用サマリーを確認します。書き込みは `concurrency: { group: msys2-weekly, cancel-in-progress: false }` で直列化されます。現在のメタデータブランチは次の手順で確認できます。

```sh
dir=$(mktemp -d)
git -C "$dir" init -q
git -C "$dir" fetch --depth=1 --no-tags https://github.com/rahanahu/vehicle-sil.git refs/heads/ci-data/msys2-lock
git -C "$dir" show FETCH_HEAD:lock.json > "$dir/lock.json"
git -C "$dir" show FETCH_HEAD:history.json > "$dir/history.json"
python3 -S scripts/ci_msys2.py read-lock --lock "$dir/lock.json" --history "$dir/history.json"
jq '.generations[] | {sequence,generation_id,env_id,published_at}' "$dir/history.json"
```

`history.json` 内の保持世代から `generation_id` を `TARGET` に指定し、`publish_enabled: true` の状態で `main` からロールバックを実行します。単調増加する新しい `sequence` と `generation_id` で対象世代を復元し、直前世代も `history.json` に残します。

```sh
gh workflow run msys2-weekly.yml --ref main -f action=rollback -f target_generation="$TARGET"
```
