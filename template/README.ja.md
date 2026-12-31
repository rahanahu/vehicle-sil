# ECU のプロジェクト（vehicle-sil のテンプレート）

[English](README.md)

[vehicle-sil](https://github.com/rahanahu/vehicle-sil) で ECU を作るプロジェクトのテンプレートです。2 つの ECU をビルドし、1 つのシミュレーションとして実行し、ブラウザの GUI で値を操作するところまでを、この README の手順で進めます。その後、ECU を自分のものに書き換えます。

## 前提

| 必要なもの | Linux | Windows |
|---|---|---|
| コンパイラ | GCC 12 以上か Clang（C++20 に対応したもの） | MinGW-w64 GCC（MSYS2 UCRT64、または `PATH` 上のスタンドアロン UCRT64 MinGW-w64） |
| CMake 3.21 以上、Ninja、Git | ディストリビューションのパッケージ | MSYS2 パッケージまたは `PATH` 上の各種インストーラー |
| Python 3.9 以上（`get_tools.py` の実行） | ディストリビューションのパッケージまたは `uv` | MSYS2 の Python、単体 Python、または `uv run --no-project` |
| Python 3.11 以上（GUI） | [uv](https://docs.astral.sh/uv/) があれば、足りない Python とパッケージを uv がインストールします。 | 通常の PowerShell 向けに Windows 版 [uv](https://docs.astral.sh/uv/) が必要です（`winget install astral-sh.uv`。`mingw-w64-ucrt-x86_64-uv` は MSYS2 内で `uv` を実行する場合だけ必要）。 |

Linux では、ディストリビューションのパッケージで必要なものを入れます。

```sh
sudo dnf install gcc-c++ cmake ninja-build git python3    # Fedora
sudo apt install g++ cmake ninja-build git python3        # Debian, Ubuntu
```

Ubuntu 22.04 の `g++` は GCC 11 です。その場合は `g++-12` を入れ、`CXX=g++-12` を付けて configure します。

Windows では、通常の PowerShell 向けに Windows 版 [uv](https://docs.astral.sh/uv/) をインストールします（`winget install astral-sh.uv`）。C++ の ECU ビルドには MSYS2 の「UCRT64」シェルが CI 検証済み環境ですが、`PATH` にスタンドアロン MinGW-w64（UCRT64）GCC と CMake、Ninja、Git が通っていれば MSYS2 なしでもビルドできます（別系統の MinGW/GCC DLL が `PATH` の手前に混ざらないようにしてください）。MSVC（Visual Studio）はテンプレート ECU のビルドに対して公式に非対応です。MSYS2 UCRT64 で C++ ビルドツールを入れるには次を実行します（通常の PowerShell ではなく MSYS2 内で `get_tools.py` や `uv` を動かしたい場合だけ `mingw-w64-ucrt-x86_64-python` や `mingw-w64-ucrt-x86_64-uv` を追加してください）。

```sh
pacman -S --needed git mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-cmake mingw-w64-ucrt-x86_64-ninja
```

`PATH` の先頭にある GCC を確かめるには、`gcc -dumpmachine` を実行します。64 ビットの MinGW-w64 GCC なら `x86_64-w64-mingw32` と表示します。UCRT 版と古い MSVCRT 版の表示は同じです。`echo '#include <stdio.h>' | gcc -E -dM -x c - | grep -w _UCRT` が `#define _UCRT` を表示するのは、UCRT 版のツールチェーンだけです。

ビルド済みツール（`get_tools.py` の `VERSION`、`0.16.0-rc.2`）と `CMakeLists.txt` の `GIT_TAG`（`v0.16.0-rc.2`）は必ず同じリリースに合わせてください（異なると `check` が `version-mismatch` で失敗します）。Windows の GUI は、uv がダウンロードする Python（ビルド済み wheel 対応）で動きます。MSYS2 の Python には、GUI のパッケージをインストールできません。なお、ほかのコンパイラ（MSVC を含む）で作った外部の実行ファイルやツールも、SIL Kit や gRPC を介してプロセス境界越しに接続できます。

WSL では、`/mnt/<drive>` ではなく WSL の Linux ファイルシステム（`~/` 配下など）に置いてください（9p 上のビルドは遅くなります）。また、Windows と WSL で同じ作業ツリーや `node_modules` を共有しないでください。

コマンドは、すべてテンプレートを展開したディレクトリ（`simulation.yaml` のある所）で実行します。`vehicle_sil_launch` と `vehicle-sil-gui` は、手順 2 で `PATH` に追加したものを使います。

Windows では、`get_tools.py` の実行、`tools/current/bin` の `PATH` 追加、および `vehicle_sil_launch`・`vehicle-sil-control`・`vehicle-sil-gui`・Python スクリプトの実行を **通常の PowerShell** で行います。`cmake --preset windows` と `cmake --build --preset windows` は **MSYS2 UCRT64**（または `PATH` 上の単体 UCRT64 MinGW）で実行します（ビルドされた ECU は必要なランタイム DLL を `bin/` 内の隣に持つため、通常の PowerShell からそのまま動きます）。

## 全体の流れ

| 手順 | すること | できるもの |
|---|---|---|
| 1 | テンプレートを展開する | 自分のプロジェクトのディレクトリ |
| 2 | ビルド済みのツールをダウンロードする | `tools/` の下の `vehicle_sil_launch` と `vehicle-sil-gui` |
| 3 | ビルドして実行する | `bin/` の 2 つの ECU と、照合、実行、シナリオの結果 |
| 4 | ブラウザの GUI で操作する | 変数を見て書き込める画面 |

## 手順 1: テンプレートを展開する

vehicle-sil の[リリースのページ](https://github.com/rahanahu/vehicle-sil/releases)から `vehicle-sil-template-0.16.0-rc.2.zip` をダウンロードして展開し、ディレクトリの名前を自分のプロジェクトの名前にします。Git で管理するなら、そこで `git init` を実行します（`.gitignore` が `build/`、`bin/`、`tools/` を除外します）。

テンプレートとツールは、リリースしたバージョンにだけあります。リポジトリのチェックアウトから手動で `template/` をコピーする場合は、リリースアーカイブを直接展開するか `cp -a template/. <project>/` を使ってください（`cp template/* <project>/` は `.gitignore` などのドットファイルを落とすため使わないでください）。なお、`.agents/skills/vehicle-sil-*` と `schema/` はリリース版テンプレート ZIP の生成時に同梱されるため、git クローンの `template/` 直下にはコミットされていません（git クローンでは、リポジトリ直下の `.agents/skills/` は `vehicle-sil` 本体の開発者向けスキルであり、利用者向けスキルは `skills/vehicle-sil-*`、同梱される JSON Schema の元ファイルはリポジトリ直下の `schema/*.json` と `gui/protocol/dashboard.schema.json` にあります。必要に応じてコピーするか、スキーマは `get_tools.py` で取得してください）。また、手動コピーした `get_tools.py` にはツールの SHA-256 が入っていないため、手順 2 で `--sha256` を渡します。

## 手順 2: ビルド済みのツールをダウンロードする

```sh
python3 get_tools.py     # Windows（通常の PowerShell）: uv run --no-project python get_tools.py（または python get_tools.py）
# 任意: 固定済みの gRPC/PyYAML パッケージと tools/current/python への .pth を含む .venv も作成:
#   python3 get_tools.py --setup-venv
# Windows の Git Bash の場合（get_tools.py が表示したパスに合わせる）:
#   export PATH="$(cygpath -u '...\tools\current\bin'):$PATH"
# 続けて、表示された PATH の行を実行する（コマンド プロンプトか PowerShell から実行したときは、自分のシェルの名前の行）
```

`get_tools.py` は、次の順に処理します。

| 順 | すること |
|---|---|
| 1 | リリースのページから、自分の OS のツールのアーカイブをダウンロードします。 |
| 2 | アーカイブの SHA-256 を確認します。 |
| 3 | `tools/vehicle-sil-tools-0.16.0-rc.2-<OS>/` に展開し、そこを指す `tools/current` を作成／更新します。 |
| 4 | ツールに入っている JSON Schema を `schema/` にコピーします。 |
| 5 | `tools/current/bin` を `PATH` に、`tools/current/python` を `PYTHONPATH` に追加するコマンドを表示します（`--setup-venv [DIR]` 指定時は `requirements-control.txt` と `vehicle_sil_tools.pth` を入れた `.venv` も作成します）。 |

ダウンロードする URL とバージョンは、`get_tools.py` の `VERSION` と `URL` に書いてあります。最新のバージョンを自動でダウンロードすることはありません。

`put their bin directory on PATH` の後に表示された行を実行します。この行は、シェルを開くたびに実行します（`tools/current/bin` を指すため、ツール更新のたびに設定を書き換える必要はありません）。Linux と MSYS2 のシェルでは、`export PATH=...` の 1 行が表示されます。Windows でコマンド プロンプトか PowerShell から実行したときは、その 2 つの行が表示されるので、自分のシェルの名前の行を実行します。

`tools/current/bin` が `PATH` に入っていれば、`PYTHONPATH` を設定しなくても統一ラッパー `vehicle-sil-control` を直接実行できます。オフラインの標準ライブラリ／ネイティブサブコマンド（`vehicle-sil-control timeline ...` の `summary`・`window`・`can`・`j1939`・`export --format asc` および `.dbc`/正準 `.json` の `--codec`）は自動で `python3 -S -P` で動き、`migrate-check`・ライブ `can`/`j1939`・`.yaml`/`.yml` コーデックは `.venv`（`get_tools.py --setup-venv`）または `site-packages` 有効な Python で動きます。自作の Python スクリプトから `--setup-venv` なしで `vehicle_sil_control` をインポートする場合は、`get_tools.py` が表示する `PYTHONPATH` の行（`tools/current/python` を `PYTHONPATH` に追加するコマンド）もあわせて実行します。コピーや共有の際は、必ず `*.timeline.json` と `*.canlog` をペアで扱ってください。

### 確認

`vehicle_sil_launch version` がバージョンを表示すれば、`PATH` に追加できています。ツールの内容は、展開したディレクトリの `README.md` にあります。

### うまくいかないとき

| 症状 | 原因 | 直し方 |
|---|---|---|
| `may not be published yet` と表示して止まる | この README のバージョンが、まだリリースされていません。 | そのバージョンのツールのアーカイブがファイルで手元にあれば（同僚からもらったものなど）、`python3 get_tools.py --archive <ファイル>` を実行します。なければ、vehicle-sil のリポジトリをクローンしてビルドし（vehicle-sil の README の「リポジトリからビルドする」）、そのビルドの `vehicle_sil_launch` を使います。 |
| ネットワークからダウンロードできない | PC からリリースのページに接続できません。 | ブラウザで `vehicle-sil-tools-0.16.0-rc.2-linux-x86_64.tar.gz`（Windows は `-windows-x86_64.zip`）をダウンロードし、`python3 get_tools.py --archive <ダウンロードしたファイル>` を実行します（SHA-256 の確認は同じです）。 |
| `this copy of the template has no SHA-256` と表示して止まる | リポジトリの `template/` をコピーしたので、SHA-256 が入っていません。 | リリースのページの `SHA256SUMS` にある値を `--sha256` で渡します。 |

`get_tools.py` を使わずに手で展開するときは、リリースのページの `SHA256SUMS` と照合してから展開し、その中の `bin` を `PATH` に追加します。

## 手順 3: ビルドして実行する

```sh
cmake --preset linux             # Release: linux-release | Windows（MSYS2 UCRT64 / 単体 UCRT64 MinGW）: windows / windows-release
cmake --build --preset linux     # Release: linux-release | Windows（MSYS2 UCRT64 / 単体 UCRT64 MinGW）: windows / windows-release
vehicle_sil_launch check simulation.yaml          # Windows: vehicle_sil_launch は通常の PowerShell で実行
vehicle_sil_launch run simulation.yaml --stop-at-ms 1000
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml
```

Ninja が入っていない場合は `ninja-build`（MSYS2 UCRT64 では `mingw-w64-ucrt-x86_64-ninja`）を入れるか、プリセットを使わず Makefiles でビルドします: `cmake -S . -B build/linux -G "Unix Makefiles" -DCMAKE_BUILD_TYPE=Debug && cmake --build build/linux`（Windows MSYS2 UCRT64 / MinGW では `-G "MinGW Makefiles" -DCMAKE_C_COMPILER=gcc -DCMAKE_CXX_COMPILER=g++`）。

| コマンド | すること |
|---|---|
| `cmake --preset` | vehicle-sil と SIL Kit をダウンロードします。GitHub のタグ付きリリース（`GIT_TAG`）ではなく手元の `vehicle-sil` リポジトリチェックアウトに対してビルドする場合は、`-DFETCHCONTENT_SOURCE_DIR_VEHICLE_SIL=<repo>` を渡します（例: `cmake --preset linux -DFETCHCONTENT_SOURCE_DIR_VEHICLE_SIL=/path/to/vehicle-sil`）。 |
| `cmake --build` | 2 つの ECU を `bin/` にビルドします（最初の 1 回だけ、SIL Kit のコンパイルに数分かかります）。 |
| `check` | 各 ECU を `--describe` で起動し、その出力と設定ファイルを照合します。 |
| `run` | registry と各 ECU を起動して、指定した停止時刻（1000 ms）まで実行します。 |
| `run --scenario` | シナリオの手順どおりに値を設定して確認します。 |

### 確認

| コマンド | 成功したときに見えるもの |
|---|---|
| `check` | 最後の行が `passed: 0 errors, 0 warnings, 0 notes` です。 |
| `run` | `ended` の列が、2 つの ECU とも `exit code 0` です。 |
| `run --scenario` | `result` の列がすべて `ok` で、終了コードが 0 です。 |

`check` と `run` の出力の全体は、ガイド「[最初の ECU を作る](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/howto/first-ecu.md)」の手順 1 にあります。

### うまくいかないとき

| 症状 | 原因 | 直し方 |
|---|---|---|
| `vehicle_sil_launch` が見つからない | 新しいシェルで、`PATH` への追加を実行していません。 | `python3 get_tools.py` をもう一度実行し、表示された、自分のシェルの PATH の行を実行します。 |
| Windows で、ECU が何も表示せずに終了する（`0xC0000135` / `0xC0000139`） | 必要な DLL が見つからない（`0xC0000135`）、または互換性のない MinGW のランタイム DLL が読み込まれた（`0xC0000139`、実行ファイルの隣に残った古い DLL や `PATH` 上の不一致 DLL など）。 | 非静的ビルドでは `CMakeLists.txt` の `vehicle_sil_add_ecu()`（`vehicle_sil_copy_runtime_dlls(<target>)`）が `SilKit.dll` とツールチェーンの MinGW ランタイム DLL を各 ECU の隣にコピーします。その呼び出しがあるか確認してください（または `-DVEHICLE_SIL_STATIC=ON` でビルドします）。Windows は通常 `PATH` より先に実行ファイルの隣の DLL を読み込むため、`0xC0000139` の場合はまず `bin/<ecu>.exe` の隣にある DLL がビルドに使ったツールチェーンと一致しているか確認し、必要なら同じツールチェーンでクリーンリビルドして `vehicle_sil_copy_runtime_dlls()` に一致する DLL をコピーし直させてください。MSYS2 UCRT64 の `ldd bin/<ecu>.exe` はインポートされる DLL 一覧を表示し、PowerShell/cmd の `where.exe <dll>` は `PATH` 上の候補 DLL を確認するだけのツールです（Windows が実際にどの DLL を読み込んだかはわかりません）。 |
| `check` が `version-mismatch` を表示する | ECU とツールで、vehicle-sil のバージョンが違います。 | 下の「vehicle-sil のバージョンを上げる」で、バージョンをそろえます。 |

ツールの `vehicle_sil_launch` は、DLL が不要な 1 つの実行ファイルです（ツールの `bin` に DLL はありません）。

## 手順 4: ブラウザの GUI で操作する

```sh
vehicle-sil-gui simulation.yaml
```

ブラウザで、設定ファイルを照合し、シミュレーションを実行し、変数を見て書き込む画面を開きます。終了するときは Ctrl+C を押します。

`simulation.yaml` が 2 つの ECU を、`simulation.dashboard.yaml` が画面の配置を設定します（`vehicle-sil.yaml` も既定値として `simulation.yaml` を指します）。GUI で等速を選ぶと、停止するまで値を見ながら操作できます。

WSL では、GUI サーバーは WSL の中の 127.0.0.1 で待ち受けます。WSL の localhost 転送により、Windows のブラウザからも同じアドレスで開けます。表示された `http://127.0.0.1:<port>/#token=...` を、`#token=` 以降も含めて Windows のブラウザで開きます。GUI サーバーを起動したシェルは開いたままにします。`nohup` を付けてバックグラウンドで起動しても、その WSL のセッションが終わると（たとえば、起動に使った `wsl.exe` が戻ると）サーバーも終了します。

## Python から操作する

ビルド済みツールの `python/` に、Python のクライアント `vehicle_sil_control` が gRPC のスタブ付きで入っています。インストールするパッケージはありません。`get_tools.py --setup-venv` で `.venv` を自動構築するか、`tools/current/python` を `PYTHONPATH` に入れて `python/requirements-control.txt` で固定したパッケージを uv にインストールさせます。

```sh
T=tools/current
PYTHONPATH=$T/python uv run --no-project --no-build --python '>=3.11,<3.15' \
    --with-requirements $T/python/requirements-control.txt python your_script.py
```

Windows で `uv` を使うときは、`--no-build` の後に `--managed-python` を付けて uv 自身の Python を使わせます（MSYS2 の Python には、これらのパッケージをインストールできません）。コマンド プロンプトでの書き方は、ツールの `README.md` にあります。`requirements-control.txt` は `grpcio`・`protobuf`・`PyYAML` を固定しているため、ライブ `Control`、ライブ/オフラインの `.yaml`/`.yml` コーデック、および `migrate-check` はすべて `requirements-control.txt` だけで動作します。一方、`Launch`、`Serve`、およびオフラインの `Timeline` / `vehicle-sil-control timeline`（`summary`・`can`・`j1939`・`export` および `.dbc`/`.json` の `--codec`）には `requirements-control.txt` のパッケージは不要で、`PYTHONPATH=$T/python python3 -S your_script.py` のように gRPC なしで動きます（バイナリ `.canlog` の照会と信号デコードには `$T/python/vehicle_sil_control/_native/` 同梱のネイティブライブラリ `vehicle_sil_can_log_c` が自動で使われます）。

自分のモジュールも `PYTHONPATH` に入れるときは、Python が動く OS の区切り文字でディレクトリを区切ります。

| Python | 区切り | 例 |
|---|---|---|
| Linux（WSL を含む） | `:` | `PYTHONPATH="$T/python:lib"` |
| Windows（コマンド プロンプト、PowerShell、MSYS2 の bash、Git Bash のどれでも） | `;` | コマンド プロンプト: `set "PYTHONPATH=tools\current\python;lib"`、bash: `PYTHONPATH="$T/python;lib"`（引用符で囲み、パスは `/c/...` ではなく相対パスか `C:/...` で書く） |

`get_tools.py` でプロジェクトの `.venv` を 1 度だけ作成しておくこともできます（`tools/current/python` を指す `vehicle_sil_tools.pth` を書き込むため `PYTHONPATH` も不要です）。

```sh
python3 get_tools.py --setup-venv
.venv/bin/python your_script.py                          # Windows: .venv\Scripts\python
vehicle-sil-control migrate-check simulation.yaml        # 存在する場合は .venv を自動使用
```

run の起動、最初のステップより前の書き込み、一時停止とステップ実行をするスクリプトの例は、vehicle-sil の [examples/launch_control](https://github.com/rahanahu/vehicle-sil/tree/v0.16.0-rc.2/examples/launch_control) にあります。API は「[Control API](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/control-api.md#python)」にあります。

## 入っているファイル

| ファイル | 内容 |
|---|---|
| `engine/main.cpp` | エンジンの ECU です（入力の変数 `engine.throttle`、出力の変数 `engine.speed`、回転数を J1939 で 100 ms ごとに送信）。 |
| `dashboard/main.cpp` | 表示の ECU です（回転数を J1939 で受信して、出力の変数 `dashboard.engine_speed` に反映）。 |
| `engine_speed.hpp` | 2 つの ECU が共有するメッセージの定義です（PGN とデータの形式）。 |
| `CMakeLists.txt`、`CMakePresets.json` | vehicle-sil を FetchContent で取り込み、実行ファイルを `bin/` にビルドします（`GIT_TAG` が vehicle-sil のバージョン）。 |
| `simulation.yaml` | 2 つの ECU を 1 つのシミュレーションにする設定ファイルです（シナリオ・一括実行・ブラウザ GUI 共通）。 |
| `scenarios/throttle_step.yaml` | スロットルを踏んで、回転数と表示を確認するシナリオです。 |
| `simulation.dashboard.yaml` | `simulation.yaml` 用の GUI「変数」画面の配置です。 |
| `vehicle-sil.yaml` | プロジェクト単位の GUI 既定設定（プロジェクトルート相対の `simulation` と `paths.*`、任意）です。 |
| `schema/` | シミュレーション・シナリオ・シナリオテンプレート・ダッシュボード・実行要求・プロジェクト・派生変数プラグイン（`derived.schema.json`、`vehicle_sil_derived: 1`）・CAN/J1939 コーデック YAML（`vehicle_sil_codec: 1`。正準 JSON コーデックは `schema_version: 1`）ファイル用の JSON Schema です（リリース版テンプレート ZIP に同梱され `get_tools.py` で更新されます。git クローンではリポジトリ直下の `schema/*.json` と `gui/protocol/dashboard.schema.json` にあります）。 |
| `.agents/skills/` | AI コーディングエージェント向けの利用者公式スキル（`vehicle-sil-scenarios`、`vehicle-sil-debug`、`vehicle-sil-probe`、`vehicle-sil-ecu`、`vehicle-sil-gui`）です（リリース版テンプレート ZIP に同梱されます。git クローンではリポジトリ直下の `skills/vehicle-sil-*` にあり、リポジトリ直下の `.agents/skills/` は `vehicle-sil` 開発者向けです）。 |
| `get_tools.py` | ツール（`vehicle_sil_launch` と GUI）をバージョン・SHA-256 検証付きで `tools/` にダウンロードし、`tools/current` を更新します（任意の `--setup-venv` 対応）。 |

`schema/` があるので、YAML の言語サーバーを使うエディターで、キーの補完と説明、形式の検査が使えます。各 YAML の 1 行目の `# yaml-language-server: $schema=...` がスキーマを指しています。自分で追加する YAML にも、同じ 1 行を書きます。

`schema/` のファイルは手で編集しません。`get_tools.py` が、ツールに入っているスキーマで上書きするためです。上書きするのは同じ名前のファイルだけで、自分で追加したファイルはそのまま残ります。

`.agents/skills/` に対応する AI コーディングエージェントは、同梱の `vehicle-sil-*` スキルを自動で読み込みます（Claude Code では `.claude/skills/<name>` からリンクします: `ln -s ../../.agents/skills/<name> .claude/skills/<name>`）。詳しくは「[AI コーディングエージェントとの連携](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/ai-workflow.md)」を参照してください。

## 自分の ECU にする

| したいこと | 変える所 |
|---|---|
| ECU の中身を変える | `engine/main.cpp` のクラスの中身（ネットワーク、J1939 のノード、変数、ステップごとの処理）を書き換えます。 |
| ECU の名前を変える | `main()` の `ecu_main<...>(..., {.name = "Engine", ...})` を変えます。 |
| ECU を追加する | `CMakeLists.txt` に `vehicle_sil_add_ecu(<target> SOURCES ... INCLUDE_DIRS ${PROJECT_SOURCE_DIR})` を追加し、`simulation.yaml` の `participants` に追加します。 |
| ネットワークの名前（`J1939_CAN`）を変える | ECU のコードと `simulation.yaml` の `networks` で、同じ名前にします。 |

Manufacturer Code の 0x7F0 は仮の値です。`vehicle_sil_add_ecu()` には `J1939_PARTS` や `CODECS <yaml...>` を渡せ、従来のターゲット指定と組み合わせて `CMakeLists.txt` で任意の補助ターゲット（`vehicle_sil::j1939_parts`、`vehicle_sil::j1939_periodic_sender`、`vehicle_sil::j1939_monitor`、`vehicle_sil::spy` など）もリンクできます（[docs/build.md](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/build.md#外部プロジェクトから使うfetchcontent)）。

ECU を 1 つ追加する手順の全体は、ガイド「[最初の ECU を作る](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/howto/first-ecu.md)」にあります。

### 最小 C++ 例: 生の CAN と J1939 マルチフレーム（BAM / RTS-CTS）

- **生の CAN 送受信（`ecu.can()`、`can::Frame::standard` / `can::Frame::extended`）**:

```cpp
namespace can = vehicle_sil::can;

auto& raw = ecu.can("VehicleCAN");
raw.on_frame([this](const can::TimedFrame& f) {
    if (f.frame.format == can::IdFormat::Standard && f.frame.id == 0x100 && f.frame.length >= 2) {
        last_cmd_ = f.frame.data[0];
    }
});
ecu.every(50ms, [&raw](vehicle_sil::SimTime) {
    static_cast<void>(raw.send(can::Frame::standard(0x100, {0x42, 0x01})));
    // 29 ビット生フレーム: raw.send(can::Frame::extended(0x18FF5001, {0xAA, 0xBB}));
});
```

- **J1939 マルチフレーム送受信（9〜1785 バイト、トランスポートプロトコル）**: `node.send()` に 9 バイト以上を渡すと、`j1939::kGlobalAddress`（既定）宛ては **BAM**、特定の宛先アドレス指定時は **RTS/CTS** で自動分割送信され、受信側は `node.on_message()` で再構成済みのペイロードを 1 回で受け取ります:

```cpp
namespace j1939 = vehicle_sil::j1939;

auto& node = ecu.j1939("J1939_CAN").add_node({.address = 0x00});
const std::array<std::uint8_t, 12> payload{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12};

// ブロードキャスト（>8 バイト -> BAM）と宛先指定（>8 バイト -> 0x28 宛て RTS/CTS）:
ecu.every(200ms, [&node, payload](vehicle_sil::SimTime) {
    static_cast<void>(node.send(j1939::Pgn{0xFF20}, payload));        // BAM（グローバル）
    static_cast<void>(node.send(j1939::Pgn{0xEF00}, payload, 0x28));  // RTS/CTS（DA=0x28）
});

// 受信側（BAM・RTS/CTS ともに再構成済みで 1 回だけコールバック）:
node.on_message(j1939::Pgn{0xEF00}, [this](const j1939::Message& m) {
    last_len_ = m.data.size(); // 12 バイト
});
```

## 1 つの実行ファイルで配布する

ECU の実行ファイルを、ほかのファイル（`libSilKit.so`、`SilKit.dll`、MinGW の DLL）なしで人に渡したいときは、`VEHICLE_SIL_STATIC` を付けて configure し直します。ほかの PC にコピーする実行ファイル（たとえば、別のホストで `manual: true` として起動する ECU）は、Release の preset でビルドします。SIL Kit を静的にリンクした Debug の実行ファイルは、かなり大きくなります。どちらの preset も `bin/` にビルドします。

```sh
cmake --preset linux-release -DVEHICLE_SIL_STATIC=ON    # Windows: cmake --preset windows-release -DVEHICLE_SIL_STATIC=ON
cmake --build --preset linux-release                    # Windows: cmake --build --preset windows-release
```

SIL Kit と C++ のランタイムを、実行ファイルに静的にリンクします（Linux の glibc は共有ライブラリのままです）。Linux では、静的な libstdc++ が必要です（Fedora は `libstdc++-static`）。元に戻すときは、`-DVEHICLE_SIL_STATIC=OFF` で configure し直します。

人に渡すときは、実行ファイルの中に入ったもののライセンスの表示を添えます。添えるものの一覧は、vehicle-sil の [docs/build.md](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/build.md) の「配布するときに添えるライセンスの表示」にあります。ツールの `licenses/sil-kit/`（Windows は `licenses/msys2/` も）に、そのまま添えられるファイルがあります。

## vehicle-sil のバージョンを上げる

ECU とツールは、同じバージョンの vehicle-sil にそろえます。バージョンが違うと、`check` が `version-mismatch` を表示します。

| 順 | すること |
|---|---|
| 1 | 新しいバージョンのテンプレートから、`get_tools.py` と、`CMakeLists.txt` の `GIT_TAG` の行をコピーします。 |
| 2 | `python3 get_tools.py` をもう一度実行します。 |
| 3 | `cmake --build --preset linux` でビルドし直します（Windows は `windows`）。 |
| 4 | 旧版の YAML ファイルは `vehicle-sil-control migrate-check <path>`（または `.venv`／`requirements-control.txt` 環境の `python3 -m vehicle_sil_control migrate-check <path>`）で確認したうえで、YAML 1.2 Core 契約に合わせて形式ヘッダー（`vehicle_sil_simulation: 3`、`vehicle_sil_scenario: 2`、`vehicle_sil_scenario_template: 2`、`vehicle_sil_project: 2`、`vehicle_sil_dashboard: 2`、`vehicle_sil_codec: 1`）を更新します。形式 1 のシミュレーション構成から移行する場合はあわせて、`stop_at_ms`・`speed`・`late_tolerance_ms` を実行時の引数か要求ファイルへ移し、`start_timeout_ms` と `stop_timeout_ms` を `--participant-start-timeout-ms` と `--participant-stop-timeout-ms` へ移し、刻みを固定する場合は `time_step_ms` を設定ファイルに残します。 |

`get_tools.py` は、ツールに入っている JSON Schema を `schema/` にコピーし直し、`tools/current` が新しいツールディレクトリを指すように更新して、更新件数と変更なし件数を 1 行で表示します。これで、エディターの補完と検査が新しいバージョンのキーに対応します（`--setup-venv` で `.venv` を使っている場合は `python3 get_tools.py --setup-venv` を再実行して固定パッケージを同期してください）。更新された公式スキルは `tools/current/skills/` へ展開されますが、`.agents/skills/` と `.claude/skills/` は利用者の編集やリンクを黙って上書きしないため変更されません。公式スキルを使う場合は差分を確認したうえで `tools/current/skills/vehicle-sil-*` を `.agents/skills/` へコピーしてください（手順は「[AI コーディングエージェントとの連携](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/ai-workflow.md#既存プロジェクトでのスキル更新)」を参照してください）。変更点と対応のしかたは、vehicle-sil の `CHANGELOG.md` にあります。

## 次に読むもの

- ECU を 1 つ追加して、Python から変数を読み書きする → [最初の ECU を作る](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/howto/first-ecu.md)（J1939 での通信と、デバッガーからの起動も）
- J1939 のノードを書く → [J1939 のノードの作り方](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/j1939-guide.md)、[型付きメッセージ](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/j1939-codec.md)
- 読取専用の派生変数プラグインを追加する（C99 ヘッダーは `tools/current/include`） → [派生変数プラグイン](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/derived-plugins.md)
- 設定ファイルとコマンドを調べる → [設定ファイル](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/simulation-config.md)、[照合](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/simulation-check.md)、[実行](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/simulation-run.md)、[シナリオ](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/scenario.md)、[ブラウザの GUI](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.2/docs/ja/gui.md)

## ライセンス

このテンプレートのファイルは MIT-0（MIT No Attribution、`LICENSE`）です。コピーして作ったプロジェクトに、このテンプレートの著作権やライセンスの表示を残す必要はありません。同梱の `schema/` と `.agents/skills/` は vehicle-sil 本体からのコピーであり、MIT ライセンスのままです。テンプレートが取り込む vehicle-sil 本体とその依存ライブラリは、それぞれのライセンスのままです（vehicle-sil は MIT。依存ライブラリは vehicle-sil の `THIRD_PARTY_NOTICES.md`）。
