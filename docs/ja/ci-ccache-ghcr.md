# GHCR でのコンパイラキャッシュの管理

[設定](../../.github/ccache-ci.json) · [CI](../../.github/workflows/ci.yml) · [公開ワークフロー](../../.github/workflows/ccache-publish.yml) · [Windows ツールチェーン](ci-msys2-maintenance.md)

初期設定は `ccache_source: cache`、`publish_enabled: false` です。9 プリセットすべてで Actions キャッシュのキー、復元用の接頭辞、古いファイルの削除条件、容量配分を維持します。通常の CI はコンパイラキャッシュ用の GHCR にアクセスせず、公開候補もアップロードしません。main への push で初回の CI が成功すると、`workflow_run` で読み取り専用の事前確認が数秒間動きます。main の設定を確認して終了し、成果物や GHCR にはアクセスしません。`packages: write` を持つのは、別ワークフローで直列実行する公開ジョブだけです。

## 公開前の検証と切り替え

1. ccache、gcc、g++、zstd を用意し、`python3 -S scripts/ci_ccache_oci.py validate-local` の `compiler_tested` を確認します。一時ディレクトリに復元して 2 件とも直接ヒットし、翻訳単位を 1 つ編集すると 1 件だけミスすることを検査します。ORAS 1.3 があれば `python3 -S tests/scripts/test_ci_ccache_oci.py` でローカルの OCI レイアウトを使った公開と復旧も検査できます。ランナーで検証する場合は main から `ccache-publish.yml` を `action=validate` で手動実行します。
2. レビューを経て `publish_enabled` だけを有効にします。設定変更時には初期値を検査するテストも更新します。本体リポジトリの main への push で、テストを絞り込まず初回のビルドに成功した場合に、プリセットごとの候補を 1 日間保存します。公開前に CI の ID とパス、実行元、main の履歴、`all checks` と TSan の成功、成果物の ID とメタデータを照合します。候補がない場合や、より新しい対象の CI が成功済みの場合は公開しません。起動を逃した場合は成果物の期限内に、元の CI の `run_id` を指定して `publish-from-run` を実行します。
3. パッケージを公開し、認証情報のない環境で次の手順を実行します。全 9 プリセットを確認し、フォークからも匿名で読めることを確かめてから `ccache_source` を `ghcr` に変更します。

```sh
registry=ghcr.io/rahanahu/vehicle-sil-ccache-ci
dir=$(mktemp -d)
digest=$(oras resolve "$registry:current")
oras pull -o "$dir" "$registry@$digest"
python3 -S scripts/ci_ccache_oci.py inspect-channel --current-manifest "$dir/channel.json"
jq -r '.presets | to_entries[] | [.key,.value.digest,.value.archive_sha256] | @tsv' "$dir/channel.json" |
while read -r preset ref hash; do
  oras pull -o "$dir/$preset" "$registry@$ref" &&
  python3 -S scripts/ci_ccache_oci.py verify-archive --preset "$preset" \
    --archive "$dir/$preset/ccache.tar.zst" --expected-sha256 "$hash" || exit 1
done
```

## 復元と更新の条件

CI は実行ごとにチャネルを一度だけ解決します。復元にはプリセット、OS、アーキテクチャ、コンパイラのハッシュ、ccache のメジャー・マイナーバージョン、形式の世代が一致する必要があります。C++ 入力のハッシュは記録に使い、ソース変更後も既存のオブジェクトを再利用できます。Windows では MSYS2 の取得元と、要求パッケージのハッシュまたは採用済みの環境 ID も照合します。週次更新の採用後に互換スナップショットがまだない場合だけ、同じ環境 ID とコンパイラに限定して Actions の週次 seed を読み取ります。未採用の候補は対象外です。次に条件を満たす push で GHCR に引き継げます。Actions の保存枠が 0 B になるのは通常の ccache だけです。MSYS2、その他のキャッシュ、週次 seed の枠と 200 MB の余裕は維持します。

取得できなければ空のキャッシュでビルドします。整合性の検査に失敗したら途中のファイルを破棄し、該当プリセットの公開候補を作りません。キャッシュ対象のコンパイルが 1 件以上あり、zstd 圧縮後の実測値が上限以内であることが必要です。未公開と確認できた場合、互換性がない場合、公開から 5 日以上経過した場合、またはミス数が対象件数の 5%（切り上げ、下限 20 件、上限 60 件）に達した場合に更新します。通信障害だけで未公開とは判定しません。Actions の容量不足や API 障害は GHCR の候補判定に影響しません。

## 復旧と保管

公開ジョブは最新の `current` を読み、仮登録した内容をダイジェストで再確認して、変更したプリセットだけを差し替えます。main、公開世代、実行元の条件、現在のダイジェストと連番を照合し、タグを一度だけ切り替えます。初回公開にはタグが存在しないことの確認が必要です。書き込みはこのワークフローに限定します。タイムアウト後は再試行の前に `oras resolve "$registry:current"` の結果をジョブの要約と照合します。

`jq '.history' "$dir/channel.json"` から保管中の**チャネル**のダイジェストを選びます。公開を有効にしたまま main の先頭から `target_digest` を指定して `rollback` を実行します。連番は進み、採用済みの CI 実行番号の最大値は維持されます。GHCR を使わない運用に戻す場合はレビューを経て両方の設定を初期値に戻します。パッケージの容量と、公開失敗などで参照されなくなったバージョンを監視します。別途承認を得て整理する際は、現在と過去 2 世代のチャネルが参照する内容と、実行中の CI が使う内容を残します。GHCR や Actions キャッシュの自動削除は行いません。

### 公開世代を切り替える

更新とロールバックには `publish_epoch` の完全一致が必要です。新しい世代を始めるには、まず main の設定を `ccache_source: cache`、`publish_enabled: false` に戻し、実行中の公開ジョブが終了するまで待ちます。別途承認を得て GHCR の `:current` タグだけを手動で削除し、タグがないことを確認します。レビューを経て `publish_epoch` を 1 増やし、上記の初回公開と匿名での読み取り確認をやり直します。以前の世代の候補やロールバック履歴は引き継げません。
