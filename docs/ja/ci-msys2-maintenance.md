# Windows CI のツールチェーン保守

[設定](../../.github/msys2-ci.json) · [週次ワークフロー](../../.github/workflows/msys2-weekly.yml) · [オフライン検査](../../scripts/ci_msys2.py)

## 公開前に検証する

初期設定は `publish_enabled: false`、`schedule_enabled: false`、`ci_source: cache` です。初回公開前も既存の CI が動作します。リポジトリのルートで手動検証を開始します。

```sh
gh workflow run msys2-weekly.yml --ref main -f action=validate
```

必要な権限はリポジトリの内容の読み取りだけです。UCRT64 の Release には Python の jsonschema、Control には共有 gRPC を導入し、構成ごとに全体を更新します。2 台目の Windows ランナーがビルド前のアーカイブのハッシュ、パス、導入済みパッケージを検査し、[Windows のビルド検証](../../.github/actions/windows-verify/action.yml)を実行します。3 台目は保存期間 1 日の artifact から同じアーカイブと検証済みのコンパイラキャッシュを復元します。ジョブのサマリーで復元成功を確認し、同一 SHA とランチャーのソースファイル 1 つに定数を一時的に加えた場合の ccache のヒット数、ミス数、ビルド時間を比較します。検証では GHCR と共有の Actions キャッシュを使いません。

## 段階的に有効化する

1. 承認後、レビューを経て main で `publish_enabled` だけを有効にします。設定変更の承認ごとに[MSYS2 の試験](../../tests/scripts/test_ci_msys2.py)と[ワークフローの試験](../../tests/scripts/test_ci_workflow.py)の初期値の期待値も更新します。上記コマンドの引数を `action=bootstrap` に変えて初回のみ実行します。既存のチャンネルがあれば停止します。両構成のキャッシュ復元を確認し、チャンネルの digest を記録します。
2. `ci_source` を `ghcr` に切り替える前に、fork PR を含め、チャンネルと両アーカイブを GHCR から匿名で取得できることを確認します。通常 CI にはパッケージ権限がありません。Windows ジョブが少なくとも一つ動く場合、`changes` が実行ごとに `current` を一度解決し、JSON を `inspect-channel` で検証します。両ジョブに共通の環境 ID とレシピ版、各構成の固定参照、アーカイブとパッケージのハッシュを渡します。[環境準備アクション](../../.github/actions/msys2-env/action.yml)は未公開、アクセス不能、破損の場合に失敗します。ccache がなくても同じ環境で再ビルドできます。
3. main と小変更の PR でキャッシュ再利用、所要時間、従来のビルド検証を確認してから `schedule_enabled` を有効にします。実行時刻は日曜 03:17 JST（土曜 18:17 UTC）です。緊急時は `action=update` を使います。週次更新には公開とスケジュールの両方の有効化が必要です。

比較には推移依存を含む `pacman -Q` の名前と版をソートし、構成、MSYSTEM、レシピ版と合わせてハッシュ化した値を使います。構築手順の変更時は `recipe_version` を上げます。Action の版は別途レビューします。一致時はビルド、キャッシュ保存、公開を省略します。現行チャンネルの取得に失敗した場合は更新を停止します。

## キャッシュ容量と保存コスト

キャッシュ方式では `ccache-<preset>-<package_hash>-<compiler_hash>-<cpp_hash>` と main 専用の MSYS2 保存サイズ検査を維持します。GHCR 方式では MSYS2 用の Actions キャッシュを使いません。Windows のコンパイラキャッシュのキーは `ccache-msys2-v2-<preset>-<env_id>-<compiler_hash>-<cpp_hash>` です。Windows ランナー、圧縮方式、ワークスペースの `.ccache` を統一し、復元用の接頭辞にはコンパイラのハッシュまで含めます。環境 ID は両アーカイブのハッシュとレシピ版から算出し、Linux のキーには含めません。保存前に全 ref の使用量、両候補の圧縮後の実測サイズ、main にない Node モジュールなどのキャッシュ用に通常 CI と同じ基準で確保した予備容量を合算します。他の ref にだけあるキャッシュも予備容量の対象です。10 進 10 GB の上限に対して 200 MB の余裕を確保します。API の欠落や不整合、通常の main CI の実行中や待機中、容量不足の場合は保存を止めます。別ランナーで両方の完全キーを復元し、API で main の保存サイズが正の値であることも確認します。

