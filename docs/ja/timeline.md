# 実行を時間の軸で記録する（`--timeline`）

[English](../timeline.md)

このリファレンスは、`--timeline <file>`、`--record`、`--record-events`、`--record-can`、`--can-max-bytes`、`--record-after-fail-ms`、タイムラインのページ、`vehicle_sil_timeline: 4` の JSON ファイル形式（`schema/timeline.schema.json`）、および併設される `.canlog` バイナリ CAN リングログ形式を説明します。

| 探すもの | 見る先 |
|---|---|
| ブラウザで時間の軸のファイルを見る | [時間の軸のファイルを見る](#時間の軸のファイルを見る) |
| 最上位のキー、`watch`、`failure` | [ファイルの形](#ファイルの形) |
| CAN・J1939 アサーションの証拠（`steps[].can_evidence`） | [CAN・J1939 アサーションの証拠（`steps[].can_evidence`）](#canj1939-アサーションの証拠stepscan_evidence) |
| `series[]`、`columns`、`not_applied_from` | [値の列（`series[]`）](#値の列series) |
| `lines[]` と `dither` の線 | [入力の線（`lines[]`）](#入力の線lines) |
| `recorded_to_ms` とタイムステップによる違い | [記録の終わり（`recorded_to_ms`）](#記録の終わりrecorded_to_ms) |
| 構造化 ECU イベント（`events[]`） | [仮想時刻付き ECU イベント（`events[]`）](#仮想時刻付き-ecu-イベントevents) |
| 仮想時刻付き CAN フレーム（`can_frames[]` と `.canlog`） | [仮想時刻付き CAN フレーム（`can_frames[]`）](#仮想時刻付き-can-フレームcan_frames) |
| バイナリ CAN リングログ（`.canlog`、形式 1） | [バイナリ CAN リングログ（`.canlog`、形式 1）](#バイナリ-can-リングログcanlog形式-1) |
| 点・イベント・CAN フレームの上限（`dropped`） | [上限](#上限) |

`run` に `--timeline <file>` を付けると、シナリオ実行（`--scenario`）または `--record`（要求ファイル・`serve` `intent` の `"record"` を含む）を 1 つ以上指定した手動実行、もしくは `--record-events` / `"record_events"` や `--record-can` / `"record_can"` を有効にした手動実行で仮想時刻に沿って記録した値（および有効時は仮想時刻付きの構造化 ECU イベントや CAN フレーム）を、1 つの JSON のファイルに書きます。グラフにする道具や、2 つの実行を比べる道具が読むためのファイルです。`vehicle_sil_launch version --json` の `features` に `timeline` があればシナリオのタイムライン、`manual-timeline` があれば手動実行のタイムライン、`record-events` があれば仮想時刻付き ECU イベント記録、`record-can` があれば仮想時刻付き CAN フレーム記録が使えます。

```sh
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml --timeline throttle_step.timeline.json
```

- ファイルは実行の後に書き、標準エラーに `[vehicle_sil_launch] timeline: <file>` の 1 行を出します（`serve [--once]` では `log` のイベント）。`run --json` と `serve [--once]` の結果では、`--scenario` の有無にかかわらず最上位の `timeline` にファイルの名前（引数のとおり、`--timeline` がなければ `null`）が入り、タイムライン（および `--record-can` 有効時は併設 `.canlog` サイドカー）がエラーなく書き出されたときだけ内容照合用の `timeline_content`（`{ "bytes", "sha256" }`）も出力されます（`RunHandle.timeline()` と `Launch.timeline()` は単一オープン記述子でこれを検証します）。バイト単位で完全に同一な再出力では物理的な作成者を区別できないため、Run ごとに新しい保存先パス／ディレクトリの使用を推奨します。**`--timeline` を付けない実行の出力は、ほかに何も変わりません。**
- ファイルは、何かを起動する前に開きます（ディレクトリがなければ作ります）。開けなければエラー `setup`（終了コード 3）で、何も起動しません。実行の後に書けなかったとき（ディスクがいっぱい、など）は、エラー `timeline-write` です。シナリオの結果（`scenario.status`）は変わりませんが、エラーの指摘なので、シナリオが通っていても実行は失敗です（終了コード 1）。
- 上限で点・ECU イベント・CAN フレームを捨てたとき（または仮想時刻のない CAN フレームを破棄したとき）は、`timeline:` の行に捨てた件数を足し、注記 `timeline-limit` を出します（下の「上限」。終了コードは変わりません）。
- 実行が通っても、失敗しても、途中で終わっても書きます。照合のエラーで何も起動しなかったときは書きません。
- `--scenario`、`--record`、`--record-events`、`--record-can` のどれもない `run` に `--timeline` を付けると、引数のエラーです（`check` と `test` には付けられません）。手動実行が既定ですべての信号を記録することはありません。記録対象の participant の `--describe` に `sample-every-step` があるときは、ランチャーがベストエフォートで `--sample-every-step` を有効にします（非対応でもエラーや警告は出しません）。
- 逆に、`run` の CLI で `--timeline` を付けずに `--record`、`--record-after-fail-ms`、`--record-events`（または `--record-events=true`）を指定すると、記録指定が黙って捨てられないよう使い方の誤り（終了コード 4）になります。`--record-can`（または `--record-can=true`。任意で `--can-max-bytes` を併用）は、`--control` が指定されている場合は `--timeline` なしでも許可され（タイムラインファイルを書き出さずに gRPC CAN 照会用のライブ C++ CAN リングバッファを有効にします）、`--timeline` と `--control` のどちらも指定されていない場合は終了コード 4 で拒否されます（`--record-events=false` と `--record-can=false` は該当せず、`--record-can` / `"record_can": true` なしの `--can-max-bytes` も終了コード 4 の使い方の誤りになります）。有効な記録設定が `--request` ファイルだけから来ており `--timeline` が省略された場合（および `record_can` / `can_max_bytes` については `--control` も省略された場合）は、`run` を続行して注記 `request-record-unused` を出します（`--strict` でも失敗にならず、`vehicle_sil_launch check` では出力されません）。
- 形は `schema/timeline.schema.json`（JSON Schema）にあります。改行はどの OS でも LF です。

| オプション | タイムライン JSON に記録されるもの | 必要になる場面 |
|---|---|---|
| `--timeline <file>` のみ（`--scenario` 付き） | シナリオの手順、入力の線 `lines[]`、シナリオの指摘 `findings[]`、およびシナリオが読み書きする変数だけの `series[]`（`written` と `sampled`） | 標準のシナリオのグラフ表示、合否調査、シナリオで使う変数の推移確認 |
| `--record <participant>.<var>`（複数回指定可） | 指定した変数の `series[]`（`sampled`、`recorded: true`）を追加 | シナリオが読み書きしない ECU 変数を記録したいとき、または `--scenario` なしの手動実行で変数を記録したいとき |
| `--record-events` | Runner が確認した起動・停止・異常と仮想時刻付きの ECU ログを `events[]` に追加（`Ecu::log()` / `control::Agent::log()`、J1939 アドレス獲得や `ecu.connected` イベントを含む。生の `stdout`/`stderr` は対象外） | 仮想時間軸上で ECU のログイベントと信号の変化を突き合わせたいとき |
| `--record-can` | `can_frames[]`（上限付き JSON プレビュー）を追加し、バイト予算付きの完全なリングログを `<timeline>.canlog` へ書き出す（あわせて最上位の `can_log` 要約メタデータを出力）。設定されたすべての `can` ネットワークの仮想時刻付き CAN フレームを受動的な受信専用 SIL Kit オブザーバーで記録 | 短時間から 15 分以上の実行まで J1939 や生の CAN バスのフレームを確認したいとき（特に `traffic:` が `not counted: J1939 only (raw CAN/non-J1939 traffic not counted)` のとき） |
| `--can-max-bytes <bytes>` | C++ CAN リングバッファおよび併設 `.canlog` ファイルのバイト予算（`65536..4294967296`、既定 `67108864` = 64 MiB）を設定（`--record-can` / `"record_can": true` が必須） | 長時間実行でより多くの履歴（最大 4 GiB）またはより少ない履歴を保持したいとき |

## 時間の軸のファイルを見る

時間の軸のページは、時間の軸のファイルを図にします。ブラウザの GUI から始めたシナリオの実行なら、「シナリオ」のカードのリンク「時間の軸」で開きます。GUI サーバーが実行の時間の軸を記録し、ページを GUI と同じ言語で配ります（[gui.md](gui.md#シナリオの実行の時間の軸) の「シナリオの実行の時間の軸」）。

`--timeline` で書き出した既存の `.timeline.json` を見るには、`vehicle-sil-gui` がすでに起動していれば（サンプルの画面でも `--web` の独自画面でも）、ブラウザで `http://127.0.0.1:<port>/timeline/` を直接開き（ローカルファイルの読み込みにはトークン不要）、ファイルをページに落とすか **ファイルを開く**（英語では **Open a file**。基準比較には **基準と比較…**）で選べます。`vehicle-sil-gui` を起動していないときは、vehicle-sil のリポジトリの `build/gui-timeline/timeline.html`（`npm --prefix gui/web run bundle:timeline` または `npm --prefix gui/web run build` で生成）、またはビルド済みの道具の圧縮ファイルの `python/vehicle_sil_gui/timeline/timeline.html` をローカルファイルとしてブラウザで開き（隣に `vehicle-sil-timeline.js` と `page.js` が要ります）、同様にドロップまたは **ファイルを開く**（ボタンなのでキーボードでも押せます）で選びます。ページはファイルをブラウザの中で読み、どこにも送りません。

- シナリオが失敗していれば、ページは失敗の所を開きます。失敗した手順とその時刻、ランチャーの文、成り立たなかった条件とそのとき見た値、書き込みの失敗なら、その時刻の書き込みのうち ECU に入ったもの、入らなかったもの、入ったかどうかを言う結果がないもの（不明）を出します。
- 図には、手順の段と、変数ごとの段があります。入力（送った値と、条件が読む入力なら見た値）、その後にほかの変数です。帯は、条件が許す値の範囲です（緑は成り立った、赤は成り立たなかった、灰はその条件では決まらなかった手順）。送った値のうち、ECU に入らなかったものは赤の破線、入ったかどうか不明なものはオレンジの点線で描き、どちらも変数がとった値としては描きません。図の上をドラッグすると拡大し、ダブルクリックで実行の全体に戻ります。
- 図の下の表に、同じ手順、入力の線、指摘があります。
- ページは英語か日本語です。アドレスの `?lang=en` か `?lang=ja`、なければブラウザの言語、それもなければ英語です。ファイルとランチャーの名前、値、文は、そのまま出します。
- Web サーバーから配ったページは、`?src=` でファイルのアドレスを受け取り、任意で同一オリジンの基準ファイルを `?compare=`、初期カーソル時刻を `?at=<ms>` で指定できます（`timeline.html?src=runs/after.timeline.json&compare=runs/before.timeline.json`）。両側の読み込みが完了すると基準波形をゴースト重畳し、`Before → After (Δ)` のカーソル読み取りと `earliestDivergenceMs(diffTimelines(before, after))` による初回乖離マーカーを自動表示します。ローカルの基準ファイルは **基準と比較…** ボタンから選べます。
- ページが読むのは、形の版 2・版 3・版 4 のファイルです（旧版の版 2・版 3 ファイルは入力を変更せずにメモリ上で正規版 4 へ正規化して読み込み、`peer_generations`、`series[].gaps`、`events[].generation`、`events[].generation_reset` を保持します）。ほかの版（版 1・版 5 を含む）のファイル、または v4 専用の `peer_generations` / `series[].gaps` / `events[].generation` / `events[].generation_reset` を含む版 2・版 3 ファイルは、描かずに、表示できないと言います。知らないキーは無視し、知らない値と、変数の型に合わない値は、描かずに段の下に名前を出します。表示できないファイルを開くと、ページは何も出さない状態に戻ります（前のファイルの図を、そのファイルのものと取り違えないため）。表示しているファイルの名前は、上の欄に出ます。ブラウザや Node からの自動化向けに、`@vehicle-sil/gui-client/timeline` は Python の `diff_timelines()` と同一セマンティクスの `diffTimelines()`、`earliestDivergenceMs()`、および `isWallClockVariable()` も公開します（`variables`・`participants`・`excludeWallClock` フィルタにかかわらずステップ外のシナリオ失敗 `scenarioFailureDiff` / `scenario_failure_diff` と各ステップの判定根拠 `beforeText` / `afterText`・`conditionDiffs`—I/O 利用状態 5 項目 `beforeExpectedAvailability`/`afterExpectedAvailability`、`beforeActualAvailability`/`afterActualAvailability`、`beforeAvailabilityMs`/`afterAvailabilityMs`、`beforeAvailabilitySinceMs`/`afterAvailabilitySinceMs`、`beforeAvailabilityReason`/`afterAvailabilityReason` を含む—・`writeDiffs`・`beforeFailureWrite` / `afterFailureWrite`・`canEvidenceDiff` を比較し、さらに系列ごとの `[0, commonEndMs]` 内最終観測値・時刻（`lastBefore` / `lastBeforeMs`・`lastAfter` / `lastAfterMs`、比較終端時点の `finalBefore` / `finalAfter` と区別）およびトップレベルの `availability` 差分ブロック `items`・`total`・`limit`・`truncated` で各変数の `variable`・`firstDivergenceMs`・`beforeAtFirst`・`afterAtFirst`・`finalBefore`・`finalAfter`・`transitionsBefore`・`transitionsAfter` を返します。遷移件数は `[0, common_end_ms]` 内の `state: null` 切断記録を含めて数え、`maxVariables` 切り詰め前の `availability.total > 0` で `identical = false` となります）。`earliestDivergenceMs()` は `availability.items[].firstDivergenceMs` と `conditionDiffs` の `beforeAvailabilityMs` / `afterAvailabilityMs` も候補時刻に含め、安全整数範囲 `-(2^53 - 1) .. (2^53 - 1)` 内で Python・TypeScript 完全一致を保証します（なお CAN フレーム全体の比較範囲は従来どおりインラインプレビュー vs `.canlog` の差を維持します）。タイムライン比較の保証は標準・正規の生成経路（`vehicle_sil_launch run --timeline` 等）で出力された妥当な記録を対象としており、手動改変や構造破損した記録は保証対象外です。

ブラウザや gRPC パッケージを使わず端末からタイムラインファイルを調べるには、ビルド済みツールの `python/` ディレクトリ（またはリポジトリの `python/`）を `PYTHONPATH` に追加し、オフラインの `vehicle_sil_control timeline` CLI（`python3 -S -m vehicle_sil_control timeline summary <file> --json`）を実行します。JSON のみや旧インラインのタイムラインは Python 標準ライブラリだけで読め、`can_log` を宣言したタイムライン（`--record-can` で生成）や `.canlog` 直接照会ではネイティブ共有ライブラリ `vehicle_sil_can_log_c` を遅延読込します（ビルド済み `tools` の `python/vehicle_sil_control/_native/` に同梱済み。ソースチェックアウトから使う場合は `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c` で単体ビルドします）。移動・共有時は `*.timeline.json` と `*.canlog` を必ずペアで扱ってください（`can_log` が宣言されている場合だけ兄弟 `.canlog` を検証して読み込みます）。`timeline summary` は失敗条件の期待・実測利用状態・観測時刻・`availability_reason` を整形表示し（状態単独失敗で `expected None` や仮のサンプル時刻を出しません）、`--json` の各変数要素に `gaps_count`（整数）と `gap_reasons`（ソート済み `{kind: count}` マップ、0 件時は `{}`）を追加します（テキスト出力では `gaps_count > 0` のときだけ ` gaps=<N>` と理由別内訳例 ` gaps=2 (derived_invalid=1, ecu_stopped=1)` を末尾に追記し、0 件の行は変更しません。`Timeline.stats()` も同じ範囲絞り込み済みフィールドを含みます）。`timeline window` は対象系列の `initial_availability`・窓内 `availability` 遷移・`availability_total`・`availability_truncated`・`availability_dropped_gaps` を返します。`timeline diff` は `availability_diffs` と `condition_diffs` の利用状態 5 項目を表示します（`--json` では `availability` と `condition_diffs` の全項目を返します）。`events[].generation` があるときは、既存の表示（`timeline summary`・`window`・`events`・`diff`、およびタイムラインビューア）が participant 名の横に `(gen N)` を表示し、省略可能な `events[].generation_reset` もあるときは `(gen N, reset R)` を表示します（新しい CLI フラグやフィルター引数は追加されません）。イベント比較は `(at_ms, participant, generation, generation_reset or 0, level, text)` で一致判定します。

```sh
export PYTHONPATH="$PWD/tools/vehicle-sil-tools-<version>-linux-x86_64/python${PYTHONPATH:+:$PYTHONPATH}"
python3 -S -m vehicle_sil_control timeline summary throttle_step.timeline.json --json
```

- **比較結果の読み方（`diff` / `timeline diff`）と壁時計変数の既定除外ルール:**
  - Python の `is_wall_clock_variable()` と TypeScript の `isWallClockVariable()` は同一の participant 接頭辞規約を共有します。名前内部の空白（例: `"Engine ECU"`）を許容し、非空名の前後空白は trim **せず**、空・空白のみ（Unicode `White_Space` + BOM `U+FEFF`）・ASCII C0（`< 0x20`）・DEL（`0x7F`）・孤立サロゲート（`0xD800..0xDFFF`）・先頭 `-`・予約名 `SimulationController` を拒否します（`false`）。一致対象は `peer.speed` と `peer.app_time_max_us` のみで、決定的な組み込み変数（`ecu.connected`、`peer.steps`、`j1939.*`）は比較に残ります。
  - CLI `timeline diff` の終了コード `0` は比較が**完了した**ことを意味し、どちらの実行が合格したかは示しません（終了コードは意図的に変更していません）。`diff.identical == true` は比較対象が一致したことを示すだけで、両 Run の合格、全時刻での物理標本存在、または同一の根本原因の証明ではありません。
  - `PASS` を受け入れる前に、**両 Run** の結果、事前宣言した必須変数（壁時計除外後に比較対象が 1 つ以上残ること）、要求した `[from_ms, to_ms]` 区間全体のカバー、欠落・破棄データ、期待する総標本数（要求される場合）、必要な系列に限った `active` 可用性、独立に期待した観測を別途確認してください。必要な診断観測の欠測、壁時計除外後の比較対象ゼロ件、または厳密な標本証拠の不足は `PASS` ではなく `INCONCLUSIVE` とします（[examples/launch_control/rerun_and_compare.py](../../examples/launch_control/rerun_and_compare.py)）。
- **旧版ビューアと `ecu_stopped` ギャップ:** `ecu_stopped` 対応前のタイムラインビューアは、ライフサイクル付き記録で次の 2 点を誤表示することがあります（再起動後の拒否書込の後ろでギャップ越しの旧値を保持して描くこと、および停止前の `dither` overlay を停止境界を越えて末尾まで伸ばすこと）。`ecu_stopped` ギャップを含む記録を確認する場合は対応済みビューアを使ってください。オフライン CLI の `vehicle_sil_control timeline window` は、ライフサイクルの `ecu_stopped` ギャップを容量上限による `limits.dropped` ギャップとは分けて表示します。

## ファイルの形

時刻は全部、仮想時刻のミリ秒です（小数になりえます）。変数は、どこでも `"<participant>.<名前>"` の文字列で指します。

| キー | 値 |
|---|---|
| `vehicle_sil_timeline` | この形式のバージョン（今は 4。`version --json` の `formats.timeline` と単一定数を共有。リーダーは 2・3・4 を受理して 4 へ正規化し、1 や 5 など未対応の版は拒否） |
| `vehicle_sil` | vehicle-sil のバージョン |
| `file`、`variant`、`params` | 設定ファイル（引数のとおり）、機種（なければ `null`）、シナリオのパラメーターと効いた値（`check --json` の `scenario.params` と同じ形） |
| `time_step_ms` | controller のタイムステップ（`run --json` の `timing.time_step_ms` と同じ） |
| `scenario` | `file`、`name`、省略可能な `case`、`status`、`over_at_ms`、`end_ms`（`run --json` と同じ）、省略可能な `failed_at_ms`（`status` が `"failed"` で仮想時刻上の失敗時刻があるときに出力。全手順通過後の dither 書き込み失敗を含む）、および省略可能なシナリオ単位の失敗メタデータ（`code`、`message`、`failed_file`、`failed_line`、`failed_name`、`failed_call_stack`。`status` が `"failed"` かつ `status: "failed"` の手順がないときに出力）。手動実行（`--scenario` なしの `--record`、`--record-events` または `--record-can`）では `null` |
| `recorded_to_ms` | シナリオ実行・手動実行のいずれでも常に最上位に出力される、記録したタイムラインの右端の仮想時刻（何も記録されなかったときは `null`。下の「記録の終わり」） |
| `variables[]` | シナリオが使う変数（最初に出た順）と、続けて `--record` / `"record"` で追加指定された変数。`name`、`participant`、`type`、`causality`、`unit`、`min`、`max`、`items`（enum）、`ecu_step_ms`（その ECU のステップ幅）、`written`（シナリオが書く）、`watched`（条件が読む）、省略可能な `recorded`（`--record` / `"record"` で指定されたときだけ `true`、それ以外は省略） |
| `steps[]` | 手順。`run --json` の `scenario.steps[]` と同じキー（省略可能な `file`、`name`、`can_evidence`、`call_stack` を含む）に、`lines`、`watch`、`failure` を足したもの |
| `series[]` | 値の列。`sampled` 系列では観測不能区間を表す省略可能な `gaps[]` を含む（下） |
| `lines[]` | 入力ごとの線: 手順が置いた値と動き（下の「入力の線」） |
| `events[]` | 省略可能（`--record-events` / `"record_events"` が有効なときだけ出力し、それ以外は完全に省略）: 仮想時刻付きの構造化 ECU イベント（`at_ms`、`participant`、省略可能な `generation`、省略可能な `generation_reset`、`level`、`text`。下の「仮想時刻付き ECU イベント」） |
| `can_frames[]` | 省略可能（`--record-can` / `"record_can"` が有効なときだけ出力し、それ以外は完全に省略）: 仮想時刻付き CAN フレームの上限付き JSON プレビュー（`at_ms`、`network`、`id`、`extended`、`dlc`、`data`、省略可能な `rtr` / `fd`。下の「仮想時刻付き CAN フレーム」） |
| `peer_generations[]` | 省略可能（空のときは省略）: `(participant, generation)` ごとの世代記録（`participant`、`generation`、`first_step_ms`、`first_step_origin`、`reconnects`。下の「世代記録（`peer_generations[]`）」） |
| `faults[]` | 省略可能（Run に選択的な CAN 障害ルールが 1 件以上宣言されているとき、またはバス別 ECU ゲート `ecu.bus.<net>.{connected,tx,rx}` の `false` 区間が記録されたときだけ出力し、未発生の正常 Run では完全に省略）: 同じ仮想時刻軸上の障害コマンドおよび実効適用実績（下の「CAN 選択通信障害」） |
| `findings[]` | 照合と実行の指摘のうち、`code` が `scenario-` で始まるもの（`run --json` と同じ形）。ECU の値が約束より遅れて届いたことを言う指摘 `control-link-late-values` は、`severity` と `code` だけで、ほかのキーは `null`（この指摘のある実行は、記録が実行ごとに違いえます）。実時間の速さの指摘（`behind-real-time`）など、ほかの指摘は入りません |
| `limits` | 点の数の上限、捨てた点、および（有効なとき）ECU イベントや CAN フレームの上限と破棄記録（下の「上限」） |
| `can_log` | 省略可能（`--record-can` / `"record_can"` が有効かつ併設 `.canlog` の書き出しが成功したときだけ出力し、それ以外は省略）: 併設される `.canlog` バイナリファイルの所有権検証・要約メタデータ（`format`、`max_bytes`、`total_frames`、`retained_frames`、`dropped_frames`、`untimed_dropped`、`oldest_seq`、`latest_seq`、`oldest_ms`、`latest_ms`、`bytes`、`sha256`。ファイル名・壁時計時刻・ランダム UUID を含まないため同一実行は出力パスによらずバイト一致します。[バイナリ CAN リングログ（`.canlog`、形式 1）](#バイナリ-can-リングログcanlog形式-1)） |

読む側は、知らないキーを無視します。知らない値（系列の `source` と `encoding`、`watch` の `mode`、条件の `op`、手順の `kind`、線の `kind` と `base_source`、`shape` の `type`）は、その部分を描かずに名前と `text` を出します。形式のバージョンを上げずに、キーと値が増えることがあります。手順の `status` は、これに入りません。[結果を決める値](scenario.md#結果を決める値)を見てください。

- **旧リーダーとの互換性**: 新規出力はすべて `vehicle_sil_timeline: 4` です。旧形式 2/3 リーダー（`Timeline.load()`、`readTimeline()`、`can-replay`）は、観測不能区間をまたいで古い保持値を誤って引き継がないよう、形式 4 を明示的に拒否します。既存の `vehicle_sil_timeline: 3` ファイルは引き続き `v0.11.0` 以前のリーダーでも読み込めます（`series[].availability` と `failure.conditions[].*availability*` は無視されます）。現行リーダーは形式 2/3 を正規版 4 へ正規化しつつ、v4 専用の `peer_generations` / `series[].gaps` / `events[].generation` / `events[].generation_reset` を持つ形式 2/3 入力は拒否します。旧版 4 リーダー（`events[].generation` / `events[].generation_reset` 未対応版）はこれら未知の任意キーを無視してエラーなく読み込めますが、イベント世代や削除前後の `gen 1` を識別できません。再保存能力は層ごとに異なり、Python `Timeline.to_dict()` は解析済みイベント辞書を再構築するため再シリアライズ時に未知の `events[]` キー（`generation` / `generation_reset`）が消失する一方、TypeScript `@vehicle-sil/timeline`（旧 `readTimeline()` はメモリ上の `RawTimeline` へ未知イベントキーを素通ししつつ、`buildModel()` と `diffTimelines()` が無視する）、CAN リプレイ（`can-replay`）、および JSON Schema はファイル再保存 API を持たない読取専用・検証専用の層です。

この節のキーは、どのファイルにも全部あります。当てはまらないキーの値は `null` です。例外は最上位の `recording`（`{ "events": true | false }` の明示的な記録フラグ。現行の `vehicle_sil_launch` が常に出力し、レガシータイムラインでは省略されます）、最上位の `events`（およびイベント要素の省略可能な `generation` と `generation_reset`）と `limits.events_per_participant`・`limits.events_total`・`limits.events_dropped`（`--record-events` / `"record_events"` が有効なときだけ）、最上位の `can_frames`（およびフレーム要素の省略可能な `rtr` / `fd`）、最上位の `can_log` と `limits.can_frames_per_network`・`limits.can_frames_total`・`limits.can_dropped`（`--record-can` / `"record_can"` が有効なときだけ）、最上位の `peer_generations`（空のときは省略）、`sampled` 系列の `gaps`（空のときは省略）、最上位の `faults`（および障害要素の省略可能な `controller`・`requested_end_ms`。Run に障害ルールが 1 件以上あるか、バス別 ECU ゲートが `false` になったときだけ）、変数の `recorded`、手順の `expect_skipped`、`can_evidence`（およびその条件付きターゲット・時刻・連番キー）、`file`、`name`、`call_stack`、`watch.conditions[].compare[]` と `failure.conditions[].expected[]` の `variable`、`failure.conditions[]` の `compared`、線の `file`、`scenario` の `case`・`failed_at_ms`・`code`・`message`・`failed_file`・`failed_line`・`failed_name`・`failed_call_stack` で、該当するときだけ書きます。

手順の `lines` は、その手順が置いた線の、いちばん上の `lines[]` の中の位置（0 から）の配列です（書かない手順、時刻が `recorded_to_ms` より後の手順、書き込みを 1 つも送らなかった手順では空）。

手順の `watch` は、その手順が見る条件です（条件のない手順では `null`）。

| `mode` | 手順 | 見るもの | `to_ms` |
|---|---|---|---|
| `at` | その時点の `expect` | `from_ms` の時刻の値 | `null` |
| `always` | `hold_for_ms` つきの `expect` | `from_ms` の値と、`to_ms` までの全部のサンプル | 手順の時刻 + `hold_for_ms` |
| `once` | `within_ms` つきの `expect`、`wait_until`、`expect_can` | `from_ms` の値と、その後のサンプル（`expect_can` では `[from_ms, to_ms]` に観測された CAN/J1939 メッセージ。`watch.conditions` は空で、デコード済み信号の期待値は `can_evidence` に入る）。成り立った時刻は手順の `at_ms` | 待つ上限 |
| `during` | `ramp` と `wave` の横の `expect` | 時刻が `from_ms` から `to_ms` までのサンプルだけ | 終わりの値が ECU に入るステップ（手順の `end_ms` より後のことがある。[scenario.md](scenario.md) の「動かしている間ずっと確認する」） |

- `watch.conditions[]` は変数ごとで、`variable`、`compare[]`（`op` は `eq`、`ne`、`ge`、`le`、`gt`、`lt`、`near`。`value`（変数間比較のときは `value: null` と `"variable": "<participant>.<名前>"`）。`near` には `tolerance`。ほかの `op` では `tolerance` は `null`。状態単独条件では空配列 `[]`）、および任意の `availability`（`"active" | "inactive" | "unknown"`。条件が `availability` を指定しているときのみ出力）です。
- シナリオが届かなかった手順（`not_run`）の `from_ms` と `to_ms` は `null` です。

失敗した手順の `failure` は、`run --json` の `steps[].failure` と揃えた形で失敗の中身を持ちます（ほかの手順では `null`。人向けの文は `message`）。

```json
"failure": {
  "at_ms": 1340,
  "code": "scenario-failed",
  "conditions": [
    {
      "condition": 0,
      "variable": "Engine.engine.speed",
      "expected": [
        {
          "op": "le",
          "value": 3000,
          "tolerance": null
        }
      ],
      "actual": 3050,
      "sample_ms": 1340
    }
  ],
  "writes": [],
  "write": null
}
```

- `conditions[]` は、成り立たなかった条件の全部です。`condition` は `watch.conditions[]` の添字（0 から）、`variable` は読んだ変数、`expected` は期待比較の配列（`watch.conditions[].compare[]` と同じ形。状態単独条件または遷移条件では空配列 `[]`）、`actual` と `sample_ms` は、そのときの値と、その値のサンプルの時刻です。値がまだなかった条件、非有限値だった条件、`during` の区間にサンプルが 1 つもなかった条件では、`actual` と `sample_ms` はどちらも `null` です。その条件の変数間比較が失敗したときは、`compared` に右辺の変数（`{ "variable", "value", "sample_ms" }`。右辺のサンプルが未着・非有限・`during` 区間内で未着のときは `value` と `sample_ms` が `null`）を並べます。条件が `availability` を指定しているときは、5 つの追加フィールドが一括出力されます（指定のない条件では省略）：`expected_availability`（`"active" | "inactive" | "unknown"`）、`actual_availability`（`"active" | "inactive" | "unknown" | null`）、`availability_ms`（`number | null`、最後に完全な状態報告を受信した時刻）、`availability_since_ms`（`number | null`、`actual_availability` への遷移を観測した時刻）、`availability_reason`（`"mismatch" | "not_reported" | "no_sample_yet" | "no_sample_in_window" | "no_value_since_availability" | "disconnected" | null`。`null` は左辺の利用状態と同時観測の両方が成立し値比較のみが不成立だった場合に限ります）。条件が `transition`（`watch.conditions[].transition`: `"changed" | "rising" | "falling"`、未指定時は省略）を指定しているときは、`failure.conditions[]` に 4 つの追加フィールドが一括出力されます（未指定時は省略）：`expected_transition`（`"changed" | "rising" | "falling"`）、`previous`（`boolean | number | null`、直前の連続サンプル値）、`previous_sample_ms`（`number | null`、直前サンプルの仮想時刻）、`transition_reason`（`"mismatch" | "no_prior_sample" | "no_new_sample_at_time" | "generation_reset" | "sequence_gap" | "disconnected" | "non_finite"`）。
- `writes[]` と `write` は、失敗した書き込みです（下）。書き込みの失敗でない手順では、`writes[]` は空で、`write` は `null` です。

書き込みで失敗した手順では、`writes[]` に、シナリオがその時刻に一緒に送った書き込みが全部入ります。次の例では、1 つの `set` が participant `Body` の 2 つの変数を書き、2 つ目を ECU の setter が断りました。

```json
"failure": {
  "at_ms": 20,
  "code": "scenario-write",
  "conditions": [],
  "writes": [
    {
      "variable": "Body.mode",
      "at_ms": 20,
      "value": 2,
      "point": 0,
      "applied": true,
      "reason": null
    },
    {
      "variable": "Body.level",
      "at_ms": 20,
      "value": 13,
      "point": 1,
      "applied": false,
      "reason": "level: out of range"
    }
  ],
  "write": 1
}
```

- `writes[]` は、失敗した要求の書き込みを、送った順に並べたものです。`set` ならその変数の全部（participant をまたいで全部）、`ramp` と `wave` なら 1 つ、`dither` ならその時刻に `dither` が出した書き込みです。書き込みの失敗でなければ空です。
- 動きのない間に `dither` が出す書き込みは、手順のものではありません。同じ時刻・同じ participant の分は、1 つの `set` の変数と同じように、まとめて ECU に届きます。そのため、`applied` の決まりも同じで、断られた入力より前の入力は、もう書き込まれています。
- `applied` は、その書き込みが ECU に入ったかどうかです。

  | `applied` | 意味 |
  |---|---|
  | `true` | ECU に入りました。手順は失敗しましたが、値は ECU に入っています。 |
  | `false` | ECU に入っていません。ECU かそのエージェントが断った、同じ `set` の中で断られた書き込みより後ろにある、送っていない、のどれかです。 |
  | `null` | わかりません。結果が来なかったか、ECU の結果からはどの書き込みが入ったかがわかりません。 |

  ECU は、1 つの `set` の書き込みを順に適用し、setter が断った書き込みで止まります。そのため、断られた書き込みより前のものはもう入っていて（`true`）、断られたものとその後ろは入っていません（`false`）。ECU のエージェントが受け取った時点で断ったとき（名前、型、範囲の誤り）は、その `set` のその participant への書き込みは、どれも入っていません。最初のステップの後に `set` がパラメータを書くときも同じで、ECU はその participant への書き込みをまとめて断ります。
- `point` は、その変数の `written` の系列の `points` の添字（0 から）で、その点がこの書き込みです。何も送っていなければ `null` です。`applied` が `false` か `null` の点は、その系列の `not_applied_from` か、それより後ろにあります。
- `write` は、失敗の原因になった書き込みの、`writes[]` の添字（0 から）です。ECU かそのエージェントが断るときに指した書き込み（名前ではなく、その participant への書き込みの中での位置で指します）か、断った participant への書き込みが 1 つだけならその書き込みです。原因が 1 つに決まらないとき（participant がいくつもの書き込みを、どれとも指さずにまとめて断った、結果が来なかった）と、書き込みの失敗でない手順では `null` です。
- 何も送る前に失敗した手順（変数に書けない、`ramp` や `wave` に始まりの値がない）では、`writes[]` はその 1 つの書き込みで、`point` は `null`、`applied` は `false` です。値を計算する前なら、`value` も `null` です。

### CAN・J1939 アサーションの証拠（`steps[].can_evidence`）

結果が決まった `expect_can` 手順（`passed` と `failed` の双方。ほかの種類の手順や `not_run`・`unfinished`・`skipped` の手順では省略）には、`steps[].can_evidence` として、合否を決めた CAN・J1939 メッセージの観測情報と信号ごとのデコード結果を記録します。同じオブジェクトが `run --json`（`scenario.steps[].can_evidence`）と `--timeline`（`steps[].can_evidence`）の両方に出力されます。

```json
"can_evidence": {
  "network": "J1939_CAN",
  "kind": "j1939",
  "message": "EEC1",
  "pgn": 61444,
  "sa": 0,
  "at_ms": 260,
  "observable_at_ms": 260,
  "first_seq": 42,
  "last_seq": 42,
  "matched_count": 3,
  "signals": [
    {
      "name": "EngineSpeed",
      "expected": "near 1800 ± 50",
      "actual": "1800 rpm",
      "state": "valid",
      "matched": true
    }
  ]
}
```

| キー | 出力される条件 | 値 |
|---|---|---|
| `network` | 常時 | `expect_can` 手順が観測した CAN ネットワーク名 |
| `kind` | 常時 | `"j1939"` または `"raw"` |
| `message` | コーデックのメッセージ名を指定したとき | 一致した（または対象の）コーデックメッセージ名（ヘッダーのみのアサーションでは省略） |
| `can_id`、`extended` | `kind: "raw"` で値が決まるとき | Raw CAN 調停 ID（`0..536870911`）と 29 ビット拡張フラグ（`true`/`false`）。`j1939` では省略 |
| `pgn`、`sa`、`da` | `kind: "j1939"` で値が決まるとき | J1939 の PGN（`0..262143`）、送信元アドレス SA（`0..255`）、宛先アドレス DA（`0..255`、PDU1 のみ。PDU2 や `raw` では省略） |
| `at_ms` | 対象メッセージが届いたとき | 合否を決めた CAN フレームまたは J1939 メッセージ完了の仮想時刻（ms） |
| `started_at_ms` | マルチフレーム J1939 TP のみ | トランスポート転送の開始時刻（`TP.CM` 通知の仮想時刻、ms）。`at_ms` と同じときは省略 |
| `observable_at_ms` | 対象メッセージが届いたとき | アサーションからメッセージが観測可能になった仮想時刻（ms。RTS/CTS は `ack_at_ms`、それ以外は `at_ms`） |
| `ack_at_ms` | J1939 RTS/CTS のみ | `TP.CM_EndOfMsgACK` フレームの仮想時刻（ms）。シングルフレーム・BAM・raw・未到着では省略 |
| `seq` | `kind: "raw"` かつ `--record-can` 有効時 | 一致した Raw CAN フレームの `.canlog` 上の 1 始まりフレーム連番（`--record-can` 無効時や未一致時は省略） |
| `first_seq` | `kind: "j1939"` かつ `--record-can` 有効時 | 一致した J1939 メッセージの先頭フレームの `.canlog` 上の 1 始まりフレーム連番（`--record-can` 無効時や未一致時は省略） |
| `last_seq` | `kind: "j1939"` かつ `--record-can` 有効時 | 一致した J1939 メッセージの末尾フレームの `.canlog` 上の 1 始まりフレーム連番（シングルフレームでは `first_seq` と同値。`raw`、`--record-can` 無効時、未一致時は省略） |
| `matched_count` | 常時 | 手順の合否が決まるまでに評価した対象一致メッセージ数（`within_ms` 内に未到着なら `0`） |
| `signals[]` | 常時 | 合否を決めたメッセージに対する信号ごとの判定結果（`name`、`expected`、`actual`、`state`、`matched`）。ヘッダーのみのアサーションや `matched_count` が `0` のときは空配列 |

- **`.canlog`・CLI・GUI `/can` Trace との対応付け:** `--record-can` の有無で合否・時刻・`matched_count`・`signals[]` は変わりません。正規のタイムライン出力では未設定の時刻キー（`at_ms`・`started_at_ms`・`observable_at_ms`・`ack_at_ms`）は `null` ではなく省略され、`started_at_ms == at_ms` のときも `started_at_ms` を省略します。Python・TypeScript のリーダーは互換入力上の明示的な `null` や `started_at_ms == at_ms` を読み込み時に省略へ正規化し、タイムライン diff は `seq`・`first_seq`・`last_seq` を除外して `can_evidence` を比較するため、ステップの CAN 根拠は `--record-can` の有無によらず不変です。`--record-can` を有効にして実行したときは、`seq`（Raw CAN）または `first_seq`（J1939）が併設 `.canlog` 上の該当行を直接指します。
  - オフライン CLI（J1939）: `python3 -S -m vehicle_sil_control timeline j1939 <file> --detail <first_seq>` に `first_seq` を渡すと、完全な再構成ペイロードと構成生フレームを確認できます（前後の通信を見る場合は `--network <net> --from-ms <observable_at_ms> --to-ms <observable_at_ms>` または `--from-ms <at_ms> --to-ms <at_ms>` を使います。`.dbc`・正準 `.json` の `--codec` は `python3 -S` のまま動作し、`.yaml`・`.yml` コーデックを併用するときは `-S` が `site-packages` を無効化するため `-S` を外して `python3 -m vehicle_sil_control ...` または `uv run --no-project --with pyyaml python -m vehicle_sil_control ...` を使います）。
  - オフライン CLI（Raw CAN）: `python3 -S -m vehicle_sil_control timeline can <file> --after-seq <seq-1> --limit 1` に `seq - 1` を渡すと、該当する生フレームを取得できます。
  - ブラウザ GUI（`/can`）: 実行またはタイムラインを `/can` で開き、**時系列 Trace** 上で `seq` / `first_seq` と仮想時刻 `at_ms` が一致する行を確認できます（[gui.md](gui.md#ロジックアナライザー)）。

## 値の列（`series[]`）

```json
{
  "variable": "Engine.engine.throttle",
  "source": "written",
  "encoding": "all",
  "columns": ["at_ms", "value"],
  "samples": null,
  "first_ms": null,
  "last_ms": null,
  "not_applied_from": null,
  "points": [
    [0, 50],
    [500, 50],
    [510, 47.5]
  ]
}
```

| `source` | 中身 | `encoding` |
|---|---|---|
| `written` | シナリオが送った書き込みの全部。点は `[時刻, 値]` で、時刻は、その書き込みが効く時刻。**送った値で、ECU に入ったとは限りません**（下の `not_applied_from`） | `all` |
| `sampled` | 実行中に観測されたサンプルの値。条件が読む変数と、`--record` / `"record"` で指定された変数に入る | `changes`: 値が変わったサンプルだけが点になる（`samples="every_step"` 指定時も同様）。変化のない正当なゼロ次ホールド区間は正常であり、`points` / `window.total` や実行全体の `samples` から特定区間の実採取回数を推測しては**ならない**。厳密な時刻・回数には検証済みの `Sample`、シナリオ判定証拠（`sample_ms`）、または独立した ECU ログを使う。`samples`（見たサンプルの数）、`first_ms`、`last_ms`（最初と最後のサンプルの時刻）を別に持つ。`written` の系列では、この 3 つは `null` |

- `columns` は、点の列の名前で、`["at_ms", "value"]` です。**シナリオが `dither` を置く入力の `written` の系列は 3 列**で、`["at_ms", "value", "base"]` です。3 列目の `base`（基準）は、揺れを足して型に丸める前の値で、`set` の値か、`ramp` や `wave` のその時刻の値です（[scenario.md](scenario.md) の「細かい揺れを重ねる」）。3 列になるのは、シナリオの文面がその入力に揺れを置くとき（`inputs` の宣言か、その機種で実行する、波形を書いた手順 `dither`）で、揺れを置く前の点も、外した後の点も、全部の点が 3 列です。実行がその手順まで進んだかどうかにはよりません（列の数は controller のタイムステップで変わりません）。読む側は、`columns` の名前で列を取ります。

  ```json
  {
    "variable": "Engine.engine.throttle",
    "source": "written",
    "encoding": "all",
    "columns": ["at_ms", "value", "base"],
    "samples": null,
    "first_ms": null,
    "last_ms": null,
    "not_applied_from": null,
    "points": [
      [0, 50, 50],
      [10, 52, 50],
      [20, 50, 50]
    ]
  }
  ```

- 記録するのは、シナリオが使う変数と、`--record`（または要求ファイル・`serve` `intent` の `"record"`）で追加指定された変数だけです。シナリオが書く変数に `written` の系列、条件が読む変数または `--record` で指定された変数に `sampled` の系列があります（両方の変数には 2 つ）。`--record` で追加した変数は、シナリオの判定結果やサンプリング警告には影響しません。順は `variables[]` の順で、1 つの変数では `written` が先です。
- 点は 1 行に 1 つです。時刻は戻りません。同じ時刻の点が続くことがあり（`ramp` の終わりと次の `set`）、順は送った順です。
- 値は、bool が `true` と `false`、enum が項目の値（名前は `variables[].items`）、数にならない real が `null` です。
- サンプルは「ステップの終わりの値、時刻はステップの始まり」です（[scenario.md](scenario.md) の「値の見え方」）。`sampled` の値は、点から次の点まで（最後の点は `last_ms` まで）続くものとして読みます。
  - **停止時刻・実標本時刻・Timeline 保持値の区別**: `Timeline.value_at(var, t)`（および C2 例の `--check-at-ms`）は `last_ms` までのゼロ次保持（ZOH）値を返すため、`t` ちょうどに実標本が発行されたことは証明しません（たとえば 20 ms 周期の ECU が 20 ms から保持する値 120 は 30 ms でも 120 を返し、40 ms 周期の ECU が 0 ms から保持する値 36 は 20 ms でも 36 を返します）。ECU の周期を試験コードへ転記して `t % period == 0` で判定したり、変化点 `points` から実標本を推測したりしないでください。指定時刻の実標本を証明する第一候補は `Control.sample(peer, at=...)`（[指定時刻の採取と条件待ち](control-api.md#指定時刻の採取と条件待ちsamplestep_untilwait_until)）であり、時刻不一致は判定不能かつ非ゼロ終了として扱います。オフラインの Timeline だけで単一の対象時刻を判定する場合は、対象時刻で記録を終えて各必須系列の `last_ms` と値の有効性を照合してください（この方法は任意の途中過去時刻には流用できません）。
- **I/O 利用状態の列（`series[].availability`）**: スキップされない `availability` 条件で 1 回以上参照された変数の `source: "sampled"` 系列にのみ出力されます（シナリオが `availability` を使わない場合は省略）。要素は `{ "at_ms": <数値>, "state": "active" | "inactive" | "unknown" | null }` の `at_ms` 昇順配列（連続する同一状態は重複除去）で、`[0, recorded_to_ms]` における区分的定数の有効状態を表します。`"unknown"` は ECU が明示的に `Availability::Unknown` を報告した区間であり、`null` は観測不能区間—初回報告前（`t < availability[0].at_ms` または空配列 `[]`）、Control Peer 切断後（`{ "at_ms": t_disc, "state": null }`、`--record-after-fail-ms` 中の切断を含む）、確認済みの意図的な ECU 停止後（`{ "at_ms": t_stop, "state": null }`）、および `limits.availability_dropped` で古い遷移を捨てた区間—を表します。有効状態は `series.last_ms` で切れず、各要素の `at_ms` から次の要素または `recorded_to_ms` まで持続します。
- **世代記録（`peer_generations[]`）**: 最上位の省略可能な配列（空のときは省略。v4 専用で形式 2/3 では不可。形式変更なし）。各要素は `participant`（名前）、`generation`（`>= 1` の整数。再起動や ABA をまたいで participant ごとに単調増加。生成側の相互運用範囲は小数部なし JSON 整数 `1 .. 2^53 - 1`。層別の読者受理差は[`events[]`](#仮想時刻付き-ecu-イベントevents)の数値互換を参照）、`first_step_ms`（数値または `null`。Control Hub の権威ある `sequence == 1` 観測のみを記録し、`--record` のみ・未購読 ECU や初回ステップ到達前のオペレーター打切りを含め未観測時は常に `null` で、`0` 仮定や起動確認・最新値・tick からの推定はしない。未承認の起動試行は含めない）、`first_step_origin`（`"zero"` または `"unknown"`）、`reconnects`（`>= 0` の整数。同一世代の再接続回数で、再接続と再起動を区別）を持ちます。
- **観測不能区間（`series[].gaps[]`）**: `source: "sampled"` 系列および `source: "written"` 系列の省略可能な配列（空のときは省略。v4 専用で形式 2/3 では不可。形式変更なし）で、観測不能区間の単一の正です。容量上限による破棄は引き続き `limits.dropped` だけで表します。各要素は `after_ms`（`>= 0` の数値）、`before_ms`（`>= after_ms` の数値、末尾の開区間は `null`）、`kind`（観測した事実の遷移、**開いた列挙**: 現行は確認済みの意図的 `stop` を表す `"ecu_stopped"`、派生変数の無効化区間を表す `"derived_invalid"`、`"disconnected"`、`"generation_changed"`、`"schema_incompatible"`。読者は未知の非空文字列理由もエラーや連続データ扱いせず観測不能ギャップとして zero-order hold を切る）、`from_generation`（`>= 1` の整数）、`to_generation`（`>= 1` の整数または `null`）を持ちます。`sampled` 系列では `ecu_stopped` は停止世代の最後の正実サンプルから新世代の最初の正実サンプルまで（末尾の開区間は `before_ms: null`）、`written` 系列では停止要求の投入時点から対象 ECU への次のコマンドまで（末尾の開区間は `before_ms: null`）です。`derived_invalid` は既に 1 点以上観測済みの派生 `sampled` 系列（`--record` 専用を含む）でプラグインが `VSIL_OUTPUT_INVALID` を返したときや依存入力が不健全になったときに開き（[derived-plugins.md](derived-plugins.md)）、次の `VSIL_OUTPUT_NEW_SAMPLE`（復帰前後が同値の場合を含む）で閉じます（Run 終了まで新サンプルが来なければ `before_ms: null` の末尾未復帰ギャップとして保持）。強制終了や異常終了では `ecu_stopped` を出力**しません**。`after_ms` と `before_ms` の実端点は有効のまま残り、`after_ms` と `before_ms` の厳密な内側（`before_ms` が `null` のときは `after_ms` より後）では zero-order hold が切れて `None`/欠損となります（補間せず、再起動後の最初の書込が拒否された場合を含め古い値の引き継ぎや `0` 仮定はしません）。新世代の初回標本や `derived_invalid` 復帰後の初回標本が停止・無効化前と同値でも RLE 圧縮せず実点として保持し（C++ 記録器の `break_hold` による制御で新しい JSON キーは追加しない）、`diff_timelines` / `diffTimelines` は gap と世代の差分も検出します。
- `changes` の「変わった」は、書いた文字が違うことです（`0` と `-0` は別、`null` が続けば同じ）。
- `written` の系列の `not_applied_from` が `null` でなければ、その添字（0 から）の点から後ろは、送ったが、ECU に入ったことがわかっていません。値が変わったように描かないでください。次の 2 つです。
  - 失敗した手順の書き込みのうち、`applied` が `false` か `null` のものの点（`failed.writes[]` のその要素の `point`）と、その後ろ。エージェントがすぐ断ったときも、ECU がステップで断ったときも付きます。同じ `set`（または同じ時刻の `dither` の書き込み）の中で ECU に入った書き込み（`applied: true`）には付きません。
  - 時刻が `scenario.over_at_ms` より後の点（どの ECU もその時刻まで進まなかった）。
- 失敗した実行と途中で終わった実行では、`not_applied_from` より前の点にも、入ったことをシナリオが確認する前に実行が終わったものがありえます（結果を見る前の書き込み。時刻が `over_at_ms` と同じ点は、ECU がその時刻のステップを動かしたかどうかが実行ごとに違います）。通った実行では、全部の点が入っています。例外は 1 つで、最後の手順と同じ時刻の `dither` の書き込みは、結果がまだ来ていないことがあります（最後の手順が通った時点で、シナリオが終わるためです）。

## 入力の線（`lines[]`）

シナリオが書く変数には、変数ごとに 1 本の線があります。手順は、時刻が来ると、自分のすることを線に置きます。`set` は値を、`ramp` と `wave` は動きを置きます。`lines[]` は、置いたもののうち、書き込みを 1 つでも送ったものを、置いた順に並べたものです（時刻の順。同じ時刻では手順の順、1 つの手順の中では書いた順）。

```json
{
  "variable": "Engine.engine.throttle",
  "kind": "ramp",
  "line": 9,
  "step": 2,
  "from_ms": 500,
  "to_ms": 1500,
  "base": 50,
  "base_source": "line",
  "shape": {
    "type": "ramp",
    "to": 80,
    "over_ms": 1000
  },
  "text": "Engine.engine.throttle to 80 over 1000 ms"
}
```

| キー | 値 |
|---|---|
| `variable` | 変数 |
| `kind`、`file`、`line`、`step` | 置いた手順の種類（`set`、`ramp`、`wave`。`dither` は下）、省略可能な元ファイル（元のシナリオと同じファイルなら省略）、そのファイルの行、手順の `index` |
| `from_ms`、`to_ms` | 手順の時刻と、動きの終わり（文面のとおり: `from_ms` + 長さ）。`set` は同じ値。実行が先に終わったとき、点があるのは `recorded_to_ms` まで |
| `base` | `set` は書いた値。`ramp` と `wave` は、始まりの値、または振れの中心（[scenario.md](scenario.md) の `from` と `around`）。書き方は系列の点と同じ（手順が書いた数は、そのまま）。値を自分で持つ形（`low` と `high` の `square`、0 ms から始まる `points` など）では `null` |
| `base_source` | `base` の出どころ（下の表）。`base` が `null` なら `null` |
| `shape` | `ramp` と `wave` の形: `type`（`ramp`、または波形の名前）と、手順に書いたキーと値（パラメーターを当てた後）。`set` は `null` |
| `text` | 人向けの 1 行（手順の `text` の、この変数の分） |

| `base_source` | `base` の出どころ |
|---|---|
| `written` | 手順に書いた値（`set` の値、`from`、`around`、bool の「もう一方の値」） |
| `line` | 線の値: その時刻にシナリオがその変数を置いていた値（前の `set` の値、前の動きの終わりの値。整数には丸めた値） |
| `sample` | シナリオがまだ書いていない変数の、その時点でいちばん新しいサンプル。**どのサンプルになるかは controller のタイムステップによります**（下の「記録の終わり」）。この値に戻って終わる動きの後ろの、`line` の `base` も同じです |

- `shape` にあるのは、手順に書いたキーだけです（省いたキーの既定の値は [scenario.md](scenario.md) の波形の表）。`from` と `around` は `shape` に入れず、`base` にします。`wave` には `for_ms` も入ります（`for_ms` を書く波形）。`shape` は、線を表示するためのものです。値は系列にあるので、`shape` から数え直しません。
- `base` の意味は `shape.type` で読みます: `ramp`、`lag`、`chatter` は始まりの値、`sine` などの中心のある波形は振れの中心、`pulse` は終わると戻る値です。
- **`dither` の線**（`kind` が `dither`）は、入力に重ねた揺れです。`inputs` の宣言と、手順 `dither` が置いたものが、それぞれ 1 本です。

  | キー | `dither` の線での値 |
  |---|---|
  | `line`、`step` | 手順 `dither` の行と `index`。`inputs` の宣言は、その入力の行と `null` |
  | `from_ms` | その揺れが乗った最初の書き込みの時刻（基準のない入力に置いた揺れは、最初の `set`、`ramp`、`wave` から） |
  | `to_ms` | `null`（文面に終わりがない）。**同じ変数の次の `dither` の線の `from_ms` と、該当する最初の `written` `ecu_stopped` 停止境界（`after_ms >= from_ms`）のうち早い方が、この揺れの終わり**です |
  | `base`、`base_source` | `null` |
  | `shape` | 揺れの波形。`none`（外す）は `null` |

  並ぶ位置は、その時刻に手順が置いた線の後ろで、最初の書き込みを送った順です。手順 `dither` の `lines` は、その手順が置いた揺れの線の位置です。1 度も書き込みに乗らなかった揺れ（基準のないまま終わった入力、書き込みの前に次の手順が替えた揺れ）は、線になりません。
- `points` の `shape` は、点の数（`points`）と `interpolate` です。CSV ファイルから読んだ点では、`file`、`value`、`time`、`time_unit` も、書いたとおりに入ります（列の名前だけ。点の値は系列にあります）。
- 入るのは、`from_ms` が `recorded_to_ms` 以前で、**書き込みを 1 つでも送った線だけ**です（ファイルは起きたことの記録です）。線の最初の書き込みより前にシナリオが失敗したとき、その線は入らず、手順の `lines` にも入りません。例: 1 つの手順がいくつもの変数を動かし、その 1 つの始まりの値が見つからないときの、その変数と、後ろに書いた変数。断られた書き込みは送ったものなので、その線は入ります（系列の点と同じ）。同じタイムステップで、ECU の Agent がすぐに断った書き込みの後に送った書き込みの線も入ります（ランチャーは、タイムステップの書き込みを送ってから Agent の答えを見ます）。例: 同じ時刻の前の手順の `set` がそう断られた後ろの `ramp`。ランチャー自身が送れなかった書き込み（制御リンクがないなど）の後ろは送りません。
- シナリオが始まらなかった実行では、`lines` は空です。

## 記録の終わり（`recorded_to_ms`）

最上位の `recorded_to_ms` は、シナリオ実行・手動実行のいずれでも、記録の右端の仮想時刻です。系列には、これ以前の点だけが入ります。`lines[]` も、これ以前に置いて、書き込みを送った線だけです。

| シナリオ | `recorded_to_ms` |
|---|---|
| 失敗した（`failed`） | 失敗した手順の `at_ms`（すべての手順が通った後に揺れの書き込みが失敗したときはその時刻、`stop_at_ms` で終わった実行では、止まった時刻）。`--record-after-fail-ms <ms>`（または `record_after_fail_ms`）があるときは、通常の判定失敗または待ち時間切れの検知時刻（`over_at_ms`）以降は新たな手順・書き込み・動き・揺れを一切発行せずに、受動的な記録を `at_ms + <ms>` まで延ばします（途中で利用者停止、`stop_at_ms`、`--timeout-ms`、またはテール中の participant 失敗で終わった場合は実際に止まった時刻まで） |
| 通った（`passed`） | 手順の `at_ms` のうち、いちばん後のもの（`end_ms` があるときは `min(end_ms, now)` まで延びます。`after_scenario: "pause"` では引き継ぎ時点で記録を閉じ、引き継ぎ後の手動操作は記録しません） |
| 途中で終わった（`incomplete`） | 最後のコントローラー時刻までに観測したサンプルと送信した書き込みのうち、最も遅い時刻（どちらもなければ 0）。書き込みが断られた後で participant の失敗が実行の結果になったときは、その書き込みの時刻（`failed` はどの手順でも `null` ですが、`not_applied_from` は `null` ではありません） |
| シナリオが始まらなかった（`not_run`。シミュレーションは始まったのにシナリオを始められなかったときは `incomplete`） | `null`（系列は空） |
| 手動実行（`scenario` が `null`） | `stop_at_ms` に達したときは `stop_at_ms`、それ以外は観測した最後のサンプル・ECU イベント・CAN フレームの時刻（何も記録されなかった、またはシミュレーションが始まらなかったときは `null`） |

- controller はタイムステップごとにしかサンプルを見ないので、シナリオが終わったとわかる時刻（`over_at_ms`）は、ふつう `recorded_to_ms` より後です。その間のサンプルと書き込みは、ファイルに入れません。`over_at_ms` が `recorded_to_ms` 以前になるのは 2 つの場合だけです。1 つはエージェントがすぐ断った書き込みで失敗した実行（`over_at_ms` は断られた時点のタイムステップ、`recorded_to_ms` はその書き込みの時刻）、もう 1 つは `--record-after-fail-ms` を付けた実行（`over_at_ms` は失敗検知時のタイムステップのまま、`recorded_to_ms` が受動的な失敗後テールまで延びます）です。失敗後テールの記録は `--timeline` が有効なときの通常の判定失敗・待ち時間切れ（`scenario-failed` / `scenario-timeout`）にだけ適用され、書き込み失敗（`scenario-write`）、利用不可変数、成功、失敗前の中断ではテールに入りません。失敗検知時刻（`over_at_ms`）以降は新たな手順・書き込み・動き・揺れを発行しませんが、`time_step_ms >= ecu_step_ms` の構成で検知前に `(at_ms, over_at_ms]` 向けに先読み送信済みだった書き込みは ECU に適用済みの場合があり、その場合はタイムラインにそのまま残ります。
- **同じ実行からは、同じファイルができます。** 入っているのは仮想時刻で決まるものだけです（実時間、プロセス ID、遅れの数は入りません）。速さ（`--speed`）を変えても同じです。対象は、通った実行と、サンプルか待ち時間で失敗した実行です。ECU 自身が実時間や乱数で動くなら、値の列も変わります。
- 通った実行と、サンプルか待ち時間で失敗した実行では、`over_at_ms` と `time_step_ms` を除いて、controller のタイムステップ（`time_step_ms`）を変えても同じファイルです。ただし、次のものはタイムステップによります（シナリオの結果がタイムステップによる所と同じです。[scenario.md](scenario.md) の「時刻」と「結果」）。
  - 成り立った待つ手順（`wait_until`、`within_ms` つきの `expect`、`expect_can`）の `end_ms` と、その後ろの手順の時刻。
  - ある手順が失敗した実行での、ほかの手順（失敗した手順より後ろの手順と、進行中だった手順）の `status`（`passed`、`unfinished`、`not_run` のどれにもなりえます）と、`start_ms`、`at_ms`、`end_ms`。失敗がわかる前に controller がどこまで先を送り、どこまで結果を見たかが、タイムステップで決まるためです。このとき、**`at_ms` が `recorded_to_ms` より後の `passed` の手順がありえます。その手順の書き込みの点は、系列にありません**（系列と `recorded_to_ms` は、タイムステップによりません）。
  - 書き込みが適用されずに終わった実行の全部。`dither` が動きのない間に出す書き込み（手順のものでない書き込み）が断られたときは、失敗する手順（その時点でまだ決まっていない最初の手順）もタイムステップによります。その書き込みが、最後の手順が決まるタイムステップより後に送る分なら、タイムステップによっては送らずに通ります（[scenario.md](scenario.md) の「手順が失敗したとき」）。
  - シナリオがまだ書いていない変数を、`from` や `around` を省いた `ramp` や `wave` で動かすときの、始まりの値（`lines[]` の `base_source` が `sample` の線の `base`）と、その動きの値。その動きが始まりの値に戻って終わるとき（`around` を省いた `sine` など、中心に戻る波形と、`pulse`）は、後ろに続く、`from` や `around` を省いた動きの `base`（`base_source` は `line`）も、同じサンプルから来るので同じように変わります。controller は、時刻 T の書き込みを、T より前の自分のタイムステップで送ります。始まりの値は、その時までに見たいちばん新しいサンプルなので、タイムステップが粗いと古いサンプルになり、1 つも見る前（T が controller の最初のタイムステップの長さ以下。タイムステップが 30 ms なら、30 ms までの時刻）なら、手順は `scenario-write`（始まりの値がない）で失敗します。タイムステップによらない結果にするには、`from` か `around` を書くか、先に `set` します。
- `incomplete` の実行と、`stop_at_ms` で終わった実行は、どこまで見たかが実時間で決まることがあるので、同じファイルになるとは限りません。

## 仮想時刻付き ECU イベント（`events[]`）

`--timeline` と一緒に `--record-events`（または要求ファイル・`serve` `intent` の `"record_events": true`）を指定すると、接続中のすべての制御エージェントが `Ecu::log()` / `control::Agent::log()` で発した構造化 ECU イベント（組み込みの J1939 アドレス獲得や `ecu.connected` の切断・再接続イベントを含み、`--record` に変数が含まれない participant の分も対象）と、Runner が確認した ECU の起動・個別停止・異常をタイムラインへ記録します。`record_events` が `false`（既定）のときは、`events` と `limits.events_*` のキーを完全に省略し、既存のタイムラインファイルとバイト単位で同一にします。

```json
{
  "at_ms": 300,
  "participant": "Engine",
  "level": "info",
  "text": "disconnected from its buses (ecu.connected false): what it sends does not leave, what the buses carry does not reach it"
}
```

| キー | 値 |
|---|---|
| `at_ms` | ECU がログに付けた仮想時刻、または Runner が結果を確認した仮想時刻（ms） |
| `participant` | ログを出した参加者または Runner が結果を確認した ECU の名前 |
| `generation` | 省略可能（`integer >= 1`、Timeline v4 専用）: `participant` の 1 始まり世代（incarnation）番号。形式 2/3・不明時・およびイベント世代を出力しないランチャーでは省略されます（現行の `vehicle_sil_launch` の出力では省略）。形式 2/3 での指定は明示的に拒否され、形式 4 のラウンドトリップで保持されます（ライフサイクルおよび数値互換は下記参照） |
| `generation_reset` | 省略可能（`integer >= 1`、Timeline v4 専用、`generation` 必須）: 未登録 peer の明示的な `ForgetPeer` 削除後に再参加した `generation: 1` を削除前の世代と区別する 1 始まりのリセット回数。`0` 時・不明時・形式 2/3（明示拒否）時・およびこのキーを出力しないランチャーでは省略されます（現行の `vehicle_sil_launch` の出力では省略）。旧入力への推測補完は行わず、形式 4 のラウンドトリップで保持されます |
| `level` | 重大度の文字列（`"info"`、`"warning"`、`"error"`） |
| `text` | イベント本文 |

- Runner は初期起動を確認した必須 ECU ごとに、実行開始の 0 ms に `Runner: ECU start confirmed` を記録します。ランチャーが起動した任意 ECU には、参加が遅れた場合も、コントローラーが最初に Running を観測した仮想時刻を使います。途中の起動も同じ文面で、成立を確認した時点の仮想時刻を使います。初回演算の時刻は `peer_generations[].first_step_ms` で確認できます。
- 固定シナリオでは、初期起動を確認した時点で成立済みの 0 ms の起動は、シナリオが 0 ms で終了しても記録します。その後のイベントは、終了を判定するステップの時刻より前のものを取り込みます。
- 個別停止が成立すると `Runner: ECU stop confirmed`、強制停止が成立すると警告 `Runner: forced ECU stop confirmed` が残ります。任意参加の ECU が予期せず終了したときは回収確認後に警告を、実行失敗の原因が ECU に確定したときはエラーを記録します。要求だけでは成立になりません。再接続で起動を重ねず、全体終了時に個別停止を補いません。子プロセスの標準出力と標準エラーは実時間のログに残ります。
- **世代付与とライフサイクルの区別:** 現行の `vehicle_sil_launch` の出力では `events[].generation` と `events[].generation_reset` の双方を省略します。形式 4 のスキーマおよび読者（Python `Timeline`・CLI・diff・TypeScript `@vehicle-sil/timeline`・タイムラインビューア・CAN リプレイ）は、これらが付与されている入力を受理・検証・ラウンドトリップ保持・表示・比較します。この形式 4 契約では、登録済み・管理対象の participant は `ForgetPeer` や同一 incarnation の ABA 再利用をまたいで履歴が保持されるため再起動・新 incarnation ごとに `generation` が単調増加し（例: `1` -> `2`）、同一 incarnation の再接続では同じ `generation` が不変のまま維持され `generation`・`generation_reset` のいずれも増分しません（`generation_reset` は省略のまま）。未登録 peer も削除なしの通常再起動では `generation` が増加し、接続中の拒否された `ForgetPeer` 呼び出しでは履歴が消えず `generation_reset` も進みません。切断後に明示的な `ForgetPeer` で削除成功した場合に限り後続の同名再参加が `generation: 1` と `1` 始まりの `generation_reset` を持ちえます（無関係な別名 `B` の削除は `A` に影響せず、`A` の削除も初参加 `B` の `generation_reset` 省略を変えません）。読者は欠省を従来扱い（`0`）とし、旧入力の推測・補完は行いません。**旧版 4 リーダー**は未知の任意キー `events[].generation_reset`（および `events[].generation` 未対応版では `events[].generation` も）を無視してエラーなく読み込めますが、イベント世代や削除前後の `gen 1` を識別できません。また再保存の挙動は層ごとに異なり、Python `Timeline.to_dict()` のようにイベント辞書を再構築する層では再シリアライズ時に未知キーが消失する一方、TypeScript `@vehicle-sil/timeline`（旧 `readTimeline()` はメモリ上の `RawTimeline` へ未知イベントキーを素通ししつつ、`buildModel()` と `diffTimelines()` が無視する）・CAN リプレイ・JSON Schema にはファイル再保存 API がありません。切断から再起動までの観測不能区間は `series[].gaps[]` に記録され、`0` と仮定せず `limits.events_dropped` とも区別されます。
- **世代番号の数値互換:** `events[].generation` と `events[].generation_reset` のいずれでも、生成側（emitter）の相互運用範囲は小数部なし JSON 整数 `1 .. 2^53 - 1`（`1 .. 9007199254740991`）であり、C++ / JSON Schema / Python / TypeScript の全層で情報損失なく往復します。各層読者の受理基準は完全一致を主張せず、既存 `peer_generations` 読者互換を維持した以下の差があります。
  - **JSON Schema（`schema/timeline.schema.json`）:** Draft-07 の `integer >= 1`（上限なし。既存 `peer_generations` 読者互換を維持し、JSON の `1.0` も Draft-07 `integer` 扱い）。`events[].generation_reset` は Draft-07 `dependencies` により `events[].generation` を必須とします。
  - **Python（`Timeline`）:** 厳密な `int >= 1`（`2^53` を含む任意精度整数を受理し、float の `1.0` と `bool` は拒否。`generation` 欠落および版 2/3 での `generation_reset` も拒否）。
  - **TypeScript（`@vehicle-sil/timeline` および CAN リプレイ）:** `events[].generation` と `events[].generation_reset` は JS 安全整数 `1 .. 2^53 - 1`（JSON の `1.0` は JS の `1` として受理、`2^53` は拒否）。一方、既存の `peer_generations[].generation` / `series[].gaps[].{from,to}_generation` 読者は後方互換のため `Number.isInteger(v) && v >= 1` を維持します（JSON の `1.0` および `2^53` を受理しますが、`>= 2^53` は IEEE-754 精度劣化域）。
- **比較と表示:** イベント比較（`diff_timelines()` / `timeline diff` / ビューアの差分）は 6 タプル `(at_ms, participant, generation, generation_reset or 0, level, text)` で一致判定し、`(at_ms, participant, generation or 0, generation_reset or 0, level, text)` で決定的に整列します。そのため削除前後の `gen 1` イベント（および `generation_reset` / `generation` の有無）は差分として報告され、欠省エントリに `generation_reset` を捏造して出力しません。既存の表示（`timeline summary`・`window`・`events`・`diff`、およびタイムラインビューア）は `generation` のみのときに `(gen N)`、`generation_reset` もあるときに `(gen N, reset R)` を participant 名の横に表示します（新しい CLI フラグやフィルター引数は追加されません）。
- イベントは仮想時刻、参加者名、記録順で整列し、失敗後の記録区間を含む `recorded_to_ms` までを保持します。同じ ECU が同時刻に停止・再起動した場合は、配列の保存順で確認できます。比較では上記の組み合わせごとに件数を数えるため、順序だけの違いは検出しません。
- ECU のステップ（`on_step()`、`every()`、`at()`、受信ハンドラー）からイベントを送出するには、`ecu.log()` に `vehicle_sil::control::EventLevel::Info`、`Warning`、`Error` のいずれかを渡します（`vehicle_sil/simulation/ecu_main.hpp` 以外の `#include` は不要です）。

```cpp
ecu.log(vehicle_sil::control::EventLevel::Info, "hit scored");
// Levels: EventLevel::Info, EventLevel::Warning, EventLevel::Error
```

## 仮想時刻付き CAN フレーム（`can_frames[]`）

`--timeline` と一緒に `--record-can`（または要求ファイル・`serve` `intent` の `"record_can": true`）を指定すると、ランチャーは `SimulationController` 上に各 `can` ネットワーク向けの受動的な受信専用 SIL Kit CAN コントローラー（`vehicle_sil_can_tap_<network>`）を接続します。受動オブザーバーは `SetBaudRate()` も `SendFrame()` も一切呼ばないため、`CanBusSimulator` のビットレート競合検知やバス調停タイミングには一切影響しません。`record_can` が `false`（既定）のときは受動 CAN コントローラーを作らず、`can_frames` と `limits.can_*` を完全に省略して既存のタイムラインファイルとバイト単位で同一にします。

```json
{
  "at_ms": 260,
  "network": "J1939_CAN",
  "id": 217056256,
  "extended": true,
  "dlc": 8,
  "data": "FFFFFF201EFFFFFF"
}
```

| キー | 値 |
|---|---|
| `at_ms` | SIL Kit の `CanFrameEvent::timestamp` の仮想時刻（ms。時刻同期 participant では直接 SIL Kit CAN の送信ステップ時刻または `CanBusSimulator` の調停完了時刻 `tx.end`、`t >= 0` 以降の非同期送信元では SIL Kit が付与したコントローラーの現在ステップ時刻。終了時に `recorded_to_ms` で切り詰めます） |
| `network` | `networks:` で定義された CAN ネットワーク名 |
| `id` | 整数の CAN 調停 ID（`extended` が `false` なら 11 ビット `0..2047`、`true` なら 29 ビット `0..536870911`） |
| `extended` | 29 ビット拡張 ID（`IDE`）なら `true`、11 ビット標準 ID なら `false` |
| `dlc` | CAN の Data Length Code（`0..15`） |
| `data` | ペイロードを大文字 16 進数文字列にしたもの（空または RTR では `""`） |
| `rtr` | 省略可能: Remote Transmission Request フレームのときだけ `true`、それ以外は省略 |
| `fd` | 省略可能: CAN FD フレームのときだけ `true`、それ以外は省略 |

- **仮想時刻の根拠と混在実行での挙動:** 根拠のある仮想時刻（直接 SIL Kit CAN での送信ステップ時刻、または `CanBusSimulator` の調停完了時刻 `tx.end`）がそのまま得られるのは、時刻同期された仮想時間 participant のフレームです。`event.timestamp < 0` で届くフレーム（たとえば `SimulationController` の初回ステップ前に届いた非同期送信元からのフレーム）には仮想時刻を捏造せず、破棄してネットワークごとに `limits.can_dropped[].untimed_dropped` で数えます。一方、仮想時刻が動き始めた後（`t >= 0`）は、SIL Kit の時刻同期された受信側（`SimulationController`）が `AddFrameHandler` を呼ぶ前に非同期・実時間の送信元（混在実行の外部ブリッジなど）からのフレームへコントローラーの現在ステップ時刻を付与します（`docs/internals/can.md` と同じ仕様です）。`--record-can` は混在実行の挙動を変えず、ステップ 0 以降にそれらのフレームを区別することはできません。
- **ECU の停止・再起動・再接続をまたぐ連続性:** `can_frames[]` と併設 `.canlog`（形式 1）はいずれも、同じ仮想時刻軸上で ECU の停止・同名再起動・再接続をまたいで受動的なバス観測仮想時刻をそのまま保持します。受動バス観測は送信元 ECU や `generation` を推測・付与しないため、必要な場合はオフラインで `peer_generations[]`・`series[].gaps[]`・（付与されている場合は）`events[].generation` と突き合わせます。
- **順序と打ち切り境界:** フレームは `(at_ms, network, 到着順)` で決定的に整列され、`recorded_to_ms`（`--record-after-fail-ms` の失敗後テールを含む）で切り詰められます。厳密な `< p` ゲートによる決定的な打ち切りはシナリオ実行（`end_ms` や、引き継ぎ時点で記録を止める `after_scenario: "pause"` を含む）に適用されます。手動の `--stop-at-ms` 実行では `stop_at_ms` 以下を包含的に記録するため、`t == stop_at_ms` に並行出力されたフレームの収録はベストエフォートになります（`--record` や `--record-events` と同じです）。`CanBusSimulator` を使わない場合、異なる ECU がまったく同じ仮想時刻に送信したフレーム同士は IPC の到着順が実行ごとに変わりえます。`CanBusSimulator` を使うと調停により時刻が直列化され決定的になります。
- **J1939 29 ビットデコード（オフライン解析・CLI）:** `Timeline.can_frames()`、`decode_j1939_id()`、および `python -S -m vehicle_sil_control timeline can` は、`extended` が `true` の生ワイヤーフレームについて DBC なしで `id` から直接 29 ビット J1939 フィールド（`priority`、`pgn`、`pgn_hex`、`sa`、`sa_hex`、`da`、`da_hex`、`da_kind`、`pdu1`）を抽出します。PDU1（`PF < 240`）では `da` / `da_hex` に宛先アドレス（`PS`）が入り、`da_kind` は `"specific"`（`DA != 0xFF`）または `"global"`（`DA == 0xFF`）になります。PDU2（`PF >= 240`）では `PS` が宛先アドレスではなく Group Extension であるため、`da` と `da_hex` は `null`（Python では `None`）、`da_kind` は `"none"` になります。`--da 0xFF` は PDU1 Global フレームのみに一致して PDU2 には一致せず、PDU2 フレームの絞り込みには `--da-kind none` を使います（[タイムラインをオフラインで解析する（`Timeline`）](control-api.md#タイムラインをオフラインで解析するtimeline)）。なお `timeline can --pgn` は生 29 ビットフレームのヘッダー PGN（TP.CM `0xEC00` や TP.DT `0xEB00` を含む）で絞り込み、シングルフレーム・BAM・RTS/CTS の再構成後オリジナル PGN で絞り込む場合は `timeline j1939 --pgn` を使います。

### バイナリ CAN リングログ（`.canlog`、形式 1）

`--record-can`（または `"record_can": true`）が有効なとき、ランチャーは時刻付き CAN フレームをすべてバイト予算付きの C++ チャンク化リングバッファ（`CanRingLog`）へ記録し、`--timeline <file>` 指定時には `timeline.json` の隣にバイナリ `.canlog` ファイルを書き出します。`timeline.json` 内のインライン `can_frames[]` はプレビューとしてネットワークあたり `10,000` フレーム（合計 `20,000`）の上限を保ちつつ、数百万フレームを JSON に展開することなく保持分全体を `.canlog` サイドカーに格納します。

- **サイドカーパスの規則（`can_log_path_for`）と原子的ステージング:** 末尾の `.json`（C++ 側では大文字・小文字を区別せず）を `.canlog` に置き換え、それ以外は末尾に `.canlog` を付けます（例: `brake.timeline.json` -> `brake.timeline.canlog`）。`--record-can` が有効なとき、ランチャーは participant を起動する前に一時プローブファイルで親ディレクトリの書き込み可能性を検証し（書き込めなければ `setup`、終了コード 3 で即座に失敗）、既存の `.canlog` は切り詰めません。実行終了時は同一ディレクトリの一意な一時ファイルへ `.canlog` を書き出し（書き出しと同時に `bytes` と `sha256` を算出）、フラッシュ・クローズ後に原子的に置き換えるため、既存のリーダーは元のファイルハンドルに固定されたまま安全に読み続けられ、`has_changed_on_disk()` で置換を検知できます。`timeline.json` も同様に一時ファイル経由で原子的に置き換えます（`/dev/null` のような非通常ファイルでは直接書き込みへフォールバック）。`--record-can` が無効なとき、ランチャーは併設 `.canlog` を開く・作成する・切り詰める・削除することを一切行いません。
- **バイト予算（`--can-max-bytes` / `"can_max_bytes"`）:** 既定値は `67,108,864` バイト（64 MiB）で、`65,536`（64 KiB）から `4,294,967,296`（4 GiB）まで指定できます。フレームは目標サイズ `65,536` バイトのチャンク内に `16 + data_len` バイトのコンパクトなリトルエンディアン形式で詰められ（8 バイト標準 CAN で 24 バイト、64 バイト CAN FD で最大 80 バイト）、既定の 64 MiB で 250 kbps / バス負荷 80% のトラフィックを 15 分以上保持します。各チャンクは C++・Python リーダーの双方で `192 + payload_size` バイト（192 バイトのチャンクヘッダー + ペイロード）として `retained_bytes` および `max_bytes` 予算に計上されます。予算を超えると最も古い確定済みチャンクから破棄され、ネットワーク別の破棄数と欠落区間が更新されます。
- **終了・失敗・停止時のフラッシュと打ち切り:** 正常終了、シナリオ失敗、タイムアウト、停止、割り込みのいずれでも `CanRingLog::close()` が未確定の末尾チャンクを確定・フラッシュして末尾フレームを失わないようにし、`timeline.json` より前に `.canlog` を原子的に置き換えます。シナリオ実行では決定的な `< p` かつ `<= recorded_to_ms` の打ち切りを適用します（ただし `after_scenario: "pause"` で引き継いだ場合は、`timeline.json` はシナリオ打ち切りを保ち、`.canlog` には実行終了までの全フレームをフラッシュします）。`stop_at_ms` に達した手動の `--stop-at-ms` 実行では `at_ns <= stop_at_ms` を含めます。
- **`timeline.json` の `can_log` メタデータ:** `--record-can` が有効かつ `.canlog` の書き出しが成功したときだけ最上位の `limits` の後に出力されます（`record_can` が `false` のときやサイドカー書き出し失敗時は省略）。ファイルパス・壁時計時刻・ランダム UUID を含まないため、出力ファイルパスが異なる同一実行もバイト単位で決定的です。

  | キー | 値 |
  |---|---|
  | `format` | バイナリ `.canlog` 形式のバージョン（`1`） |
  | `max_bytes` | 設定されたリングバッファのバイト予算 |
  | `total_frames` | 記録された時刻付き CAN フレーム総数（破棄分を含む） |
  | `retained_frames` | 併設 `.canlog` ファイルに保持されたフレーム数 |
  | `dropped_frames` | `max_bytes` 到達によりリングバッファから破棄されたフレーム数 |
  | `untimed_dropped` | SIL Kit が `event.timestamp < 0` で渡したため除外されたフレーム数 |
  | `oldest_seq`、`latest_seq` | 保持されている最古・最新フレームの 1 始まり単調増加 `frame_seq`（空なら `0`） |
  | `oldest_ms`、`latest_ms` | 保持されている最古・最新フレームの仮想時刻（ms。空なら `null`） |
  | `bytes` | この実行で書き出した併設 `.canlog` ファイルの正確なバイト数 |
  | `sha256` | この実行で書き出した併設 `.canlog` ファイルの小文字 64 桁 16 進 FIPS 180-4 SHA-256 ダイジェスト |

- **バイナリ構造（`.canlog` v1、複数バイト整数はすべてリトルエンディアン）:**
  - `0..63`: 64 バイトファイルヘッダー（`magic = "VSLCAN01"`、`format_version = 1`、`header_size = 64`、`file_flags`、`max_bytes`、`chunk_target_bytes`、`network_count`、`network_table_offset = 64`、`chunks_offset`）。
  - Network Table: `uint16 name_len` + UTF-8 ネットワーク名の列（8 バイト境界までゼロパディング）。
  - チャンク列（各チャンク先頭 8 バイト境界整列）: 192 バイトチャンクヘッダー（`magic = "CHNK"`、`codec = 0` 無圧縮・`1 = LZ4_BLOCK` と `2 = ZLIB_DEFLATE` は予約済み、`chunk_flags`、`first_seq`、`frame_count`、`payload_size`、`uncompressed_size`、IEEE `payload_crc32`、`min_at_ns`、`max_at_ns`、`net_mask`、`file_offset`、SplitMix64 512 ビット `id_bloom`、256 ビット `pgn_bloom`、256 ビット厳密 `sa_bitmap`）に続けて `payload_size` 分のフレームレコード（`int64 at_ns`、`uint32 id`、`uint16 net_idx`、`uint8 flags_dlc`、`uint8 data_len`、`uint8[data_len] data`）。
  - EOF Chunk Index Table（`chunk_count × 192` バイト）、Per-Network Drop Table（`network_count × 40` バイト: `total_frames`、`dropped_frames`、`untimed_dropped`、`dropped_from_ns`、`dropped_before_ns`）、および 64 バイトファイルフッター（`index_offset`、`drop_table_offset`、`chunk_count`、ビット `0` に `clean_close` を持つ `footer_flags`、`total_frames`、`retained_frames`、`oldest_seq`、`latest_seq`、`magic = "VSLEND01"`）。フッター書き込み前に異常終了して切り詰められたファイルでも、`CanLogReader` で直接開いた場合は先頭から健全なチャンクを順方向リカバリし `clean_close: false` として報告します。
- **サイドカー所有権検証とオフライン解析:** ファイル名が隣接しているだけでは所有権の根拠になりません。`Timeline.load(path)` および GUI サーバーは、`timeline.json` に最上位 `can_log` があるとき**だけ**併設 `.canlog` を接続します。`can_log` が省略されている場合は併設 `.canlog` を探索・オープンせず、ネイティブ共有ライブラリも読み込まないため、未記録 Run は 0 フレームを返し、従来のインライン `can_frames[]` タイムラインはそのままインライン配列を参照します。`can_log` が存在するときは、移動・コピー・共有時も必ず `*.timeline.json` と `*.canlog` をペアで扱ってください。`vehicle_sil_can_log_c`（ビルド済みツールアーカイブの `_native/` に同梱、ソースチェックアウトでは `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c` で単体ビルド可能）を介して単一のピン留め OS ファイルハンドルを開き、その同一ハンドルからファイル存在・`clean_close == true`・`bytes`・`sha256`（存在時。`RunHandle.timeline()` / `Launch.timeline()` が返す Run 帰属タイムラインでは両方必須であり、明示的なオフラインの `Timeline.load(path)` は `bytes`/`sha256` のない旧記録との互換性を維持し Run 帰属を主張しません）・保持メタデータの一致を検証し、欠落・未検証・不完全／破損・別 Run の不一致を区別したエラーで明示的に失敗します。単体の `.canlog` 直接オープン（`CanLogReader(path)` や `python -S -m vehicle_sil_control timeline can <file.canlog>`）は引き続き利用できます。`Timeline` と `python -S -m vehicle_sil_control timeline can <file>` は、数値による完全一致の ID/PGN/SA/DA フィルター（Python SDK では複数 PGN に `pgns=[...]` を指定可能）に加え、GUI `/can` や `j1939` CLI と同じ 3 ルール 16 進前方一致フィルター（`--id-prefix` / `can_id_prefix` および `--pgn-prefix` / `pgn_prefix`）、単調増加 `frame_seq` によるカーソルページング（`--after-seq`、`--before-seq`、`--direction forward|backward`。返却 `items` は常に `seq` 昇順）、チャンク走査上限付き継続カーソル（`--scan-limit-chunks`、応答に `scan_limited` と `cursor_seq`—空ページでも `has_more` が `false` になるまで継続走査します）、要求範囲の欠落通知（`requested_evicted`、録画全体の統計である `dropped_frames` とは別）、`--summary`、`--buckets <N>` を備えています（[タイムラインをオフラインで解析する（`Timeline`）](control-api.md#タイムラインをオフラインで解析するtimeline)）。

- **再構成済み J1939 メッセージと信号デコード（`timeline j1939`・ライブ `can` / `j1939`・`--codec`）:** `python -S -m vehicle_sil_control timeline j1939 <file>` は、`.canlog` または検証済み `.canlog` サイドカーを持つ `.timeline.json` から 1 メッセージ = 1 行で J1939 メッセージ（シングルフレーム・BAM・RTS/CTS）を再構成して検索します（`can_log` を持たないインライン専用 `.timeline.json` は終了コード 1 で拒否します）。`--record-can --control` 付きで起動したライブ Run に対しては、トップレベルの `python -m vehicle_sil_control can` / `j1939` コマンドが gRPC 経由で同一の照会・`--detail <FIRST_SEQ>`・`--codec`・コンパクト `--json` 契約を提供します（ライブリングでは `can --latest` も利用可）。一覧モードでは繰り返し指定可能な `--network`、再構成後オリジナル PGN の `--pgn`、`--pgn-prefix`、`--sa`、`--da`、`--da-kind`、`--transport`、`--status`、`--from-ms`/`--to-ms`（`at_ms` または RTS/CTS の `ack_at_ms` のいずれかが `[from_ms, to_ms]` に入るメッセージに一致）、複合 `(at_ns, first_seq)` カーソル（`--after-at-ns`/`--after-seq`、`--before-at-ns`/`--before-seq`、`--direction`、`--scan-limit-chunks`、`--limit`）で絞り込め、`--json` 出力では構成フレーム配列 `frames[]` を省き 16 バイト超のペイロードは `data_preview`（先頭 16 バイト）と `data_truncated: true` でコンパクト化します（`--full-data` 指定時は完全な `data` を含めます）。各行の正準ハンドル `first_seq`（`seq`）を `--detail <FIRST_SEQ>` に渡すと、完全な再構成ペイロード（`complete` 時のみ 1〜1785 バイト、それ以外は `""`）と時系列の構成生フレーム `frames[]` を取得できます。生フレームの `can` / `timeline can` と再構成の `j1939` / `timeline j1939` の双方で繰り返し可能な `--codec <NETWORK>=<FILE>`（`.dbc`/`.yaml`/`.yml`/`.json`。`--network` が 1 つだけのときはファイル名単独も可）と `--dbc-mode {auto,raw,j1939}` に対応しています（[CLI（ライブ `can` / `j1939`・オフライン `timeline can` / `timeline j1939`）](j1939-codec.md#cliライブ-can--j1939オフライン-timeline-can--timeline-j1939) および [CAN / J1939・信号デコードの 4 データソース対応表](control-api.md#can--j1939信号デコードの-4-データソース対応表)）。
- **`.canlog` の外部形式書き出し:** サーバー保持の完了済み実行はブラウザ GUI `/can` の **ASC エクスポート** パネルから書き出せるほか（[リプレイと画面間の時刻ジャンプ](gui-screens.md#リプレイと画面間の時刻ジャンプ)）、`python -S -m vehicle_sil_control timeline export <file> --format asc -o <out|->`（`.canlog` 直接、またはサイドカー検証済み `.timeline.json` の両方に対応）や標準ライブラリのみで動作する Python ライター API `vehicle_sil_control.can_export`（`export_can_log`、`iter_can_frames`、`AscWriter`、`CanFrameWriter`）で書き出せます（[CAN ログを書き出す（`can_export`）](control-api.md#can-ログを書き出すcan_export) および独自 TSV 例 [examples/can_export/export_tsv.py](../../examples/can_export/export_tsv.py)）。書き出した `.asc` ファイルは `python-can` の `ASCReader` で確認済みです（Vector CANalyzer / CANoe 実機では未確認）。

## CAN 選択通信障害（`faults[]`）

Run に 1 件以上の CAN 選択通信障害ルールが宣言されている場合（`simulation.yaml`、シナリオファイル、要求ファイル／`serve` `intent`）、または実行中にバス別 ECU ゲート変数（`ecu.bus.<net>.{connected,tx,rx}`）の `false` 区間が発生した場合、`vehicle_sil_timeline: 4` は最上位に `faults[]` 配列を含めます。障害ルールが 0 件かつバス別 ECU ゲートの `false` 区間も未発生の正常 Run では `faults` を完全に省略し、正常 Run の出力を変えません。

`can_frames[]`、`series[]`、`events[]`、`steps[]` と組み合わせることで、同一仮想時刻軸（ms）上の 4 層観測性を提供します。

1. **Command（要求）**: 指定された対象・方向・区間（`network`、`participant`、任意の `controller`、`direction`、`requested_start_ms`、任意・nullable の `requested_end_ms`）。
2. **Effective Application（実効適用）**: どこで・いつ実際に適用され、なぜ終了し、何件の配送に影響したか（`placement`、`effective_start_ms`、`effective_end_ms`、`end_reason`、`drop_counts`、`matched_controllers`）。
3. **Bus Observer View（`can_frames[]` 無改変）**: バス観測結果である `can_frames[]` は `faults[]` によって一切改変・合成されません。
4. **ECU Reaction（ECU 反応）**: 同じ仮想時刻軸上の ECU 変数遷移・ログ・シナリオ判定（`series[]`、`events[]`、`steps[]`）。

```json
{
  "index": 0,
  "placement": "can_bus_simulator",
  "network": "J1939_CAN",
  "network_kind": "can",
  "participant": "Engine",
  "controller": "J1939_CAN",
  "direction": "tx",
  "requested_start_ms": 200,
  "requested_end_ms": 800,
  "effective_start_ms": 200,
  "effective_end_ms": 800,
  "end_reason": "scheduled_end",
  "drop_counts": {
    "tx_canceled": 6,
    "rx_suppressed": 0
  },
  "matched_controllers": 1
}
```

| キー | 値 |
|---|---|
| `index` | 0 始まりの添字: `can_bus_simulator` ルール（`simulation.yaml`、シナリオ、要求ファイルの統合順）の後に、`"ecu_gate"` の各区間が連番で続く |
| `placement` | シミュレーション構成上で障害が適用された位置: `"can_bus_simulator"`（バス側 `faults` ルール）または `"ecu_gate"`（`<participant>.ecu.bus.<net>.{connected,tx,rx}` の `false` 区間） |
| `network` | 対象のネットワーク名（`<net>`。`network_names` / `--map-network` で改名されている場合はシミュレーション上のネットワーク名） |
| `network_kind` | 障害対象バスの種別: `"can"`、`"lin"`、または `"ethernet"`（版 3・版 4 では必須。旧版 2 の読込時は `"can_bus_simulator"` のみ `"can"` を補完し、`"ecu_gate"` 等は `null`/`None`） |
| `participant` | 対象の SIL Kit participant 名 |
| `controller` | 省略可能: `participant` 上の対象 SIL Kit CAN コントローラー名。`"ecu_gate"` エントリ、および `"can_bus_simulator"` ルールが `network` 上の当該 `participant` の全 CAN コントローラーに適用される場合は省略 |
| `direction` | 遮断するフレーム方向: `"tx"`、`"rx"`、または `"both"`（`"ecu_gate"` では `tx`・`rx`・`connected` に対応） |
| `requested_start_ms` | 要求された半開障害区間の開始時刻（仮想ミリ秒、0 以上の整数） |
| `requested_end_ms` | 省略可能 / nullable: 要求された半開障害区間の終了時刻（仮想ミリ秒、0 以上の整数。終端未指定の障害、および Run 終了まで `false` のままの `"ecu_gate"` 区間では `null` または省略） |
| `effective_start_ms` | 障害が実際に適用された最初の仮想時刻ステップ境界（ms）。一度も適用されなかった場合や `matched_controllers` が `0` の場合は `null` |
| `effective_end_ms` | 障害の適用が終わった仮想時刻境界（ms。予定終了・解除時刻・Run 終了時刻）。一度も適用されなかった場合は `null` |
| `end_reason` | 障害の終了理由: `"scheduled_end"`（`"can_bus_simulator"` のみ）、`"cleared"`、`"run_ended"`、または `"aborted"` |
| `drop_counts` | `{ "tx_canceled": <整数>, "rx_suppressed": <整数>, "measured"?: <真偽値> }`。format 3/4 の後方互換のため `tx_canceled` / `rx_suppressed` は常に 0 以上の整数を保持し、件数を計測できない配置（`"ecu_gate"` やシミュレータ報告欠落時のフォールバック）では `{ "tx_canceled": 0, "rx_suppressed": 0, "measured": false }` を出力します（CLI・GUI では `0` ではなく未計測として扱い、`measured` なしの旧 `"ecu_gate"` `0/0` も未計測と解釈します。`"can_bus_simulator"` の実測 `0/0` では `measured` を省略するか `true` にします） |
| `matched_controllers` | 一致したコントローラー数（`"can_bus_simulator"` の `0` は未一致を示し、`"ecu_gate"` では `1`） |

- **バス別 ECU ゲート区間（`placement: "ecu_gate"`）**: `<participant>.ecu.bus.<net>.{connected,tx,rx}` で記録された `false` 区間（`true` → `false` で開始）ごとに `"ecu_gate"` エントリが生成されます。Run 中に `false` → `true` へ戻った場合（および確認済みの意図的 ECU 停止により `ecu_stopped` 停止境界で旧ゲート区間が閉じられた場合）は `end_reason: "cleared"` で終了し、Run 終了まで `false` のまま残った場合は `requested_end_ms: null`、`effective_end_ms: recorded_to_ms`、`end_reason: "run_ended"` または `"aborted"` として記録されます。ライフサイクル付きシナリオでは、各書込が実際の世代グリッド上で反映される時刻を用いて `written` 点と `"ecu_gate"` 区間を再構成します。ゲートが一度も `false` にならなかった正常 Run では `"ecu_gate"` エントリは追加されず、`faults` 自体が省略されます。
- **Tap 配置の非対称性**: `can_frames[]` は `vehicle_sil_can_bus_simulator` で保護される受動バスオブザーバー（`vehicle_sil_can_tap_<network>`）が記録します。送信側への `"tx"` または `"both"` 遮断では送信前にフレームがキャンセルされるため、`[effective_start_ms, effective_end_ms)` の間はその送信元のフレームが `can_frames[]` に現れません。一方、受信側のみへの `"rx"` 遮断では送信側がバスへフレームを出し続けるため、受信側がフレームを破棄していても（`"can_bus_simulator"` では `drop_counts.rx_suppressed` が増えていても）`can_frames[]` にはそのフレームが記録され続けます。

## 上限

系列の点・ECU イベント・CAN フレームが多すぎるときは、**古い側を捨て、新しい側を残します**（失敗のある終わりの側は、必ず全部残ります）。

- 系列の上限は、系列ごとに 100,000 点、全部の系列を合わせて 1,000,000 点です（残る点の数の上限です）。数えるのは、`sampled` の点と、`written` のうち `ramp` と `wave` の点です。`set` の点は数えず、捨てません。
- 点の全体の上限を超えたときは、点の多い系列から順に、同じ数になるまで古い側を捨てます。
- `limits` に、上限（`points_per_series`、`points_total`）と、点を捨てた系列（`dropped[]`）があります。捨てていなければ `dropped` は空です。`sampled` の `samples` と `first_ms` は、捨てた点の分も含みます。

  | `dropped[]` のキー | 値 |
  |---|---|
  | `variable`、`source` | どの系列か |
  | `dropped` | 捨てた点の数 |
  | `dropped_from_ms` | 捨てた点のうち、いちばん古いものの時刻 |
  | `dropped_before_ms` | 捨てる対象の点（`sampled` は全部、`written` は `ramp` と `wave` の点）のうち、残ったいちばん古いものの時刻 |

- **`dropped_from_ms` から `dropped_before_ms` の手前までは、値が欠けています。** 描く道具は、この区間をまたいで点をつながないでください。`written` の系列では、`set` の点がこの区間の中や前に残ります（その時刻に送った値としては正しい）が、その点から `dropped_before_ms` までの間の `ramp` と `wave` の値はありません。
- シナリオが `availability` 条件を使うとき、`limits` には `availability_per_series`（100,000）、`availability_total`（1,000,000）、`availability_dropped[]`（破棄がなければ空）も入ります（値の点数上限とは独立です）。全体の状態遷移上限を超えたときは、保持件数の多い系列から古い遷移を捨てます。

  | `availability_dropped[]` のキー | 値 |
  |---|---|
  | `variable` | 状態遷移を捨てた変数 |
  | `dropped` | 古い側から捨てた状態遷移の数 |
  | `dropped_from_ms` | 捨てた遷移のうち最も古い仮想時刻（`dropped` が 0 のときは `null`） |
  | `dropped_before_ms` | 残った遷移のうち最も古い仮想時刻（残りが 0 件のときは `null`、`[dropped_from_ms, recorded_to_ms]` 全域が観測不能であることを表す） |

- `--record-events` / `"record_events"` が有効なとき、`limits` には `events_per_participant`（2,000）、`events_total`（5,000）、`events_dropped[]`（破棄がなければ空）も入ります。イベントの全体上限を超えたときは、保持件数の多い participant から古いイベントを捨てます。

  | `events_dropped[]` のキー | 値 |
  |---|---|
  | `participant` | イベントを捨てた participant |
  | `dropped` | タイムライン記録側の上限で古い側から捨てたイベント数 |
  | `dropped_from_ms` | 捨てたイベントのうち最も古い仮想時刻（`dropped` が 0 のときは `null`） |
  | `dropped_before_ms` | その participant で残ったイベントのうち最も古い仮想時刻（残りが 0 件または `dropped` が 0 のときは `null`） |
  | `agent_dropped` | ランチャーへ届く前に ECU の `control::Agent` 内で捨てられたイベント数（トランスポートが報告する場合。SIL Kit wire v2 では現在 `0` を報告します） |

- `--record-can` / `"record_can"` が有効なとき、`limits` には `can_frames_per_network`（10,000）、`can_frames_total`（20,000）、`can_dropped[]`（上限破棄も時刻なし破棄もなければ空）も入ります。CAN フレームの全体上限を超えたときは、保持件数の多いネットワークから古いフレームを捨てます。

  | `can_dropped[]` のキー | 値 |
  |---|---|
  | `network` | フレームを捨てた CAN ネットワーク |
  | `dropped` | タイムライン記録側の上限で古い側から捨てたフレーム数 |
  | `dropped_from_ms` | 捨てたフレームのうち最も古い仮想時刻（`dropped` が 0 のときは `null`） |
  | `dropped_before_ms` | そのネットワークで残ったフレームのうち最も古い仮想時刻（残りが 0 件または `dropped` が 0 のときは `null`） |
  | `untimed_dropped` | SIL Kit が `event.timestamp < 0` で渡したため破棄した時刻なしフレーム数（仮想時刻を捏造しません） |

- `timeline.json` 内のインライン `can_frames[]` は JSON ファイルを肥大化させないよう固定プレビュー上限（ネットワークごとに `10,000` フレーム、合計 `20,000`）を持ちます。長時間実行では併設される `.canlog` バイナリリングログ（既定 `64 MiB`、`--can-max-bytes` / `"can_max_bytes"` で最大 `4 GiB` まで変更可能）を使ってください。既定容量で 250 kbps / 80% バス負荷のトラフィックを 15 分以上保持でき、破棄が生じた場合は `can_log` と `limits.can_dropped[].dropped_before_ms` に報告されます。結果の送受信の表にも各ネットワークの J1939 フレーム数が示されます（[ネットワークの送受信](simulation-run.md#ネットワークの送受信traffic)）。

- 点だけを捨てた実行では、標準エラーの行が `[vehicle_sil_launch] timeline: <file> (without <N> older points, dropped at its limits: limits.dropped in the file)` になります。ECU イベントや CAN フレームも（またはそれらだけ）捨てたとき、あるいは時刻なし CAN フレームを破棄したときは標準エラーの行に対応する `limits.*_dropped` と件数も示し、結果に注記 `timeline-limit` が入ります。ファイルを開かなくても、欠けたことがわかります。

## 関連するドキュメント

| ドキュメント | 内容 |
|---|---|
| [simulation-run.md](simulation-run.md) | シミュレーションの実行（`run`、`test`、`serve`）、CLI の出力、`--control-metrics` |
| [scenario.md](scenario.md) | シナリオの YAML 形式、波形、揺れ、機種、手順の結果 |
| [タイムラインをオフラインで解析する（`Timeline`）](control-api.md#タイムラインをオフラインで解析するtimeline) | オフラインの `Timeline` と `diff_timelines` API（JSON のみのタイムラインは `python -S` 標準ライブラリのみ、gRPC 不要。バイナリ `.canlog` には `vehicle_sil_can_log_c` を遅延ロード） |
| [examples/launch_control/rerun_and_compare.py](../../examples/launch_control/rerun_and_compare.py) | `test --json` からの失敗 1 件再実行と R05 比較・観測署名判定（`python -S` 対応） |
| [examples/launch_control/continuous_cases.py](../../examples/launch_control/continuous_cases.py) | 終了確認・ready 判定付きの常駐 `Serve` 連続試験と CI 安全な終了コード（`python -S` 対応） |
| [examples/launch_control/parallel_and_control.py](../../examples/launch_control/parallel_and_control.py) | 固定時刻 `parallel` シナリオ（静的・動的）と `Launch` + `Control`（`sample`、`step_until`）の併用 |
| [ロジックアナライザー](gui.md#ロジックアナライザー) | ブラウザの GUI でシナリオや手動記録のタイムラインを見る |
| [simulation-events.md](simulation-events.md) | NDJSON イベント（`serve`）とランチャーの `features` 名 |
| [external-api.md](external-api.md) | スキーマ（`schema/timeline.schema.json`）と外部連携の入口 |
