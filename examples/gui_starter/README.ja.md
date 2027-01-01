# 自分の画面のスターター（gui_starter）

[English](README.md)

GUI サーバー（`vehicle-sil-gui`）に配信させる自分の画面で、標準の `<vsil-*>` Web Components で作られています。`<vsil-slider variable="Engine.engine.throttle">` のような要素を HTML に並べると、スクリプトもビルドもなしで動きます。これをコピーして、変数の名前を自分の ECU のものに変えて使います。その手順は、ガイド [ブラウザの GUI に自分の画面を作る](../../docs/ja/howto/gui-screen.md) にあります。

> [!TIP]
> **標準 Web Components と独自 HTML/CSS の使い分け**: `<vsil-*>` 部品で要件を満たせる場合は、このスターター（`examples/gui_starter`。ビルド済みツールの `tools/current/gui_starter/` に同梱）を使ってください。`<vsil-*>` を使わず独自の HTML/CSS でスライダー・数値入力・メーター・波形・ボタンを作る場合は、`view.current_value`、`bindRange(input, { manual })` と同じ `ManualInputs` の `step` / `resume`、明示送信（`enqueue`）、モーメンタリ、非補間 `createWaveforms`、実行中リロード復帰を備えた実行可能な作例 [examples/gui_custom](../gui_custom/README.ja.md) から始めてください。`examples/gui_custom` はリポジトリ（一致するリリースタグ）にあり、`tools/current/` には同梱されていません。

| ファイル | 内容 |
|---|---|
| `index.html` | 画面です。部品と、スクリプトのためのわずかな要素が入っています。 |
| `main.js` | 部品にないことのための、短い自分のスクリプトです（表示 1 つ、ボタン 1 つ）。 |
| `style.css` | ベースライン CSS `/vsil/vehicle-sil-elements.css`（`[hidden]`、`.tabnum`、間隔、注意とエラーの区別、`forced-colors` を提供）の上に重ねる独自テーマです。 |

部品、ベースライン CSS、ライブラリはこのディレクトリにありません。画面が GUI サーバーから読み込みます（`/vsil/vehicle-sil-elements.css`、`/vsil/vehicle-sil-gui-elements.mjs`、`/vsil/vehicle-sil-gui-client.mjs`）。

この画面はマウスとキーボードで操作してください。タッチ、マルチタッチ、ペン、これらを含む複合操作は保証対象外で、操作が実行される場合もあります。押している間に実行が替わったら、いったん離して操作し直してください。独自ボタン **Throttle to 100 % (while running)** は、クリック時に現在の実行（`run.target`）へ固定して直接書込み（`throttle.write(100, { target: run.target })`）を行う実行中専用操作の例です。一時停止中は ECU 適用待ちの直接 `write()` が `run-paused` で拒否されるためボタンを無効化し、セッションの `ManualInputs` に未送信値をローカル保留して **Step** / **Resume** 時に一括送信する **Throttle** スライダー（`<vsil-slider>`。`<vsil-number>`・`<vsil-select>`・`<vsil-switch>` も同様）へ案内します。一方 `<vsil-write>` は押下時点の実行に固定したうえで `ManualInputs` のローカル保留には入らず即座に ECU キューへ登録（`variable.enqueue(value)`、`data-write-status="queued"`）し、一時停止中は次の **Step** または **Resume** で仮想時間が進んだときに適用されます。

## 実行する（最初の手順）

このディレクトリ（またはコピー先）を `--web` で `vehicle-sil-gui` に渡して起動します。

| 使うもの | コマンド |
|---|---|
| ビルド済みのツール（`tools/current`） | プロジェクトのディレクトリ（`simulation.yaml` のある場所）で `export PATH="$PWD/tools/current/bin:$PATH"` を実行し、`cp -r tools/current/gui_starter my-screen` のあと `vehicle-sil-gui --web my-screen simulation.yaml` を実行します（コピーせず試すときは `--web tools/current/gui_starter`）。 |
| リポジトリ | `/vsil/` 用のライブラリを 1 回ビルドしてから、サーバーを起動します（下のコマンド）。 |

