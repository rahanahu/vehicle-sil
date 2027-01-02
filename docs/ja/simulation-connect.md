# バスを外につなぐ（`--connect`、`connections`）

[English](../simulation-connect.md)

このリファレンスは、`vehicle_sil_launch run --connect` の実行時の振る舞い（ブリッジの起動と停止、時間の方針、フレーム数、リンクとバスの状態、共有デバイス）と、この PC でつなげる先を調べる `vehicle_sil_launch connections` を説明します。`--connect` の構文と照合時の振る舞いは simulation-config.md の「[ネットワークを外につなぐ（`external`、`--connect`）](simulation-config.md#ネットワークを外につなぐexternal--connect)」にあります。

| 探すもの | 見る先 |
|---|---|
| `--time-policy`（`realtime` と `free`）と時間操作コマンドの規則 | [外につながる実行の時間（`--time-policy`）](#外につながる実行の時間--time-policy) |
| 外部 CAN 接続中の SIL ECU の途中起動・停止・交換 | [実行中の SIL ECU の途中起動・交換](#実行中の-sil-ecu-の途中起動交換) |
| フレーム数（`outside[]`）と `connect-nothing-received` | [外のバスとやりとりしたフレームの数](#外のバスとやりとりしたフレームの数) |
| リンク断、bus-off、フレーム落ち、ループ検知 | [リンクとバスの状態](#リンクとバスの状態) |
| 別の実行とのデバイス共有（`outside-device-shared`） | [別の実行も使っているデバイス](#別の実行も使っているデバイス) |
| つなげる先の一覧（`vehicle_sil_launch connections`）と `--json` | [つなげる先の一覧（`vehicle_sil_launch connections`）](#つなげる先の一覧vehicle_sil_launch-connections) |

`run --connect <network>=<target>` は、このリポジトリのブリッジで、ネットワークを実機のバス（Ethernet のアダプターや TAP デバイス、SocketCAN のインターフェース、Vector XL Driver Library の CAN チャンネル）につなぎます。まず、この PC で各ネットワークをどこにつなげるかを見て、出力の `--connect` の行を写します（[つなげる先の一覧](#つなげる先の一覧vehicle_sil_launch-connections)）。

```sh
vehicle_sil_launch connections simulation.yaml
vehicle_sil_launch run --speed 1 --connect "ETH_EXT=vEthernet (A)" simulation.yaml
```

先は `none` か `[<backend>:]<selector>` です。backend（`packet`、`tap`、`npcap`、`xl`、`socketcan`）はネットワークをつなぐ方式を選び、付けない先は、この OS の既定の方式を取ります（文法と表は、simulation-config.md の「[`--connect`](simulation-config.md#--connect)」）。Linux では、`--connect J1939_CAN1=can0` で CAN のネットワークを SocketCAN のインターフェース `can0` に、`--connect ETH_EXT=tap:vsil0` で Ethernet のネットワークを TAP デバイス `vsil0` につなぎます。

`--connect` は、ネットワークをこの PC のバスやアダプターにつなぎます。ほかの PC で動く ECU に `--connect` は要りません。その ECU は registry を通じてシミュレーションに参加します（[複数の PC で動かす](howto/multi-pc.md)）。

照合は、`check --connect` と同じように、ブリッジを探して `--describe` を走らせます（simulation-config.md の「[`--connect`](simulation-config.md#--connect)」）。照合が通ると、`run` は次のように進めます。

| 順 | `run` がすること |
|---|---|
| 1 | つなぐネットワークごとのブリッジを、participant `bridge.<network>` として、ファイルのネットワークの順に起動します。引数は、照合が出すコマンド（`check --json` の `networks[].outside.command`）と、`--name`、`--registry-uri`、`--start-timeout-ms`、`--stats-every-ms 1000` です。 |
| 2 | 各ブリッジが SIL Kit の中で動き出すのを、`start_timeout_ms` まで待ちます。ブリッジは実時間で動き、足並みをそろえた開始には加わりません。 |
| 3 | ファイルの participant を、`--connect` がないときと同じように起動します。 |
| 4 | シミュレーションが終わったら、ほかの `required: false` の participant と一緒に、ブリッジに止まるよう頼みます（[止め方](simulation-run.md#止め方)）。 |

ブリッジを先に起動するのは、ブリッジが加わる前に ECU が送ったフレーム（時刻 0 のアドレスの宣言など）が、外のバスに出ないためです。

ブリッジはファイルの participant ではありません。結果（`participants[]` のファイルの participant の後で、`for_network` 付き。`outside[]`）とイベント（`started`、`joined`、`ended`、ブリッジの行）には、ほかの participant と同じように出ます。ただし統計の行は別です（下記）。`--disable`、`--enable`、`--manual` にはその名前を書けません。ネットワークを SIL Kit の中だけで動かすなら、`--connect <network>=none` を渡すか、`--connect` を外します。

| ブリッジに起きたこと | `run` がすること | 指摘 |
|---|---|---|
| シミュレーションが始まる前に、起動できない、終わった、シミュレーションから抜けた（手で起動する participant を待つ間と、`--start-paused` と `--control` で最初のステップの前に止まっている間も） | それ以上は起動せず、起動したものを終わらせます。 | `connect-failed` |
| `start_timeout_ms` の間に SIL Kit の中で動き出さない | 同じです。 | `connect-failed` |
| シミュレーションの実行中に終わった（終了コード 0 でも、一時停止中でも、`--control` のない `--start-paused` の時刻 0 で止まっている間でも） | すぐにシミュレーションを中断します。 | `connect-lost` |
| シミュレーションが終わったとき、`run` が止まるよう頼む前に、もう自分で終わっていた | いつもどおり実行を終えます。 | `connect-lost` |
| ほかの理由でランチャーがシミュレーションを中止した後に、自分で終わった（中止は SIL Kit からブリッジにも届きます） | それ以上は何もしません。理由はほかの指摘が言います。 | なし（`participants[]` に終わり方があります） |

指摘の文は、ブリッジがどう終わったかと、ブリッジが理由を書いた行（`[eth-bridge]` などの札の後が `error:` か `FAIL` で始まる最後の行）を出します。強制終了されたブリッジと、そういう行を書かずに終わったブリッジでは、行を出しません（最後の行は `stopped` など、ほかのことだからです）。`run` はブリッジのプロセスを見ているので、SIL Kit につながる前に終わったブリッジは、`start_timeout_ms` を待たずに、すぐ開始を失敗にします。

実機のバスは仮想時間を待ちません。下の[外につながる実行の時間](#外につながる実行の時間--time-policy)を見てください。

## Ethernet ネットワークごとの接続先

物理 NIC と仮想 NIC の欄で既存のアダプターを選びます。一覧には利用可能なバックエンドが表示されます。Windows では名前だけで隔離の有無を判定できません。OS 側で接続先を確認し、例の名前を `connections` の出力に合わせてください。

| 物理 NIC | 仮想 NIC | Windows で ETH に接続する例 |
|---|---|---|
| なし | なし | `--connect ETH=none` で SIL Kit だけを使います。ブリッジは起動しません。 |
| Vehicle | なし | `--connect ETH=Vehicle` で同じ PC の通信も扱います。Windows の要求が物理回線に出ることがあります。 |
| なし | Lab | `--connect-virtual ETH=Lab` で物理 NIC を使わずに同じ PC のアプリをつなぎます。 |
| Vehicle | Lab | `--connect ETH=Vehicle --connect-virtual ETH=Lab` でブリッジを 1 つ起動します。Windows が SIL 宛てに Lab、物理 ECU 宛てに Vehicle を使うことを確認します。 |

Linux の仮想 NIC には既存の TAP を使います（例 `--connect-virtual ETH=tap:vsil0`）。従来の `--connect ETH=tap:vsil0` も使えます。学習表はネットワークごとに独立し、仮想 NIC だけの場合も通常の実時間ポリシーが適用されます。ネットワーク間では NIC を共用せず、必要ならゲートウェイ ECU で中継します。

併用時は両方の NIC に使用中の印を付けます。ランチャーの共有台数と `--strict` の判定は主回線が対象です。仮想 NIC だけを共用した場合はブリッジの警告を確認してください。仮想 NIC 単独ではその NIC が主回線になります。

次の実行リクエストの抜粋では、独立した 2 つのネットワークを接続しています。CLI で指定したネットワークは接続先の組全体が置き換わります。経路、フィルター、Wireshark での観測は[イーサネットのブリッジ](ethernet-bridge.md)を参照してください。

```json
{
  "connect": {
    "Control": "Vehicle",
    "Diagnostics": {"physical": "Diagnostics NIC", "virtual": "Lab"}
  }
}
```

## 外につながる実行の時間（`--time-policy`）

次のどちらかに当てはまる実行は、シミュレーションの外につながっています。

- `--connect` または `--connect-virtual` でネットワークをつなぐ（先が `none` でないもの）。
- ファイルに、有効な `role: bridge` の participant がいる（`describe: false` でも）。無効にした participant（`enabled: false`、`--disable`）は数えません。

外につながる相手は仮想時間を待たないので、こういう実行は、既定で実時間を保ちます。`--time-policy` で選びます。

| `--time-policy` | 実行の速さ | 1 以外の `--speed`、`--start-paused`、`--after-scenario pause` |
|---|---|---|
| `realtime`（既定） | 1 です。既定の最速から変更するときは、注記 `outside-speed-set` が知らせます。 | 照合のエラー `outside-real-time` です。何も起動しません（`--start-paused` は `--control` か `--stdin-commands` と一緒に使います。単独では、この照合より先に使い方の誤りで、終了コードは 4 です。`run` の `--after-scenario pause` / `after_scenario: "pause"` も同様です）。 |
| `free` | ほかの実行と同じです。`--speed`、なければ実行要求の `speed`、それもなければ最速です。 | 受け付けます。注記 `outside-not-real-time` が、実時間でないことを知らせます。 |

- 外につながっていない実行では、`--time-policy` は何もしません。
- `check`、`run`、`test` で使えます。`check` と `run` は実行要求とコマンドラインの引数を使います。`check --json` の `time_lock` に、この判断があります（[simulation-check.md](simulation-check.md#json--json)）。
- `test` は各シナリオを最速で実行しますが、ファイルに有効な `role: bridge` の participant がいるときは速さ 1 で実行します（注記 `outside-speed-set`）。このとき `test` の表の後に、注記 `test-speed-set` を全体で 1 回書きます。それでも最速で実行するなら、`--time-policy free` を付けるか、ブリッジを `--disable` します。
- `free` が変えるのは、時間を操作できるかどうかだけです。ブリッジは両方向にフレームを運び続けます。シミュレーションが止まっている間、外から来たフレームは溜まり、ECU がそれまでに送ったものは送られたままです。
- 注記は、`--strict` でも実行を失敗にしません。
- 自分で作った実時間の participant（ステップのない ECU や `role: test` の participant）は、実行を実時間に固定しません。

実行中のコマンド（標準入力、Control Server のクライアント、GUI）も、同じ選択に従います。

| コマンド | `realtime`（既定） | `free` |
|---|---|---|
| `pause`、`step`、`run_until`、1 以外の `speed`（`max` も） | 理由 `outside-real-time` で断ります。何も変わりません。 | 受け付けます。実行は、注記 `outside-time-changed` を付けて終わります。 |
| `resume`、`speed` 1 | 受け付けます（何も変わりません）。 | 受け付けます。 |
| `stop` | 受け付けます。 | 受け付けます。 |

- 答えは、シナリオがあってもなくても、どの入口からでも同じです。`serve [--once]` の `command` イベントは `accepted: false` と `reason: "outside-real-time"` になり、Control Server のクライアントには、その理由の付いた `FAILED_PRECONDITION` が返ります（[control-api.md](control-api.md) の「外につながる実行」）。`run --stdin-commands` では、断った標準入力の行は標準エラーの 1 行になります。メッセージに、どうすればよいかがあります（`--time-policy free` で始め直すか、外につながずに実行する）。
- 送る前に、`state` イベントで分かります。`realtime` では、`allowed.pause`、`allowed.step`、`allowed.run_until` が、この理由の `ok: false` になり、`allowed.speed` の `min` と `max` が 1 になります。`free` では `ok: true` で、コード `outside-not-real-time` の `caution` が付きます（[simulation-events.md](simulation-events.md) の「`state` のイベント」）。
- シナリオつきの実行（`--scenario`）も、標準入力のコマンドと Control Server のクライアントのどちらについても、この表に従います。シナリオを理由に拒否するのは、クライアントの書き込みだけです（理由 `scenario-running`。[control-api.md](control-api.md) の「シナリオの実行中」）。
- ランチャーが構成ファイルを読む前に届いたコマンドは待たされ、ファイルを読んだ後に答えが出ます。早く送っても、この規則をすり抜けません（[simulation-events.md](simulation-events.md) の「時間のコマンドを受け付ける条件」）。
- `outside-time-changed` は、実行の終わりに 1 回書きます。受け付けたコマンドのうち、シミュレーションを止めるかステップで進めるか、1 以外の速さにした最初の 1 つについて、コマンドの名前と、どこから来たかと、来たときの仮想時間を書きます（コマンドはどれも `command` イベントにあります）。`resume`、速さ 1、`--start-paused` そのものは数えません。

自分で作った実時間の participant も、シミュレーションが止まっている間、止まりません。そういう participant（`--describe` の出力にステップのない ECU や `role: test` の participant）のいる実行では、最初のそういうコマンドについて、実行の終わりに注記 `unsynchronized-time-changed` を書きます。その participant がそれ以後に送ったものと見たものは仮想時間に合わず、同じコマンドでもう一度実行しても、同じ動きになるとは限りません。`describe: false` の participant と、ファイルにないまま参加した participant は、ランチャーには分からないので、注記は出ません。

## 実行中の SIL ECU の途中起動・交換

1 本以上の外部 CAN を接続した手動実行では、既存の ECU と接続中のバスを止めずに、待機中の SIL ECU（`enabled: false` のスロット）を起動したり、個別の SIL ECU を停止したり、終了・回収済みの同名スロットを再起動したりできます。

| 項目 | 対象範囲と動作 |
|---|---|
| 実行モード | 静的シナリオなし（かつ動的シナリオの実行中でない）の手動実行、ローカル Registry（外部・ネットワーク Registry を除く）、`--time-policy realtime`（既定、実時間固定）、簡易 CAN（詳細 CAN、`faults:` による選択故障、LIN / Ethernet の外部ブリッジを除く）、ランチャー管理下で `--describe` された仮想時刻 ECU（`"autonomous-batch-start"` 対応の `ecu_main`）が対象です。`--time-policy free` ではこの方式を使えません。 |
| 接続中のバス | 接続する CAN バスの本数は固定しません。全バス参加、一部参加、別々のバスへの分担、外部 CAN と仮想 CAN の混在に対応します。生成されたブリッジ（`bridge.<network>`）は仮想時刻同期の外で運転を続け、ECU の起動・停止・再起動中も維持されます。実行中にブリッジを追加・個別停止・交換することはありません。実行中に生成ブリッジが終了すると（終了コード 0 でも）、`connect-lost` で Run 全体を中断します。 |
| 割当と検証 | 独立した別バスでの同一 CAN ID は全体一律に競合扱いせず、各バスの実効割当で確認します。途中起動では準備時と子プロセス生成直前の両方で、生成ブリッジの由来、稼働中の参加者、実効割当を再確認し、生成元不明・対象不一致・未知の稼働者は子を起動せずに拒否します。 |
| 参加成立と再起動 | 参加成立は、ランチャーが Running・ready・新しい接続と世代・Hub との一致・生存と監視義務の確定を確認した時点であり、外部での初受信・初回演算・画面応答からは推定しません。同名再起動は同世代の再接続と区別される新しい世代（`incarnation` / `connection_id`）を割り当て、旧世代向けの書き込みや停止要求は新世代へ渡さず拒否します。`initial_inputs` は一度だけ適用します。前のプロセスの回収が未確認の間は再使用を拒否します（`peer-start-reap-unconfirmed`）。 |
| 最後の仮想 ECU の停止 | 実時間固定の実行では、最後の仮想 ECU を停止すると個別操作と動的シナリオの新規受付を閉じて Run を終了します（`StopPeer` では `admin` ロールが必要で、`operator` は `admin-required` で拒否されます）。外部時間固定のない純 SIL 実行では、0 台の一時停止と再参加を維持します。 |

> [!WARNING]
> **Startの前に外部へ送信できる状態を整えてください。** 操作を開始すると、完了を確認する前にECUから外部へ送信されることがあります。起動失敗やタイムアウト時にも、既に送信された信号は取り消せません。Startは自動再送しません。対象のRun、ECUの世代と状態、回収結果、接続先での受信や動作を確認してください。

**特殊な配線や転送設計の妥当性は利用者の責任です。** 複数のチャンネルが同じ配線を共有する場合や、ECUまたは外部機器がバス間でフレームを転送する場合は、送ったフレームが元のバスへ戻らないことを事前に確認してください。異なるチャンネル番号だけではバスが独立しているとは判断できません。既存の検査で警告が出なくても、実際の配線や転送経路のすべてを確認できるわけではありません。

**待機は起動時期の指定です。** 待機から起動した診断器も、参加成立後に異常終了するとRun全体が停止します。同期に参加した後の長い初期化は、既存ECUと他のバスの通信も遅らせます。重い準備は接続前に終え、必要に応じて初期起動を選んでください。

## 外のバスとやりとりしたフレームの数

`run` は、つないだネットワークごとに、ブリッジがバスへ送ったフレームと、バスの機器から来たフレームを数えます。数はブリッジの統計の行（`stats ...`。[bridge-contract.md](bridge-contract.md#統計の行) の「統計の行」）から読みます。`--stats-every-ms 1000` で、ブリッジは動いている間もこの行を書きます（数が変わったときに 1 秒に 1 回と、止まるときに 1 回）。

| ネットワーク | `to_outside` | `from_outside` |
|---|---|---|
| Ethernet | `silkit_to_ext` | `ext_from_devices`: 送り元がこの PC でないフレーム。ブリッジの絞り込みの前に数える |
| CAN | `silkit_to_ext` | `ext_from_devices`: バスのほかのノードから来たフレーム |

- 数は結果（`outside[]`。人向けの結果の `outside:` の行、例えば `outside: ETH_EXT -> vEthernet (A) (bridge.ETH_EXT): 152 frames out, 3 from devices`）と、`serve [--once]` では実行中の `outside` イベントに出ます（[simulation-events.md](simulation-events.md#つないだネットワークの数outside) の「つないだネットワークの数（`outside`）」）。`run` と `serve [--once]` のどちらでも同じ数です。
- 普段の LAN のように、ほかの機器が同じ線にいると、`from_outside` にはその機器のフレーム（ARP など、ブリッジの絞り込みがシミュレーションに入れないもの）も数えられます。シミュレーションに入った数は、ブリッジの最後の統計の行の `ext_to_silkit` です。その場合、相手の機器が答えなくても `connect-nothing-received` は出ません。
- ブリッジが動いている間に `run` が読んだ統計の行は、ブリッジの行（`[bridge.<network>] ...`）にも `log` イベントにも出しません。ブリッジが終わったら、`run` は最後に読んだ 1 行を、ブリッジの行として 1 回だけ出します。全部の数が載ったブリッジの報告です（例えば、絞り込みで ECU に渡さなかったフレーム `filtered_from_ext`、止めるときに捨てたフレーム `ext_tx_unsent`）。ブリッジが止まるときに書いた行か、それを書かずに終わらされたなら、動いている間の最後の行です。ブリッジの `--log-dir` のファイルには全部の行があります。`run` が読めない行（例えば、これらのキーのない別の版のブリッジの行）は、ふつうの行として出します。
- 数は最後に読めた行のものです。最後の行を書かずに終わらされたブリッジ（ランチャーが止まるよう頼めなかった Windows）は、動いている間の最後の行の数になります。1 行も読めなければ、どちらも `null` です。

シミュレーションが動き、ブリッジがバスへフレームを送ったのに、実行が終わるまでにそこの機器から 1 つも来なかったら、実行は注意 `connect-nothing-received` で終わります。機器が答えないのは不具合とは限らないので、注意です（`--strict` でも失敗にしません）。実行を失敗させたブリッジ（`connect-failed`、`connect-lost`）と、数が `null` のときは出しません。Ethernet では、この PC がそのアダプターに出すフレーム（例えば、Hyper-V の `vEthernet` のアダプターに OS が出す IPv6 と ARP のフレーム）は数えないので、アダプターがフレームを受け取る限り、ケーブルが抜けていればこの注意が出ます。Windows の Npcap は、ケーブルが抜けたアダプターではフレームをすべて断ります。そのときはフレームが 1 つも送られないので、この注意も下のブリッジのヒントも出ず、警告 `outside-frames-dropped` が、1 つも送れなかったこと（`ext_tx_failures`、`silkit_to_ext=0`）を言います。ブリッジも、動いている間に、最初に送ってから 10 秒たって機器から何も来なければ警告します（[ethernet-bridge.md](ethernet-bridge.md#機器から何も来ないときのヒント) の「機器から何も来ないときのヒント」）。

```text
network 'ETH_EXT': nothing came from a device on the real bus (vEthernet (A)) before the run ended: bridge.ETH_EXT sent 152 frames there and got none from a device (frames that this computer sent do not count). If a device is meant to answer, check that it is on, its cable, and that --connect names the adapter it is on; a short run can end before a device answers
```

バスに機器をつないだ自動の試験は、シナリオ 1 つを、速さ 1 と `--strict` で走らせます。`test` は `--connect` を受けません。`test` は、実行を 1 つずつ続けて最速で走らせるためのもので、実際のバスは仮想時間を待たないためです。外につながった実行は入力が毎回違うので、結果が同じになることは約束しません（[シナリオ](scenario.md)の最初を見てください）。

```sh
vehicle_sil_launch run --scenario <scenario> --speed 1 --strict --connect <network>=<target> <file>
```

## リンクとバスの状態

走っている間、`run` はブリッジのほかの行も読みます。リンクの行（Ethernet のブリッジの `link link=up|down|unknown`、CAN のブリッジの `link bus=active|passive|bus-off|unknown`。[bridge-contract.md](bridge-contract.md#リンクの行) の「リンクの行」）と、統計の行の `key=N` のすべて（上で数える 2 つだけではありません）です。知らないキーと値は読み飛ばします。リンクの行も、ブリッジの行としては出しません。変わったときは、実行の始まりからの時間を付けたランチャーの 1 行にし、`serve [--once]` では `log` イベントにします。

```text
outside: ETH_EXT -> enp3s0: link down at 12.40 s
outside: ETH_EXT -> enp3s0: link up at 15.10 s
```

ブリッジの最初の行は、正常（`up`、`active`）なら何も言いません。`run` は、トラブルを 3 つに分けます。

| 種類 | `run` がすること | 終わりに |
|---|---|---|
| リンクやバスがしばらく落ちていて（`link=down`、`bus=bus-off`）、ブリッジは動いている | 続けます。30 秒続いたら、ブリッジが終わったときと同じに、シミュレーションを中断します。抜いたケーブルの差し直しや機器の再起動は数秒ですが、つなぐつもりの実行が、バスなしで最後まで走ってはいけないからです。 | 警告（`outside-link-down`、`outside-bus-off`。回数と合計の時間）。30 秒のときは誤り `connect-lost`（「link down for 30 s」「bus off for 30 s」） |
| つながっているが、フレームが失われた | 続けます | 起きた種類ごとの警告（下）。1 フレームでも出します |
| ブリッジが続けられない | シミュレーションを中断します | 誤り `connect-lost`（上） |

Npcap はリンクの状態を取らないので、リンクが切れても `outside-link-down` にも `connect-lost` にもならず、送れないフレームが `frames-dropped` と、終わりの `outside-frames-dropped` に出ます。

失われた種類は、統計の行の数とリンクの行から見分けます。キーの表はランチャーに 1 つだけあります。

| 所見 | 元 |
|---|---|
| `outside-frames-dropped` | 次の数のどれかが 0 でない。`ext_queue_full`、`ext_tx_failures`、`silkit_tx_failures`（どちらのブリッジも）、`ext_overruns`（Ethernet）、`overruns`、`ext_tx_dropped`、`ext_tx_unsent`、`silkit_rejected`、`ext_rejected`（CAN）。文は 0 でない数のそれぞれを挙げます。 |
| `outside-loop-suspected` | `loop_suspected` が 0 でない。Ethernet のブリッジが両側にある送信元 MAC アドレスを見つけ、それ以後、そのフレームを捨てている。 |
| `outside-bus-errors` | CAN のブリッジが `bus=passive`（error passive）を報告した。文に合計の時間と `error_frames` を書きます。 |

ほかの数（`own_tx_dropped`、`filtered_to_ext`、`filtered_from_ext`、`mac_unguarded`、`oversize`、`malformed`、`ext_checksum_incomplete`）はブリッジの失った分ではないので、所見にしません。結果には、ブリッジの書いたとおりに入ります。文は、何が起きたか、結果を信じてよいか、何を確かめるかを書きます。例: `network 'ETH_EXT' -> enp3s0: the link was down once, for 2.70 s in all. The run went on, but frames sent meanwhile did not reach the devices, ...`。この所見は、それまでに読んだものから、終わりに作ります。

`serve [--once]` では、実行の間、各 `state` イベントの `outside[]` が、ブリッジごとに同じことを伝えます（`condition` は `ok`、`interrupted`、`degraded`、`reasons` を伴います。[`state` イベント](simulation-events.md#state-のイベント)）。リンクやバスが落ちている、またはバスが bus-off の間は `interrupted`、error passive、落としたフレームや止めたループ（数が増えてから 5 秒）、実行の外のブリッジが同じデバイスを使っている間は `degraded` です。

## 別の実行も使っているデバイス

ブリッジは、開いたデバイスに印を置き、同じデバイスにいるほかの vehicle-sil のブリッジの数を報告します（`shared`。Linux では `peers` にそのプロセス ID。「[別のブリッジが使っているデバイス](bridge-contract.md#別のブリッジが使っているデバイス)」）。1 つのデバイスに 2 つの実行、あるいは前の実行の残りのブリッジがいると、フレームが混ざります。この実行の機器にもう一方向けのフレームが届き、もう一方にはこの実行のフレームが届きます。`run` は、自分の実行のブリッジを数から引くので、この実行の外のブリッジだけが数に入ります。見つけたら、実行の始まりからの時間と、Linux ではプロセス ID を付けて、1 度だけ知らせます。

```text
outside: CAN1 -> can0: also used by another vehicle-sil bridge (process 4321) at 3.10 s
```

ブリッジ自身の警告（`warning: ... is also used by another vehicle-sil bridge ...`）は、リンクの行と同じく、実行の出力には出しません。ブリッジのログファイル（`--log-dir`）には残ります。

J1939 では、2 つの実行のノードが互いのアドレスの要求にも加わります。一方の実行のノードがもう一方のノードと同じアドレスにいると、NAME が小さくないほうがアドレスを失います。NAME も同じとき（1 つの構成を 2 回実行したとき）は、後から始まったノードの要求を受けた、先にいたほうが失います。失ったノードは、その実行が終わるまで何も送りません（Cannot Claim。internals/j1939.md の「[Contention](../internals/j1939.md#contention)」）。`run` はこれを知らせません。Control API と GUI には、イベント `j1939.N.node<i>: cannot_claim at address 254` が出ます。両方を走らせるには、ノードに別のアドレスを付けるか（simulation-config.md の「[J1939 のアドレスと NAME を合わせる](simulation-config.md#j1939-のアドレスと-name-を合わせるj1939_nodes)」）、実行ごとに別のデバイスにつなぎます。

| いつ | `--strict` なし | `--strict` あり |
|---|---|---|
| ブリッジが起きた時点で、デバイスが共有されている | 実行は続きます。ECU を起こす前に、ブリッジの最初のリンクの行から `run` が言います（ログの行と `outside` の状態。待ち方は `--strict` と同じ） | `run` は ECU を起こさずに実行を終わらせます。誤り `outside-device-shared`、結果は `failed`。各ブリッジの最初のリンクの行（ブリッジのライフサイクルの前に出ます）を 2 秒まで待ちます。その間に書かなかったブリッジは、何も共有していないものとして扱います |
| シミュレーションの実行中に始まった | 実行は続きます | 3 秒続いたら、ブリッジが終わったときと同じに、`run` がシミュレーションを中断します。誤り `outside-device-shared`。別の実行が起こして、3 秒以内にまたいなくなったブリッジでは止まりません。ECU の前にやめる実行が、もう一方を巻き添えにしないためです |
| 終わりに | 警告 `outside-device-shared`。プロセス ID と、最初に見つけた時刻 | 同じ警告で、`--strict` はそれを失敗にします。`run` が止めたときは誤り |

文は、何が起きるか（両方のフレームが混ざるので、実行が機器について言うことを信じられない）と、どうするか（実行ごとに別のデバイスにつなぐ、前の実行の残りのブリッジを止める）を言います。ブリッジを新しい版へ切り替えるとき（特に Vector XL Virtual CAN ブリッジ）は、旧版のブリッジを終了して、すべてのブリッジの版と印の形式を揃えてください。

この実行の 2 つのネットワークが、チェックでは同じデバイスとして報告していなかった別の `--connect` 値なのに、実行時にブリッジが同じデバイスを報告したときは、`run` はチェックと同じ形の `connect-target-shared`（「the same device under two names」）で警告します。チェックがすでに報告した組（同じ仮想デバイス上の Vector Virtual CAN チャネルを含む）は、`run` は繰り返しません（[simulation-check.md](simulation-check.md)）。

## つなげる先の一覧（`vehicle_sil_launch connections`）

```text
vehicle_sil_launch connections [--json[=true|false]] [--network <name>] [--request <file>] [--connect <network>=<target>]... [--] <file>
```

`connections` は、ファイルの `can` と `ethernet` のネットワークごとに、この PC でどこにつなげるかを出します。ネットワークのブリッジに一覧を聞き（`vehicle_sil_ethernet_bridge --list-targets --backend <backend> --json`、`vehicle_sil_socketcan_bridge --list-targets --json`、`vehicle_sil_vector_xl_bridge --list-targets --json`）、ブリッジは `--connect` と同じように探します（`vehicle_sil_launch` の隣、次に `PATH` の絶対パスのディレクトリ）。どこにもつなぎません。SIL Kit も participant も起動せず、ブリッジはアダプターもチャンネルも開きません。ネットワークは、この OS で一覧にできる backend ごとに出します（Linux の Ethernet は `packet` と `tap`、CAN は `socketcan`。Windows は `npcap` と `xl`）。同じ種類のネットワークが 2 つあっても、backend ごとにブリッジに聞くのは 1 回です。既定の backend の先は接頭辞なし、ほかの backend の先は接頭辞つきで書くので、`--connect` の行はそのまま写せます。

- `--network <name>` は、そのネットワークだけを出します。ファイルにない名前は使い方の誤りです。
- ファイルは機種なしで読みます。どの機種もファイルのネットワークを持つからです。`--variant` は使い方の誤りです。
- `--connect <network>=<target>`（繰り返せます。`--connect=<network>=<target>` も受け付けます）は、`check` や `run` と同じ書き方で、`<network>` の `<target>` がこの PC の一覧にあり使えるかを確かめます。出すのはつなぐネットワークだけなので、ほかのブリッジは起動しません。`--request` や `--network` とも組み合わせられます。コマンドラインの `--connect` はネットワークごとに `--request` を上書きし、既知のネットワークに `<network>=none` を渡すとそのネットワークの接続を外し（`--request` の指定も打ち消し）、ブリッジを起動しません。設定ファイルにないネットワークを `--connect` で明示した場合は、`<unknown>=none` や `--network` で除外される場合も含めて、誤り `connect-network`（終了コード 1）で失敗します。
- `--request <file>` は、台の[要求ファイル](simulation-run.md#要求ファイル--request)が、この PC で使えるかを、走らせる前に確かめます。`connect` が先（`none` 以外で、`--connect` に上書きされていないもの）を書いたネットワークごとに、その先があり、使えるかを答えます。出すのは最終的に接続するネットワークだけなので、ほかのブリッジは起動しません（接続しないネットワークで Npcap の確認も出ません）。`--network` はそのネットワークだけを出し、`--request` も `--connect` もつながないネットワークなら、照らすものはありません。`connections` がファイルから読むのは `connect` だけです。ほかのキーは形を読むだけで使いません。ファイルの `connect` にあって設定ファイルにないネットワークは、`check --request` と同じく、注意 `connect-network-unused` で外します。読めない要求ファイルは使い方の誤り（終了コード 4）で、文は `check --request` と同じです。
- ファイルの誤りでは、一覧は止まりません。読めたネットワークを出し、その後に、`check` と同じファイルの誤りを出します（終了コード 1）。
- ランチャーは、各ブリッジを、`--connect` と同じく、ブリッジ自身のディレクトリで起動します（simulation-config.md の「[`--connect`](simulation-config.md#--connect)」）。

Windows で、Vector XL のブリッジが入っていないときの例です。

```text
simulation.yaml: where each network can be connected on this computer
ETH_EXT (ethernet; vehicle_sil_ethernet_bridge, npcap: Npcap version 1.80, based on libpcap version 1.10.5):
  --connect "ETH_EXT=vEthernet (A)"  up, connected; Hyper-V Virtual Ethernet Adapter; \Device\NPF_{0A1B2C3D-0000-1111-2222-333344445555}
  --connect "ETH_EXT=Ethernet 2"     up, disconnected; Intel(R) Ethernet; \Device\NPF_{4E5F6A7B-0000-1111-2222-333344445555}
  cannot be used: \Device\NPF_Loopback  (loopback: not an Ethernet adapter)
J1939_CAN1 (can; vehicle_sil_vector_xl_bridge):
  cannot list: vehicle_sil_vector_xl_bridge is neither next to vehicle_sil_launch (C:/vsil/bin) nor on PATH: build it with the Vector XL Driver Library (docs/bridges.md) and put it next to vehicle_sil_launch, or its directory on PATH [tool-missing]
BODY_LIN (lin): SIL Kit only (there is no bridge for LIN)
```

| 行 | 意味 |
|---|---|
| `<network> (<kind>; <bridge>, <backend>: <library>):` | ネットワークと、そのブリッジ、ブリッジが言う backend とライブラリーの版です。 |
| `--connect ...` | ブリッジが使える先です。引数を `check` か `run` に写します。後ろは、名前が違えば先の名前と、ブリッジがその先について言うことです。 |
| `cannot be used: <target>  (<reason>)` | ブリッジが一覧に出すが使えない先（ループバック）か、`--connect` が受けない先です。`-` で始まる名前、そのほか `connect-target` が断る値です。 |
| `cannot be connected with --connect: ...` | ネットワークの名前に `=` があるか、`--` で始まるので、`--connect` でそのネットワークを指せません。ネットワークの名前を変えます。 |
| `note: ...` | ブリッジが足すこと（ネットワークのアダプターを出さない Npcap）か、sh 向けにだけ引用した先（下）です。 |
| `cannot list: <message> [<code>]` | 一覧を作れませんでした（下の code）。 |
| `nothing listed: ...` | ブリッジがこの PC で何も出しません。 |
| `requested in <file>: --connect <network>=<target>  usable` | `--request` があるとき: 要求ファイルの先が一覧にあり、使えます。backend と名前で比べるので、`packet:enp3s0` と `enp3s0` は同じ先です。 |
| `requested in <file>: ...  not usable: <reason> [<code>]` | `--request` があるとき: 要求ファイルの先はこの PC で使えません。理由に直し方（一覧の中から選ぶか、要求ファイルを直す）を書きます。code は下です。 |
| `requested: --connect <network>=<target>  usable` | `--connect` があるとき: コマンドラインで指定した先が一覧にあり、使えます。 |
| `requested: ...  not usable: <reason> [<code>]` | `--connect` があるとき: コマンドラインで指定した先はこの PC で使えません。理由に直し方（一覧の中から選ぶか、`--connect <network>` を直す）を書きます。code は下です。 |
| `<network> (<kind>): SIL Kit only (<why>)` | そのネットワークのブリッジがありません。LIN のブリッジはありません。 |
| `<network>: its kind in the file has an error` | 何が誤りかは `check` が言います。 |

`--connect` の行の引数は、sh（bash、zsh）、PowerShell、cmd のどれでも同じに読める書き方です。ASCII の英字、数字、`_ - . : / = +` だけならそのまま、それ以外は二重引用符で囲みます。`"`、`$`、`` ` ``、`%`、`!`、引用符 `“` `”` `„`（U+201C、U+201D、U+201E。PowerShell は `"` と同じに読みます）、制御文字を含む先と、`\` が最後にあるか `"`、`$`、`` ` ``、`\` の前にある先は、全部に通じる書き方がありません。その行は sh 向け（`'...'`）に書き、`note:` の行でそう言います。

`--connect` の引数の後ろの文字は、同じ桁から始まります。引数は Ethernet ブリッジの一覧と同じく、コンソールの桁で数えて同じ幅にそろえます。日本語の Windows の接続名のような全角の文字（日本語、中国語、韓国語、全角の英数字など）は 2 桁と数えます。

### `connections --json`

```json
{
  "vehicle_sil_connections": 1,
  "vehicle_sil": "<version>",
  "file": "simulation.yaml",
  "result": "listed",
  "networks": [
    {
      "name": "ETH_EXT",
      "kind": "ethernet",
      "tool": "vehicle_sil_ethernet_bridge",
      "backend": "npcap",
      "tool_path": "C:/vsil/bin/vehicle_sil_ethernet_bridge.exe",
      "list": {
        "vehicle_sil_targets": 1,
        "tool": "vehicle_sil_ethernet_bridge",
        "backend": "npcap",
        "source": "Npcap version 1.80, based on libpcap version 1.10.5",
        "targets": [
          {
            "value": "vEthernet (A)",
            "label": "vEthernet (A)",
            "detail": "up, connected; Hyper-V Virtual Ethernet Adapter; \\Device\\NPF_{0A1B2C3D-0000-1111-2222-333344445555}",
            "usable": true,
            "reason": null,
            "in_use": false,
            "in_use_by": [],
            "in_use_count": 0,
            "ethernet": {
              "pcap_name": "\\Device\\NPF_{0A1B2C3D-0000-1111-2222-333344445555}",
              "connection": "vEthernet (A)",
              "description": "Hyper-V Virtual Ethernet Adapter",
              "up": true,
              "connected": true,
              "loopback": false,
              "wireless": false
            }
          }
        ],
        "notes": [],
        "error": null
      }
    },
    {
      "name": "J1939_CAN1",
      "kind": "can",
      "tool": "vehicle_sil_vector_xl_bridge",
      "backend": "xl",
      "tool_path": null,
      "list": {
        "vehicle_sil_targets": 1,
        "tool": "vehicle_sil_vector_xl_bridge",
        "backend": null,
        "source": null,
        "targets": [],
        "notes": [],
        "error": {
          "code": "tool-missing",
          "message": "vehicle_sil_vector_xl_bridge is neither next to vehicle_sil_launch (C:/vsil/bin) nor on PATH: build it with the Vector XL Driver Library (docs/bridges.md) and put it next to vehicle_sil_launch, or its directory on PATH"
        }
      }
    },
    {
      "name": "BODY_LIN",
      "kind": "lin",
      "tool": null,
      "backend": null,
      "tool_path": null,
      "list": null
    }
  ],
  "findings": []
}
```

| キー | 内容 |
|---|---|
| `vehicle_sil_connections` | この形の版です（1）。 |
| `vehicle_sil` | vehicle-sil の版です。 |
| `file` | 渡されたとおりのファイルです。 |
| `result` | `listed`: この PC にあるブリッジは、すべて一覧を作れました（ないブリッジ `tool-missing` は答えの一部です）。`failed`: あるブリッジが一覧を作れなかったか、ファイルに誤りがある（ネットワークの種類の誤りも）か、`--connect` が不明なネットワークを指している（`connect-network`）か、要求した先が使えません。`unreadable`: ファイルを読めません。`usage`: コマンドラインの誤りです。 |
| `request` | `--request`、`--connect`、`--connect-virtual` のいずれかがあるときだけ。`file`: 渡されたとおりの要求ファイル（`--request` を使わないときは `null`）。`connect[]`: 一覧にしたネットワークの接続先ごとに 1 つ。併用時は 2 件で、仮想側に `side: "virtual"` が付きます。`network`、書かれたとおりの `target`、`usable`（真偽値）、使えない先には `code` と `reason`（使える先は `null`）。 |
| `networks[]` | ファイルの順のネットワークです。`--network` があれば、その 1 つです。この PC で一覧にする backend ごとに 1 つずつ、続けて並びます（Linux の Ethernet は `packet` と `tap`）。 |
| `networks[].name` | ネットワークの名前です。 |
| `networks[].kind` | `can`、`ethernet`、`lin`。ファイルの種類に誤りがあれば `null` です。 |
| `networks[].tool` | ブリッジの実行ファイルです。ブリッジがないもの（`lin`）と、種類の分からないものは `null` です。 |
| `networks[].backend` | その項目の backend（`npcap`、`packet`、`tap`、`xl`、`socketcan`）です。`tool` が `null` のときは `null` です。 |
| `networks[].tool_path` | ランチャーが見つけた場所です。見つからないとき、ブリッジがないときは `null` です。 |
| `networks[].list` | ブリッジが書いたとおりの一覧で、キーはすべてそのまま渡します。形は「[デバイスの一覧](bridge-contract.md#デバイスの一覧)」です。一覧を出さないブリッジには、ランチャーが同じ形の一覧を作ります（下）。`tool` が `null` のものは `null` です。 |
| `findings` | ファイルを読めない理由、使い方の誤り、明示した `--connect` の不明なネットワークの誤り（`connect-network`）、要求ファイルの使われないネットワークの注記（`connect-network-unused`）、ファイルの誤りです（`check --json` と同じ形）。ほかは空です。 |

各接続先の `usable` は、そのインターフェース単体の利用可否です。同じ NIC を複数のネットワークで指定した場合など、組み合わせの検証には同じ引数で `vehicle_sil_launch check` を実行してください。

`usable: true` の先の `value` は、`--connect <network>=<value>` がそのまま受ける値です（プログラムは、シェルを通さずに 1 つの引数として渡します）。ブリッジが一覧にした名前の前に、`--connect` が要るときは `<backend>:` を付けます（この OS の既定でない backend、`none` や backend の語で始まる名前）。ランチャーは、ブリッジ自身の文の代わりにこの値を `value` に書きます。`--connect` が受けない先（上の `cannot be used` と `cannot be connected` の行）は、ランチャーが `usable: false` にして `reason` を入れるので、文と JSON は同じことを言います。ブリッジから一覧を受け取れないときは、ランチャーが、先なしで誤りを入れた一覧を作ります。ブリッジ自身の code（`library-missing`、`permission-denied`、`backend-unavailable`、`driver-missing`、`failed`）は、ブリッジの一覧に入って来ます。

| `error.code` | いつ |
|---|---|
| `tool-missing` | ブリッジが `vehicle_sil_launch` の隣にも `PATH` にもありません。これは答えで、失敗ではありません（終了コードは 0 のまま）。 |
| `tool-cannot-start` | ブリッジを起動できません。Windows では、起動の前に終了状態 `0xC0000135` か `0xC0000139` で終わったときも（DLL がないか、版が違います。Vector XL のブリッジには Vector XL Driver Library の `vxlapi64.dll` が要ります）。 |
| `tool-timeout` | ブリッジが 30 秒の間に終わりませんでした。 |
| `tool-bad-output` | ブリッジが、ランチャーの読める一覧を書きませんでした（ほかの vehicle-sil のブリッジ）。64 段より深い入れ子や、一覧にエラーを書かずに非 0 の終了コードまたはシグナルで終了した場合も含みます。文は、ブリッジの標準エラーの、理由を書いた行を引きます。 |

要求した先（`--request` または `--connect`）が使えないときの `code`（`request.connect[].code`）です。

| `code` | いつ |
|---|---|
| `target-not-listed` | その先の backend の一覧にない、またはその backend の一覧をこの PC では作りません。一覧の中から選びます。 |
| `target-unusable` | 一覧にありますが `usable: false` です。理由は一覧のものです。 |
| `list-failed` | そのネットワークの一覧を作れませんでした（理由に、その error code を書きます）。またはファイルでのネットワークの種類に誤りがあります。 |
| `target-bad` | この OS の、この種類のネットワークで `--connect` が受ける先ではありません（この OS にない backend を含む）。またはネットワークにブリッジがありません（LIN）。 |

| 終了コード | 場合 |
|---|---|
| 0 | この PC にあるブリッジは、すべて一覧を作れました。ないブリッジ（`tool-missing`）と、この PC にブリッジのないネットワーク（LIN、Windows 以外の CAN）は、答えの一部です。 |
| 1 | あるブリッジが一覧を作れなかった（`tool-cannot-start`、`tool-timeout`、`tool-bad-output`、ブリッジ自身の誤り）か、ファイルに誤りがあるか、`--connect` が不明なネットワークを指している（`connect-network`）か、`--request` や `--connect` で要求した先が使えません。 |
| 3 | ファイルを読めません。 |
| 4 | 使い方の誤りです。読めない要求ファイルも。 |

Linux の SocketCAN に関する補足: `connections` は現在 `down` 状態のインターフェースも選択可能（`usable: true`、`detail` に `down` を表示）として列挙しますが、`run` で実際に接続するには事前にインターフェースを起動しておく必要があります（`sudo ip link set <if> up`。[socketcan-bridge.md](socketcan-bridge.md)）。

## 関連するドキュメント

| ドキュメント | 内容 |
|---|---|
| [simulation-run.md](simulation-run.md) | `run`、`test`、`serve`、`--request`、CLI の出力と終了コード |
| [ネットワークを外につなぐ（`external`、`--connect`）](simulation-config.md#ネットワークを外につなぐexternal--connect) | 接続先の書き方、`external` の設定、`check` での確認 |
| [simulation-check.md](simulation-check.md) | `check` の出力と `connect-*` の指摘コード |
| [bridge-contract.md](bridge-contract.md) | すべてのブリッジに共通の CLI、統計行、リンク行の仕様 |
| [bridges.md](bridges.md) | Vector XL CAN ブリッジ（Windows） |
| [socketcan-bridge.md](socketcan-bridge.md) | SocketCAN ブリッジ（Linux） |
| [ethernet-bridge.md](ethernet-bridge.md) | Ethernet ブリッジ（Linux、Windows） |
| [複数の PC で動かす](howto/multi-pc.md) | `--connect` を使わずに別 PC の ECU を SIL Kit で参加させる |
