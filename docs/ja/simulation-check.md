# 照合と指摘（`vehicle_sil_launch check`）

[English](../simulation-check.md)

`vehicle_sil_launch check <file>` が、設定ファイルと ECU の実行ファイルを照合する順序、指摘のコードの一覧、出力の形式（人が読む表と JSON）のリファレンスです。`vehicle_sil_launch run` も、最初に同じ照合をします。

| 調べること | 節 |
|---|---|
| 何を、どの順に照合するか | [照合の順序](#照合の順序) |
| 実行ファイルを起動せず設定ファイルだけ照合する | [ファイルだけを照合する（`--file-only`）](#ファイルだけを照合する--file-only) |
| 設定ファイルなしでシナリオファイルだけを照合する | [シナリオファイルだけを照合する（`--scenario-only`）](#シナリオファイルだけを照合する--scenario-only) |
| 実行ファイルを起動せずに照合する | [保存した説明](#保存した説明--write-descriptions--descriptions) |
| 編集で、実行されるコマンドが変わるか | [実行されるコマンドを比べる](#実行されるコマンドを比べる--compare-commands) |
| 指摘のコードの意味と直し方 | [指摘のコード](#指摘のコード) |
| J1939 のアドレスが重なったときの重大度 | [J1939 のアドレスの重なり](#j1939-のアドレスの重なり) |
| 人が読む出力の読み方 | [人向け](#人向け) |
| `check --json` のキー | [JSON（`--json`）](#json--json) |
| 引数と終了コード | [simulation-config.md](simulation-config.md) の「引数と終了コード」 |

## 照合

`check` は、見つけたものを全部まとめて、指摘として表示します。指摘には 3 つの重大度があります。

| 重大度 | 行の先頭 | 照合の結果 |
|---|---|---|
| エラー | `error:` | 照合を失敗にします。 |
| 警告 | `warning:` | `--strict` のときだけ失敗にします。 |
| 注記 | `note:` | 失敗にしません（照合が確認できなかったことを伝えます）。 |

`check` は `run` と同じ実行条件のオプション（`--after-scenario stop|pause`、`--allow-scenarios[=true|false]`、`--request <file>` を含む）を検証します。オプションは `--key=value` と `--flag=true|false` の記法を受け付け、`--request` ファイルの設定を双方向に上書きできます（例: `--strict=false`、`--allow-scenarios=false`、`--record-events=false`、`--record-can=false`、`--after-scenario stop`、`--time-policy realtime`）。`late_tolerance_ms` は `--request` の JSON ファイルに書かれた値を検証します（`--late-tolerance-ms` の CLI 引数はありません）。

### 照合の順序

| 順 | 照合するもの | 内容 |
|---|---|---|
| 1 | 設定ファイルの文面 | 形式のバージョン、知らないキーと足りないキー、値の型と範囲、名前、`command` の引数と波括弧を確認します。 |
| 2 | 実行ファイル | あること、ディレクトリでないこと、バッチファイルでないこと、（Linux では）実行の許可があることを確認します。 |
| 3 | `--describe` の出力 | `describe: true` の各実行ファイルを `--describe --name <participant 名>` で起動し、標準出力の JSON を読みます。 |
| 4 | 設定ファイルと `--describe` の出力 | 2 つを照合します。 |

`--connect` があると、順 3 の後に、つなぐネットワークごとにブリッジを探し、ランチャーが渡す引数でその `--describe` を走らせます（[simulation-config.md](simulation-config.md#ネットワークを外につなぐexternal--connect)「ネットワークを外につなぐ」）。

### ファイルだけを照合する（`--file-only`）

`check --file-only` は順 1（設定テキスト、機種の差分、時間ロック、`--connect` の形式とネットワーク名の検証）だけを実行し、順 2〜4 とシナリオの読み込みを省略して ECU やブリッジの実行ファイルを一切起動しません。指摘はソートして返します。`--json` では `file_sha256`（生の構成ファイルバイト列に対する小文字 16 進 FIPS 180-4 SHA-256。読めない・未読時は `null`）と `hot_eligibility`（`vehicle_sil_launch serve` で実行可能か）を追加します。`--file-only` は `--text-from-stdin` と併用できず、`run`、`test`、`serve` では拒否されます（終了コード 4）。

### シナリオファイルだけを照合する（`--scenario-only`）

`check --scenario-only [--text-from-stdin] [--json] [--strict] [--case <name>] [--param <name>=<value>]... [--] <scenario-file>` は、`simulation.yaml`、ECU 実行ファイル、`vehicle_sil_can_bus_simulator` なしでシナリオファイル単体を照合します。YAML 1.2 Core 契約、形式バージョン（`vehicle_sil_scenario: 2` またはレガシー JSON `1`。`vehicle_sil_scenario_template` は `not-a-scenario` で拒否）、最上位キー、`samples`、`end_ms`、`faults` の文法と範囲、`only`、`params`、`cases`（`--case` 省略時は全ケースを宣言順に展開、指定時はそのケースのみを照合）、`<participant>.<variable>` の構文、ステップ・波形・条件・ディザーの文法、`<scenario-file>` と同ディレクトリ配下のテンプレート・CSV・コーデックの相対パス（シンボリックリンク封じ込め付き）、および `expect_can` の対象範囲と信号演算子文法（シナリオの `codecs:` がある場合は照合、ない場合は非拘束の文法検査）を検証します。ECU の `--describe` や `simulation.yaml` が必要な検査（変数の存在・範囲・書き込み可否、サンプリング周期警告、シミュレーションのネットワーク定義、および `after_steps` の対象 ECU 周期解決 — 注記 `scenario-after-steps-unverified` として報告）は省略します。

`--text-from-stdin` を付けると、一時ファイルを作らずに標準入力からシナリオ文を読み、`<scenario-file>` を論理パスおよび相対読み込みの基準ディレクトリとして使います（親ディレクトリがまだ存在しなくても動作します）。シミュレーション向けのオプション（`--file-only`、`--scenario`、`--request`、`--variant`、`--disable`、`--enable`、`--manual`、`--connect`、`--connect-virtual`、`--time-policy`、`--speed`、`--stop-at-ms`、`--after-scenario`、`--record*`、`--can-max-bytes`、`--allow-scenarios`、`--descriptions`、`--write-descriptions`、`--compare-commands`、`--participant-start-timeout-ms`、`--participant-stop-timeout-ms`、`--describe-timeout-ms`）は終了コード 4（`usage`）で拒否します。終了コードは `check` と同じ `0`（成功）、`1`（失敗）、`3`（読めない）、`4`（引数のエラー）です。

**順 1 の補足**

- 機種（`variants`）は、選んでいないものも含めて全部の形を確認します。
- その後、`--variant` で選んだ機種の差分を共通の部分に重ね、ここから先は、重ねた後の設定を照合します（[simulation-config.md](simulation-config.md) の「機種」）。
- 機種を選んだときは、人向けの出力の最初の行に `(variant <名前>)` が付きます。
- エラーのある participant は、順 2 に進めません。
- ここでいうエラーは、名前がない・使えない、`command` が使えない、名前が重複している、`describe` が真偽値でない、`command` の引数のエラーです。
- 知らないキーや `step_ms` のエラーは、照合を止めません。

**順 2 の補足**

- 無効にした participant（`enabled: false`、`--disable`）は、順 2 以降を照合しません。

**順 3 の補足**

| 項目 | ルール |
|---|---|
| 起動の順 | 最大 6 つの実行ファイルを並列に起動します（CPU 数で上限を制限）。指摘と表の並びは設定ファイルの順を保ちます。 |
| 作業ディレクトリと標準入力 | 作業ディレクトリは設定ファイルのあるディレクトリ（`peer` で参照した participant は Peer 定義ファイルのあるディレクトリ）で、標準入力は空です。 |
| 時間の上限 | `--describe-timeout-ms`（既定 10000 ms）を過ぎたら止めます（出力を書き続ける実行ファイルも止めます）。 |
| その participant のエラーになるもの | 終了コードが 0 でない、時間内に終わらない、JSON でない、形式のバージョンが違う、のどれかです。 |
| シグナルや例外で終わったとき | 指摘の文に、そう書きます。 |
| 添えるもの | エラーには、標準エラーの最後の 10 行を添えます。 |
| 読む量 | 標準出力の最初の 1 MiB と、標準エラーの最後の 1 MiB です。 |
| 標準出力を切ったとき | `--describe` の出力のエラーに添える文に、そう書きます。 |
| 標準エラーを切ったとき | 末尾を添えるところに、そう書きます。 |

### 保存した説明（`--write-descriptions`、`--descriptions`）

`check --write-descriptions <file>` は、`--describe` の出力を読めた participant ごとに、その出力を `<file>` に書きます。participant の名前、書かれたとおりの `command`、実行ファイルのパス・大きさ・更新時刻を一緒に書きます。`check --descriptions <file>` は、順 3 をこのファイルから取ります。**プロセスを 1 つも起動しません**。participant の実行ファイル（`role: bridge` も）も、`--connect` のブリッジも起動しません。

| 項目 | ルール |
|---|---|
| どの出力を使うか | participant の名前、`command`、実効作業ディレクトリ（直接記述は設定ファイルのディレクトリ、`peer` 行は Peer 定義ファイルのディレクトリ）が同じで、実行ファイルのパス・大きさ・更新時刻が今も同じものです。なければ、その participant の `status` は `"not_described"` で、注記 `not-described` が出ます。実行ファイルを作り直したときもここに入ります。ほかは比べません。コマンドで渡すファイル（`--silkit-config` など）、実行ファイルが読むライブラリや DLL、環境変数が変わっても、出力が変わったことに気づきません。それらを変えたら `--descriptions` なしで照合します。 |
| すべての説明が要るルール | `not_described` の participant がいる間は出しません。`--describe` が失敗した participant がいるときと同じです（たとえば、ネットワークに ECU が 1 つだけ、という指摘）。 |
| `--connect`、`--connect-virtual` と、要求ファイルの `connect` | ブリッジを探さず、起動もしません（`connect-tool-missing`、`connect-tool-failed` は出ません）。ほかは、保存した説明で、新しい説明と同じに照合します。`connect-filter` が出ます。`networks[].outside` のブリッジのコマンドには ECU のイーサネットのアドレスが入ります（`not_described` の participant がいる間は `null`）。 |
| ファイルがない | まだ何も保存していない、とみなします。`describe: true` の participant はすべて `not_described` で、それぞれに注記 `not-described` が出ます。ファイルについての指摘は出ません。 |
| ファイルが使えない | 読めない、保存した説明のファイルでない、別の vehicle-sil の版が書いた、のどれかです。`describe: true` の participant はすべて `not_described` で、注記 `descriptions-not-used` が理由を言います。 |
| ファイルの中身 | 同じ vehicle-sil の版の `vehicle_sil_launch` だけが読みます。形はインターフェースではなく、変わることがあります。 |
| 何も比べないとき | 注記は照合を失敗にしません。ファイルがないときや、participant がすべて `not_described` のときは、説明を 1 つも比べずに通ります（終了コード 0）。実行ファイルを照合した結果として読む前に、`participants[].status` を見ます。 |
| パス | `--descriptions` と `--write-descriptions` のファイルは、書いたとおり作業ディレクトリから読みます（設定ファイルのディレクトリからではありません）。 |
| 書き方 | 隣に新しいファイルを書いてから置き換えるので、書きかけのファイルは残りません。書けないときはエラー `descriptions-write` で照合が失敗します。ほかの結果は、この選択肢がないときと同じです。設定ファイルが読めないときは何も書きません。 |
| 一緒に使う | `--descriptions` と `--write-descriptions` は一緒に使えます（ファイルから取った出力を書き直します）。どちらも `--text-from-stdin` と一緒に使えます。 |

`run` は、毎回すべての participant の `--describe` をやり直します。そのため `run` と `test` は、これらの選択肢を受けません（終了コード 4）。

### 実行されるコマンドを比べる（`--compare-commands`）

`check --compare-commands <file>` は、照合している構成が実行するものと、設定ファイル `<file>` が実行するものを比べ、結果を `--json` の `commands` に書きます。構成を編集する道具が、ネットワークの編集とコマンドを変える編集を見分けるのに使います。たとえば、編集した文を `--text-from-stdin` で渡し、ディスクのファイルを `<file>` にします。`<file>` は読むだけで、この選択肢はプロセスを起動しません。`--descriptions` と一緒なら、照合はプロセスを 1 つも起動しません。

| 比べるもの | 比べないもの |
|---|---|
| 共通の部分と、それに重ねた各機種（`--variant` で選んだものに限らず、すべての機種）での、各 participant の `command`（配列の全体）、`peer` の出所と実効基準ディレクトリ（直接記述か `peer` か、解決先 Peer ファイル、基準ディレクトリ）、`describe`、`manual`、`enabled` | `networks`（`kind` と `external` を含む）、`variables`、`role`、`required`、`step_ms` |
| `describe: false` の participant では、その `network_names` と `j1939_nodes` のために `run` が引数に足すもの（`--map-network`、`--j1939-node`）も | ecu_main の participant（`describe: true`）の `network_names` と `j1939_nodes` |
| participant の名前と機種の名前（順は比べません） | `params`、`time_step_ms` |
| `registry_uri` | コメント、キーの順、コマンドが指すファイルや実行ファイル |

| `commands` | いつ | 注記 |
|---|---|---|
| `"same"` | 比べるものがすべて同じ | なし |
| `"changed"` | 比べるものに違いがある | `commands-changed` が最初の 3 つの違いを挙げ、残りを数えます。いくつかの場所（共通の部分と、それを使う機種）にある同じ違いは、場所を並べて 1 つにします。 |
| `"not_compared"` | `--compare-commands` があり、下のどれか | `commands-not-compared` が理由を言います。 |
| `null` | `--compare-commands` がない、または照合が引数のエラーで止まった | なし |

`--compare-commands` があっても、次のときは、同じとみなさず、比べません（`"not_compared"`）。

- `<file>` を読めない（設定ファイルを読めないときと同じ場合）、または照合している構成を読めない。
- どちらかの `registry_uri`、`participants`、`variants` に誤りがある（比べない participant のキーの誤り、たとえば `manual: maybe` や、2 回書いたキーも含みます）。
- どちらかに、共通の部分か機種のどれかで誤りのある participant がある（たとえば、ファイルにないネットワークを書いた `network_names` の行）。

照合が引数のエラーで止まると（`result` が `"usage"`）、`--compare-commands` があってもなくても、`commands` は `null` で、注記は出しません。引数のエラーは単独で出し、コマンドラインの引数のエラーは選択肢を読む前に書くからです。

`commands` は、比べるものが同じかだけを言い、`result` とは別です。ほかの所（たとえば `networks`）の誤りでは比べるのをやめないので、照合が失敗する構成でも `"same"` になりえます。`"same"` で保存する読む側は、そのような構成を保存してはいけないなら `result` も見ます。表にない、ランチャーが participant の引数に足すもの（`--name`、`--registry-uri`、`--start-timeout-ms`、ecu_main の participant の `--map-network` と `--j1939-node`）は比べません。`--connect` で起動するブリッジ（`networks` の `kind` と `external`、つなぐ先で決まる）も比べません。コマンドは書いたとおりに比べます。`<file>` が別のディレクトリにあると、同じ相対パスが別の実行ファイルを指すことがあります。`<file>` は、書いたとおり作業ディレクトリから読みます。`run --json` の出力の照合と、イベント `check` の `commands` は `null` です。実行は何も比べません。

### 指摘のコード

各ルールには、出力に表示する固定の名前（コード。JSON では `code`）があります。重大度の「（読めない）」は、設定ファイルを読めないエラーで、終了コードが 3 になります。直し方は指摘の文にも入っているので、この表は、コードから意味を調べるのに使います。シナリオ（`--scenario`）の指摘のコードは、下の表の 1 つを除いて、[scenario.md](scenario.md) にあります。

| コード | 重大度 | 意味 | 直し方 |
|---|---|---|---|
| `yaml-syntax` / `syntax` | エラー（読めない） | YAML または JSON の文法エラー、非対応の YAML 構文（アンカー・エイリアス・マージキー・明示タグ、複数文書、生タブ、禁止エスケープなど）です。 | 指摘の行・列の文法を直します。 |
| `yaml-version` | エラー（読めない） | 未対応の `%YAML` ディレクティブ（`%YAML 1.1` など）または不正なヘッダーです。 | ディレクティブを削除するか、`%YAML 1.2` の直後に `---` を書きます。 |
| `yaml-number-spelling` | エラー | 曖昧または禁止された数値表記（先頭ゼロの 10 進、8 進 `0o`、2 進 `0b`、アンダースコア区切り、大文字/符号付き 16 進、`.nan`/`.inf`）です。 | 通常の 10 進数・小文字 `0x` の 16 進整数に直すか、文字列として使うなら引用符で囲みます。 |
| `yaml-number-range` | エラー | 整数または浮動小数点リテラルが表現可能範囲を超えたか、非ゼロ値が 0 に丸められました。 | 64 bit 整数または有限の double の範囲内の値を書きます。 |
| `yaml-duplicate-key` / `duplicate-key` | エラー | 同じキーが 2 回あります（引用やエスケープ復号後の一致を含む）。 | 重複した片方を削除します。 |
| `yaml-type` | エラー | 文字列でないマッピングキー、または契約上の型不一致です。 | キーを文字列として引用符で囲むか、YAML 1.2 Core の期待される型で書きます。 |
| `yaml-limit` | エラー（読めない） | 入力がパーサーの上限（サイズ、ネスト深さ、ノード数、スカラー長）を超えました。 | ファイルの大きさやネスト深さを減らします。 |
| `not-a-configuration` | エラー（読めない） | 空のファイルか、マッピングでないファイルです。 | `vehicle_sil_simulation: 3`、`networks`、`participants` を持つマッピングを書きます。 |
| `not-a-peer-definition` | エラー | 参照先の Peer 定義ファイル（`participants[].peer`）が空か、マッピングではありません。 | `vehicle_sil_peer: 1`、`name`、`command` を持つマッピングを書きます。 |
| `peer-file` | エラー | 参照先の Peer 定義ファイル（`participants[].peer`）がない、ディレクトリ、通常のファイルでない、大きすぎる、開けない、のどれかです。 | `participants[].peer` のパス（車両設定ファイルのディレクトリ基準）を確認します。 |
| `peer-command-conflict` | エラー | 同じ participant 行に `peer` と `command` を併用したか、機種で `peer` 定義の participant の `command` を上書きしようとしました。 | コマンドは Peer 定義ファイル側で定義するか、`peer` をやめて直接 `name` と `command` で書きます。 |
| `encoding` | エラー（読めない） | UTF-8 でないファイルです（UTF-16、NUL を含む）。 | UTF-8 で保存します。 |
| `format-version` | エラー（知らないバージョンは読めない） | `vehicle_sil_simulation` が対応する形式バージョンではありません。 | 旧 YAML を `python3 -m vehicle_sil_control migrate-check <file>` で確認（ビルド済みツールでの `PYTHONPATH` と PyYAML の実行手順は [yaml-input-contract.md](yaml-input-contract.md#既存-yaml-ファイルの移行手順) を参照）したうえで `vehicle_sil_simulation: 3` と書くか、そのファイルの形式を読める vehicle-sil を使います。 |
| `file` | エラー（読めない） | ファイルがない、ディレクトリ、通常のファイルでない、大きすぎる、開けない、のどれかです。`--text-from-stdin` のときは、標準入力の文が 16 MiB を超えるか、標準入力を読めません。 | パスとファイルを確認します。 |
| `missing-key` | エラー | 必須のキーがありません。 | 指摘の文にあるキーを追加します。 |
| `unknown-key` | エラー | 知らないキーがあります。 | キーの名前を直します（指摘の文に、近い名前と書けるキーの一覧があります）。 |
| `value` | エラー | 型または範囲が違う値、使えない名前、実行ファイルのパスのプレースホルダーのどれかです。 | 指摘の文に従って、値を直します。 |
| `stop-not-on-step` | エラー | Run の停止時刻が固定刻みの倍数ではありません。 | 停止時刻を倍数にするか、固定刻みを省略します。 |
| `duplicate-name` | エラー | participant 名、またはネットワークの名前が 2 回あります。 | 片方を削除するか、別の名前にします。 |
| `reserved-name` | エラー | participant 名が `SimulationController` です。 | 別の名前にします。 |
| `launcher-argument` | エラー | ecu_main の `command` に、`ecu_main` の引数かプレースホルダーがあります。 | それを削除するか、`ecu_main` で作っていない実行ファイルなら `describe: false` を書きます。 |
| `unknown-placeholder` | エラー | `describe: false` の `command` に知らない `{word}` があります。 | `{registry_uri}` か `{name}` に直すか、文字列として渡すなら `{{word}}` と書きます。 |
| `no-registry-uri` | 注記 | `describe: false` の `command` に `{registry_uri}` がありません。 | 実行ファイルが registry の URI を必要とするなら、その引数の値に `"{registry_uri}"` を書きます。 |
| `registry-on-network` | 注記 | `registry_uri` がループバックのアドレスではありません。 | この PC だけで動かすなら、`127.0.0.1` にするか、`registry_uri` を書きません。 |
| `listen-variable-ignored` | 注記 | `vehicle_sil_launch` 自身の環境の `VEHICLE_SIL_LISTEN_ON_NETWORK` が、`run` が participant に渡す値と違います（その値は使いません）。 | ほかの PC から参加させたいときだけ、`registry_uri` に、その PC から接続できるアドレスを書きます。 |
| `step-not-checked` | 注記 | `describe: false` の participant に `step_ms` があります。 | `step_ms` を削除するか、`ecu_main` の実行ファイルなら `describe: true` にします。 |
| `executable` | エラー | 実行ファイルがない（区切りのない名前は `PATH` にもない）、ディレクトリ、バッチファイル、実行の許可がない、のどれかです。`manual: true`（または `--manual`）かつ `describe: false` の participant では出しません。 | `command` のパスを直すか、実行ファイルを置きます。 |
| `found-on-path` | 注記 | 実行ファイルを `PATH` で見つけました（その場所を表示します）。 | 表示された場所が、意図した実行ファイルかを確認します。 |
| `not-required-ecu` | エラー | `role: bridge` でない `describe: true` の participant に `required: false` があります。 | `required: false` を削除します（その ECU なしで動かすなら、`enabled: false` か `--disable`）。`role: bridge` は、自分で参加するブリッジのためのものです。`ecu_main` で作った ECU は、`role: bridge` を付けても、`required: false` では始まりません。 |
| `no-required-participant` | エラー | 無効にしていない participant がどれも `required: false` か、すべてを無効にしました（シミュレーションが待つ participant がない）。 | 必須（`required: true`）の participant を、1 つ以上有効にします。 |
| `describe-start` | エラー | 実行ファイルを起動できません。 | そのファイルが、この PC で動く実行ファイルかを確認します。 |
| `describe-timeout` | エラー | `--describe` が時間内に終わりません。 | ECU の組み立ての中で待っている処理（接続、入力）を直すか、`--describe-timeout-ms` を長くします。 |
| `describe-failed` | エラー | `--describe` の終了コードが 0 ではありません。4 は、ecu_main でない実行ファイルの見込みが高い。`role: bridge` の participant では、ブリッジが引数を断ったことを表します。Windows の終了状態 `0xC0000135` か `0xC0000139` は、要る DLL がない（または版が合わない）ため、実行ファイルが起動できなかったことを表します。 | 添えられた標準エラーの原因を直すか、`ecu_main` で作っていない実行ファイルなら `describe: false` を書きます。ブリッジなら `command` を直します（ランチャーが `--name` を足すので、`--name` は書きません）。DLL がないなら、実行ファイルの隣か `PATH` のフォルダーに置きます。この PC で使わないブリッジは `--disable <name>` で外せます。 |
| `describe-output` | エラー | `--describe` の出力が、`--describe` の JSON ではありません。 | ほかのものが標準出力に書かないようにするか、`ecu_main` で作っていない実行ファイルなら `describe: false` を書きます。 |
| `describe-version` | エラー | `--describe` の出力の形式のバージョン（`vehicle_sil_ecu`）を読めません。 | 指摘の文が言うほう（ECU か `vehicle_sil_launch`）を、新しくします。 |
| `describe-unknown-value` | エラー | `--describe` の出力の、決まった値をとるキー（`kind`、`use`、`type`、`causality`）に、この `vehicle_sil_launch` が知らない値があります（新しい vehicle-sil の ECU）。 | `vehicle_sil_launch` を、ECU と同じか、それより新しい vehicle-sil のものにします。 |
| `name-mismatch` | エラー | `--describe` の出力の `name` が participant 名と違います（`--name` を `ecu_main` に渡していない）。 | ECU の `main()` を、引数を全部 `ecu_main` に渡すように直します。 |
| `step-mismatch` | エラー | `step_ms` が、`--describe` の出力のステップ幅と違います（実時間で、ステップ幅のない ECU も）。 | `step_ms` を指摘の文の値に直すか、削除します。 |
| `unknown-network` | エラー | ECU が、`networks` にないネットワークを使います。 | 1 つのバスのつもりなら、指摘の文が言う `network_names` の行をその participant に書き、別のバスなら `networks` に追加します。 |
| `kind-mismatch` | エラー | ECU が、ネットワークを `networks` と違う種類（CAN、LIN、イーサネット）で使います。`network_names` で名前を替えたネットワークは、指摘の文に両方の名前を書きます: `'VehicleCAN' ('J1939_CAN' in the executable)`。 | `networks` の `kind` か、ECU の側のネットワークを直します。 |
| `address-conflict` | エラー | 同じネットワークの 2 つ以上の J1939 ノードが同じアドレスを求め、どれかが動けません。 | ノードごとに別のアドレスにします。指摘の文が、書く `j1939_nodes` の行か、このファイルでは変えられないこと（実行ファイルが `--j1939-node` を受け取れない、またはコードが 1 つのアドレスに 2 つのノードを置く）を言います。 |
| `address-shared` | 警告 | 同じアドレスを求めるノードのうち、NAME の最も小さいノードが取り、ほかはどれも別のアドレスへ移ります。 | どのノードがどのアドレスにいるかを決めたいなら、ノードごとに別のアドレスにします（指摘の文が、書く `j1939_nodes` の行を言います）。 |
| `name-conflict` | エラー | 同じネットワークで、2 つ以上の J1939 ノードの NAME が同じです。 | ノードごとに別の NAME にします。`j1939_nodes` で、片方の identity number を変えます（指摘の文が、書く行を言います）。 |
| `lin-masters` | エラー | 1 つの LIN のネットワークに master が 2 つ以上あります（同じ participant の 2 回も）。 | master を 1 つにします（ほかを slave にするか、`lin_master()` を 1 回だけ呼びます）。 |
| `lin-no-master` | エラー（`describe: false` の participant がいるときは注記） | LIN の slave がいて、master がいません。 | master になる participant を追加します。 |
| `lin-slave-step-not-less-than-slot` | 警告 | `LinSlave` participant のステップ幅 `D` が、LIN master の最短スケジュールスロット長 `S`（`min_slot_ns`）以上になっており、SIL Kit LIN の決定論不変条件 `D < S` に反します。 | LIN slave のステップ幅を小さくするか、master の最短 LIN スケジュールスロット長を広げます。 |
| `ethernet-duplicate-mac` | エラー | 1 つのイーサネットのネットワークで、2 つ以上の participant が同じ MAC アドレスを `--describe` に出力しています。 | participant ごとに別のアドレスにします（`eth::ChannelOptions::mac` と、送信するフレームの送信元のアドレス）。 |
| `ethernet-mac-unknown` | 注記 | イーサネットのネットワークに、MAC アドレスを `--describe` に出力しない participant がいます。 | `ethernet()` にアドレスを渡す（`eth::ChannelOptions::mac`）か、アドレスが重ならないことを自分で確認します。 |
| `unused-network` | 警告（`describe: false` の participant がいるときは注記） | どの participant も使わないネットワークです。 | ネットワークを削除するか、ECU の側のネットワーク名を確認します。 |
| `single-participant` | 警告（`describe: false` の participant がいるとき、またはネットワークに `external` があるときは注記） | participant が 1 つだけのネットワークです（送信したものを誰も受信しない）。 | そのネットワークのほかの participant を追加するか、ネットワークを削除します。外の機器とだけ話すネットワークなら、外につないで走らせます（`external` で何を通すかを書けます）。 |
| `test-participant-talks-on-bridged-network` | 警告 | `role: test` で J1939 のノードを持つ participant と、ブリッジが、同じネットワークにいるかもしれません。 | その participant をそのネットワークでは受信だけにする（J1939 のノードを作らない）か、その実行ではブリッジを無効にします。 |
| `connect-network` | 誤り | `--connect` が、`networks` にないネットワークを指しています。 | 名前を直します（指摘の文が近い名前を出します）。名前に `=` を含むネットワークはつなげないので、名前を変えます。 |
| `connect-network-unused` | 注記 | 要求ファイル（`--request`）の `connect` が、`networks` にないネットワークを指しています。そのネットワークは外します。つながず、時間のロックもかけません。 | そのファイルをほかの設定ファイルでも使うなら、直すものはありません。そうでなければ、要求ファイルの名前を直します。 |
| `request-params-unused` | 注記 | 要求ファイル（`--request`）の `params` が、実行で使わないパラメーターを指しています。シナリオにない名前（シナリオが `--scenario` から来て、ファイルのシナリオでないとき）か、シナリオなしの実行です。無視します。ファイルが自分でシナリオを書いているときは、同じ名前が使い方の誤り（終了コード 4）になります。 | そのファイルをほかのシナリオでも使うなら、直すものはありません。そうでなければ、要求ファイルの名前を直します。 |
| `request-record-unused` | 注記 | `--timeline` なしの `run` で、要求ファイル（`--request`）由来の有効な記録設定（`record`、`record_after_fail_ms`、`record_events`、`record_can`）がありますが、タイムライン出力先が指定されていないため書き出されません。単独の `vehicle_sil_launch check` では出力されません。 | タイムラインを記録するなら `--timeline <file>` を付けるか、フラグを `--record-events=false` / `--record-can=false` で無効にします。`--timeline` 付きの実行と要求ファイルを共有しているだけなら対応は不要です。 |
| `connect-kind` | 誤り | `--connect` が LIN のネットワークを指しているか（LIN をつなぐブリッジはありません）、Ethernet 以外のネットワークに Ethernet 専用指定（`--connect-virtual`、または要求ファイルの `{ physical, virtual }`）が与えられています。 | LIN ではその指定を外し、CAN では `--connect-virtual` や `{ physical, virtual }` ではなく単一の `--connect` 指定を使います。 |
| `connect-backend` | 誤り | `--connect` の先が、この OS にない backend（`tap:`、`packet:`、`npcap:`、`xl:`、`socketcan:`）で始まっています。 | 接頭辞なしで書くか、メッセージに並ぶ backend を書きます。`vehicle_sil_launch connections <file>` が、backend ごとの先を出します。 |
| `connect-target` | 誤り | `--connect` の先が、空、256 バイトより長い、UTF-8 でない、制御文字を含む、のどれかです。selector（backend の後ろ）が、空か `-` で始まる場合も、`xl` の backend で `virtual:<n>` か `physical:<n>`（`<n>` は 1 から）でない場合も誤りです。 | `vehicle_sil_launch connections <file>` が出す先か、`none` を書きます。 |
| `connect-name-taken` | 誤り | ファイルの participant が、つなぐネットワークのブリッジの名前（`bridge.<network>`）を持っています。 | その participant の名前を変えます。 |
| `connect-filter` | 誤り | つなぐイーサネットのネットワークに `external.ethertypes` も `external.all_frames` もなく、そこにいる ECU の MAC アドレスをランチャーが並べられません（出力しない ECU がいる、`role: test` でない `describe: false` の participant がいる、出力した ECU が 1 つもない。`role: test` の participant は数えません）。 | そのネットワークに `external.ethertypes` か `external.all_frames: true` を書く（`role: test` の participant のフレームも通すときも）か、そこにいる各 ECU に MAC アドレスを持たせます。 |
| `connect-tool-missing` | 誤り | つなぐネットワークのブリッジが、`vehicle_sil_launch` の隣にも、`PATH` の絶対パスのディレクトリにもありません。Windows 以外の `xl` の backend では、Vector XL のブリッジは Windows 用だと言います。 | ブリッジをビルドし、`vehicle_sil_launch` の隣に置くか、そのディレクトリを `PATH` に入れます。Windows 以外の `xl` では、そのネットワークの `--connect` を外すか、SocketCAN のインターフェースを書きます。ビルド済みのツールのアーカイブには、`bin/` の `vehicle_sil_launch` の隣に Ethernet のブリッジ（Linux では SocketCAN のブリッジも）があります。Vector XL の CAN のブリッジはありません。 |
| `connect-tool-failed` | 誤り | `--connect` の引数でのブリッジの `--describe` が失敗した（終了コード、時間切れ、説明でない出力）、ブリッジが別の名前やネットワークを出力した、`vehicle_sil_launch` と別の vehicle-sil で作られたブリッジである（版を答えないブリッジも）、または異なる有効な Vector Virtual CAN 指定が 2 つ以上あるときに 1 回実行する一覧取得（`--list-targets --json`）が失敗したか、該当行の欠落・不完全・不整合・重複があった。 | 指摘の文にあるブリッジの行のとおりに直す（先、`external`、または Vector XL ドライバやチャネル構成）、または `vehicle_sil_launch` と同じ vehicle-sil のブリッジを使います。 |
| `connect-loop` | 誤り | 有効な `role: bridge` の participant が、つなぐネットワークを `--describe` に出力しています（2 つのブリッジの間でフレームが回ります）。 | どちらかを外します（`--disable <name>` か、その `--connect` を外す）。 |
| `connect-maybe-loop` | 警告 | 有効な `role: bridge` の participant が `describe: false` で、つなぐネットワークがあります（そのネットワークを中継するかもしれません）。 | そのネットワークを中継するなら、2 つのブリッジのどちらかを外します。 |
| `connect-target-shared` | 誤りまたは警告 | Ethernet の物理・仮想インターフェースを明示した場合は、同じネットワーク内でも、別のネットワーク間でも別々のアダプターを指定します。Windows でツールを使う照合は、Npcap の一覧で接続名とデバイスパスや GUID を照合します。明示した接続先が重複する場合は誤りです。従来の Ethernet 指定と CAN には以下の共有判定を適用します。つないだ 2 つのネットワークの先が同じか、バスを共有する可能性があります。同じ Ethernet のインターフェース（Windows ではアダプター名の大文字小文字を区別しません。`enp3s0`、`packet:enp3s0`、`tap:enp3s0` は同じインターフェースです）、同じ SocketCAN のインターフェース（Vector XL の指定とは分離して比較します）、同じ `physical:<n>` のチャンネル、正規化後に同じ `virtual:<n>`、または同じローカル Vector Virtual CAN デバイス（`hw_type`、`hw_index`）上の異なる 2 つの `virtual:<n>`（Vector の接続設定が OFF でも保守的に共有候補として扱います）です。ツールを使わないオフライン検査（`--file-only`、`--descriptions`）では、異なる `virtual:<n>` のバス範囲は不明と明示して保守的に警告します。別の仮想デバイス（`hw_index` が異なる）は独立として扱い警告しません。一覧で解決した仮想チャネルにはランチャーが `--expect-xl` を渡し、open 前に照合します。照合の対象は、この実行で指定した接続先です。 | 分けておきたいなら、別のチャンネル（アダプター）または別の仮想デバイスにつなぎます。1 つのバスなら、構成で 1 つのネットワークにします。 |
| `connect-shared-loop` | 誤り | `connect-target-shared` の条件の 2 つのネットワークが、participant を通してもつながっています。ECU（`role: test` と `role: bridge` を除く）が両方にいるか、ECU の連なりがつなぎます。転送する ECU がいると、フレームが先とシミュレーションの間を回ります。Ethernet ではブリッジの MAC 防ぎが外の機器を片方のネットワークから切ることがあり、CAN ではブリッジは自分の送信レシートを捨てるだけで循環を検知・切断できません。`describe: false` の participant は名前を挙げます（ほかのネットワークもつなぐかもしれません）。その組には `connect-target-shared` の代わりに出ます。 | 2 つのネットワークを別の先（または別の仮想デバイス）につなぐか、構成で 1 つのネットワークにします。 |
| `outside-real-time` | エラー | 実行がシミュレーションの外につながっていて（`--connect` でつなぐネットワーク、または有効な `role: bridge` の participant）、実時間を保ちます（`--time-policy realtime`、既定）。そこへ 1 以外の `--speed`、`--start-paused`、または `--after-scenario pause` が指定されています。何も起動しません。 | `--speed`、`--start-paused`、`--after-scenario pause` を外します（要求ファイルを上書きするなら `--start-paused=false` / `--after-scenario stop`）。ほかの速さで動かす、または止めるなら、つながずに動かす（`--connect` を外す、ブリッジを `--disable` する）か、`--time-policy free` を付けます。 |
| `outside-speed-set` | 注記 | 実行がシミュレーションの外につながっていて、実時間を保ちます。実行要求の既定の速さ（指定がなければ最速）でなく、速さ 1 で動きます。 | 直すものはありません。ほかの速さにするには `outside-real-time` を見ます。 |
| `outside-not-real-time` | 注記 | `--time-policy free` のとき: 実行がシミュレーションの外につながっていて、速さが 1 でない（`--speed` または実行要求の速さ。指定がなければ最速）か、`--start-paused` または `--after-scenario pause` が有効です。ブリッジは両方向にフレームを運び続けます。 | 実時間で動かすなら、`--time-policy free` を外します（要求ファイルを上書きするなら `--time-policy realtime`）。 |
| `not-checked` | 注記 | `describe: false` の participant です（照合していない）。 | 対応は不要です。 |
| `not-described` | 注記 | `--descriptions` のとき: `describe: true` の participant に、今の `command` と実行ファイルに合う保存した `--describe` の出力がありません（コマンドを変えた、実行ファイルを作り直した、保存していない）。コマンドで渡すファイル、ライブラリ、環境変数は比べません（[保存した説明](#保存した説明--write-descriptions--descriptions)）。 | `--descriptions` なしで照合します。`--write-descriptions` を付けると、出力を保存し直します。 |
| `descriptions-not-used` | 注記 | `--descriptions` のとき: ファイルが読めない、保存した説明のファイルでない、別の vehicle-sil の版が書いた、のどれかです。どの participant も照合しません。 | `--descriptions` なしで照合します。`--write-descriptions` を付けると、出力を保存し直します。 |
| `commands-changed` | 注記 | `--compare-commands` のとき: 実行されるコマンドが、そのファイルと違います（[実行されるコマンドを比べる](#実行されるコマンドを比べる--compare-commands)）。文が最初の違いを挙げます。 | 対応は不要です。 |
| `commands-not-compared` | 注記 | `--compare-commands` のとき: コマンドを比べられませんでした。ファイルを読めないか、どちらかの構成の比べるものに誤りがあります。`commands` は `"not_compared"` です。 | 文が挙げるものを直して、もう一度照合します。 |
| `descriptions-write` | エラー | `--write-descriptions` のファイルを書けません（ディレクトリがない、権限がない、ディスクがいっぱい。Windows では、ほかのプログラムが開いていることがあります）。ほかの結果には影響しません。 | あるディレクトリの、書けるファイルを指定します。 |
| `participant-disabled` | 注記 | 無効にした participant です（`enabled: false`、`--disable`。照合も起動もしない）。 | 対応は不要です。 |
| `participant-manual` | 注記 | 自分で起動する participant です（`manual: true`、`--manual`。`run` は起動せず、コマンドがあれば表示して待つ）。 | `run` が表示するコマンドで起動するか、`command` を省略した場合は設定した `name` でシミュレーションの registry に接続します。 |
| `version-mismatch` | 注記 | 実行ファイルをビルドした vehicle-sil のバージョンが、`vehicle_sil_launch` のバージョンと違います。 | 一緒に動かなければ、同じバージョンでビルドし直します。 |
| `coarse-time-step` | 警告 | 実行速度が数値で、設定に `time_step_ms` があり、ECU のステップがタイムステップの境目で始まりません。 | 指摘の文にある値を、`time_step_ms` に書きます。 |
| `control-link-not-offered` | 注記 | 変数のある ECU が、それをシミュレーションに公開すると `--describe` に出力していません（`--no-control`、`control` のない古い実行ファイル）。 | 変数を読み書きしたいなら、`--no-control` を削除するか、新しい vehicle-sil で ECU をビルドし直します。 |
| `control-link-version` | 警告 | 変数のある ECU が出力した、メッセージの形式のバージョンが `vehicle_sil_launch` と違うか、トランスポートが `silkit` ではありません。シミュレーションは動きますが、`run` はその ECU の変数を読み書きできません。どちらが古いかは文に出ます。 | ECU のほうが古ければ、`vehicle_sil_launch` の vehicle-sil でビルドし直します。新しければ、ECU と同じかそれより新しいバージョンの `vehicle_sil_launch` を使います。別のトランスポートなら、実行ファイルが `silkit` で変数を出すようにします。 |
| `control-link-revision` | 注記 | 変数のある ECU が書くメッセージの形式の改訂が、`vehicle_sil_launch` より古い（`--describe` の `control.wire_revision`。ないときは 0）。変数はふつうに読み書きできますが、後の改訂で足したものはその ECU から届きません。変数は利用状態を報告せず、すべて Active に見えます。 | 変数に利用状態を報告させるなら、ECU を `vehicle_sil_launch` の vehicle-sil でビルドし直し、その変数を `VariableOptions::availability` で宣言します。 |
| `coarse-sample-period` | 注記 | 変数のある ECU のステップ幅が、正の `AgentOptions::sample_period`（`--describe` の `control.sample_period_ns`、既定 10 ms）より短い。サンプルの間の変化は、ライブ監視や `samples: as_sent` のシナリオには届きません（既定の `samples: every_step` のシナリオは `--sample-every-step` を自動で渡します）。 | 変数を宣言する前に `Ecu::set_agent_options()` で `sample_period` をステップ幅（または毎ステップの `0`）に設定します。 |
| `variable-map-unknown` | エラー | `variables` の対応の `from` の変数が、実行ファイルにありません。 | `from` の名前を直します（指摘の文に、近い名前か、実行ファイルの変数の一覧があります）。 |
| `variable-map-type` | エラー | 対応の形が、変数の型に合いません。 | `scale`、`offset` は整数か実数の変数に、`map` は整数か列挙の変数に書きます。 |
| `variable-map-value` | エラー | `map` の値を、実行ファイルの変数が取れません（列挙の項目にない、範囲の外）。 | `map` の値を、変数が取れる値にします。 |
| `variable-map-collision` | エラー | 対応の名前が、実行ファイルのほかの変数の見える名前と同じか、同じ変数に対応を 2 つ書いています。 | 対応の名前を変えるか、2 つの対応の片方を削除します。 |
| `variable-map-absent` | エラー | `absent: true` と書いた名前の変数が、実行ファイルにあります。 | その `absent: true` を削除します。 |
| `variable-map-not-checked` | 注記 | `describe: false` の participant に `variables` があります（実行の前には比べられない）。 | 対応は不要です。 |
| `network-map-undeclared` | エラー | `network_names` のキーが `networks` にありません（キーはシミュレーションの名前、値は実行ファイルの名前）。 | `networks` にネットワークを追加するか、キーを直します。値のほうが `networks` にあれば、指摘の文は逆に書いた行を言います（[ネットワークの名前を合わせる](simulation-config.md#ネットワークの名前を合わせるnetwork_names)）。 |
| `network-map-collision` | エラー | `network_names` が、実行ファイルの 1 つのネットワークに 2 つの名前を付けています（1 つの値を 2 つのキーに書いた）。または、対応の後で、実行ファイルの 2 つのネットワークが同じ名前になります（替えた先の名前のネットワークを、実行ファイルが自分でも持っている）。 | 実行ファイルのネットワーク 1 つに名前を 1 つにします。機種でネットワークを別のバスへ移すときは、指摘の文が言う行（`VehicleCAN: VehicleCAN`）を、その機種に追加します。 |
| `network-map-unknown` | エラー | `network_names` の値の名前のネットワークを、実行ファイルが使っていません。 | 値を直します（指摘の文は、実行ファイルのネットワークの一覧と、近い名前を言います）。 |
| `network-map-unsupported` | エラー | `network_names` を書いた participant の実行ファイルが、`--map-network` を受け取れません（`--describe` の出力の `features` に `map-network` がない。前のバージョンの vehicle-sil で作った実行ファイル）。 | 実行ファイルを作り直すか、`networks` の名前をその実行ファイルの名前にして、ほかの participant の側に対応を書きます。 |
| `network-map-not-ascii` | エラー | Windows のランチャーだけ: `network_names` のキーか値に、ASCII でない文字があります（Windows の ECU の実行ファイルは、その `--map-network` を拒否する）。 | 対応を書くネットワークの名前を ASCII にします。 |
| `network-map-not-checked` | 注記 | `describe: false` の participant に `network_names` があります（照合できない）。 | ecu_main の実行ファイルなら対応は不要です。 |
| `j1939-node-undeclared` | エラー | `j1939_nodes` の行の `network` が `networks` にない、CAN のネットワークでない、または `network_names` が名前を替えたネットワークの、実行ファイルでの名前です。 | ノードの CAN のネットワークの、シミュレーションでの名前を書きます（指摘の文が、近い名前か、`network_names` が付けた名前を言います）。 |
| `j1939-node-duplicate` | エラー | 同じノード（同じ `network` と `from`）の `j1939_nodes` の行が 2 つ、または `from` のない行と同じネットワークのほかの行があります。何も変えない行も数えます。 | 1 つのノードの設定は 1 行に書きます。1 つのネットワークに 2 行以上あるときは、どの行にも `from` を書きます。 |
| `j1939-node-not-ascii` | エラー | Windows のランチャーだけ: `j1939_nodes` の行の `network` に ASCII でない文字があります（Windows の ECU の実行ファイルは、そのような `--j1939-node` を断ります）。 | `j1939_nodes` のあるネットワークは ASCII の名前にします。 |
| `j1939-node-not-checked` | 注記 | `describe: false` の participant に、何かを変える `j1939_nodes` があります（照合できない）。 | ecu_main の実行ファイルなら対応は不要です。 |
| `j1939-node-unsupported` | エラー | `j1939_nodes` のある participant の実行ファイルが `--j1939-node` を受け取れません（`--describe` の `features` に `j1939-node` がない: 前の vehicle-sil で作った実行ファイル）。 | この版以降の vehicle-sil で実行ファイルを作り直します。 |
| `j1939-node-unknown` | エラー | `j1939_nodes` の行がどのノードにも当たりません。`from` のアドレスにノードがない、そのネットワークにノードがない、その名前の J1939 のネットワークがない、のどれかです。 | `from`（実行ファイルのコードのアドレス。指摘の文が並べます）か `network` を直すか、行を消します。 |
| `j1939-node-ambiguous` | エラー | `from` のない行で、実行ファイルがそのネットワークに違うアドレスのノードを持っています。 | 実行ファイルのコードのアドレスで `from` を書きます（指摘の文が並べます）。 |
| `j1939-node-indistinct` | エラー | 行が選ぶアドレス（`from` があればそのアドレス、なければ全部のノードの同じアドレス）に、実行ファイルのコードがノードを 2 つ以上置いています。設定ファイルでは見分けられません。 | 行を消し、ECU を作る人に、ノードに別々のアドレスを付けるか、引数で受け取るように頼みます。 |
| `j1939-node-no-name` | エラー | NAME のないノードに、NAME の欄（`identity_number`、`function_instance`、`ecu_instance`）を書いています。 | その設定を消します。そのノードで変えられるのは `address` だけです。 |
| `j1939-node-any-address` | エラー | NAME が arbitrary address capable でないノードか、NAME のないノードに、`address: 254`（空いているアドレス）を書いています。 | 0..253 のアドレスを書きます。 |
| `j1939-node-changed` | 注記 | participant の `j1939_nodes` の行が、ノードのアドレスか NAME を変えます（participant ごとに 1 件）。 | 古い値に頼っている ECU がないかを確かめます（下の補足）。 |
| `variant-participant` | エラー | 機種（`variants`）の `participants` に、設定ファイルの `participants` にない名前があります。 | 名前を直すか、その機種にだけいる participant なら、`participants` に `enabled: false` で書きます。 |
| `scenario-nothing-checked` | 警告 | `--scenario` のシナリオの確認する手順（`expect`、`wait_until`）が、この設定（機種）では全部飛びます。 | 変数の名前が違うだけなら `variables` で対応させ、この機種向けでないシナリオなら、シナリオの `only` に対象の機種を書きます。 |
| `scenario-availability-unsupported` | エラー | `--scenario` の条件が、組み込み変数（`ecu.connected`、`ecu.bus.<net>.*`）、Wire v2 revision 0 の participant、または `--describe`（`describe-availability` 対応）に `reports_availability: true` がない変数の `availability` を確認しています。 | ECU 側で `VariableOptions::availability` を付けて変数を宣言し直して再ビルドするか、条件から `availability` を外します。 |
| `scenario-availability-unverified` | 注記 | `--scenario` の条件が、`--describe` に `describe-availability` を含まない旧 ECU 実行ファイル（Wire v2 revision 1 以上）の非組み込み変数の `availability` を確認しています。`--strict` では失敗しません。 | 照合時に検証するにはこの vehicle-sil で ECU を再ビルドしてください。再ビルドしない場合は実行時の `Hello` で判定します。 |
| `scenario-after-steps-unverified` | 注記 | 設定ファイルなしの `check --scenario-only` で `after_steps` を使用しており、構成なしでは対象 ECU の周期を検証・ミリ秒変換できません。`--strict` では失敗しません。 | 対象周期と時刻を検証するには `vehicle_sil_launch check <config> --scenario <file>` を実行してください。 |
| `scenario-parallel-conflict` | エラー | `parallel` 手順の異なる枝から同じ実 ECU 入力への書き込みが同一の ECU ステップに反映される、または待つ手順の後の開始位相によって重なりを否定できません。 | 片方の枝・手順を 1 周期以上ずらすか、親の `after_ms` を調整するか、同じ枝に直列化してください。 |
| `scenario-parallel-unverified` | 注記 | 設定ファイルなしの `check --scenario-only` で、`parallel` の枝間競合・ECU 周期・実 I/O 対応を検証できません。`--strict` では失敗せず、実行許可にもなりません。 | 周期と枝間競合を検証するには `vehicle_sil_launch check <config> --scenario <file>` を実行してください。 |
| `scenario-samples-unsupported` | 警告 | `--scenario` のシナリオが変数（値または利用状態）を読む participant の実行ファイルが、`--sample-every-step` を受け取れません（`--describe` の出力の `features` に `sample-every-step` がありません）。`run` は、ECU のステップごとのサンプルを頼めません。説明のない participant には出しません。 | 実行ファイルを、この vehicle-sil かそれ以降で作り直します。または、シナリオに `samples: as_sent` を書きます。 |
| `scenario-samples-as-sent` | 注記 | `--scenario` のシナリオに `samples: as_sent` があり、変数（値または利用状態）を読みます。それぞれの ECU が送信するままのサンプルで判定します。 | 意図したとおりなら、何もしません。 |
| `scenario-peer` | エラー | `--scenario` の `start` / `stop` ライフサイクル手順が、実行モード・対象 ECU・最後の稼働 ECU 不変条件のいずれかに適合しません。非互換な実行モードがある場合は、該当する原因をすべて列挙します（`fixed registry_uri in simulation.yaml`、`fixed network registry_uri in simulation.yaml`、`--external-registry`、`--connect`、仮想側のみの指定を含む `--connect-virtual`、実時間ロック、`--detailed-can`、CAN `faults`、`--after-scenario pause` など）。 | 指摘の文に挙げられた非互換設定を外し（例: `run` が実行ごとのループバック空きポートを使うよう `registry_uri` を省略する）、管理下の必須自律仮想 ECU を使い、少なくとも 1 台の仮想 ECU が稼働した状態を保ちます。 |
| `record-variable-format` | エラー | `--record` / `"record"` の項目が `<participant>.<variable>` の形になっていません。 | participant 名と変数名を `.` で区切って書きます。 |
| `record-unknown-participant` | エラー | `--record` / `"record"` の participant が設定ファイルにありません。 | participant 名を直します（指摘の文が近い名前を挙げます）。 |
| `record-participant-unusable` | エラー | `--record` / `"record"` の participant はサンプリングできません（無効、機種で除外、`describe: false`、`--describe` 失敗、`--no-control`、未対応の制御バージョン・トランスポート、ステップ幅のない実時間動作）。 | ステップ動作する SIL Kit 制御対応の participant を有効・記述済みにするか、`--record` / `"record"` から外します。 |
| `record-variable-absent` | エラー | `--record` / `"record"` の変数が、この機種の participant の `variables` 対応で `absent: true` になっています。 | この機種の指定から外すか、`variables` の対応を見直します。 |
| `record-unknown-variable` | エラー | `--record` / `"record"` に書かれた変数がその participant にありません。 | 変数名を直します（指摘の文が近い名前を挙げます）。 |
| `fault-interval` | エラー | `faults` のエントリの半開区間 `[from_ms, until_ms)` が不正です（`from_ms < 0`、`until_ms <= from_ms`、または `10^12` ms を超過）。 | `0 <= from_ms < until_ms <= 10^12` を満たすように指定します。 |
| `fault-delimiter` | エラー | `faults` のエントリに予約区切り文字（`network` / `participant` / `controller` 内の `:`、または `participant` / `controller` 内の `/`）が含まれています。 | 対象名から `:` や `/` を除いて指定します。 |
| `fault-network` | エラー | `faults` のエントリの `network` が `networks` にありません。 | `network` を直すか（指摘の文が近い名前を挙げます）、`networks` に追加します。 |
| `fault-network-kind` | エラー | `faults` のエントリの `network` が CAN 以外です（選択的な `faults` は CAN ネットワークのみ対象です）。 | CAN ネットワークを指定するか、エントリを削除します。 |
| `fault-tool-missing` | エラー | `faults` ルールの実行に必要な `vehicle_sil_can_bus_simulator` が、`vehicle_sil_launch` の隣にも `PATH` の絶対パスディレクトリにも見つかりません。 | `vehicle_sil_can_bus_simulator` をビルドし、`vehicle_sil_launch` の隣または `PATH` 上に配置します。 |
| `fault-participant` | 警告（`--strict` で失敗。空文字時はエラー） | `faults` のエントリの `participant` が `participants` にないか無効化されているため（`enabled: false` / `--disable`）、コントローラーに 0 件一致になり得ます。 | `participant` を直すか（指摘の文が近い名前を挙げます）、participant を有効にします。 |
| `fault-participant-network` | 警告（`--strict` で失敗） | `--describe` 済みの対象 `participant` が `network` 上に CAN コントローラーを持たないため（`controller` 省略時）、0 件一致になります。 | `network`・`participant`（または `network_names`）を確認します。 |
| `fault-controller` | 警告（`--strict` で失敗） | `--describe` 済みの対象 `participant` の `network` 上に、指定された `controller` が見つかりません（J1939 は実行ファイルのネットワーク名、Raw CAN は `<name>.raw`）。 | `controller` を直すか（指摘の文が候補一覧と近い名前を挙げます）、`controller` を省略してそのネットワーク上の全 CAN コントローラーを対象にします。 |
| `fault-duration-short` | 警告（`--strict` で失敗） | 障害区間の長さ `until_ms - from_ms` が `time_step_ms`（`step_sim`）より短いため、効果がないか量子化され得ます。 | `[from_ms, until_ms)` を `time_step_ms` 以上に広げるか、`time_step_ms` を小さくします。 |
| `fault-step-alignment` | 警告（`--strict` で失敗） | `from_ms` または `until_ms` が `time_step_ms`（`step_sim`）の倍数ではありません。障害境界はシミュレーターのステップ境界で評価されます。 | `from_ms` と `until_ms` を `time_step_ms` の倍数に揃えるか、`time_step_ms` を小さくします。 |
| `fault-coarse-step` | 警告（`--strict` で失敗） | CAN `faults` 指定時に `time_step_ms` が既知の最小 ECU ステップ幅より大きく、CAN フレーム時刻と障害区間が `time_step_ms` に量子化されます。 | 指摘の文が示す値へ `time_step_ms` を下げるか、`time_step_ms` を省略して自動決定を使います。 |
| `usage` | エラー | 引数のエラーです（`--json` のときの JSON だけ）。 | 標準エラーの使い方に従って、引数を直します。 |
| `internal` | エラー | `vehicle_sil_launch` 自身の想定外の失敗です（`--json` のときの JSON だけ）。 | 標準エラーの理由を確認します。 |

### コードごとの補足

| コード | 補足 |
|---|---|
| `unsupported-yaml` | 2 つ目の文書があるときも、最初の文書は読みます。 |
| `registry-on-network` | registry と participant がネットワークで待ち受け、この PC に接続できる誰でもシミュレーションに参加できます（[待ち受けるアドレス](simulation-run.md#待ち受けるアドレス)）。 |
| `listen-variable-ignored` | どの値を渡すかは、[待ち受けるアドレス](simulation-run.md#待ち受けるアドレス) にあります。 |
| `describe-version` | 指摘の文は、ECU の vehicle-sil のバージョン（出力にあれば）と `vehicle_sil_launch` のバージョン、新しくするのがどちらかを言います。 |
| `describe-unknown-value` | 指摘の文は、キーと値、知っている値、両方の vehicle-sil のバージョンを言います。 |
| `describe-unknown-value` | その participant だけのエラーで、ほかの participant は照合を続けます。 |
| `address-conflict` | 重大度の条件は、下の「J1939 のアドレスの重なり」にあります。 |
| `address-conflict`、`address-shared`、`name-conflict` | 1 つのネットワークの所見の直し方は、互いに違う空きのアドレスと identity number を勧めます。全部を一度に書けます。そのノードの `j1939_nodes` の行がすでにあれば（何も変えない行も）、直し方は、その行のほかの設定を残して値を書く形です。 |
| `test-participant-talks-on-bridged-network` | ブリッジとして扱うのは明示的に `role: bridge` を書いた participant だけです。 |
| `test-participant-talks-on-bridged-network` | その participant の送信とアドレスの要求（Address Claimed）が、実機のバスに出ます。 |
| `test-participant-talks-on-bridged-network` | 指摘の文は、ブリッジが確かにいるのか、いるかもしれないのかと、直し方を言います（[テスト用の participant とブリッジ](simulation-config.md#テスト用の-participant-とブリッジrole)）。 |
| `test-participant-talks-on-bridged-network` | `--connect` でつなぐネットワークにも、ブリッジがいます。そのときの指摘の文は、その participant を使う実行では `--connect` を外すように言います。 |
| `single-participant` | `--connect` でつなぐネットワークでは出ません。ブリッジを participant として数えます。`external` があるネットワークをつながない実行では注記になります（その実行では送ったものを誰も受信しないが、つなぐ実行では外の相手が受信するため）。participant のいないつなぐネットワークは、今までどおり `unused-network` です。 |
| `connect-*` | `--connect` のときだけです（[simulation-config.md](simulation-config.md#ネットワークを外につなぐexternal--connect)「ネットワークを外につなぐ」）。照合だけの誤りと警告で、照合はアダプターもチャンネルも開きません。`run` の照合にもあるので、警告は何かを起こす前に `run --strict` を失敗させます。ブリッジを動かしてからの `run` の指摘は `connect-failed` と `connect-lost` です（[simulation-connect.md](simulation-connect.md)「バスを外につなぐ」）。 |
| `connect-filter` | 説明を読めない participant（`failed`、`skipped`）がいる間は出しません。先にその誤りを直します。無効の participant と、`role: bridge`、`role: test` の participant は数えません。既定の絞り込みが通すのは ECU のフレームだけです。 |
| `connect-tool-failed` | 指摘の文は、コマンドと、ブリッジの行（`[eth-bridge]` などの札の後が `error:` か `FAIL` で始まる最後の行、なければ最後の行）を出します。別の版を答えるブリッジには、`<tool> was built from vehicle-sil <X>; this launcher is <Y>` と言います（版を答えないブリッジは `unknown`）。比べるのは `--connect` が起こすブリッジだけです。YAML の `role: bridge` の participant は作者のもので、別のリリースで作られていてもかまいません。照合がブリッジを走らせるのは、そのネットワークの `--connect` にほかの誤りがなく、有効な participant の説明をすべて読めたときだけです（読めないと、通すフレームが決まらないため）。終了状態 `0xC0000135`、`0xC0000139`（DLL のために Windows がブリッジを起動しなかった）は、そう言います。`vehicle_sil_vector_xl_bridge` では、文が `vxlapi64.dll` を名指しします。 |
| `coarse-time-step` | `run` の指摘と同じ文です（[速度を指定して動かす](simulation-run.md#速度を指定して動かすspeed)の「タイムステップと ECU のステップ」）。 |
| `control-link-not-offered`、`control-link-version` | `run` は、その ECU の変数を読み書きできません（[ECU の変数との接続](simulation-run.md#ecu-の変数との接続control_link)）。 |
| `variable-map-*` | 対応の書き方は、[変数の名前と値を合わせる](simulation-config.md#変数の名前と値を合わせるvariables) にあります。 |
| `variable-map-not-checked` | 合わない対応は、実行の指摘 `variable-map-not-applied` になります。 |
| `network-map-unknown` | この行が原因の指摘は出しません。値に近い名前の実行ファイルのネットワーク（近い名前がなければ、キーと同じ種類のもの）の `unknown-network` と、キーのネットワークの `unused-network`、`single-participant`、`lin-no-master` です。ほかのネットワークの指摘は出ます。 |
| `network-map-unsupported` | ほかのルールは、対応を当てた名前で続けます。 |
| `j1939-node-ambiguous`、`j1939-node-indistinct` | 直す人が違います。`j1939-node-ambiguous` は設定ファイルで直せます（`from` を足す）。`j1939-node-indistinct` は ECU のコードでしか直せません。`from` は同じアドレスのノードを見分けられないためです。 |
| `j1939-node-*`（ノードに当たらない行のもの） | その participant のそのネットワークのノードは、`address-conflict`、`address-shared`、`name-conflict` に入れません（ファイルが意図した値がわからないため）。そこにいるほかの participant どうしの競合は、今までどおり出します。participant の `network_names` がそのネットワークから遠ざけている行（`network-map-unknown` が言う）と、実行ファイルの J1939 のネットワークが 1 つだけで、名前を替えておらず、その名前が `networks` にないとき（`unknown-network` が `network_names` の行を足すように言う）には、`j1939-node-unknown` を出しません。 |
| `j1939-node-unsupported` | ほかの規則は、行が与えるはずの値で見ます（照合が自分で当てます）。実行ファイルを作り直した後に残る指摘と同じものが出ます。その participant には `j1939-node-changed` を出しません。 |
| `j1939-node-changed` | 変わるノードごとに、コードの値と新しい値を並べます。照合は、古い値に頼っているものを見られません。古いアドレスをコードに書いているほかの ECU（宛先や、送り手の見分け）、古い NAME の全体で探すほかの ECU、ECU 自身のコードの定数（フィルター、送るデータの中の値）です。全部の行がコードと同じ値になる participant と、無効にした participant には出しません。コードで空いているアドレスを取るノードには、アドレスについての文を付けません。 |
| `network-map-not-checked` | 指摘の文は、その実行で `run` が追加する引数を書きます。引数は、選んだ機種と `--disable` を当てた後の設定で決まり、追加する引数のない participant には出しません。`run` は `--map-network` を追加するので、ecu_main でない実行ファイルは、起動のときに引数のエラーで終わります。 |
| `scenario-mixed-absent` | 警告: 実在する変数と不在の変数が同じ手順に混在してスキップ（または併記 `expect` が未検査）になります。`--strict` では実行前に失敗します（[scenario.md](scenario.md#ない変数を使う手順のスキップ) の「ない変数を使う手順のスキップ」）。 |
| `scenario-nothing-checked` | シナリオは、何も確認せずに通ります（[scenario.md](scenario.md) の「機種とパラメーター」）。 |
| `scenario-samples-unsupported` | 実行は、その実行ファイルを引数なしで起動します。その ECU がステップより粗い頻度で値を送信していれば、実行は最初のステップの前に `scenario-not-observed` で失敗します（[scenario.md](scenario.md#ecu-が値を送る頻度samples) の「ECU が値を送る頻度」）。 |
| `usage` | 機種を書いた設定ファイルに `--variant` がない、ない機種の名前、シナリオにない名前の `--param`、`--after-scenario` の不正な組み合わせ（`--scenario` なしの `--after-scenario pause`、または `pause` と `--stop-at-ms` の併用）、`--flag=<value>` の不正な真偽値、重複フラグも含みます。 |

**`unknown-network`**: 指摘の文は、同じ種類のネットワークで、その participant が使わず、ほかの participant が使うものがあれば、それを名指しします（`networks` にあるものも、ないものも）。そのうえで、1 つのバスのつもりなら、その participant に書く `network_names` の行（`network_names: { J1939_CAN: VehicleCAN }`。向きは「シミュレーションの名前: 実行ファイルの名前」。実行ファイルは変えない）を、別のバスなら `networks` に追加することを言います。挙げたネットワークがどれも `networks` にないときは、先に名前を 1 つ決めて `networks` に追加することを言います。名指しするネットワークがなければ、`networks` に追加することを先に言います。`network_names` で名前を替えたネットワークは、替えた後の名前で比べます。

**`single-participant`**: `external` があるネットワークは、外につなぐために書かれているので、外の相手がもう一方になります。つながない実行では注記になり、その旨を言います。直し方は、ネットワークを外につなぐことです（[ネットワークを外につなぐ](simulation-config.md#ネットワークを外につなぐexternal--connect) を参照）。SIL Kit だけで走らせるつもりの実行では、そのままで構いません。`role: test` の participant は数えません。そのため、ECU が 1 つとテスト用の participant（受信するだけの spy など）のネットワークでも、テスト用の participant だけのネットワークでも出ます。同じ種類のほかのネットワークにも、別の ECU が 1 つだけいるときは、指摘の文はそのネットワークを挙げ、1 つのバスのつもりなら、片方の名前を `networks` から削除して、その ECU に書く `network_names` の行を言います。

**`ethernet-duplicate-mac`**: 指摘の文は、participant とアドレスを言います。同じアドレスをわざと使う設定（待機系と現用系など）では、1 つを残して、ほかの participant の `eth::ChannelOptions::mac` を渡さずにおきます。そうすると、`ethernet-mac-unknown` の注記だけになります。ただし、`mac` のないチャネルは `Accept::Addressed` を使えません。同じステップで送信したフレームの順は、SIL Kit では実行ごとに変わりえます。

**`ethernet-mac-unknown`**: `ethernet()` にアドレスを渡していない ECU がいると出ます。アドレスの重なりを確認できないことを伝える注記です。アドレスを報告しない `role: bridge` の participant（ブリッジはほかの participant のフレームを運ぶ）は、この注記と `ethernet-duplicate-mac` の対象になりません。

**`participant-manual`**: `registry_uri` がループバックのアドレスでないとき、この注記の文は、環境変数 `VEHICLE_SIL_LISTEN_ON_NETWORK=1` を設定して起動するように言います。この変数が必要なのは、ランチャーと同じ PC で、ループバックのアドレスの URI で起動するときだけです。ほかの PC で起動するときは、設定しません（[participant を自分で起動する](simulation-config.md#participant-を自分で起動するmanual--manual)）。注記の文は、どの PC で起動するかを区別しません。

**`unused-network`、`single-participant`、`lin-no-master`**: すべての participant の `--describe` の出力がそろったときだけ出ます。照合できなかった participant（`failed` と `skipped`）がいる間は出ません（その participant のエラーを先に直します）。`describe: false` の participant がいるときは注記です。その participant が使っているかもしれないためで、指摘の文にもそう書きます。

### J1939 のアドレスの重なり

アドレスは、ノードを追加したときに求めたアドレスです（[ecu-executable.md](ecu-executable.md) の `nodes`）。アドレスと NAME は、participant の `j1939_nodes` を当てた後の値です（[simulation-config.md](simulation-config.md) の「J1939 のアドレスと NAME を合わせる（`j1939_nodes`）」）。行から値の来たノードには、指摘の文で名前の後ろに `(set by j1939_nodes, line 14)` が付きます。254（任意アドレスの範囲から空いているものを取る）は、重なりとみなしません。同じアドレスを求めるノードについては、vehicle-sil の J1939 スタックの Address Claim で起きることを判定します。

| 同じアドレスを求めるノード | 起きること | 重大度 |
|---|---|---|
| NAME のないノードがある | NAME のないノードは Address Claim をせず、そのアドレスから送信し続ける | エラー |
| NAME の最も小さいノードが 2 つ以上ある（同じ NAME） | 同じ NAME は Address Claim に負けるので、どれもアドレスを取れない | エラー（`name-conflict` が、同じアドレスであることも書きます） |
| どれも NAME があり、NAME の最も小さいノード以外に、任意アドレスを取れない（NAME の任意アドレスの bit がない）ノードがある | NAME の最も小さいノードが取り、取れないノードはアドレスを失う（Cannot Claim） | エラー |
| どれも NAME があり、NAME の最も小さいノード以外は、どれも任意アドレスを取れる | NAME の最も小さいノードが取り、ほかは空いたアドレスへ移る | 警告 |

`address-shared` の「別のアドレスへ移る」は、移る先が空いていることを前提にします。NAME のないノードは Address Claim をしないので、任意アドレスの範囲にそのノードがいると、移ったノードと重なることがあります。照合は移る先を決めないので、これは確認しません。

`networks` にないネットワークの上の、アドレスと NAME の重なりは確認しません（先に `unknown-network` を直します）。種類を読めなかったネットワークも確認しません。

### ネットワークを使う participant とイーサネットのアドレス

ネットワークを使う participant は、名前と種類の両方が合うものです（表と JSON の `networks[].participants` も同じです）。

名前は、participant の `network_names` を当てた後の名前（シミュレーションの名前）で比べます。アドレスの重なり、LIN の master など、ネットワークのルールは全部この名前で動きます。

`network_names` に設定ファイルだけで分かるエラー（`network-map-undeclared`、1 つの値を 2 つのキーに書いた `network-map-collision`、形のエラー `value`、`network-map-not-ascii`）がある participant は、照合しません（`skipped`。意図と違う名前で比べないためです）。`network_names` のうち、キーと値が同じ行は、どのルールも見ません。

イーサネットの MAC アドレスの扱いは次のとおりです。

| 項目 | ルール |
|---|---|
| 照合する値 | ECU が `ethernet()` に渡して `--describe` に出力した値です（[ecu-executable.md](ecu-executable.md) の `networks[].mac`）。 |
| 実際のフレーム | 実際に送信するフレームの送信元のアドレスは見ません。 |
| 別のネットワーク | 同じアドレスでも、別のネットワークなら重なりとみなしません。 |
| 表での表示 | ネットワークの欄にアドレスを書きます（`ETH (ethernet 02:00:00:00:00:01)`。出力がなければ `ETH (ethernet)`）。 |

## 出力

標準出力に、人向けの表（既定）か JSON（`--json`）を書きます。同じ設定ファイルと実行ファイルからは、同じ出力になります。

| 項目 | ルール |
|---|---|
| 改行 | どの OS でも LF です（Windows でも `\r\n` にしません）。 |
| 設定ファイルの名前 | 引数に書いたとおりに書きます。 |
| 照合が組み立てたパス（探した実行ファイルなど） | Windows でも `/` で区切って書きます。 |

### 人向け

上から順に、次の 4 つを書きます。

| 部分 | 内容 |
|---|---|
| participant の表 | `--describe` に出力されたステップ幅とネットワークです。 |
| ネットワークの表 | ネットワークを使う participant です。`--connect` があると、4 列目 `outside` に、つなぐネットワークの先を出します（ほかは `-`）。 |
| 指摘 | 1 つが 1 行で、エラー、警告、注記の順に、それぞれ行の順に並びます。 |
| 結果の 1 行 | エラー、警告、注記の数です。 |

participant の表では、J1939 のネットワークにノードの求めたアドレスを書きます（`any` は 254）。`network_names` で名前を替えたネットワークは、`VehicleCAN <- J1939_CAN (j1939 0x00)` と、シミュレーションの名前、実行ファイルの名前の順に書きます。`j1939_nodes` でアドレスが変わったノードは、同じ向きで `0x01<-0x00`（矢印の前後に空白なし）と、シミュレーションでのアドレス、コードのアドレスの順に書きます。NAME だけの変化は表に出ません（注記 `j1939-node-changed` が言います）。`role` が `ecu` でない participant は、名前の後に `(role: test)` などと書きます。表の幅は文字の数でそろえるので、全角の文字があるとずれます。

指摘の行は、`error:`、`warning:`、`note:` で始まり、`<ファイル>:<行>: <何が、どの値で、どう直すか> [<コード>]` の形です。

| 行の部分 | 内容 |
|---|---|
| `<ファイル>` | 引数に書いたとおりのファイル名です。 |
| `<行>` | 行のない指摘では、ファイル名だけになります。 |
| `[<コード>]` | 指摘のコードです（上の表と、JSON の `code` と同じ）。 |
| 次の行から 4 文字下げた文 | 添える文です（標準エラーの末尾、文法のエラーの場所など）。 |

コードで、このドキュメントの説明を探せます。コードを行の終わりに置くのは GCC の `[-W...]` と同じ置き方で、行の先頭は `error:` などのままです。

<!-- vehicle_sil_launch check simulation.yaml -->
```text
simulation.yaml: 2 participants, 1 network

participant  step   networks
Engine       10 ms  J1939_CAN (j1939 0x00)
Dashboard    5 ms   J1939_CAN (j1939 0x28)

network    kind  participants
J1939_CAN  can   Engine, Dashboard

passed: 0 errors, 0 warnings, 0 notes
```

エラーのある例です。同じ ECU を 2 つ載せ、ステップ幅とキーを書き間違えています。

<!-- two-engines.yaml -->
```yaml
vehicle_sil_simulation: 3

networks:
  - name: J1939_CAN
    kind: can
  - name: Body_LIN
    kind: lin
participants:
  - name: Engine
    command: [engine/vehicle_sil_engine_ecu]
    step_ms: 20
  - name: Engine2
    command: [engine/vehicle_sil_engine_ecu]
  - name: Dashboard
    command: [dashboard/vehicle_sil_dashboard_ecu]
    requried: true
```

<!-- vehicle_sil_launch check two-engines.yaml -->
```text
two-engines.yaml: 3 participants, 2 networks

participant  step   networks
Engine       10 ms  J1939_CAN (j1939 0x00)
Engine2      10 ms  J1939_CAN (j1939 0x00)
Dashboard    5 ms   J1939_CAN (j1939 0x28)

network    kind  participants
J1939_CAN  can   Engine, Engine2, Dashboard
Body_LIN   lin   -

error: two-engines.yaml:4: network 'J1939_CAN': Engine and Engine2 have the same J1939 NAME 0x00000000FE000001, and they ask for the same address 0x00 (0), which none of them keeps (an equal NAME loses the address claim): each node needs its own NAME; to do it in this file, write under participant 'Engine2': j1939_nodes: [{ network: J1939_CAN, address: 0x01, identity_number: 2 }] [name-conflict]
error: two-engines.yaml:11: participant 'Engine': step_ms is 20, but the executable's step is 10 ms: write step_ms: 10, or remove step_ms [step-mismatch]
error: two-engines.yaml:16:5: participant 'Dashboard': unknown key 'requried': did you mean 'required'? (the keys here: name, command, peer, step_ms, describe, required, enabled, manual, role, variables, network_names, j1939_nodes) [unknown-key]
warning: two-engines.yaml:6: network 'Body_LIN': no participant uses it: remove it, or check the network names in the ECUs [unused-network]

failed: 3 errors, 1 warning, 0 notes
```

`name-conflict` は、示された `j1939_nodes` の行を `Engine2` に書くとなくなります。手順は [複数の ECU をつないで動かす](howto/integrate-ecus.md#同じ-ecu-を-2-つ載せる) の「同じ ECU を 2 つ載せる」にあります。

### JSON（`--json`）

1 つの JSON のオブジェクトです。形は `--describe` の JSON と同じルールです（キーの順は固定、値がなくてもキーを省かない、字下げは空白 2 つ、改行は Windows でも LF）。値のないものは `null` で（空の文字列にしません）、配列は空の配列です。

先頭の `vehicle_sil_check` は形式のバージョンです。バージョンが上がるのは、あるキーか `code` の意味が変わるとき、またはなくなるときです。キーと、`code`、`severity`、`result`、`participants[].status` の値は、バージョンを上げずに増えることがあります。読む側が、知らない値を安全な側に読むからです（下の表。[結果を決める値](scenario.md#結果を決める値)も見てください）。読む側は、知らないものを次のように扱います。

| 知らないもの | 読む側の扱い |
|---|---|
| バージョン | 拒否します。 |
| キー | 無視します。 |
| `code` | その `severity` で扱います。 |
| `severity` | `"error"` として扱います。 |
| `result` | 成功でないものとして扱います（終了コードを見ます）。 |
| `status` | 照合できなかったものとして扱います。 |

照合に進まないときも、`--json` があれば JSON を書きます。

| 場合 | 終了コード | JSON |
|---|---|---|
| 設定ファイルを読めない | 3 | `result` が `"unreadable"` で、`participants` と `networks` は空です。 |
| 引数のエラー | 4 | `result` が `"usage"` で、`findings` に `code` が `usage` のエラーがあります。 |

引数のエラーのときの `file` は、引数から設定ファイルがわかればその名前で、わからないとき（ファイルがない、2 つ以上など）は `null` です。

全体のキーは次のとおりです。

| キー | 値 |
|---|---|
| `vehicle_sil_check` | 形式のバージョン（今は 2） |
| `vehicle_sil` | `vehicle_sil_launch` の vehicle-sil のバージョン |
| `file` | 設定ファイル（`--scenario-only` ではシナリオファイル。引数に書いたとおり） |
| `scenario_only` | `--scenario-only` のときだけ `true`（それ以外は省略） |
| `result` | `"passed"`、`"failed"`、`"unreadable"`、`"usage"` |
| `strict` | `--strict` を付けたか |
| `errors`、`warnings`、`notes` | エラー、警告、注記の数 |
| `variant` | 選んだ機種（`--variant`）。機種を書いた設定ファイル（`variants`）のときだけあります |
| `variants` | 設定ファイルにある機種の名前の配列。機種を書いた設定ファイルのときだけあります |
| `params` | 共通の `params` に、選んだ機種の `params` を重ねたもの。設定ファイルに `params` があるときだけあります |
| `stop_at_ms`、`time_step_ms` | Run が要求した停止時刻と、Describe 後に決めた刻み（仮想ミリ秒） |
| `start_timeout_ms`、`stop_timeout_ms`、`registry_uri` | ホストの待機上限と、構成の registry URI |
| `commands` | `--compare-commands` のとき: `"same"`、`"changed"`、`"not_compared"`。ないときと引数のエラーのときは `null`（[実行されるコマンドを比べる](#実行されるコマンドを比べる--compare-commands)） |
| `participants[]` | participant の配列（設定ファイルの順） |
| `networks[]` | ネットワークの配列（設定ファイルの順） |
| `findings[]` | 指摘の配列（人向けと同じ順） |
| `file_sha256` | 生の設定ファイルバイト列の小文字 16 進 SHA-256（読めない・未読時は `null`） |
| `inputs_sha256`、`peer_files[]` | `participants[].peer` を使うときだけ出力。構成ファイルと全参照 Peer ファイルを合わせた SHA-256（`inputs_sha256`）と、`{ "peer", "file", "sha256" }` の決定的な配列（`peer_files[]`） |
| `compared_inputs_sha256`、`compared_peer_files[]` | `--compare-commands` の比較元ファイルが `participants[].peer` を使うときだけ出力。比較元側の結合 SHA-256（`compared_inputs_sha256`）と `{ "peer", "file", "sha256" }` 配列（`compared_peer_files[]`） |
| `hot_eligibility` | `vehicle_sil_launch serve` 向け適格性 `{ "eligible": bool, "reason": string\|null, "message": string\|null }`（`reason` は `"usage"`、`"config-unreadable"`、`"scenario-only"`、`"fixed-registry"`、`"manual-participants"`、`"trace-enabled"`、適格時は `null`） |

- `--variant` がない、または名前が違うとき（`result` が `"usage"`）は、`variant` が `null` で、`variants` に選べる名前が出ます。このとき `participants` と `networks` は空、`scenario` は省かれ、`hot_eligibility.reason` は `"usage"` です。
- `--scenario` で複数ケースを持つシナリオを指定し、`--case`（または要求ファイルの `case`）が未指定・不明なとき（`result` が `"usage"`、終了コード 4）は、`usage` を立てる前に構成の `hot_eligibility` を評価して保持し、`participants`、`networks`、`commands`、`time_lock`、`scenario`（`"case": null`、`cases`、`params`、`param_meta`、`missing_params`）をそのまま返すとともに、それまでに収集した構成およびシナリオの `findings`（エラー・警告・注記）を `usage` エラーとあわせて保持します（件数にも反映されます）。人向けテキスト出力は簡潔な表示のままです。
- `params` の要素は、`name`、`value`（`true`・`false`、数、文字列）、`from`（`configuration` か `variant`）です。
- Run の計画まで進めない場合は、刻みと Run のタイミング設定が `null` です。停止時刻を指定しなかった場合、`stop_at_ms` は `null` です。

`participants[]` の要素のキーは次のとおりです。

| キー | 値 |
|---|---|
| `name` | participant 名（読めなかったときは `null`） |
| `line` | 設定ファイルの行 |
| `peer`、`peer_file` | `participants[].peer` で定義した participant だけ出力。記述された `peer` パスと解決表示パス（`peer_file`） |
| `command` | 実行ファイルと引数 |
| `describe`、`required` | 設定ファイルの値 |
| `enabled` | `--disable` と `--enable` を反映した後の値 |
| `manual` | `--manual` を反映した後の値 |
| `role` | `"ecu"`、`"test"`、`"bridge"` |
| `step_ms` | 設定ファイルの値（なければ `null`） |
| `status` | 照合の状態（下の表） |
| `reported` | `--describe` の出力（`status` が `described` のときだけ。ほかは `null`） |
| `variables` | シミュレーションから見える ECU の変数の配列（`ecu.connected`、続いて宣言の順） |
| `variable_map` | 設定ファイルの `variables` に書いた対応の配列（書いた順）。`variables` を書いた participant だけにあります |
| `network_map` | 設定ファイルの `network_names` に書いた行の配列（書いた順。機種の行を重ねた後）。`network_names` のない participant では `null` です |
| `j1939_nodes` | 設定ファイルの `j1939_nodes` に書いた行と、各行が当たったノードの配列（書いた順。機種の行を重ねた後）。`j1939_nodes` のない participant では `null` です |
| `control` | ECU が `--describe` に出力した、変数の公開の方法 |

| `status` | 意味 |
|---|---|
| `"described"` | `--describe` の出力を読んだ |
| `"not_checked"` | `describe: false` |
| `"not_described"` | `--descriptions` に、その `--describe` の出力がなかった（[保存した説明](#保存した説明--write-descriptions--descriptions)） |
| `"failed"` | 実行ファイルがない、`--describe` の失敗 |
| `"skipped"` | 設定ファイルのエラーで進めなかった |
| `"disabled"` | 無効にした（項目にエラーがあっても） |

**`reported`**: キーは `vehicle_sil`、`name`、`step_ns`、`networks` です（`--describe` の JSON と同じ形で、報告された場合は省略可能な `controller` と LIN master の `min_slot_ns` を含みます）。ネットワークの名前は実行ファイルの名前のままで、`network_names` を当てる前です。ノードのアドレスと NAME も、実行ファイルのコードの値のままで、`j1939_nodes` を当てる前です。変数は、次の `variables` にあります。

**`variables`**: 設定ファイルの `variables`（対応表）を反映した後の名前、型、範囲、単位です。シナリオと Control API が見るものと同じです。対応表がなければ、ECU が出力したままです。要素の形は `--describe` の JSON の `variables[]` と同じです（`name`、`type`、`causality`、`unit`、`min`、`max`、`step`、`description`、`initial`、`items`、`builtin`、省略可能な `reports_availability`。[ecu-executable.md](ecu-executable.md) の「JSON の形式」）。`initial` は ECU の宣言が終わった時点（最初のステップより前）の値で、対応表の倍率とオフセットを反映します。ECU が開始処理で別の値を設定すると 0 ms の値は違うことがあり、読めなかったときは `null` です。実行の前に、どの ECU にどの変数があるかを見るのに使います。

| `variables` の値 | 意味 |
|---|---|
| 空の配列 | 変数が 0 個です。 |
| `null` | わかりません。 |

`null` になるのは、`--describe` の出力のない participant（`describe: false`）、無効にした participant、`--describe` の出力を読めなかった participant、`variables` を書かない古い vehicle-sil の ECU です。

**`variable_map`**: 読めなかった対応（エラー `value` など）は含みません。要素のキーは次のとおりです。

| キー | 値 |
|---|---|
| `name` | シミュレーションで使う名前 |
| `line` | 設定ファイルの行 |
| `from` | 実行ファイルの変数名（`absent` なら `null`） |
| `absent` | `absent: true` と書いたか |
| `scale`、`offset` | 一次式の値（一次式の形でなければ両方 `null`） |
| `unit` | 単位（書いていなければ `null`） |
| `map` | `name` と `value` の配列（なければ `null`） |

`scale` と `offset` の片方だけを書いたときは、もう片方が既定の 1 か 0 になります。

**`network_map`**: 要素は `name`（シミュレーションの名前）、`line`（設定ファイルの行）、`from`（実行ファイルの名前）です。キーと値が同じ行も含みます。読めなかった行（エラー `value`）は含みません。

**`j1939_nodes`**: 読めなかった行（エラー `value` など）は含みません。要素のキー:

| キー | 値 |
|---|---|
| `network` | ネットワークのシミュレーションでの名前 |
| `line` | 設定ファイルの行 |
| `from`、`address`、`identity_number`、`function_instance`、`ecu_instance` | 書いた値（数。書いていなければ `null`） |
| `node` | 行が当たったノード: `coded_address`（実行ファイルのコードのアドレス。`reported` の `address` と同じ）、行を当てた後の `address`、`j1939_name`、`arbitrary_address_capable`（`reported` のノードと同じ形）。どのノードにも当たらない行、何も変えない行、照合していない participant では `null` |

**`control`**: キーは `transport`（今は `"silkit"`）、`wire_version`（メッセージの形式のバージョン）、`wire_revision`（その形式の改訂。`--describe` が言わない実行ファイルでは 0）です。`control` を出力していない（`--no-control`、古い実行ファイル）、照合していない、失敗した、無効にした participant では `null` です。

`networks[]` と `findings[]` の要素のキーは次のとおりです。

| キー | 値 |
|---|---|
| `networks[].name` | ネットワークの名前 |
| `networks[].kind` | 種類（読めなかったときは `null`） |
| `networks[].line` | 設定ファイルの行 |
| `networks[].participants` | ネットワークを使う participant 名（設定ファイルの順。`network_names` を当てた後の名前で数える） |
| `networks[].codecs` | ネットワークに宣言されたコーデックファイル（設定ファイルの `codecs:`、なければ `[]`）。各要素は `file`（相対パス）、`dbc_mode`（`"auto"`、`"raw"`、`"j1939"`）、`line`（1 始まりの行番号）を持つ |
| `time_lock.locked` | 実行がシミュレーションの外につながっているために実時間を保つなら `true` です。速さ 1 で動き、照合は 1 以外の `--speed`、`--start-paused`、`--after-scenario pause` を断ります（[simulation-connect.md](simulation-connect.md#外につながる実行の時間--time-policy) の「外につながる実行の時間（`--time-policy`）」）。設定ファイルを読めないとき、`time_lock` は `null` です |
| `time_lock.because` | 実行を外につなぐもの: `--connect` または `--connect-virtual` でつなぐネットワーク（先が `none` でないもの）の名前、その後に有効な `role: bridge` の participant の名前。`--time-policy free` では `locked` が `false` で、名前は同じように並びます。外につなぐものがなければ空です |
| `networks[].outside` | `--connect` または `--connect-virtual` でつなぐネットワークでは、そのブリッジです（下のキー）。ほかのネットワークでは `null` です（ブリッジを探さないので、出力がその PC の道具で変わりません） |
| `networks[].outside.tool` | ブリッジの実行ファイル（`vehicle_sil_ethernet_bridge`、`vehicle_sil_vector_xl_bridge`） |
| `networks[].outside.tool_path` | 見つけた場所（見つからなければ `null`） |
| `networks[].outside.target` | 従来の接続先、または指定した物理側の接続先。仮想側だけを明示した場合は `none`。 |
| `networks[].outside.virtual_target` | 指定した仮想側の接続先。指定しない場合は省略。 |
| `networks[].outside.participant` | ブリッジの participant 名（`bridge.<network>`） |
| `networks[].outside.command` | ブリッジと、ランチャーが渡す引数（`--describe` と `--name` は除く）。そのネットワークをつなぐことについての誤り（`connect-*`）があるとき、または説明を読めない participant がいる（通すフレームが決まらない）ときは `null` |
| `findings[].severity` | `"error"`、`"warning"`、`"note"` |
| `findings[].code` | 指摘のコード |
| `findings[].file` | 設定ファイル（`--scenario` のシナリオについての指摘では、シナリオのファイル） |
| `findings[].line` | 行（なければ `null`） |
| `findings[].participant`、`findings[].network` | 関係する participant とネットワーク（なければ `null`） |
| `findings[].message` | 指摘の文（1 行） |
| `findings[].detail` | 添える文（なければ `null`） |

<!-- engine-alone.yaml -->
```yaml
vehicle_sil_simulation: 3
networks:
  - name: J1939_CAN
    kind: can
participants:
  - name: Engine
    command: [engine/vehicle_sil_engine_ecu]
    step_ms: 20
```

<!-- vehicle_sil_launch check engine-alone.yaml --json -->
```json
{
  "vehicle_sil_check": 2,
  "vehicle_sil": "<version>",
  "file": "engine-alone.yaml",
  "result": "failed",
  "strict": false,
  "errors": 1,
  "warnings": 1,
  "notes": 0,
  "stop_at_ms": null,
  "time_step_ms": 10,
  "start_timeout_ms": 30000,
  "stop_timeout_ms": 10000,
  "registry_uri": null,
  "commands": null,
  "participants": [
    {
      "name": "Engine",
      "line": 6,
      "command": [
        "engine/vehicle_sil_engine_ecu"
      ],
      "describe": true,
      "required": true,
      "enabled": true,
      "manual": false,
      "role": "ecu",
      "step_ms": 20,
      "status": "described",
      "reported": {
        "vehicle_sil": "<version>",
        "name": "Engine",
        "step_ns": 10000000,
        "networks": [
          {
            "name": "J1939_CAN",
            "kind": "can",
            "use": "j1939",
            "nodes": [
              {
                "address": 0,
                "j1939_name": "0x00000000FE000001",
                "arbitrary_address_capable": false
              }
            ],
            "mac": null,
            "controller": "J1939_CAN"
          }
        ]
      },
      "variables": [
        {
          "name": "ecu.connected",
          "type": "bool",
          "causality": "input",
          "unit": "",
          "min": null,
          "max": null,
          "step": null,
          "description": "on its buses; false: off all of them (CAN, LIN and Ethernet), its steps go on",
          "initial": true,
          "items": [],
          "builtin": true
        },
        {
          "name": "engine.throttle",
          "type": "real",
          "causality": "input",
          "unit": "%",
          "min": 0,
          "max": 100,
          "step": null,
          "description": "accelerator pedal position",
          "initial": 20,
          "items": [],
          "builtin": false
        },
        {
          "name": "engine.speed",
          "type": "integer",
          "causality": "output",
          "unit": "rpm",
          "min": null,
          "max": null,
          "step": null,
          "description": "",
          "initial": 0,
          "items": [],
          "builtin": false
        },
        {
          "name": "ecu.bus.J1939_CAN.connected",
          "type": "bool",
          "causality": "input",
          "unit": "",
          "min": null,
          "max": null,
          "step": null,
          "description": "connected to bus J1939_CAN; false: blocks TX and RX on this bus",
          "initial": true,
          "items": [],
          "builtin": true
        },
        {
          "name": "ecu.bus.J1939_CAN.tx",
          "type": "bool",
          "causality": "input",
          "unit": "",
          "min": null,
          "max": null,
          "step": null,
          "description": "transmit gate on bus J1939_CAN; false: blocks TX on this bus",
          "initial": true,
          "items": [],
          "builtin": true
        },
        {
          "name": "ecu.bus.J1939_CAN.rx",
          "type": "bool",
          "causality": "input",
          "unit": "",
          "min": null,
          "max": null,
          "step": null,
          "description": "receive gate on bus J1939_CAN; false: blocks RX on this bus",
          "initial": true,
          "items": [],
          "builtin": true
        }
      ],
      "network_map": null,
      "j1939_nodes": null,
      "control": {
        "transport": "silkit",
        "wire_version": 2,
        "wire_revision": 1
      }
    }
  ],
  "networks": [
    {
      "name": "J1939_CAN",
      "kind": "can",
      "line": 3,
      "participants": [
        "Engine"
      ],
      "codecs": [],
      "outside": null
    }
  ],
  "time_lock": {
    "locked": false,
    "because": []
  },
  "findings": [
    {
      "severity": "error",
      "code": "step-mismatch",
      "file": "engine-alone.yaml",
      "line": 8,
      "participant": "Engine",
      "network": null,
      "message": "participant 'Engine': step_ms is 20, but the executable's step is 10 ms: write step_ms: 10, or remove step_ms",
      "detail": null
    },
    {
      "severity": "warning",
      "code": "single-participant",
      "file": "engine-alone.yaml",
      "line": 3,
      "participant": null,
      "network": "J1939_CAN",
      "message": "network 'J1939_CAN': only Engine is on it, so what it sends there reaches no one: add the other participants of this network, or remove it; if it talks only to equipment outside, connect it outside to run it (external says what passes)",
      "detail": null
    }
  ],
  "file_sha256": "c7a47e38b9223f8f1b843a5e867b14a11f98d9ec1a3eb93a514b499961f128fa",
  "hot_eligibility": {
    "eligible": true,
    "reason": null,
    "message": null
  }
}
```

このドキュメントの設定ファイルと出力の例は、CTest の `launch_cli.docs` が、実際の実行ファイルと照合します（`vehicle_sil` のバージョンを除いて、バイト単位で）。

## 設定ファイルのひな形生成（`init`）

`vehicle_sil_launch init` は、`# yaml-language-server: $schema=...` と現在の形式ヘッダーを含む YAML 1.2 のひな形を生成します。

```bash
vehicle_sil_launch init [--kind simulation|scenario|template|codec|dashboard|project] [<path>] [--force]
```

| `--kind` | 既定の `<path>` | 形式ヘッダー |
|---|---|---|
| `simulation`（既定） | `simulation.yaml` | `vehicle_sil_simulation: 3` |
| `scenario` | `scenario.yaml` | `vehicle_sil_scenario: 2` |
| `template` | `template.yaml` | `vehicle_sil_scenario_template: 2` |
| `codec` | `codec.yaml` | `vehicle_sil_codec: 1` |
| `dashboard` | `simulation.dashboard.yaml` | `vehicle_sil_dashboard: 2` |
| `project` | `vehicle-sil.yaml` | `vehicle_sil_project: 2` |

`init` は `--force` がない限り既存のファイルを上書きせず（非 0 で終了）、カレントディレクトリ配下に収まらない出力パス（`..` による脱出、作業ディレクトリ外の絶対パス、シンボリックリンクによる脱出）を拒否します。

## 関連するドキュメント

| 調べること | ドキュメント |
|---|---|
| 設定ファイルのキー、引数、終了コード | [simulation-config.md](simulation-config.md) |
| `--describe` の JSON | [ecu-executable.md](ecu-executable.md) |
| 実行と、実行の指摘 | [simulation-run.md](simulation-run.md) |
| 指摘を見つけて直す手順 | [複数の ECU をつないで動かす](howto/integrate-ecus.md) |