リポジトリでは、ルートで次を実行します。

```sh
(cd gui/web && npm ci && npm run build:client)    # build/gui-client/ に、サーバーが /vsil/ で配るファイルができます
uv run vehicle-sil-gui --launcher build/<preset>/tools/launch/vehicle_sil_launch \
  --web examples/gui_starter build/<preset>/examples/ecu_main/simulation.live.yaml
```

### 画面で一連の操作を確認する

ブラウザが開き、サーバーが表示した URL（`#token=...` つき）で「My vehicle-sil screen」が表示されます。

| 流れ | 操作 | 画面に現れること |
|---|---|---|
| 開く | 表示された `#token=...` つきの URL を開く | `<vsil-status>` に `ready` と出ます。変数は実行がないため利用不可と表示され、**Throttle to 100 % (while running)** は無効（`Start a run to send a direct write.`）になります。 |
| 開始 | **Start** を押す（または **Start paused** をオンにしてから **Start** を押す） | `<vsil-status>` が仮想時間つきの `running`（一時停止開始時は `0 ms` で `paused`）になり、スライダーとライブ値が動き出します。 |
| 入力・観測（実行中） | **Throttle** スライダーを動かし、**Throttle to 100 % (while running)** を押す | つまみを離すと即時書込みされ、**Engine speed**（`<vsil-value>` と `main.js` の独自 `role="meter"` ゲージ）が変わります。独自ボタンを押すと `100` が直接書き込まれ、スライダーとゲージが追従します。 |
| 入力・観測（一時停止中） | **Pause** を押し、**Throttle** を `40` に動かしてから **Step** と **Resume** を押す | 一時停止中、**Throttle to 100 % (while running)** は無効になり、**Throttle** スライダーで **Step** / **Resume** 向けの値を設定するよう案内が出ます（押しても書込みは送られず、保留中の `40` も維持されます）。独自ゲージは一時停止時刻の有効な `view.current_value` を表示し続けます（`view.note` に一時停止中である旨が出ます）。**Step** で `40` が適用されて進み、**Resume** で再開すると直接書込みが再び有効になります。 |
| 停止 | **Stop** を押す | `<vsil-status>` に `The run was stopped by a stop request without errors` と出ます。入力は無効化され、`<vsil-value>` は終了時の値として薄く表示され、独自ライブゲージはクリアされ（`view.current_value === null` により単位なしの `—`、バー・針を非表示、`aria-valuenow` 除去）、独自ボタンのエラーも消えます。 |
| 再実行 | もう一度 **Start** を押す（または **Scenario** でシナリオを選んで **Start** を押す） | 新しい実行がライブ値で始まります。シナリオ実行では自動で終わり、`passed` / `failed` と各ステップ結果、`<vsil-timeline>` が表示されます。 |

変数は、ランチャーが Control Server を持つときに出ます。例の ECU では `Engine.engine.throttle` が `Engine.engine.speed` を動かします。

### 自分の ECU の変数 1 つに差し替える

