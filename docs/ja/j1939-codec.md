# J1939 の型付きメッセージ（Codec）

[English](../j1939-codec.md)

PG の信号を YAML で定義して C++ の型を生成し、信号を値として読み書きする方法と、定義のキーと生成される型の API の一覧です。API はまだ変わることがあります。

YAML で定義すると、ビルドのときに C++ の型ができます。アプリはビット位置やスケーリングを書かずに、信号を値として読み書きします。送受信はこれまでどおりノードとコンポーネント（`PeriodicSender`、`Monitor` など）が行い、Codec はバイト列との変換だけを受け持ちます。

| したいこと | 使うもの | 節 |
|---|---|---|
| 定義から型を生成してリンクする | `vehicle_sil_add_j1939_codec()` | [CMake に組み込む](#cmake-に組み込む) |
| メッセージと信号を定義する | YAML のキー | [定義の書き方](#定義の書き方) |
| 信号の位置を数える | `start_bit`、`byte_order` | [ビットの位置](#ビットの位置) |
| Error や Not Available のような値を定義する | `indicators`、`special_values` | [特別な値（`indicators`）](#特別な値indicators) |
| 信号のないビットの値を決める | `fill` | [未使用のビットの埋め値（`fill`）](#未使用のビットの埋め値fill) |
| 信号を読み書きする | `Signal`、`EnumSignal` | [信号の API（`vehicle_sil/j1939/codec.hpp`）](#信号の-apivehicle_silj1939codechpp) |
| 型でメッセージを送受信する | `codec::attach_sender`、`codec::on_message` など | [ノードで使う（`vehicle_sil/j1939/codec_node.hpp`）](#ノードで使うvehicle_silj1939codec_nodehpp) |
| 境界値と特別な値をテストする | `set_raw()`、`for_each_signal` | [テストで使う](#テストで使う) |
| 生成器を使わずに型を書く | `codec::MessageType` | [手で書く型](#手で書く型) |
| 実行時に CAN／J1939 トレースをデコードする | 拡張 YAML・DBC・Python SDK・GUI REST API | [ランタイム信号デコード（YAML・DBC・Python SDK・GUI REST API）](#ランタイム信号デコードyamldbcpython-sdkgui-rest-api) |

[examples/j1939/ecu_pair/ecu_pair.hpp](../../examples/j1939/ecu_pair/ecu_pair.hpp) の `install_engine()` の一部です（`node` はノード、`engine` はモデル）。メッセージの定義は、同じディレクトリの `ecu_pair_messages.yaml` です。

```cpp
    codec::attach_sender<EngineStatus>(node, 20ms, [&engine](EngineStatus& m) {
        m.speed.set(engine.rpm);
        m.state.set(engine.rpm > 0 ? EngineStatus::State::running : EngineStatus::State::stopped);
    });
    codec::on_message<SpeedRequest>(node, [&engine](const SpeedRequest& m) {
        if (const auto rpm = m.speed.value()) // not when the cab sends "not available"
        {
            engine.requested = static_cast<std::uint16_t>(*rpm);
        }
    });
```

YAML で定義して使う、単独で動く例は [examples/typed_messages](../../examples/typed_messages) です。

## CMake に組み込む

`engine_messages` と `my_ecu` は、自分のターゲットの名前に置き換えます。リポジトリでの使い方は [examples/typed_messages/CMakeLists.txt](../../examples/typed_messages/CMakeLists.txt) にあります。

```cmake
vehicle_sil_add_j1939_codec(engine_messages engine_messages.yaml)   # engine_messages.hpp ができる
target_link_libraries(my_ecu PRIVATE engine_messages)
```

`vehicle_sil_add_j1939_codec(<target> <definition.yaml>...)` は、次のことをします。

| 項目 | 内容 |
|---|---|
| 生成するもの | 定義ごとのヘッダーを、ビルドのときに生成します。 |
| ヘッダーの名前 | `<ファイル名から最後の拡張子を除いたもの>.hpp` です（`engine.v2.yaml` なら `engine.v2.hpp`）。 |
| `<target>` | 生成したヘッダーを include パスに置く INTERFACE ライブラリで、`vehicle_sil::j1939_codec` をリンクします。 |
| 作り直すとき | 定義か生成器を変えると、ヘッダーを作り直します。 |
| 生成したヘッダーの include | `vehicle_sil/j1939/codec.hpp` だけです。 |

生成には Python 3.11 以上と PyYAML が必要です（この関数を呼んだときだけ）。使う Python は次の順に決まります（[依存ライブラリ](dependencies.md)）。

1. vehicle-sil を最上位のプロジェクトとしてビルドするときは、`uv sync` で作ったリポジトリの `.venv`
2. それがなければ、`find_package(Python3)` で見つかる Python

生成器は、次のコマンドで直接実行することもできます。

```sh
tools/j1939_codegen/j1939_codegen.py <definition.yaml> -o <header>
```

## 定義の書き方

`vehicle_sil_add_j1939_codec()` に渡せる、1 つの定義ファイルの全体です（先頭行に `# yaml-language-server: $schema=<schema/codec.schema.json へのパス>` を書くと [schema/codec.schema.json](../../schema/codec.schema.json) でエディター補完と検証が効きます）。

```yaml
vehicle_sil_codec: 1
namespace: engine::messages        # 生成する型の名前空間
indicators: j1939                  # 特別な値のプロファイル（全体の既定。書かなければ none）
messages:
  - name: EngineStatus
    comment: Engine -> all, every 20 ms.
    proprietary_b: 0x10            # PGN 0xFF10
    priority: 6
    signals:
      - name: speed
        start_bit: 0
        length: 16
        scale: 0.125               # 1/8 とも書ける
        unit: rpm
      - name: state
        start_bit: 16
        length: 2
        values: {stopped: 0, running: 1}
```

### ファイルの最上位

| キー | 意味 |
|---|---|
| `vehicle_sil_codec` | 必須の形式バージョンヘッダー: 整数 `1`（`j1939_codegen.py`、`vehicle_sil_control`、GUI `/api/can-codecs`、[schema/codec.schema.json](../../schema/codec.schema.json) で必須）。無印の旧ファイルは `python3 -m vehicle_sil_control migrate-check` を案内して拒否 |
| `namespace` | 生成する型の名前空間（`vehicle_sil_add_j1939_codec()` / `j1939_codegen.py` では必須。デコード専用ファイルでは省略可 — `null` ではなくキーごと省略） |
| `messages` | メッセージの並び |
| `indicators` | 全体の既定の、特別な値のプロファイル |
| `indicator_profiles` | プロファイルの定義 |
| `fill` | 全体の既定の埋め値（1 バイト） |

### メッセージ

| キー | 意味 |
|---|---|
| `name` | 型の名前（C++ の識別子） |
| `pgn` | PGN（18 ビット。PDU1 は下位 8 ビットが 0） |
| `proprietary_a` | Proprietary A（`{}` で PGN 0xEF00、`{data_page: 1}` で 0x1EF00。`proprietary_a: null` も `{}` の略記として受理）。PDU1 なので、送信するときに宛先を指定する |
| `proprietary_b` | Proprietary B のグループ拡張（`0x10` で PGN 0xFF10、`{group_extension: 0x10, data_page: 1}` で 0x1FF10） |
| `priority` | 優先度 0〜7（既定 6）。`codec::send()` と `codec::attach_sender()` はこの優先度で送信する |
| `length` | バイト数 1〜1785（既定 8）。9 以上はトランスポートプロトコルで送信する |
| `fill` | 信号のないビットの値。1 バイトの値（各バイトに使う）か、メッセージの長さのバイト列（既定はファイルの `fill`、それもなければ 0xFF） |
| `indicators` | このメッセージの信号の、特別な値のプロファイル（既定はファイルの `indicators`）。下の「特別な値」 |
| `selector` | 同じ PGN の別のメッセージと区別する定数のフィールド（`{start_bit, length, value}`、`byte_order` も可） |
| `signals` | 信号の並び（なくてもよい） |
| `comment` | 型のコメントになる |

`pgn`、`proprietary_a`、`proprietary_b` のどれか 1 つを書きます。

### 信号

| キー | 意味 |
|---|---|
| `name` | メンバーの名前（C++ の識別子） |
| `start_bit`、`length` | 位置と長さ（1〜64 ビット。下の「ビットの位置」） |
| `byte_order` | `little`（既定）か `big` |
| `signed` | `true` で 2 の補数（既定 `false`） |
| `scale`、`offset` | 物理値 = raw × `scale` + `offset`（既定 1 と 0、`scale` は 0 以外の有限値で負の数も可）。有限な数のほかに `"1/8"`、`"-1/8"`、`"1e-3"` のような正確な 10 進／分数文字列も書ける（先頭ゼロ付き `"010"` や前後の空白は不可。境界計算前に正確な有理数として評価する） |
| `min`、`max` | 物理値の有効範囲。raw の有効範囲は、物理値が `[min, max]` の内側に収まる raw 値に狭まる（`scale < 0` のときは `min` が raw の上限、`max` が raw の下限を狭める） |
| `unit` | 単位（文字列） |
| `indicators` | この信号の、特別な値のプロファイル（既定はメッセージの `indicators`）。下の「特別な値」 |
| `special_values` | この信号だけの特別な値（名前と値。書き方はプロファイルの `values` と同じ）。継承したプロファイルを置き換える |
| `not_available`、`error` | `special_values` の `not_available`、`error` の短い書き方 |
| `values` | 名前と raw 値の列挙で、scoped enum の型を作る（unsigned だけ。`scale`、`offset`、`min`、`max`、`unit`、`signed` とは併用できない。物理スケーリングされた数値信号に状態ラベルを付けたい場合は `special_values` を使う） |
| `spn` | SPN の番号（読む人のための値。Codec は使わない） |
| `comment` | メンバーのコメントになる |

### 生成器が確認すること

生成器は次のことを確認し、違反があれば行番号か場所を示して失敗します。

| 対象 | 確認すること |
|---|---|
| 信号の位置 | 信号がメッセージに収まり、信号どうしとセレクターが重ならない。 |
| 名前 | C++ の識別子（キーワードと予約された名前を除く）で、互いに重ならない。 |
| 同じ PGN のメッセージ | 1 つの定義ファイルの中に複数あれば、すべてがセレクターを持ち、その位置が同じで値が違う（1 つのフレームが複数の型で decode されないように）。 |
| キー | 知らないキーと重複したキーがない。 |
| 特別な値 | 信号のビットに収まり、互いに重ならず、有効範囲の内側にない（下の「特別な値」）。 |

アンカー（`&name`）、エイリアス（`*name`）、マージキー（`<<`）、明示タグ（`!!str` 等）は拒否されるため、各項目を書き下してください。オーサリング用の JSON Schema は [schema/codec.schema.json](../../schema/codec.schema.json) です（`# yaml-language-server: $schema=<codec.schema.json へのパス>`）。

### 使えない名前

生成する型が使う名前は、信号の名前とメッセージの名前に使えません。

| 名前 | 信号の名前 | メッセージの名前 |
|---|---|---|
| `encode`、`decode`、`bytes`、`for_each_signal`、`kPgn`、`kPriority`、`kLength`、`kFill`、`Signals`、`Selector`、`output_bytes`、`input_bytes`、`visitor`、`Visitor`、`kFillBytes` | 使えない | 使えない |
| 信号の定義のメンバー `layout`、`name`、`unit`、`spn`、`enumerators`、`enumerator_names`、`special_values` | 使えない | 使える |
| メッセージ自身の名前 | 使えない | — |

生成したコードは `std` と `vehicle_sil` を `::` から書くので、それ以外の名前（`std`、`data`、`size_t` など）は使えます。

`vehicle_sil::spy::Spy::watch<M>()` で見張るメッセージは、`count`、`last_ms`、`period_ms`、`size`、`invalid`、`stale`、`stale_count`、`state` という名前の信号も持てません（ほかの変数の名前になるため。そういう信号があると `watch()` がビルドできません）。[j1939-guide.md](j1939-guide.md#受信だけをする-participant) の「受信だけをする participant」を見てください。

### YAML の値の読み方

Codec YAML ファイルは、vehicle-sil 共通の YAML 1.2 Core 入力契約（`vehicle_sil_codec: 1`、[yaml-input-contract.md](yaml-input-contract.md)、[schema/codec.schema.json](../../schema/codec.schema.json) で検証）に従います。

| 書いたもの | 読み方 |
|---|---|
| `on`、`off`、`yes`、`no` | 文字列です（列挙の名前に使えます）。真偽値は `true`/`false`（`True`/`False`/`TRUE`/`FALSE`）のみです。 |
| 整数 | 10 進（先頭に `0` を付けない）と小文字の 16 進（`0x`）だけです。 |
| `010`、`0o10`、`0b100`、`1_000`、`0X1F`、`-0x10`、`1:10`、`.nan`、`.inf` | エラーです（`yaml-number-spelling` または整数・数値エラー）。 |
| アンカー／エイリアス（`&`/`*`）、マージキー（`<<`）、明示タグ、`%YAML 1.1`、複数ドキュメント（`---`） | エラーです。 |
| 省略可能フィールドの `null` | エラーです（`namespace`、`selector`、`sa`、`da`、`unit`、`indicator_profiles` はキーごと省略してください）。`proprietary_a: null` のみ `{}` の略記として受理します。 |
| `scale`、`offset`、`min`、`max` | 元の 10 進・分数表記から厳密な有理数として解釈します（有限の `double` に収まらない数は `yaml-number-range` エラー。64 bit の raw・enum・selector 整数は原文から厳密精度を保ちます）。 |

### ビットの位置

位置はメッセージの先頭から数えます。バイト n のビット b（b = 0 が最下位）が位置 n × 8 + b です。

| `byte_order` | `start_bit` が指すもの | 残りのビットの並び |
|---|---|---|
| `little` | 最下位ビットの位置 | 上位のビットは位置を 1 つずつ増やした所にある（バイトの上位へ、続いて次のバイトへ） |
| `big` | 最上位ビットの位置 | 下位のビットはバイトの中で位置を 1 つずつ減らし、バイトのビット 0 の次は次のバイトのビット 7（DBC ファイルの Motorola と同じ数え方） |

1 から数える「バイト n、ビット m」の書き方なら、`start_bit` = (n − 1) × 8 + (m − 1) です。

### 特別な値（`indicators`）

特別な値は、raw 値の一部に「Error」「Not Available」「校正中」のような意味を持たせるものです。特別な値は信号ごとに決まり、Codec 全体で予約する値はありません。特別な値のない信号では、すべてのビットパターンが値です。

特別な値は、名前と raw 値（1 つか範囲）の組です。

| 項目 | ルール |
|---|---|
| 名前 | 小文字、数字、`_` で書きます。 |
| `error`、`not_available` という名前 | 状態 `Error`、`NotAvailable` になります。 |
| それ以外の名前 | 状態 `Special` になり、`special()` で名前を引けます。 |
| 値 | raw 値で書きます。 |
| signed の信号の値 | 負の数でも、ビットパターンでも書けます（8 ビットの signed で `-1` と `0xFF` は同じ値）。 |
| 範囲 `[first, last]` | raw 値で `first <= last` です（signed で符号をまたぐ範囲は、2 つの特別な値に分けます）。 |
| 列挙の値 | 特別な値と重ねられません。 |

送信する値は、`set_special(名前)` が書く値です。`not_available` なら、新しいメッセージの初期値にもなります。

| 書き方 | 送信する値 |
|---|---|
| 値が 1 つ | その値 |
| 範囲 | 範囲の最初の値 |
| `{range: [first, last], send: v}` | `v` |

組み込みの `j1939` の `not_available` は、`send` で全ビット 1 を送信します。範囲で書いた `not_available` で同じく全ビット 1 を送信するときは、`send` を書きます。

有効範囲（`raw_min`〜`raw_max`）は、端にある特別な値の分だけ狭まります。このため、物理値を設定して特別な値になることはありません。有効範囲の内側に特別な値があればエラーなので、`min` と `max` で外します。

列挙の信号では、特別な値でも列挙子でもない値はすべて `Undefined` です（列挙には範囲がないので、`OutOfRange` にはなりません）。

#### プロファイル

特別な値の組に名前を付けたものがプロファイルです。`indicator_profiles` に一度定義し、名前で選びます。定義ファイルの最上位に書く部分です。

```yaml
indicator_profiles:
  vendor:                                  # 名前は自由
    - when: {length: 8, signed: false}     # この規則は 8 ビットの unsigned の信号に
      values: {sensor_error: 0xFE, not_available: 0xFF}
    - when: {length: 16, signed: false}
      values:
        sensor_error: [0xFE00, 0xFEFF]     # 範囲
        not_available: {range: [0xFF00, 0xFFFF], send: 0xFFFF}   # 全ビット 1 を送る（既定は 0xFF00）
    - when: {length: 16, signed: true}
      values: {sensor_error: -32768}       # signed は負の数でも書ける（0x8000 と同じ）
  calibration:                             # 規則が 1 つなら、並びにしなくてよい
    when: {length: 8, signed: false}
    values: {calibrating: 0, not_available: 0xFF}
```

プロファイルは規則の並びです。

| 項目 | ルール |
|---|---|
| 規則が持つもの | `values`（特別な値）と、任意の `when` です。 |
| `when` | `length`（長さか長さの並び）と `signed`（true か false）で、規則を適用する信号を限定します。 |
| 信号に使う規則 | `when` が合う最初の規則です。 |
| `when` のない規則 | どの信号にも合います（値が信号のビットに入らない、または有効範囲の内側に来る信号があればエラー）。 |
| 組み込みのプロファイル | `none`（特別な値なし）と `j1939`（下の表）です。 |
| ファイルで `j1939` を定義したとき | 組み込みのものを置き換えます。 |
| `none` | 定義できません。 |

ファイルやメッセージ全体に適用するプロファイルでは、規則ごとに `length` と `signed` を書くのが安全です。signed の信号では `0xFF` が −1 になり、有効範囲の内側に来るためです。

#### 継承と上書き

信号の特別な値は、次の順に最初に見つかったもので決まります。継承元と継承先の特別な値は混ぜず、見つかったもので丸ごと置き換えます。どの信号がどの特別な値を持つかは、生成のときに決まります。

1. 信号の `special_values`（と `not_available`、`error`）
2. 信号の `indicators`
3. メッセージの `indicators`
4. ファイルの `indicators`
5. どれもなければ `none`

既定は `none` です。J1939 の特別な値は `indicators: j1939` を書いたときだけ使います（Proprietary B のメッセージに、意図せず J1939 の解釈が適用されないように）。`indicators: none` は、上の階層の指定を打ち消します。

選んだプロファイルに、信号の長さと符号に合う規則がないときの扱いは、選んだ場所で変わります。

| プロファイルを選んだ場所 | 合う規則がないとき |
|---|---|
| 信号の `indicators` | エラーです。 |
| メッセージかファイル（信号は継承する） | その信号は特別な値を持ちません。 |
| メッセージかファイルで、ファイルで定義したプロファイルが、継承する信号のどれにも合わない | エラーです（`when` の書き間違いで、すべての信号から特別な値が黙って消えないように）。 |

- 全体に `j1939` を指定しても、1 ビットのフラグや 12 ビットの値は値のままです。
- 組み込みの `j1939` は、どの信号にも合わないときのエラーの対象外です（表示灯やフラグだけのファイルにも `indicators: j1939` を書けます）。
- 生成器のエラーメッセージは、特別な値の名前、値（16 進）、どこで選んだプロファイルか（例: `profile vendor of the file`）を示します。

#### 組み込みの `j1939` プロファイル

| 信号 | 有効 | `parameter_specific` | `reserved` | `error` | `not_available`（送信する値） |
|---|---|---|---|---|---|
| 8 ビット unsigned | 0x00〜0xFA | 0xFB | 0xFC〜0xFD | 0xFE | 0xFF |
| 16 ビット unsigned | 0x0000〜0xFAFF | 0xFB00〜0xFBFF | 0xFC00〜0xFDFF | 0xFE00〜0xFEFF（0xFE00） | 0xFF00〜0xFFFF（0xFFFF） |
| 32 ビット unsigned | 0x00000000〜0xFAFFFFFF | 0xFB000000〜0xFBFFFFFF | 0xFC000000〜0xFDFFFFFF | 0xFE000000〜0xFEFFFFFF（0xFE000000） | 0xFF000000〜0xFFFFFFFF（0xFFFFFFFF） |
| 2 ビット unsigned | 0、1 | — | — | 2 | 3 |

ほかの長さ（1 ビット、3〜7 ビット、24 ビット、64 ビットなど）と signed の信号には規則がありません。規格での扱いを確認していない長さに、推測した規則は適用しません。必要なときは、ファイルで `j1939` を定義し直すか、信号に `special_values` を書きます。

表の値は広く使われている慣行に合わせたもので、規格の本文とは照合していません（末尾の「規格との一致」）。

#### 標準の J1939 と Proprietary B の使い分け

| ファイルの内容 | 書き方 |
|---|---|
| 標準の PG を定義するファイル | 最上位に `indicators: j1939` を 1 行書き、値域や意味が決まっている SPN は、信号の `min`、`max`、`special_values` で上書きします。 |
| Proprietary B だけのファイル（独自の特別な値なし） | 何も書きません（すべてのビットパターンが値です）。 |
| Proprietary B だけのファイル（メーカー独自の特別な値あり） | プロファイルを 1 つ定義してファイルかメッセージの `indicators` で選び、例外の信号だけに `indicators` か `special_values` を書きます。 |
| 1 つのファイルに混ぜるとき | ファイルの `indicators` をよく使う方にし、もう一方のメッセージに `indicators` を書きます。 |

信号の `special_values` は、継承したプロファイルを丸ごと置き換えます（足し合わせません）。標準の信号で 1 つの値だけを変えるときも、残したい値を一緒に書きます。

2 ビットの信号では、標準の 2 ビット状態信号でエラーや無効値が通常の値として扱われないよう、組み込みの `j1939` プロファイルは既定で `2` を `error`、`3` を `not_available` としています。TSC1 や XBR のような 2 ビットのコマンド信号では、その信号で上書きします。`0..3` のすべてが有効なコマンド値なら `indicators: none` を書き、`3` が「指定なし（何もしない）」であれば信号に `not_available: 3` を書きます（継承した 2 ビットの規則が置き換わり、`0..2` が通常の値になります）。

メッセージの `signals` の 1 つです。

```yaml
# 8 ビットの標準の信号で、0xFB（parameter_specific）を独自の意味にする
- name: coolant_level
  start_bit: 0
  length: 8
  special_values: {level_unknown: 0xFB, reserved: [0xFC, 0xFD], error: 0xFE, not_available: 0xFF}
```

1 つの定義ファイルの全体です。

```yaml
# 数百の信号を持つ Proprietary B のファイル
vehicle_sil_codec: 1
namespace: vendor::messages
indicators: vendor                 # 全部の信号に
fill: 0x00                         # 全部のメッセージの未使用のビット
indicator_profiles:
  vendor:
    - when: {length: 8, signed: false}
      values: {sensor_error: 0xFE, not_available: 0xFF}
    - when: {length: 16, signed: false}
      values: {sensor_error: [0xFE00, 0xFEFF], not_available: {range: [0xFF00, 0xFFFF], send: 0xFFFF}}
messages:
  - name: Pressures
    proprietary_b: 0x40
    signals:
      - {name: p1, start_bit: 0, length: 8, scale: 0.5, unit: kPa}
      - {name: p2, start_bit: 8, length: 8, scale: 0.5, unit: kPa}
      - {name: raw_count, start_bit: 16, length: 16, indicators: none}            # すべての値を使う
      - {name: level, start_bit: 32, length: 8, special_values: {calibrating: 0}} # この信号だけ別
  - name: Debug
    proprietary_b: 0x41
    indicators: none                                                               # このメッセージは特別な値なし
    signals:
      - {name: word, start_bit: 0, length: 32}
```

### 未使用のビットの埋め値（`fill`）

信号もセレクターもないビットを埋める値です。特別な値とは別のもので、信号の値は変えません。

| 書く場所 | 書けるもの |
|---|---|
| ファイルの `fill` | 1 バイトの値で、全メッセージの既定になります。 |
| メッセージの `fill` | ファイルの既定を上書きします。 |
| メッセージの `fill`（バイト列） | 長さぶんのバイト列（`[0xFF, 0x00, ...]`）で、ビットパターンを指定できます。 |
| どれもないとき | 0xFF です。 |

### Windows のマクロと名前の衝突

`<windows.h>` を `NOMINMAX` なしで include すると、`min` と `max` のマクロが `Signal::min()` の呼び出しを壊します（`(S::min)()` と書くか、`NOMINMAX` を定義します）。同じ理由で、`ERROR`、`IN`、`OUT` など Windows のマクロと同じ名前は避けます。

## 生成される型

「定義の書き方」の最初の定義から、次の形の型ができます。要点だけを示したもので、このままではコンパイルできません（`...` は省いた部分。実際のコードは名前を `::std::`、`::vehicle_sil::` から書きます）。

```cpp
struct EngineStatus
{
    static constexpr j1939::Pgn kPgn{0xFF10u};
    static constexpr j1939::Priority kPriority = 6;
    static constexpr std::size_t kLength = 8;
    static constexpr std::uint8_t kFill = 0xFF;
    enum class State : std::uint8_t { stopped = 0, running = 1 };
    struct Signals { struct speed { static constexpr codec::SignalLayout layout{...}; ... }; ... };

    codec::Signal<Signals::speed> speed;
    codec::EnumSignal<Signals::state, State> state;

    std::size_t encode(std::span<std::uint8_t> output_bytes) const;     // kLength バイトを書く
    static std::optional<EngineStatus> decode(std::span<const std::uint8_t> input_bytes);
    std::array<std::uint8_t, kLength> bytes() const;
    template <typename Visitor> void for_each_signal(Visitor&& visitor); // 各信号で visitor(signal)（const 版もある）
    friend bool operator==(const EngineStatus&, const EngineStatus&) = default;
};
```

| 項目 | 動作 |
|---|---|
| 新しいメッセージの信号 | Not Available です（`not_available` のない信号は raw 0）。 |
| `encode(out)` | 信号のないビットを `kFill`（バイト列の埋め値では `kFillBytes`）にして `kLength` バイトを書き、`kLength` を返します。 |
| `encode(out)` で `out` が短いとき | `std::length_error` です。 |
| `decode(data)` | `data` が `kLength` より短いか、セレクターの値が違えば空を返します（長い分は無視します）。 |
| 状態とメモリ | 型は状態を持たず、`encode` と `decode` はメモリを確保しません。 |
| `Signal` と `EnumSignal` | 数値や列挙に暗黙に変換されず、数値も代入できません。 |
| `values` のある信号の列挙型の名前 | 信号の名前を `PascalCase` にしたものです。`_` で区切り、各部分の最初の文字を大文字にして、残りは書いたままにします（`state` は `State`、`gear_state` は `GearState`）。列挙子は `values` に書いた名前のままです。型はメッセージの型の中に宣言されます（`EngineStatus::State`）。 |
| 信号ごとに 1 つの列挙型 | `values` のある信号は、それぞれ自分の列挙型を持ちます。2 つの信号の `values` が同じでも同じです。型は別々で、互いに変換されません。 |
| 列挙型の名前の衝突 | ほかの信号の名前、ほかの列挙型、メッセージの名前、生成される型が使う名前と同じだと、生成器が失敗します（[使えない名前](#使えない名前)）。信号の名前を変えてください。 |

たとえば `EngineStatus` 内の信号 `engine_state` は `EngineStatus::EngineState` を生成します。

```yaml
# Definition inside message EngineStatus
- name: engine_state
  start_bit: 16
  length: 2
  values: { stopped: 0, running: 1 }
```

```cpp
EngineStatus msg;
msg.engine_state.set(EngineStatus::EngineState::running);
if (msg.engine_state.value() == EngineStatus::EngineState::running) {
    // ...
}
```

### 信号の API（`vehicle_sil/j1939/codec.hpp`）

| | 意味 |
|---|---|
| `state()` | 信号の状態（下の表）。判定は特別な値が先で、それから範囲か列挙子 |
| `special()` | 持っている特別な値の名前（`std::optional<std::string_view>`）。特別な値でなければ空 |
| `value()` | `Valid` のときだけ値（`Signal` は物理値の `std::optional<double>`、`EnumSignal` は列挙）。それ以外は空 |
| `value_or(x)` | `value()` が空なら `x` |
| `set(physical)` | 物理値を最も近い raw 値にする（下の表） |
| `set(enumerator)` | `EnumSignal` の値 |
| `raw()` | raw 値（signed の信号は符号付き）。特別な値、範囲外、未定義の値でも、受信した raw 値はそのまま残る |
| `set_raw(raw)` | 信号のビットに入る値なら何でも設定でき、特別な値の制限を受けない。入らなければ `std::out_of_range` |
| `bits()` | メッセージの中のビット列（unsigned） |
| `set_special(name)` | 特別な値をその名前で設定する（送信する値を書く）。その名前の特別な値がなければ `std::invalid_argument` |
| `set_not_available()`、`set_error()` | `set_special("not_available")`、`set_special("error")`（その送信する値を書く）。その特別な値がない信号ではコンパイルエラー |
| `has_special(name)`、`specials` | 名前の特別な値があるか（constexpr）、特別な値の定義の配列（`SpecialValue`: `name`、`first`、`last`、`send`） |
| `enumerator_names` | 定義順の `codec::Enumerator`（`name`、`value`）の constexpr 配列（`EnumSignal` と `Signals::<信号>::enumerator_names`。`enumerator_names` のない手書き `Spec` では空） |
| `min()`、`max()`、`resolution()`、`to_physical(raw)` | 有効な物理値の範囲（`scale < 0` でも `min() <= max()`）、raw 1 あたりの変化幅 `|scale|`（正の値）、raw から物理値（`Signal` だけ。`resolution()` は constexpr） |
| `raw_min`、`raw_max`、`lowest_raw()`、`highest_raw()` | 有効な raw 値の範囲（`EnumSignal` では最小と最大の列挙子）と、ビットに入る raw 値の範囲 |
| `layout`、`name`、`unit`、`spn` | 定義（constexpr） |

| `state()` | なるとき |
|---|---|
| `Valid` | 値として読めるとき |
| `Error`、`NotAvailable` | その名前の特別な値のとき |
| `Special` | そのほかの名前の特別な値のとき |
| `OutOfRange` | `Signal` で、特別な値でなく有効範囲の外のとき |
| `Undefined` | `EnumSignal` で、特別な値でもどの列挙子でもない値のとき |

| `set(physical)` に渡した値 | 設定される値 | 戻り値 |
|---|---|---|
| 有効範囲の中の物理値 | 最も近い raw 値（ちょうど半分は 0 から遠い方） | `true` |
| 丸めた値が有効範囲の外 | 近い端 | `false` |
| 64 ビットの信号で、`double` にすると端と同じになる値 | 端 | `true` |
| NaN | Not Available（Not Available のない信号は変えない） | `false` |

受信した値は、状態で分けて読みます。特別な値でも範囲外でも、`raw()` は受信した値をそのまま返します（範囲で定義した特別な値なら、範囲の中のどの値だったかまでわかります）。

断片です（`m` は受信した型付きメッセージ、`use`、`log`、`detail` は利用者のもの）。特別な値の名前を読む動く例は [examples/typed_messages/main.cpp](../../examples/typed_messages/main.cpp) にあります。

```cpp
if (const auto v = m.speed.value()) {
    use(*v);                                        // 物理値
} else if (const auto name = m.speed.special()) {
    log(*name, m.speed.raw());                      // 例: "sensor_error", 0xFE42
    // 範囲の先頭からの差（下位のバイトに詳細を載せる独自の特別な値など）
    for (const auto& s : decltype(m.speed)::specials) {
        if (s.name == *name) { detail = m.speed.raw() - s.first; }
    }
} else {
    log("out of range", m.speed.raw());             // 範囲外（列挙の信号では Undefined）
}
```

物理値は `double` で計算します。raw × scale を `double` に丸めてから offset を足すので、コンパイラーや最適化が掛け算と足し算を 1 回の丸めにまとめることはありません。そのため、IEEE の倍精度で計算する環境（x86-64 の SSE、AArch64 など）ではどこでも同じ値になります（拡張精度の x87 で計算する 32 ビットの x86 は対象外です）。53 ビットを超える raw 値の物理値は丸められます（raw 値は正確です）。

## ノードで使う（`vehicle_sil/j1939/codec_node.hpp`）

| 関数 | 意味 |
|---|---|
| `codec::attach_sender<M>(node, period, fill, options)` | `PeriodicSender` を付け、送信のたびに新しい `M` を作り、`fill(M&)` で信号を設定して送信する |
| `codec::encoder<M>(fill)` | 同じことをする `PeriodicSender::Encoder`（自分で `PeriodicSender` を作るとき。`max_length` は `M::kLength` 以上にする） |
| `codec::on_message<M>(node, handler)` | `M` の PGN を受信して、decode できたものだけを `handler(const M&)` か `handler(const M&, const Message&)` に渡す（戻り値の `HandlerId` で解除する） |
| `codec::send(node, message, destination, when_busy)` | `node.send(M::kPgn, message.bytes(), destination, M::kPriority, when_busy)`（`when_busy` の既定は `WhenBusy::Fail`） |
| `codec::decode<M>(message)` | `message.pgn` が `M::kPgn` のときだけ `M::decode(message.data)`（ほかは空）。いろいろな PGN が来る所（`Exchange` の `match` など）で使う |

`codec::attach_sender` には、次のルールがあります。

| 項目 | ルール |
|---|---|
| 新しい `M` の信号 | Not Available のある信号は Not Available、ない信号は raw 0 です。 |
| 優先度 | `M::kPriority` で送信します。 |
| `options.priority` | 既定値（6）のままか `M::kPriority` にします（違えば `std::invalid_argument`）。 |
| バッファ | `M::kLength` 以上にします。 |

そのほかの使い方です。

| 場面 | 書き方 |
|---|---|
| `on_message<M>` が渡さないもの（短いもの、セレクターの違うもの）を見る | `node.on_message()` と `M::decode()` を使います。 |
| `Monitor` の最新の受信を読む | `M::decode(monitor.data())` で読みます（まだ受信していなければ空）。 |
| `Monitor` で、同じ PGN に別の型が載る | `MonitorOptions::accept` で `codec::decode<M>(message)` が値を返すものだけにします。 |
| `Requester` の応答を読む | `M::decode(result.data)` で読みます。 |
| 同じ PGN の複数の型（Proprietary A をセレクターで分けたもの） | 型ごとに `on_message<M>` を登録します。 |

`fill` とハンドラは、ほかのハンドラと同じくステップの中で呼ばれます。投げた例外は `Network` を失敗状態にします。

## テストで使う

| 確認したいもの | 方法 |
|---|---|
| 境界値と特別な値 | `set_raw()`、`set_special()` で作り、`state()`、`special()`、`value()`、`raw()` で確認します。 |
| 範囲と特別な値の定義 | 範囲は `raw_min`、`raw_max`、`min()`、`max()`、特別な値は `specials` で引けます。 |
| メッセージのすべての信号 | `for_each_signal` で、同じ確認をすべての信号にできます。 |
| 壊れたメッセージ（短い、セレクターが違う） | `M::decode()` が空を返します。 |

`tests/j1939/test_j1939_codec.cpp` は、`for_each_signal` を使って、16 ビット以下の信号のすべての raw 値で encode と decode の往復を確認しています。

## 手で書く型

生成器を使わずに、同じ形の型を C++ で書けます。`codec::MessageType` の要件を満たし、`encode`、`decode`、`bytes` は `codec::encode_message`、`codec::decode_message`、`codec::message_bytes` に任せます。

| 書くもの | 要件 |
|---|---|
| メッセージの型 | `kPgn`、`kPriority`、`kLength`、`kFill` か `kFillBytes`、`for_each_signal`、`encode`、`decode` を持ちます。 |
| `kFill` と `kFillBytes` | どちらか一方だけを持ちます（`kFillBytes` は `std::array<std::uint8_t, kLength>`）。 |
| 信号の `Spec` | `layout`、`name`、`unit`（と、任意で `spn`、`special_values`、列挙なら `enumerators` および任意の `enumerator_names`）を持つ型です。 |

| 確認の時点 | 確認すること |
|---|---|
| コンパイルのとき | 有効範囲、特別な値の範囲と送信する値、列挙の値が信号のビットに収まること、信号がメッセージの長さに収まること |
| 確認しない（生成器のルールに合わせて書く） | 特別な値と有効範囲の重なり、同じ PGN の型の区別 |

## ランタイム信号デコード（YAML・DBC・Python SDK・GUI REST API）

コンパイル時の C++ コード生成に加え、`vehicle-sil` はシナリオの `expect_can` アサーション（[CAN・J1939 のアサーション（`codecs`、`expect_can`）](scenario.md#canj1939-のアサーションcodecsexpect_can)）で使われ、`vehicle_sil_can_log_c` C ABI（v5 以降）、Python SDK（`vehicle_sil_control`）、GUI サーバー REST API（`/api/can-codecs*`）からも利用できる C++ ランタイム CAN／J1939 信号デコーダ（`vehicle_sil::can_codec`）を備えています。

### ランタイムデコード向け拡張 Codec YAML

[yaml-input-contract.md](yaml-input-contract.md) および [schema/codec.schema.json](../../schema/codec.schema.json) に準拠した `vehicle_sil_codec: 1` の C++ コード生成用 YAML をそのまま読み込めるほか（`j1939_codegen.py`・Python SDK／CLI／GUI・`vehicle_sil_launch` シナリオで共通利用できるよう、常に `vehicle_sil_codec: 1` を記述してください）、次の拡張キーを利用できます。

| キー | 対象 | 意味 |
|---|---|---|
| `namespace` | ファイル最上位 | ランタイムデコード専用 YAML では省略可（`j1939_codegen.py` では引き続き必須）。 |
| `can_id` | メッセージ | 生 CAN フレーム ID（`extended: false` では `0..0x7FF`、`extended: true` では `0..0x1FFFFFFF`）。`pgn`／`proprietary_a`／`proprietary_b`・`sa`・`da` とは排他。 |
| `extended` | メッセージ（`can_id`） | `false`（既定、11 ビット標準）または `true`（29 ビット拡張）。`0x7FF` を超える値は `extended: true` が必須。 |
| `sa`、`da` | メッセージ（J1939） | 任意の 8 ビット送信元／宛先アドレスフィルタ（`0..0xFF`）。省略時は任意アドレスに一致。`da` は PDU1 PGN（`PF < 0xF0`）のみ指定可。 |
| `scale` | 信号 | 有限かつ 0 以外の数値（`-0.5` や `"-1/2"` などの負値を含む）。`scale < 0` のとき `min`／`max` は `raw_max`／`raw_min` を逆向きに狭める。 |

- 生 CAN フレーム行には `can_id` 定義のみが適用されます（標準／拡張フラグと ID 数値の完全一致）。
- 再構成済み J1939 メッセージ行には PGN 定義（`pgn`／`proprietary_a`／`proprietary_b`、および任意の `sa`・`da`・ペイロード `selector`）のみが適用され、9〜1785 バイトの J1939 TP ペイロードもデコードします。転送中・欠落・中断の転送は転送状態のみを返し、物理値は出力しません。
- 定義は**ネットワーク（バス）単位**で登録します。同一バスの同一行に複数定義が成立し得る場合は登録時に原子的にエラーとなり、両方のファイル名と定義名を表示します。生 CAN（`can_id`）定義と J1939（`pgn`）定義は同じバス上で共存できます。

### DBC 変換と制限

Vector `.dbc` ファイルは、`vehicle_sil_launch` がシナリオの `expect_can` アサーション向けに読み込む際は C++（`vehicle_sil::can_codec`）で直接パースされ（Python 不要）、Python 入口（`dbc_to_codec_json()`／`dbc_file_to_codec_json()` または `POST /api/can-codecs/register`）では同じ分類・エラー規則で正準 JSON 形式へ変換します。

- **標準ライブラリのみ**: DBC 変換は Python 3.11 以上の標準ライブラリだけで動作します（`python -S` 対応）。
- **文字コード**: `.dbc` ファイルは UTF-8（BOM 付き可）を読み取り、UTF-8 でない場合は Windows-1252（`cp1252`）へフォールバックします。
- **ビット配置とスケール**: `@1` は `"little"`（Intel）、`@0` は `"big"`（Motorola、`codec.hpp` と 1:1 対応）に対応します。`[0|0]` は範囲未指定として扱い、負の `scale` にも対応します。`VAL_`、`CM_`、`BA_ "SPN"` も引き継ぎます。
- **Raw と J1939 の切替（`mode`）**: `"auto"`（既定）では既定で Raw `can_id` 定義を出力し、`BA_ "ProtocolType" "J1939"` またはメッセージごとの `BA_ "VFrameFormat" BO_ <id> 3` が付いた 29 ビットメッセージは J1939 定義として出力します（SA `0xFE`/`0xFF` と PDU1 の DA `0xFE`/`0xFF` はワイルドカード扱い）。`"raw"` または `"j1939"` で明示指定もできます。
- **マルチプレクス・浮動小数点信号未対応**: DBC マルチプレクス（`M`、`m0`、`m1`、`m0M`、およびトップレベルの `SG_MUL_VAL_` レコード）と IEEE-754 浮動小数点・未対応値型（`SIG_VALTYPE_` の `0` 以外、例: `1` float・`2` double）はファイル名・行番号・メッセージ名・信号名付きで明示的に拒否します。`SIG_VALTYPE_` 宣言は改行をまたぐ記述や同一行の前後宣言も含めて厳密に解析し、有効な整数型 `0` のみを受理し、構文不正・途中切れ・`:` や `;` の欠落した `SIG_VALTYPE_` は黙殺せずファイル名・行番号付きで拒否します。Vector CANdb++／`cantools` が出力する `BS_:` 前の `NS_ :` シンボル宣言ブロック（`SG_MUL_VAL_` や `SIG_VALTYPE_` の予約語列挙を含む）、コメント（`CM_`）、引用符内文字列、未知キーワード（`EV_`、`CAT_`、`SIG_GROUP_` 等）、および識別子の部分文字列（`MY_SIG_VALTYPE_`、`SIG_VALTYPE_2` 等）は誤拒否しません。識別値でレイアウトが分かれるメッセージは YAML の `selector` で別メッセージ定義に分けて記述してください。

### 正準 JSON 契約（`schema_version: 1`）

C++ ランタイム（`vehicle_sil::can_codec`）は、JavaScript クライアントでの IEEE-754 53 ビット丸めを防ぐため、**64 ビット整数フィールドを文字列**（`raw`、`raw_min`、`raw_max`、`special_values[*].first/last/send`、`enumerators[*].value`、`selector.value`）として入出力します。

```json
{
  "schema_version": 1,
  "source_name": "engine.yaml",
  "messages": [
    {
      "name": "EngineSpeed",
      "kind": "j1939",
      "pgn": 61444,
      "sa": 0,
      "length": 8,
      "comment": "",
      "signals": [
        {
          "name": "speed",
          "start_bit": 24,
          "length": 16,
          "byte_order": "little",
          "signed": false,
          "kind": "numeric",
          "scale": 0.125,
          "offset": 0.0,
          "raw_min": "0",
          "raw_max": "64255",
          "unit": "rpm",
          "comment": "",
          "spn": 190
        }
      ]
    }
  ]
}
```

### Python SDK（`vehicle_sil_control`）

`CanCodecRegistry`、`dbc_to_codec_json`、`yaml_to_codec_json` は `vehicle_sil_control` から遅延エクスポートされます（インポート時は `python -S` 安全・gRPC 依存なし。PyYAML は YAML 解析時のみ遅延インポートします）。

```python
from vehicle_sil_control import CanCodecRegistry

with CanCodecRegistry() as codecs:
    codecs.register_dbc("CAN1", "vehicle.dbc")
    codecs.register_yaml("J1939_CAN", "engine.yaml")
    raw_result = codecs.decode_raw(
        network="CAN1", can_id=0x100, extended=False, data="4006000000000000"
    )
    j1939_result = codecs.decode_j1939(
        network="J1939_CAN", pgn=0xF004, sa=0x00, status="complete", data="0000004006000000"
    )
```

補助メソッド `decode_frame(item)`、`decode_j1939_message(item)`、`decode_summary_batch(items, *, max_signals=6, stringified=False)` には `CanLogReader`、`Control`、`Timeline` が返す行辞書をそのまま渡せます。

`decode_frame()` や `decode_summary_batch()`（`"kind": "raw"`）へ Python の生 CAN フレーム辞書を手動で渡す場合は、次の正準形式に従ってください。

- `network`: 空でない `str` の CAN ネットワーク名。
- `id` **または** `can_id`: `int` の CAN ID（`extended` が `False` なら `0..0x7FF`、`True` なら `0..0x1FFFFFFF`）。`id` と `can_id` は**どちらか一方だけ**を指定してください（両方同時には指定しない）。
- `extended`: Python の `bool`（29 ビット拡張は `True`、11 ビット標準は `False`、既定 `False`）。整数や truthy 値ではなく必ず `bool` を指定してください。
- `rtr`: Python の `bool`（リモートフレームは `True`、既定 `False`）。必ず `bool` を指定してください。
- `data`: `bytes`、`bytearray`、`memoryview`、または 16 進 `str`（最大 64 バイト、既定 `b""`）。
- `kind`（`decode_summary_batch()` のみ）: 生 CAN フレームは `"raw"`、再構成済み J1939 メッセージは `"j1939"`。

### CLI（ライブ `can` / `j1939`・オフライン `timeline can` / `timeline j1939`）

実行中の Control Server（`--record-can --control`）へ遅延インポートの gRPC で照会するライブコマンド（`can`・`j1939`）と、`.canlog` または検証済み `.timeline.json` サイドカーを gRPC なしで解析するオフラインコマンド（`timeline can`・`timeline j1939`。`.dbc`・正準 `.json` は `python3 -S` で動作し、`.yaml`・`.yml` コーデックは `-S` を外して PyYAML 付きの `python3 -m vehicle_sil_control ...` または `uv run --no-project --with pyyaml python -m vehicle_sil_control ...` を使用）は、`CanCodecRegistry` を介して同一のフィルター・コンパクト出力・信号デコード仕様を共有します。

- **コーデック指定（`--codec`・`--dbc-mode`）:** `--codec <NETWORK>=<FILE>` を繰り返し指定してバスごとに `.dbc`・`.yaml`・`.yml`・`.json` を登録します（`--network` を 1 つだけ指定した場合に限り `--codec <FILE>` の省略形も使用可）。`.dbc` の Raw／J1939 判定は `--dbc-mode {auto,raw,j1939}`（既定 `auto`）で切り替えます。同一バス上で定義が競合すると、両方のファイル名と定義名を示して終了コード 1 で原子的に失敗します。
- **生 `can --pgn` と再構成 `j1939 --pgn` の違い:** `can --pgn`・`timeline can --pgn` は生 29 ビットワイヤーフレームのヘッダー PGN（TP.CM `0xEC00` / TP.DT `0xEB00` など）に一致し、`j1939 --pgn`・`timeline j1939 --pgn` はシングルフレーム・BAM・RTS/CTS を再構成したオリジナルペイロード PGN に一致します。
- **一覧のコンパクト出力と `--detail <FIRST_SEQ>`:** `j1939` / `timeline j1939` の一覧モードでは構成フレーム配列 `frames[]` を省略し、16 バイト超のペイロードは先頭 16 バイトの `data_preview` と `data_truncated: true` にコンパクト化します（`--full-data` 指定時を除き完全な `data` は省略）。`--codec` 指定時はコンパクト化前にメモリ上の完全ペイロードをデコードして `decoded` を付与します。`--detail <FIRST_SEQ>`（一覧用の絞り込み・ページング引数とは排他）は完全な再構成ペイロード・時系列の構成生フレーム `frames[]`・リング追い出し状態（`evicted` / `partial_frames_evicted`）・GUI と同一仕様の `decoded`（8 バイト超信号、64 ビット厳密 10 進文字列 `raw`/`raw_min`/`raw_max` + `raw_hex`、負スケール、未完了／中断転送での `status: "transfer_incomplete"`・`signals: []`）を返します。

#### GUI と CLI の並列ウォークスルー（20 バイト BAM・中断 TP・保存済み録画・ASC 書き出し）

同じシナリオ（20 バイト BAM `Wide` PGN `0x1FF20` の検索と詳細デコード、中断された RTS/CTS `0xEF00` の確認、保存済み録画のオフライン再検証、Vector ASC 書き出し）をブラウザ `/can`（[gui.md](gui.md)）とコピー可能な CLI で並列に示します（4 データソース別の対応可否と制約は [CAN / J1939・信号デコードの 4 データソース対応表](control-api.md#can--j1939信号デコードの-4-データソース対応表) を参照）。

| 手順 | ブラウザ GUI（`/can`、[gui-screens.md](gui-screens.md#can-モニター画面can)） | コピー可能な CLI（`python -m vehicle_sil_control`） |
|---|---|---|
| **1. コーデック登録とライブ 20 B BAM（`0x1FF20`）の検索** | ライブ Run の `/can` を開き、Codec パネルで `CAN1` に `wide20.dbc`（または `codec_test_messages.yaml`）を登録し、**J1939** モードへ切り替えてバス `CAN1`・PGN `0x1FF20` で絞り込む。 | `python -m vehicle_sil_control --server 127.0.0.1:8510 j1939 --network CAN1 --pgn 0x1FF20 --codec wide20.dbc --json` |
| **2. 1 件の詳細確認（20 B 全ペイロード・構成フレーム・8 B 超／64 ビット信号）** | `0x1FF20` 行をクリックして J1939 インスペクタ（`data-inspector-kind="j1939-message"`）を開き、20 バイト全ペイロード・時系列 4 フレーム（`bam`、`dt#1..3`）・8 B 超／64 ビット信号値を確認する。 | `python -m vehicle_sil_control --server 127.0.0.1:8510 j1939 --detail 3 --codec CAN1=wide20.dbc --json` |
| **3. 中断 RTS/CTS（`0xEF00`、物理値抑制）の確認** | ステータス `aborted_by_sender`（または PGN `0xEF00`）で絞り込んで行を選択し、`status: aborted_by_sender`・`abort_reason`・構成 `rts`/`cts`/`dt`/`abort` フレームと、`transfer_incomplete`（物理値 0 件）を確認する。 | `python -m vehicle_sil_control --server 127.0.0.1:8510 j1939 --network CAN1 --transport rts_cts --status aborted_by_sender --codec wide20.dbc --json` および `... j1939 --detail 9 --codec CAN1=wide20.dbc --json` |
| **4. 生ワイヤーフレーム・ID 別最新値（ライブ）** | `/can` を **Raw** モード（Trace または Latest テーブル）へ切り替え、`PGN 0xEC00`（TP.CM ヘッダー）や標準 ID `0x100` を `raw.dbc` でデコード確認する。 | `python -m vehicle_sil_control --server 127.0.0.1:8510 can --network CAN1 --pgn 0xEC00 --json` および `... can --latest --network CAN1 --codec raw.dbc --json` |
| **5. 保存済み録画のオフライン解析（`python -S`・gRPC なし）** | 併設 `.canlog` を持つ保存済み `.timeline.json` を `/can` リプレイで開き、同じ J1939 検索・詳細・デコードを実行する。 | `python3 -S -m vehicle_sil_control timeline j1939 run.timeline.json --network CAN1 --pgn 0x1FF20 --codec wide20.dbc --json` および `python3 -S -m vehicle_sil_control timeline j1939 run.timeline.json --detail 3 --codec CAN1=wide20.dbc --json` |
| **6. バス・時刻範囲を絞った Vector ASC 書き出し＋件数・欠落レポート** | Run 終了後に `.canlog` が確定したら `/can` ツールバーの **ASC エクスポート** を開き、バス・仮想時刻範囲（**表示範囲を使用** / **全範囲にリセット**）・`on_unsupported`（`error`/`skip`）を選んで実行し、3 軸レポート確認後に `.asc` をダウンロードする（[リプレイと画面間の時刻ジャンプ](gui-screens.md#リプレイと画面間の時刻ジャンプ)）。 | `python3 -S -m vehicle_sil_control timeline export run.timeline.json --format asc -o can1.asc --network CAN1 --from-ms 0 --to-ms 100 --json` |

### GUI サーバー REST API（`/api/can-codecs*`）

GUI サーバーは、サーバー単位・ネットワーク単位の `CanCodecRegistry` を持つ 4 つの `GET`/`POST` エンドポイントを提供します。登録した定義は Run 切替をまたいで保持され、ライブ実行・`.canlog` リプレイ・外部パッシブモニター・ローカル `.timeline.json` 縮退表示（Raw `can_id` 行のみ対象）で同一に利用できます。

| エンドポイント | リクエスト | 成功レスポンス（`200`） |
|---|---|---|
| `GET /api/can-codecs` | 任意のクエリ `network` | `{instance, available, reason, networks, items}` |
| `POST /api/can-codecs/register` | `{network, file, format?, mode?}` または `{network, filename, text, format?, mode?}` | `{instance, codec, warnings}` |
| `POST /api/can-codecs/unregister` | `{id}`、`{network}`、`{all: true}` のいずれか 1 つ | `{instance, removed_ids}` |
| `POST /api/can-codecs/decode` | `kind`（`"raw"` \| `"j1939"`）で判別する Raw／J1939 行オブジェクト | `CanCodecDecodeResponse` |

`POST /api/can-codecs/decode` のリクエストとレスポンス例:

```json
{
  "kind": "j1939",
  "network": "J1939_CAN",
  "pgn": 61444,
  "sa": 0,
  "da": null,
  "transport": "single",
  "status": "complete",
  "expected_length": 8,
  "data": "0000004006000000"
}
```

```json
{
  "kind": "j1939",
  "network": "J1939_CAN",
  "matched": true,
  "status": "decoded",
  "transfer_status": "complete",
  "source_id": "codec-1",
  "filename": "engine.yaml",
  "definition": {
    "name": "EngineSpeed",
    "comment": "",
    "match_kind": "j1939",
    "pgn": 61444,
    "pgn_hex": "0xF004",
    "can_id": null,
    "can_id_hex": null,
    "extended": null,
    "sa": 0,
    "da": null,
    "length": 8
  },
  "payload_length": 8,
  "expected_length": 8,
  "reason": null,
  "signals": [
    {
      "name": "speed",
      "state": "valid",
      "raw": "1600",
      "raw_hex": "0x640",
      "physical": 200.0,
      "unit": "rpm",
      "enum_name": null,
      "special_name": null,
      "spn": 190,
      "start_bit": 24,
      "length": 16,
      "byte_order": "little",
      "signed": false,
      "scale": 0.125,
      "offset": 0.0,
      "raw_min": "0",
      "raw_max": "64255",
      "comment": ""
    }
  ]
}
```

エラーレスポンスは GUI サーバー共通の `{"error": {"code", "message", "detail"}}` 形式を返します。
- `409 codec-conflict`: 同一バス上の定義競合（`detail.conflicts[]` に `network`、`existing_id`、`existing_file`、`existing_definition`、`incoming_file`、`incoming_definition`、`reason`）。
- `422 invalid-codec`: YAML／DBC／JSON の不正または DBC 未対応機能（`detail` に `reason`、例 `"invalid-yaml"` や `"multiplexing-unsupported"`、`filename`、`message_name`、`signal_name`、`line`）。
- `413 too-large`: リクエスト本文が 8 MiB 超、または定義テキスト／ファイルが 4 MiB 超。
- `503 codec-unavailable`: サーバー上で `vehicle_sil_can_log_c` ABI v5 以降が利用不可。

## 制限

- マルチプレクス（セレクターの値で配置が変わる信号）、可変長のデータ（文字列、`*` で区切るフィールド）、配列と繰り返し（DM1 の DTC など）は扱いません。
- SAE J1939 の PGN と SPN の定義（J1939DA）は同梱していません。標準の PG を使うときは、利用者が入手した定義から YAML を書きます。

## 規格との一致

規格の本文で確認した事項は、まだありません。組み込みの `j1939` プロファイルは、広く使われている慣行に合わせたものです。確認していない点は次のとおりです。

- 8、16、32 ビットの範囲と、`parameter_specific`（0xFB…）と `reserved`（0xFC〜0xFD…）の区別。
- 2 ビットの範囲（2 が Error、3 が Not Available）。2 ビットの状態信号の安全のため組み込み `j1939` の既定としており、コマンド信号（TSC1 や XBR など）では信号ごとの `indicators: none` や `not_available: 3` で上書きできます（「[標準の J1939 と Proprietary B の使い分け](#標準の-j1939-と-proprietary-b-の使い分け)」）。
- 規則を設けていない長さ（1 ビット、3〜7 ビット、24 ビット、64 ビット）と、signed の信号の特別な値。
- 送信する値: Error は範囲の最初の値（0xFE00 など）、Not Available は全ビット 1。
- 未使用のビットとバイトの埋め値の既定（0xFF）。

確認した値と違うときは、ファイルで `j1939` プロファイルを定義し直せば、Codec の更新を待たずに使えます（範囲で書く `not_available` に、全ビット 1 を送る `send` を書くのを忘れずに）。

## 関連するドキュメント

| 読むもの | 内容 |
|---|---|
| [j1939-guide.md](j1939-guide.md) | この文書の前に読む、ノード、送受信、コンポーネントの使い方 |
| [ecu-executable.md](ecu-executable.md) | ECU を実行ファイルにする方法 |
