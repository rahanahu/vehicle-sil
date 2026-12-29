# Windows CI のツールチェーン保守

[設定](../../.github/msys2-ci.json) · [週次ワークフロー](../../.github/workflows/msys2-weekly.yml) · [オフライン検査](../../scripts/ci_msys2.py)

## 公開前に検証する

初期設定は `publish_enabled: false`、`schedule_enabled: false`、`ci_source: cache` です。初回公開前も既存の CI が動作します。リポジトリのルートで手動検証を開始します。

```sh
gh workflow run msys2-weekly.yml --ref main -f action=validate
```

必要な権限はリポジトリの内容の読み取りだけです。UCRT64 の Release には Python の jsonschema、Control には共有 gRPC を導入し、構成ごとに全体を更新します。2 台目の Windows ランナーがビルド前のアーカイブのハッシュ、パス、導入済みパッケージを検査し、[Windows のビルド検証](../../.github/actions/windows-verify/action.yml)を実行します。3 台目は保存期間 1 日の artifact から同じアーカイブと検証済みのコンパイラキャッシュを復元します。ジョブのサマリーで復元成功を確認し、同一 SHA とランチャーのソースファイル 1 つに定数を一時的に加えた場合の ccache のヒット数、ミス数、ビルド時間を比較します。検証では GHCR と共有の Actions キャッシュを使いません。

## 段階的に有効化する

1. 承認後、レビューを経て main で `publish_enabled` だけを有効にします。設定変更の承認ごとに[回帰試験](../../tests/scripts/test_ci_msys2.py)の初期値の期待値も更新します。上記コマンドの引数を `action=bootstrap` に変えて初回のみ実行します。既存のチャンネルがあれば停止します。両構成のキャッシュ復元を確認し、チャンネルの digest を記録します。
2. `ci_source` を `ghcr` に切り替える前に、通常 CI への接続と fork PR を含むパッケージの読み取り権限を確認します。実行ごとに `current` を一度解決し、JSON を `inspect-channel` で検証します。両ジョブに共通の環境 ID とレシピ版、各構成の固定参照、アーカイブとパッケージのハッシュを渡します。[環境準備アクション](../../.github/actions/msys2-env/action.yml)は未公開、アクセス不能、破損の場合に失敗します。ccache がなくても同じ環境で再ビルドできます。
3. main と小変更の PR でキャッシュ再利用、所要時間、従来のビルド検証を確認してから `schedule_enabled` を有効にします。実行時刻は日曜 03:17 JST（土曜 18:17 UTC）です。緊急時は `action=update` を使います。週次更新には公開とスケジュールの両方の有効化が必要です。

比較には推移依存を含む `pacman -Q` の名前と版をソートし、構成、MSYSTEM、レシピ版と合わせてハッシュ化した値を使います。構築手順の変更時は `recipe_version` を上げます。Action の版は別途レビューします。一致時はビルド、キャッシュ保存、公開を省略します。現行チャンネルの取得に失敗した場合は更新を停止します。

## キャッシュ容量と保存コスト

Windows のキーは `ccache-msys2-v2-<preset>-<env_id>-<compiler_hash>-<cpp_hash>` です。Windows ランナー、圧縮方式、ワークスペースの `.ccache` を統一し、復元用の接頭辞にはコンパイラのハッシュまで含めます。環境 ID は両アーカイブのハッシュとレシピ版から算出し、Linux のキーには含めません。保存前に全 ref の使用量と両候補の圧縮後の実測サイズを合算し、10 GiB の上限に対して 1.5 GiB の余裕を確保します。API の欠落や不整合、通常の main CI の実行中や待機中、容量不足の場合は保存を止めます。判定後の書き込みに対して容量を予約する機能はありません。別ランナーで両方の完全キーを復元し、API で main の保存サイズが正の値であることも確認します。

ポインタは既定で直前の 2 世代を保持します。圧縮アーカイブ 3 組に加え、準備中や失敗した候補の保存量も見込みます。履歴から外れてもレジストリの実体は残ります。別途承認を得て整理する前に実行ごとの固有タグと参照を照合し、現行、履歴内、使用中の digest を保護します。キャッシュの自動削除は行いません。SIL Kit にはパッチ適用、構成、リンク、キャッシュミス時のコンパイル時間が残ります。追加のパッケージ化を検討する際はそれらの実測値を転送時間や保存費用と比較します。リリース成果物、gRPC パッケージ、ソースビルドは別経路のままです。

## 障害対応と旧版復帰

Actions の失敗通知を購読し、失敗したジョブと公開サマリーを確認します。ワークフローは書き込みを直列化し、タグ更新の直前に現行の digest と世代を照合します。タグ更新には条件付き書き込みを使えないため、書き込み元はこのワークフローに限定します。最後の要求がタイムアウトしたら再試行前に参照先を確認します。失敗が続く場合は調査中の週次実行を止めます。GHCR 障害時はサービス復旧後に同じ digest で再試行します。

```sh
registry=ghcr.io/rahanahu/vehicle-sil-msys2-ci
digest=$(oras resolve "$registry:current")
oras pull -o channel-check "$registry@$digest"
jq '.history[] | {sequence,digest,env_id}' channel-check/channel.json
```

履歴内の**チャンネル**の digest を `TARGET` に指定します。公開を有効にした状態で main を対象に次を実行します。両環境のアーカイブを再検査し、旧版を新しい世代として採用します。切替前の組は履歴に残ります。次の Windows CI で復帰を確認します。

```sh
gh workflow run msys2-weekly.yml --ref main -f action=rollback -f target_digest="$TARGET"
```