`index.html` の `variable` 属性（および `main.js` 内の変数名）を `<Participant>.<variable>`（最初のドットで区切り。例: `Engine.engine.throttle` は participant `Engine` の `engine.throttle`）に書き換えます。自分の構成の participant 名と変数名の一覧は、[ガイドの手順 2](../../docs/ja/howto/gui-screen.md#手順-2-表示する変数の名前を調べる) で調べられます。

### 動かないときの確認点

| 症状 | 確認すること |
|---|---|
| `missing or wrong token` の警告が出る | 端末に表示された `#token=...` まで含む URL を開きます（同じポートの既存タブへ新しい `#token=...` URL を貼り付けた場合は再読込されないため、新しいタブで開くか貼り付け後に再読み込みしてください。信頼できるローカル環境のみ `--no-auth` が使えます）。 |
| 画面が真っ白・ブラウザコンソールに CSP エラー | サーバーは `script-src 'self'` を強制します。スクリプトは `main.js` のような外部ファイルに置き、インライン `<script>` や `onclick="..."` は使わず `addEventListener` で登録します。 |
| `there is no index.html in it` / `it has package.json` | `--web` には `index.html` のあるディレクトリ（フレームワーク製ならプロジェクト直下ではなくビルド後の `dist/`）を渡します。 |
| `this variable is not in the current run` や `-` のまま | `vehicle_sil_launch check --json <設定ファイル>` で `<Participant>.<variable>` の綴りを確認し、Control Server つきのランチャーを使っているか確かめます。 |

## 自分の画面にする

スターターを別のディレクトリにコピーして、そこで自分の画面を作ります。

| 使うもの | コピーするコマンド |
|---|---|
| ビルド済みのツール（`tools/current`） | `cp -r tools/current/gui_starter my-screen` |
| リポジトリ | `cp -r examples/gui_starter my-screen` |

そのうえで `--web my-screen` を付けてサーバーを起動します。渡すのは `index.html` のあるディレクトリです。配信のルール（配信するファイル、CSP、トークン）は [docs/ja/gui-custom-screen.md](../../docs/ja/gui-custom-screen.md#自分の画面のリファレンス) の「自分の画面のリファレンス」にあります。

作り方は 3 つの層で、必要なところまで使えば足ります。

| 層 | 書くもの | 読むところ |
|---|---|---|
| 部品だけ | HTML（`index.html` の要素の変数名を自分のものに）と CSS。 | 下の表 |
| 自分のスクリプト | `main.js`。部品にないこと（表示、ボタン、ルール）を書きます。部品と同じ接続を使います。 | `gui/client/README.ja.md` の「[正面の口](../../gui/client/README.ja.md#正面の口connect)」 |
| フレームワークのプロジェクト | ビルドのあるプロジェクト。部品は custom element なので、どのフレームワークのテンプレートにも書けます。 | このページの終わり |

### 部品だけ

| 要素 | すること | 属性 |
|---|---|---|
| `<vsil-status>` | 接続、実行、仮想時間、いま伝える問題 1 つ | なし |
| `<vsil-run-controls>` | Start、Stop、待たずに止める。最後の実行のファイル（最初は、サーバーを起動したときのファイル）を開始します。 | `start-paused`、`record-can`、`record-events`、`label-*` |
| `<vsil-time-controls>` | Pause、Resume、Step、Run until、速さ | `speeds`、`step-ms` |
| `<vsil-value>` | 単位つきの値。bool は `on` と `off` の文字で出ます（CSS でランプにできます）。 | `variable`、`on`、`off`、`quiet` |
| `<vsil-slider>` | 変数の範囲の数。つまみを離したときに書き込みます。 | `variable`、`quiet` |
| `<vsil-momentary>` | 押している間 `on` を書き込み、離したとき・フォーカス喪失・ページ離脱時に `off` を書き込むボタン | `variable`、`on`、`off`、`allow-while-paused`、`label`、`quiet` |
| `<vsil-write>` | 押下時の実行に固定して 1 つの値を即時キュー登録するボタン（一時停止中は次の時間進行で適用） | `variable`、`value`、`label` |
| `<vsil-scenario-select>`、`<vsil-case-select>`、`<vsil-scenario-result>` | 次の実行のシナリオとケース、その手順・パラメーター・結果 | なし |
| `<vsil-timeline>` | シナリオの実行の時間の軸。中に置いた `<vehicle-sil-timeline>` に出します（なければ 1 つ足します）。その属性（`compact`、`hide`、`lang`）は自分で決めます。要素のスクリプトはページが読みます: `<script src="/timeline/vehicle-sil-timeline.js">` | なし |

変数は `<participant>.<variable>` と書き、最初のドットで切ります（`Engine.engine.throttle` は、participant `Engine` の変数 `engine.throttle`）。自分の ECU の名前を調べるには、ガイドの「手順 2: 表示する変数の名前を調べる」を見てください。名前が違うと、部品が `this variable is not in the current run: check the names (ECU and variable)` と言います。部品の一覧と、部品が守ること（接続、マークアップ、CSS を当てる `data-*` 属性）は、[gui/client/README.ja.md](../../gui/client/README.ja.md#部品custom-element) の「部品（custom element）」にあります。

### 自分のスクリプト

`main.js` では `const session = document.querySelector('vsil-session')` で親を取得します。部品と同じ `session.front`、`session.draft`、`session.speedPreference` を使用できます。

| `main.js` の中 | 見せること |
|---|---|
| `watch(client.variable('Engine.engine.speed'), fn)` | `view.current_value` で直接駆動するアクセシブルな独自ゲージ（`role="meter"`）。`0` / `false` や確認済み一時停止中の値（`view.note` 付き）を有効値として保持し、`view.current_value === null` で数値・単位・バー・針・`aria-valuenow` をすべてクリアします（`view.value` は履歴表示専用、`view.display_value` は入力欄同期専用）。 |
| `watch([client.status, throttle], renderFloor)` + `throttle.write(100, { target: run.target })` | 実行中専用の直接操作。一時停止中や未実行時はスライダー案内付きで無効化し、現在の実行（`run.target`）へ固定して書き込み、停止・切替時に古いエラーを消し、`ActionError`（`outcome` は `refused` か `unknown`）を扱います。 |

設定ファイルの選択には同じ親の中に `<vsil-config-select>` を置きます。独自のボタンで同じ設定を使うには `session.draft.check()` と `session.draft.start()` を使います。

### ネットワークを外につなぐ

構成ファイルの `can` か `ethernet` のネットワークを実機のバスにつなぐには、`<vsil-connect network="<network>">`（次の実行でつなぐ先。最初は SIL Kit だけで、GUI サーバーの PC の先の一覧は開いたときにだけ取ります）と `<vsil-outside>`（実行中、つないだネットワーク）を足します。ネットワークの名前は構成ファイルのものなので、スターターにはどちらも置いていません。GUI では速さを省略すると速さ 1 になります。`document.querySelector('vsil-session').speedPreference.setPreferred(2)` で開始時の速さを指定できます。外部機器は実時間で動き続けるため、選んだタイミングと通信量に対応できるか確認してください。一時停止やステップ送りも使うには、ドラフトの `time_policy` を `'free'` にします。試験台の要求ファイルを次の実行に読み込む方法と、保存する方法は、[ガイド](../../docs/ja/howto/gui-screen.md#ネットワークを外につなぐ任意) の「ネットワークを外につなぐ（任意）」にあります。

### フレームワークのプロジェクト

ライブラリは、型つきの npm のパッケージ（`.tgz`）としても配っています（部品も入っています）。自分のプロジェクトで、GUI サーバーと同じ版を `npm install @vehicle-sil/gui-client@<version>`（または `npm install <その .tgz>`）でインストールして、`@vehicle-sil/gui-client` として import します。依存はありません。

| 入手元 | 場所 |
|---|---|
| ビルド済みのツール（`tools/current`） | `tools/current/client/vehicle-sil-gui-client-<version>.tgz` |
| Releases のページ | 同じファイル |
| npm のレジストリ | 同じファイル（`@vehicle-sil/gui-client`） |
| リポジトリ | `gui/web` で `npm run pack:client` を実行します。`build/gui-client/vehicle-sil-gui-client-<version>.tgz` ができます。 |

```ts
import '@vehicle-sil/gui-client/elements'; // 部品を定義します。テンプレートに <vsil-slider ...> と書けます
import { ActionError, watch } from '@vehicle-sil/gui-client';

const client = document.querySelector('vsil-session')!.front;
watch([client.variable('Engine.engine.speed')], (view) => console.log(view.text, view.unit));
try {
  await client.variable('Engine.engine.throttle').write(60);
} catch (error) {
  if (error instanceof ActionError) console.log(error.code, error.message, error.outcome);
}
```

- `npm run pack:client` はこの例と以下の Vanilla `ts` の例を、作ったパッケージの型で検査します（`nodenext` と `bundler` の両方）。さらに `npm run verify:consumers` は以下の Angular の例も `ngc`（`strictTemplates: true`）で検査します。いずれも型だけを検査し、呼び出しは実行しません。
- 正面の口だけで、一時停止開始（`waitUntil: 'ready'` が手動の待機ループなしでステップ 0 の一時停止と変数一覧の完了を待ちます）、入力のキュー登録、ステップ、出力の観測、再開、一時停止、停止、再実行ができます（`session.front` を使用します）:

```ts
import { ActionError } from '@vehicle-sil/gui-client';

import '@vehicle-sil/gui-client/elements';
const front = document.querySelector('vsil-session')!.front;
await front.synced();
let run: Awaited<ReturnType<typeof front.run.start>> | undefined;
let unsubscribe = () => {};
try {
  run = await front.run.start({ start_paused: true }, { waitUntil: 'ready', timeoutMs: 30_000 });
  unsubscribe = run.variable('Engine.engine.speed').subscribe((view) => console.log(view.text, view.unit));
  const queued = await run.variable('Engine.engine.throttle').enqueue(60); // ECU キューへの到達で解決します
  await run.time.step(100); // 100 ms 進んで、再び一時停止したときに解決します
  await queued.applied();
  await run.time.resume();
  await run.time.pause(); // 好きなときにまた一時停止できます。`resume()` で続けます
} catch (error) {
  if (error instanceof ActionError) console.log(error.code, error.message, error.outcome);
  else throw error;
} finally {
  unsubscribe();
  await run?.stop().catch(() => undefined); // 実行を残しません
}
```

- `front.clock` の `sim_ms` は仮想時間（ms）で、実行の前は `null` です（型は `number | null`）。表示する前に `null` を確かめます。
- シナリオを再生するには、起動時のファイルの隣のシナリオから 1 つ選び（別の設定ファイルには `scenarios()` に `{ file }` を渡し、`run.start` にも同じ `file` を渡します）、`run.done()` で実行の終わりを待ちます。シナリオのある実行は書き込みを断る（`scenario-running`）ので、この例は何も書きません:

```ts
import '@vehicle-sil/gui-client/elements';
const front = document.querySelector('vsil-session')!.front;
await front.synced();
const [scenario] = await front.scenarios(); // なければ一覧は空です
if (scenario) {
  const run = await front.run.start({ scenario: scenario.path });
  const result = await run.done({ timeoutMs: 600_000 });
  console.log(result.ok, result.message);
}
```

- `Readable` を Angular の signal にするには、注入コンテキストで購読し、コンポーネントが消えるとき（`DestroyRef`）に購読をやめます。

```ts
import { DestroyRef, inject, signal } from '@angular/core';
import type { Readable } from '@vehicle-sil/gui-client';

/** `Readable` に追従する Angular の signal です（注入コンテキストで呼びます）。 */
export function readableSignal<T>(readable: Readable<T>) {
  const destroyRef = inject(DestroyRef); // 先に取ります。注入コンテキストの外では投げるので、購読の前に分かります
  const state = signal(readable.get());
  destroyRef.onDestroy(readable.subscribe((value) => state.set(value)));
  return state.asReadonly();
}
```

- どの状態も `Readable` です。`get()` と `subscribe(fn)` を持つ、読み取り専用の値です。自分のフレームワークの状態（React の `useSyncExternalStore`、Vue の `ref`、Svelte のストア、Angular の signal など）にするには、`subscribe` で変換します（上の signal が一例です。パッケージ自体にフレームワークのコードはありません）。
- Vite などのバンドラー環境で `<vsil-*>` のベースライン CSS を使うときは、`@vehicle-sil/gui-client/elements` と合わせて `@vehicle-sil/gui-client/elements.css` を import します。
- 開発サーバー（Vite など）で接続したまま開発するには、`vite.config.ts` の `server.proxy` に `@vehicle-sil/gui-client/vite` の `vehicleSilViteProxy()` を渡し、[docs/ja/gui-custom-screen.md](../../docs/ja/gui-custom-screen.md#開発サーバーを使う) の「開発サーバーを使う」を見てください。