通常の main CI は 10,000,000,000 バイトを上限にコンパイラと MSYS2 のキャッシュ保存を計画します。公開が無効な間は週次用の容量を確保せず、週次ワークフローの実行状況も照会しません。公開が有効な場合、手動検証を含む週次ワークフローが main で稼働中、または状況が不明なら、両方の保存を見送ります。週次側も保存直前に通常の main CI を確認します。双方が `queued`、`in_progress`、`waiting`、`requested`、`pending` を調べます。通常の main CI はキャンセルしません。

公開が有効な間は、週次の実行件数が 0 件でも、通常の main CI が動的な予約分に加えて `weekly_seed_cap_bytes`（300 MB）を常に確保します。週次側は Release と Control の圧縮後の合計が同じ上限を超えると保存を止めます。API の反映が遅れて双方が相手を見落としても、同じ使用量を基に割り当てた通常 CI と週次の保存分は、動的な予約分を含めて使用量との合計が 9.8 GB に収まります。計測後の第三者による書き込みには注意してください。

無効な定期実行は処理を省略します。公開が無効な状態で手動の `bootstrap`、`update`、`rollback` を指定するとエラーになります。公開経路では開始時、各キャッシュの保存直前、レジストリへの書き込み開始前、タグ切替直前に実行 SHA が main の先端と一致することを確認します。初回公開と更新ではレジストリへの書き込み開始前とタグ切替直前に両キャッシュの完全キーと正のサイズを main で再確認します。失敗ジョブの再実行時にどちらかが失効していたら、新しい実行で両方を作り直します。

ポインタは既定で直前の 2 世代を保持します。圧縮アーカイブ 3 組に加え、準備中や失敗した候補の保存量も見込みます。履歴から外れてもレジストリの実体は残ります。別途承認を得て整理する前に実行ごとの固有タグと参照を照合し、現行、履歴内、使用中の digest を保護します。キャッシュの自動削除は行いません。SIL Kit にはパッチ適用、構成、リンク、キャッシュミス時のコンパイル時間が残ります。追加のパッケージ化を検討する際はそれらの実測値を転送時間や保存費用と比較します。リリース成果物、gRPC パッケージ、ソースビルドは別経路のままです。

## 障害対応と旧版復帰

Actions の失敗通知を購読し、失敗したジョブと公開サマリーを確認します。ワークフローは書き込みを直列化し、タグ更新の直前に現行の digest と世代を照合します。タグ更新には条件付き書き込みを使えないため、書き込み元はこのワークフローに限定します。`oras tag` がタイムアウトしたら、次の手順で実際の digest と内容を確認します。失敗が続く場合は調査中の週次実行を止めます。GHCR 障害時はサービス復旧後に同じ digest で再試行します。

```sh
registry=ghcr.io/rahanahu/vehicle-sil-msys2-ci
digest=$(oras resolve "$registry:current")
printf '%s\n' "$digest"
dir=$(mktemp -d)
oras pull -o "$dir" "$registry@$digest"
python3 -S scripts/ci_msys2.py inspect-channel --current-manifest "$dir/channel.json"
jq '.history[] | {sequence,digest,env_id}' "$dir/channel.json"
```

公開サマリーの候補 digest と一致すれば切替は完了しています。必要なら下記の手順で復帰します。起点 digest のままなら、main の先端と両キャッシュを確認してから再実行します。別の digest、または取得失敗の場合は、現行世代を特定するまで切替を止めます。

履歴内の**チャンネル**の digest を `TARGET` に指定します。公開を有効にした状態で main を対象に次を実行します。両環境のアーカイブを再検査し、旧版を新しい世代として採用します。切替前の組は履歴に残ります。次の Windows CI で復帰を確認します。

```sh
gh workflow run msys2-weekly.yml --ref main -f action=rollback -f target_digest="$TARGET"
```
