# ビルドと取り込み

[English](../build.md)

vehicle-sil 自体のビルド方法と、自分の CMake プロジェクトに vehicle-sil を取り込む方法をまとめたドキュメントです。

| したいこと | 読む節 |
|---|---|
| リポジトリをビルドして、テストを実行する | [必要なもの](#必要なもの)、[vehicle-sil 自体をビルドする](#vehicle-sil-自体をビルドする) |
| ビルドせずにツールを使う | [ビルド済みのツール](#ビルド済みのツール) |
| 自分の CMake プロジェクトから使う | [外部プロジェクトから使う（FetchContent）](#外部プロジェクトから使うfetchcontent) |
| ECU を、ほかのファイルなしで動く 1 つの実行ファイルにして配布する | [1 つの実行ファイルにする（`VEHICLE_SIL_STATIC`）](#1-つの実行ファイルにするvehicle_sil_static) |

## 必要なもの

| 必要なもの | 用途 | Linux | Windows |
|---|---|---|---|
| コンパイラ | すべてのビルド | C++20 に対応した GCC（標準）か Clang | MSYS2 UCRT64 の MinGW-w64 GCC |
| CMake 3.21 以上、Ninja | すべてのビルド | ディストリビューションのパッケージ | MSYS2 のパッケージ |
| Git | クローンと、SIL Kit へのパッチの適用 | ディストリビューションのパッケージ | MSYS2 のパッケージ |
| Python 3.11 以上と PyYAML | テストとサンプルのビルド、型付きメッセージの生成 | [uv](https://docs.astral.sh/uv/) でのインストールを勧めます。 | MSYS2 のパッケージ |
| Python 3.11 以上と grpcio、grpcio-tools、protobuf | Control API の Python クライアントとブラウザー GUI サーバー | uv でのインストールを勧めます。 | MSYS2 のパッケージ（CTest 用）／uv 管理の標準 Windows 版 CPython（GUI と Control API 用） |

Control Server をビルドし、gRPC を FetchContent で取り込むときは、CMake 3.28 以上が必要です（[dependencies.md](dependencies.md) の「gRPC と Protocol Buffers」）。

### コンパイラ方針（MSVC 非対応）とプロセス境界

**MSVC（Visual Studio の C++ コンパイラ）は、vehicle-sil のライブラリと C++ の ECU 実行ファイルのビルドに対して公式に非対応です。** 対応するツールチェーンは、Linux の GCC / Clang と、Windows の MSYS2 UCRT64 の MinGW-w64 GCC です。

ただし、vehicle-sil の各要素は、プロセス内での C++ ABI リンクではなく、**OS のプロセス境界**をまたいだ通信プロトコルと IPC でつながります。

| 境界 | プロトコル / 形式 | できること |
|---|---|---|
| participant（`ecu_main`、ブリッジ、外部モデル）↔ `vehicle_sil_launch` | SIL Kit（TCP / ドメインソケット） | 別プロセスであれば、SIL Kit を直接使う既存の Windows / MSVC モデル（`manual: true`、`describe: false`）でも、vehicle-sil の C++ ライブラリをリンクせずに同じシミュレーションへ参加できます。 |
| 外部ツール / スクリプト ↔ `vehicle_sil_launch --control` | gRPC / Protocol Buffers | gRPC に対応した任意の言語・コンパイラから、プロセス境界越しに仮想時間と ECU 変数を操作できます。 |
| ランチャー / GUI サーバー ↔ `vehicle_sil_launch` | CLI、`--describe` JSON、Events v4 NDJSON | 言語・コンパイラに依存しない子プロセス連携です（`vehicle-sil-tools-*-windows-x86_64.zip` の `vehicle_sil_launch` はランタイム DLL に依存しない独立した静的 MinGW 実行ファイルです）。 |
| 自作画面 / ツール ↔ `vehicle-sil-gui` | HTTP / WebSocket | C++ ツールチェーンなしでブラウザーや Node.js クライアントから接続できます。 |

必要なものがそろっているかは、クローンした後に `scripts/doctor.py` で確認できます。読むだけのスクリプトで、足りないものにはインストールの方法を表示します。

### Python（uv）

Python のバージョンと依存パッケージは、リポジトリ直下の `pyproject.toml`、`.python-version`、`uv.lock` で決めています。[uv](https://docs.astral.sh/uv/) があれば、次のコマンドで、開発用の Python と依存パッケージのすべてが `.venv` に入ります。`.python-version` の Python が PC になければ、uv がダウンロードします。

```sh
uv sync                        # すべて（既定の dev グループ）
uv sync --only-group codegen   # 型付きメッセージの生成だけ（PyYAML）
uv sync --only-group control   # Control API のクライアントだけ（grpcio、grpcio-tools、protobuf）
uv sync --only-group gui       # ブラウザー GUI サーバーとテスト（grpcio、protobuf、grpcio-tools を含む）
```

`--only-group` は、ほかのグループのパッケージを `.venv` から削除します。たとえば `uv sync --only-group control` の後は、型付きメッセージの生成に `.venv` を使えません。迷ったら `uv sync` にします。

CMake が使う Python は、ビルドのしかたで決まります（[dependencies.md](dependencies.md) の「Python の探し方」）。

| ビルド | CMake が使う Python |
|---|---|
| Linux で、vehicle-sil を最上位のプロジェクトとしてビルドする（`.venv` に必要なパッケージがある） | `.venv` の Python を先に使います（環境の有効化も Python の指定も不要です）。 |
| 同じビルドで、`.venv` がないか、必要なパッケージがない | `find_package(Python3)` で探します。 |
| FetchContent などで取り込んだ利用側のビルド | vehicle-sil の `.venv` を使いません。 |
| Windows のビルド | vehicle-sil の `.venv` を使いません。 |

依存パッケージを変えたら、`uv lock` で `uv.lock` を更新し、`pyproject.toml` と `uv.lock` の両方をコミットします。`uv sync --locked` は、`uv.lock` が `pyproject.toml` と合わないと失敗します。

対応する最も古いバージョン（3.11）と `.python-version` のバージョンで Python のコードを確認するには、`scripts/verify-python.py` を使います（C++ のビルドは不要です）。このスクリプトは、`pyproject.toml` に書いた依存の下限そのものでも 3.11 で確認します。そのため、下限は、テストを実行したバージョンになります。

uv を使わない場合は、`pyproject.toml` の `[dependency-groups]` にあるパッケージを pip でインストールしても構いません。

### Python と Node.js のバージョン要件

| ツール | 要件 | 根拠と検証 |
|---|---|---|
| Python（リポジトリ、GUI、Control API、コード生成） | `>= 3.11`（`pyproject.toml`、`.python-version` は `3.14` を固定） | スクリプトとテストが Python 3.11 以降の標準ライブラリ機能（`tomllib` など）と型注釈を使います。CI（`scripts/verify-python.py`）は `3.11`（`pyproject.toml` の下限そのものを含む）と `.python-version`（`3.14`）の両方で検証します。 |
| Python（`template/get_tools.py` のみ） | `>= 3.9`（標準ライブラリのみ） | テンプレート利用者がビルド済みツールを展開するだけなら 3.9 以上で足りますが、`vehicle-sil-gui` や `vehicle_sil_control` の実行には `3.11`〜`3.14`（`uv` 経由）が要ります。 |
| Node.js と npm（`gui/web` と `gui/client` のビルドのみ） | Node.js `^24.15.0 \|\| ^26.0.0`（`gui/web/.nvmrc`: `24`）、npm `>= 11.12.1` | Angular 22、TypeScript 6、Vitest 5、Playwright が要求します（`gui/web/package.json`）。`gui/web/.npmrc` が `engine-strict=true` を設定しているため範囲外では `npm ci` が止まり、CI の Node 24 Active LTS 環境と一致します。ビルド済みの画面を使うだけなら Node.js は不要です。 |

### Windows の Python と `uv` の使い分け

Windows では、CMake のコード生成／CTest と、ブラウザー GUI／Control API で **2 つの別々の Python を使います**（`cmake/VehicleSilPython.cmake` は Windows では意図的に `.venv` を使いません）。

| Windows での作業 | 使う Python | パッケージ / 準備 | 理由 |
|---|---|---|---|
| CMake ビルド（`vehicle_sil_add_j1939_codec`）、CTest のスキーマ・Control API テスト | MSYS2 UCRT64 の Python（`mingw-w64-ucrt-x86_64-python`） | `pacman -S mingw-w64-ucrt-x86_64-python-yaml`（テスト時は `-python-jsonschema`、`-python-grpcio`、`-python-grpcio-tools` も） | MinGW の CMake / CTest は MSYS2 UCRT64 環境で動き、Windows の `uv` の `.venv` に入る標準 Windows 版 CPython は MinGW ビルドでは未検証のためです。 |
| ブラウザー GUI（`vehicle-sil-gui`）、gRPC 付き `vehicle_sil_control`、`scripts/verify-python.py` | `uv`（`mingw-w64-ucrt-x86_64-uv` または Windows 版 `uv`）が管理する標準 Windows 版 CPython | `uv sync`（リポジトリ）、または `uv run ...`（ビルド済みツール） | PyPI のビルド済み wheel（`aiohttp`、`pydantic-core`、`grpcio`）は標準 Windows 版 CPython 向けであり、MSYS2 の Python にはインストールできないためです。 |
| テンプレートの `get_tools.py` | MSYS2 の Python と標準 Windows 版 Python のどちらでも可（`>= 3.9`） | なし（標準ライブラリのみ） | どちらでも動き、呼び出したシェルに合う `PATH` 設定行を表示します。 |
| GUI 画面のビルドとテスト（`scripts/verify-web.py`） | Windows 版 Python（python.org または MSYS2）＋ Windows 版 Node.js | `npm --prefix gui/web ci` | Windows 版 Node.js（`^24.15.0 \|\| ^26.0.0`）と Chromium を使います。 |

## vehicle-sil 自体をビルドする

SIL Kit のパッチ（`patches/sil-kit/`）は、クローンした時点では適用されていません。`cmake --preset …` の configure のときに、ビルドのディレクトリの中のコピーに適用します（`external/sil-kit` は上流のままです）。使うコミット、適用したパッチ、コピーの場所は、configure の出力の `vehicle-sil: sil-kit (…) + … patch(es) … -> …` の行でわかります。

### Linux

WSL では、`/mnt/c` のようなマウントされた Windows ドライブではなく、WSL の Linux ファイルシステム上（たとえば `~/` 配下）にクローンしてビルドしてください（9p ファイルシステムではビルドが非常に遅くなります）。また、Windows と WSL で同じ作業ツリーや `node_modules` を共有しないでください。

```sh
git clone --recursive https://github.com/rahanahu/vehicle-sil.git
cd vehicle-sil
scripts/doctor.py                      # 必要なものがそろっているかを 1 行ずつ表示する
uv sync                                # ビルドが使う Python のパッケージをインストールする
cmake --preset linux-gcc-debug
cmake --build --preset linux-gcc-debug
ctest --preset linux-gcc-debug
```

3 つのコマンドの `linux-gcc-debug` は、次のプリセットに替えられます。README の「[リポジトリからビルドする](../../README.ja.md#リポジトリからビルドする)」は `linux-gcc-control` を使っています。

| プリセット | 内容 | 追加で必要なもの |
|---|---|---|
| `linux-gcc-debug`、`linux-gcc-release` | GCC（Debug / Release） | なし |
| `linux-clang-debug` | Clang（Debug） | なし |
| `linux-clang-asan`、`linux-clang-tsan` | Clang の Debug と、AddressSanitizer + UBSan または ThreadSanitizer | なし |
| `linux-gcc-asan`、`linux-gcc-tsan` | GCC の Debug とサニタイザー | `libasan`、`libubsan`、`libtsan` のパッケージ |
| `linux-gcc-static` | Release で `VEHICLE_SIL_STATIC=ON`（下の「1 つの実行ファイルにする（`VEHICLE_SIL_STATIC`）」） | 静的な libstdc++（Fedora は `libstdc++-static`） |
| `linux-gcc-control` | GCC の Debug で `VEHICLE_SIL_BUILD_CONTROL_SERVER=ON`、`VEHICLE_SIL_FAULT_INJECTION=ON`（テスト専用） | gRPC が PC になければ、CMake 3.28 以上と、最初の configure のときの Git とネットワーク |

`linux-gcc-control` は、Control Server とそのテストもビルドします（[control-api.md](control-api.md) の「ビルド」）。ブラウザー GUI（`vehicle-sil-gui` と `scripts/run-gui.py`）には Control Server つきのビルド（Linux は `linux-gcc-control`、Windows MSYS2 UCRT64 は `windows-mingw-control`）が必須です。GUI を経由しないランチャーの既定プリセットは変更していません。gRPC が見つからなければ、固定したバージョンを FetchContent で取り込んでビルドします。Python のクライアントのテストは、grpcio と grpcio-tools のある Python（`uv sync`）があるときだけ登録します。

`scripts/verify.py --linux` は `CMakePresets.json` で既定に指定した 5 つのプリセット（`linux-gcc-debug`、`linux-gcc-release`、`linux-clang-debug`、`linux-clang-asan`、`linux-clang-tsan`）を実行し、`linux-gcc-static`、`linux-gcc-asan`、`linux-gcc-tsan`、`linux-gcc-control` は含みません。これらは名前を指定して実行するか、`--all-linux` で Linux のプリセットをすべて実行します。

ThreadSanitizer のプリセットのテストは、誤検出とわかっている報告だけを `cmake/tsan-suppressions.txt` で抑えます（1 件ごとに理由を書いています）。

`-DVEHICLE_SIL_WARNINGS_AS_ERRORS=ON` を付けると、vehicle-sil 自身のターゲットの警告をエラーにします。

コミット前の確認には `scripts/verify.py --linux` が使えます（[AGENTS.md](../../AGENTS.md#verification-and-scripts)）。

### Windows（MSYS2 UCRT64）

Windows では、利用目的に応じて次の 2 つの手順から選びます。

| 手順 | C++ ビルドを行うシェル | ツール・Python・GUI を実行するシェル |
|---|---|---|
| **ビルド済み ZIP＋テンプレート**（`vehicle-sil-tools-*-windows-x86_64.zip`＋`vehicle-sil-template-*.zip`） | MSYS2 UCRT64（または `PATH` 上の単体 UCRT64 MinGW-w64）で `cmake --preset windows` / `cmake --build --preset windows` | 通常の PowerShell（`uv run --no-project python get_tools.py`、`tools/current/bin` の `PATH` 追加、`vehicle_sil_launch`、`vehicle-sil-control`、`vehicle-sil-gui`） |
| **リポジトリからの自前ビルド** | MSYS2 UCRT64 シェル（`cmake`、Ninja、`ctest`） | 通常の PowerShell（`uv sync`、`npm --prefix gui/web ci`、`npm --prefix gui/web run build`、`vehicle_sil_launch`、`scripts/run-gui.py`） |

**自前ビルド**では、MSYS2 の GCC（MinGW-w64、UCRT 版）でビルドします。C++ の configure、ビルド、CTest は MSYS2 の「UCRT64」シェル（この GCC、CMake、Ninja が `PATH` に入った bash）で実行します。

まず、PowerShell かコマンドプロンプトで、MSYS2 をインストールして UCRT64 シェルに入ります。

```powershell
winget install MSYS2.MSYS2
C:\msys64\msys2_shell.cmd -ucrt64 -defterm -here -no-start
```

2 行目は、今のターミナルのまま、今のディレクトリで UCRT64 シェルに入ります（スタートメニューの「MSYS2 UCRT64」でも同じシェルが開きます）。`echo $MSYSTEM` が `UCRT64` を表示すれば、正しいシェルです。以下の `pacman`、`cmake`、`ctest` は、この **MSYS2 UCRT64** シェルで実行します（Control Server とブラウザー GUI 向けの `windows-mingw-control` をビルドする場合は `mingw-w64-ucrt-x86_64-grpc` も入れます）。

```sh
pacman -S --needed git mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-cmake mingw-w64-ucrt-x86_64-ninja \
  mingw-w64-ucrt-x86_64-python mingw-w64-ucrt-x86_64-python-yaml mingw-w64-ucrt-x86_64-grpc
git clone --recursive https://github.com/rahanahu/vehicle-sil.git
cd vehicle-sil
cmake --preset windows-mingw-control
cmake --build --preset windows-mingw-control
ctest --preset windows-mingw-control
```

`uv sync`、Web フロントエンドのビルド、`vehicle_sil_launch` や GUI の起動は **通常の PowerShell**（リポジトリのルート）に戻って実行します（ビルドした実行ファイルはランタイム DLL を隣に持つため、MSYS2 の外からそのまま起動できます）。

```powershell
uv sync
npm --prefix gui/web ci
npm --prefix gui/web run build
uv run --no-project python scripts/run-gui.py
```

（Control Server やブラウザー GUI が不要な場合は、UCRT64 シェルで `windows-mingw-control` の代わりに `windows-mingw-release` または `windows-mingw-debug` を使い、`mingw-w64-ucrt-x86_64-grpc` を省けます。）

Windows のプリセットは次の 4 つです（いずれも MinGW-w64 GCC と Ninja を使います）。

| プリセット | ビルド種別 | オプション | 追加で必要なもの |
|---|---|---|---|
| `windows-mingw-debug` | Debug | 既定の共有 SIL Kit とランタイム DLL | MSYS2 UCRT64 ツールチェーン＋`python`＋`python-yaml` |
| `windows-mingw-release` | Release | 既定の共有 SIL Kit とランタイム DLL | MSYS2 UCRT64 ツールチェーン＋`python`＋`python-yaml` |
| `windows-mingw-static` | Release | `VEHICLE_SIL_STATIC=ON`（ランタイム DLL は 0 個） | MSYS2 UCRT64 ツールチェーン＋`python`＋`python-yaml` |
| `windows-mingw-control` | Debug | `VEHICLE_SIL_BUILD_CONTROL_SERVER=ON`、`VEHICLE_SIL_FAULT_INJECTION=ON` | `mingw-w64-ucrt-x86_64-grpc`（または CMake 3.28 以上＋最初の configure 時の Git とネットワークで FetchContent） |

MSYS2 を入れずにスタンドアロン UCRT64 MinGW-w64 GCC・CMake・Ninja・Git と `uv run --no-project python get_tools.py` でテンプレート ECU をビルドする手順は [template/README.ja.md](../../template/README.ja.md) を参照してください。

実行ファイルが読み込む DLL の扱いは次のとおりです。

| ビルド | DLL の扱い（`vehicle_sil_copy_runtime_dlls(<target>)`） |
|---|---|
| 非静的 MinGW（`VEHICLE_SIL_STATIC=OFF`、既定） | `POST_BUILD` で、`SilKit.dll`（または `SilKitd.dll`）と、使用中のツールチェーンに一致する MinGW ランタイム DLL（GCC は `libstdc++-6.dll`、`libgcc_s_{seh,dw2,sjlj}-1.dll` — UCRT64 x86_64 では `libgcc_s_seh-1.dll` — と `libwinpthread-1.dll`。Clang は `libc++.dll`、`libunwind.dll`、`libwinpthread-1.dll` だが Windows CI では未検証）の両方を各実行ファイルの隣へコピーします（`cmake/VehicleSilHelpers.cmake` / `cmake/VehicleSilCopyDlls.cmake` で並列 Ninja ビルド向けにプロセスロック付き）。ビルドした実行ファイルは、`C:\msys64\ucrt64\bin` を `PATH` に足さなくても UCRT64 シェルの外（PowerShell や `vehicle_sil_launch` など）から起動できます。 |
| 静的（`VEHICLE_SIL_STATIC=ON`、`windows-mingw-static` など） | SIL Kit と MinGW/C++ ランタイムを静的にリンクするため、`vehicle_sil_copy_runtime_dlls()` は **0 個の DLL** をコピーします。 |

検証済みの Windows MinGW 構成は **MSYS2 UCRT64 GCC** です（Windows CI で不要なパスを除いた最小限の `PATH` によりテストしています）。Clang-MinGW のランタイム DLL コピー（`libc++.dll` / `libunwind.dll`、または `--target` / `--sysroot` 経由で解決される `libstdc++`）は CMake ヘルパーに実装されていますが、**ネイティブ Windows CI でのエンドツーエンド検証はまだ完了していません**（今後のフォローアップで検証予定）。

それでも Windows で実行ファイルが何も表示せずに終了する場合の切り分け方は次のとおりです。

| 終了コード | 原因 | 切り分けと直し方 |
|---|---|---|
| `0xC0000135` | 必要な DLL が見つかりません。 | ターゲットに `vehicle_sil_copy_runtime_dlls(<target>)` があるか確認します（または `VEHICLE_SIL_STATIC=ON` でビルドします）。`vehicle_sil_vector_xl_bridge.exe` は、ローカルのソースビルドでは一致した XL Driver Library SDK に `vxlapi64.dll` が含まれていると実行ファイルの隣へ自動コピーされます（[bridges.md](bridges.md#ビルド) の「ビルド」）。ビルド済みの `vehicle_sil_launch.exe` の隣へ置く（または別 PC へコピーする）場合は、`windows-mingw-static` でビルドし（`cmake --preset windows-mingw-static` と `cmake --build --preset windows-mingw-static --target vehicle_sil_vector_xl_bridge`）、`vxlapi64.dll`（`System32` または Vector SDK／ドライバーから）だけを必要とする形にしてください。非静的ビルド（`windows-mingw-release` / `windows-mingw-control`）は自身のビルドディレクトリにある `SilKit.dll` と MinGW ランタイム DLL も必要とするため、ビルド済みの `tools/current/bin/` へ混ぜないでください。 |
| `0xC0000139` | 互換性のない別バージョンの GCC/MinGW の DLL が読み込まれた（実行ファイルの隣に残った古い DLL や `PATH` 上の不一致 DLL などにより、エントリーポイントが不足している）。 | Windows は通常、`PATH` を検索する**前に**実行ファイルの隣にある DLL を読み込みます。まず実行ファイルの隣にある DLL を確認し、ビルドに使ったツールチェーンと一致しているか確かめてください。古い DLL や別ツールチェーンの DLL が残っている場合は、同じツールチェーンでクリーンリビルドし、`vehicle_sil_copy_runtime_dlls()` に一致する DLL をコピーし直させます。MSYS2 UCRT64 シェルの `ldd <exe>` はインポートされる DLL の一覧を表示し、PowerShell/cmd の `where.exe <dll>` は `PATH` 上の候補 DLL を調べるだけのコマンドです（Windows が実際にどの DLL を読み込んだかを示すものではありません）。解決が `PATH` にフォールバックする場合は、`C:\msys64\ucrt64\bin` をほかの MinGW ツールチェーンより前に置いてください。 |

## ビルド済みのツール

リリースのページで、ビルド済みのツールを OS ごとのアーカイブで配布します。

| アーカイブ | ビルドした環境 | 実行に必要なもの |
|---|---|---|
| `vehicle-sil-tools-<version>-linux-x86_64.tar.gz` | Ubuntu 22.04（x86_64） | glibc 2.35 以上（Ubuntu 22.04 と同じか新しい glibc）だけで、ほかの共有ライブラリは不要です。 |
| `vehicle-sil-tools-<version>-windows-x86_64.zip` | MSYS2 UCRT64 の MinGW | DLL を同梱しない 1 つの実行ファイルです（SIL Kit、gRPC、C++ のランタイムを静的にリンク）。 |

アーカイブには次のものが入っています。詳しい内容はアーカイブの `README.md` に、同梱しているものとそのライセンスは [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) にあります。

| 入っているもの | 補足 |
|---|---|
| `vehicle_sil_launch` | Control Server つきです。 |
| `vehicle_sil_can_bus_simulator` | 簡易 CAN ネットワークシミュレーターです（[simulation-run.md](simulation-run.md#can-選択通信障害注入)）。`vehicle_sil_launch` の隣にあり、`faults` ルールを含む実行で `vehicle_sil_launch` が起動します。 |
| `vehicle_sil_ethernet_bridge` | Ethernet のブリッジです（[ethernet-bridge.md](ethernet-bridge.md)）。`vehicle_sil_launch` の隣にあり、`vehicle_sil_launch run --connect` がそこで見つけます。`npcap`（Windows）と `pcap`（Linux）のバックエンドには Npcap か libpcap が要ります。アーカイブには入っていないので、自分でインストールします。 |
| `vehicle_sil_socketcan_bridge`（Linux のアーカイブだけ） | SocketCAN のブリッジです（[socketcan-bridge.md](socketcan-bridge.md)）。この PC の CAN アダプターか `vcan0` につなぎます。特権は要りません。`vehicle_sil_launch run --connect CAN=can0` で起動します。 |
| GUI サーバーと画面 | アーカイブ同梱の `vehicle_sil_launch`（Control Server つき）、ハッシュ付き `python/requirements.txt`（`grpcio` と `protobuf` を含む）、および生成済み gRPC スタブ `python/vehicle_sil_control/_generated/` で動きます（コンパイラや `grpcio-tools` は不要です）。 |
| Control API の Python クライアント | gRPC のスタブと、オフラインの `.canlog` クエリや `--codec` デコード用の `python/vehicle_sil_control/_native/`（Linux は `libvehicle_sil_can_log_c.so`、Windows は `vehicle_sil_can_log_c.dll`）を含みます。 |
| GUI のクライアントのライブラリ | 共通チャンクの ES モジュール（`client/chunks/` を含む `client/` 一式。GUI サーバーの外で使うときは一式をそのままコピーします）と、型つきの npm のパッケージです。 |
| 自分の画面のテンプレート（`gui_starter/`） | `vehicle-sil-gui --web gui_starter simulation.yaml` で使います。 |
| JSON Schema（`schema/`） | `simulation.schema.json`、`scenario.schema.json`、`scenario-template.schema.json`、`codec.schema.json`、`run-request.schema.json`、`dashboard.schema.json`、`project.schema.json`、`timeline.schema.json`、`control-metrics.schema.json`。 |
| GUI サーバー API 契約（`protocol/`） | オフラインの `openapi.yaml` と `protocol/schemas/` 配下の Draft 2020-12 JSON Schema（`ws-server`、`ws-client`、`ws-command-event`、`cli-json`）。 |
| 利用者向け公式エージェントスキル（`skills/`） | AI コーディングエージェント向けの `vehicle-sil-scenarios`、`vehicle-sil-debug`、`vehicle-sil-probe`、`vehicle-sil-ecu`、`vehicle-sil-gui`（[ai-workflow.md](ai-workflow.md)）。 |
| ライセンスの表示 | `LICENSE`、`THIRD_PARTY_NOTICES.md`、`licenses/`。 |

公式のビルド済みアーカイブには、Vector XL の CAN ブリッジ（`vehicle_sil_vector_xl_bridge.exe` および `vxlapi64.dll`）は**含まれていません**（Vector の XL Driver Library がないとビルドできないためです）。ビルド済みツールと組み合わせて Vector XL を使う（または別 PC へコピーする）場合は、`windows-mingw-static` でブリッジを別途ビルドし（`cmake --preset windows-mingw-static` と `cmake --build --preset windows-mingw-static --target vehicle_sil_vector_xl_bridge`）、`vehicle_sil_vector_xl_bridge.exe`（`System32` にない場合は Vector SDK／ドライバーの `vxlapi64.dll` もあわせて）を `vehicle_sil_launch` の隣か `PATH` 上に置いてください。非静的ビルドの `SilKit.dll` や MinGW ランタイム DLL をビルド済みの `tools/current/bin/` へ混ぜないでください（[bridges.md](bridges.md#ビルド) の「ビルド」）。

Windows でビルド済み ZIP とテンプレート（`vehicle-sil-template-*.zip`）を使う場合は、**通常の PowerShell** で `uv run --no-project python get_tools.py`（または `python get_tools.py`）の実行、`tools/current/bin` の `PATH` 追加、および `vehicle_sil_launch`・`vehicle-sil-control`・`vehicle-sil-gui` の実行を行い、テンプレート ECU のビルド（`cmake --preset windows` / `cmake --build --preset windows`）は **MSYS2 UCRT64**（または単体 UCRT64 MinGW）で行います（[template/README.ja.md](../../template/README.ja.md)）。

`vehicle-sil-control` の gRPC・YAML コマンド向けに Python 仮想環境を整えるには、`python3 get_tools.py --setup-venv`（Windows では `python get_tools.py --setup-venv`）を実行します。`--archive` を指定せず標準のバージョン付きディレクトリ（`tools/vehicle-sil-tools-<version>-<platform>/`）がない場合、`--setup-venv` は `tools/current/` または `tools/` に直接展開済みのアーカイブも、ダウンロードせずにオフラインで再利用します。ただし `VERSION` の厳密一致に加え、`python/requirements-control.txt` と `bin/vehicle_sil_launch`（Windows では `.exe`）が揃っていることが条件です（既存の `tools/current/` ディレクトリやシンボリックリンクは変更しません）。カレントディレクトリに `get_tools.py` がない場合は、依存関係を導入済みの Python 3.11+ を `VEHICLE_SIL_PYTHON` に指定するか、`python -m pip install --require-hashes -r "<tools>/python/requirements-control.txt"` で直接インストールしてください。

ブラウザの GUI に自分の画面を作るときは、同じ版のクライアントのライブラリを `npm install @vehicle-sil/gui-client@<version>`（npm のレジストリから）でインストールするか、リリースのページの `vehicle-sil-gui-client-<version>.tgz` を `npm install <その URL かファイル>` でインストールします。クライアントのライブラリを `@vehicle-sil/gui-client` として使えます（[gui-custom-screen.md](gui-custom-screen.md#自分の画面を作る) の「自分の画面を作る」）。同じファイルが、ツールのアーカイブの `client/` にも入っています。

アーカイブは `scripts/package.py` が作ります。

| サブコマンド | すること |
|---|---|
| `tools` | ツールのアーカイブを作ります。 |
| `verify` | アーカイブを、利用者の手順で確認します。 |
| `template` | テンプレートのアーカイブを作ります。 |

引数は `scripts/package.py --help` で表示します（たとえば `--grpc-prefix <dir>` を渡すと、FetchContent で gRPC をビルドし直す代わりに `licenses/grpc/` 同梱済みの静的 gRPC インストール prefix を再利用します）。タグ `v<version>` を push すると、GitHub Actions が両方の OS でアーカイブを作って確認し、リリースの下書きに添付します。下書きを公開すると、GitHub Actions がそのクライアントのライブラリのパッケージを npm のレジストリに公開します（[code-map-build.md](../code-map-build.md#publish-the-client-library-to-npm) の「Publish the client library to npm」）。

## 外部プロジェクトから使う（FetchContent）

自分の CMake プロジェクトの `CMakeLists.txt` に、次のように書きます。

```cmake
cmake_minimum_required(VERSION 3.21)
project(example LANGUAGES C CXX)

include(FetchContent)

FetchContent_Declare(
  vehicle_sil
  GIT_REPOSITORY https://github.com/rahanahu/vehicle-sil.git
  GIT_TAG <固定するリリースタグまたはコミットハッシュ>)   # ツールとそろえたリリースタグ（例: v0.5.0）か完全なコミットハッシュを指定する

FetchContent_MakeAvailable(vehicle_sil)

add_executable(example main.cpp)
target_link_libraries(example PRIVATE vehicle_sil::simulation vehicle_sil::j1939_periodic_sender)   # core だけなら vehicle_sil::core
vehicle_sil_copy_runtime_dlls(example)   # Windows: 非静的ビルドでは SilKit.dll と MinGW ランタイム DLL をコピーする（VEHICLE_SIL_STATIC=ON では 0 個、ほかでは何もしない）
```

新しく始めるときは、これを書いてあるテンプレート [template/](../../template) をコピーするのが早道です（README の「[クイックスタート](../../README.ja.md#クイックスタート)」）。完全な例は [examples/fetchcontent_consumer](../../examples/fetchcontent_consumer) にあります。

| 項目 | 取り込んだときの動作 |
|---|---|
| SIL Kit | vehicle-sil のサブモジュールとして自動で取得、設定されるので、利用側で個別に設定する必要はありません。 |
| SIL Kit へのパッチ | ビルドツリーにコピーしたソースに `patches/sil-kit/` のパッチを適用したものを使います（[dependencies.md](dependencies.md)）。 |
| Git | パッチの適用に使います。 |
| リンクしないライブラリ | ビルドされません。 |

主な公開 CMake ターゲット（`GIT_TAG` は `vehicle_sil_launch` / `vehicle-sil-gui` と同じリリースにそろえてください。全ターゲットと安定度の段階は [architecture.md](architecture.md#ターゲット) を参照）:

| ターゲット | 用途 |
|---|---|
| `vehicle_sil::simulation` | `vehicle_sil::Ecu`、`vehicle_sil::ecu_main()`、`vehicle_sil::Simulation`（ECU 実行ファイルの標準ターゲット） |
| `vehicle_sil::j1939_periodic_sender` | J1939 `PeriodicSender` ヘルパー（`<vehicle_sil/j1939/periodic_sender.hpp>`） |
| `vehicle_sil::j1939_monitor` | J1939 `Monitor` や応答監視のヘルパー |
| `vehicle_sil::spy` | 受信専用の `Spy` participant（`<vehicle_sil/spy/spy.hpp>`）。CAN/J1939 通信を変数として公開 |
| `vehicle_sil::local`、`vehicle_sil::testkit` | プロセス内の `LocalBench`、J1939 の `FrameLog` / `J1939Events`、テスト向け故障注入 |
| `vehicle_sil::core` | 低レベルの SIL Kit ライフサイクルおよびコントローラー実行基盤 |

最小の `main.cpp` は次のとおりです。

```cpp
#include <vehicle_sil/j1939/periodic_sender.hpp>
#include <vehicle_sil/simulation/simulation.hpp>

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <span>

namespace j1939 = vehicle_sil::j1939;
using namespace std::chrono_literals;

// ECU は Ecu& を受け取るクラスにする。モデルの状態（ここでは rpm_）も ECU のクラスが持つ
class Engine {
public:
    explicit Engine(vehicle_sil::Ecu& ecu) {
        auto& node = ecu.j1939("J1939_CAN1").add_node(
            {.address = 0x00, .name = j1939::Name{}.set_identity_number(0x2345).set_manufacturer_code(0x7F0)});   // Address Claim はスタックが行う
        node.attach<j1939::PeriodicSender>(j1939::Pgn{0xFF10}, 100ms,   // アドレスを得てから 100 ms ごとに送信する
                                           [this](std::span<std::uint8_t> out) -> std::size_t {
                                               out[0] = static_cast<std::uint8_t>(rpm_ & 0xFF);
                                               out[1] = static_cast<std::uint8_t>(rpm_ >> 8);
                                               return 2;
                                           });
        ecu.every(10ms, [this](vehicle_sil::SimTime) { rpm_ = static_cast<std::uint16_t>(rpm_ + 10); });
    }
private:
    std::uint16_t rpm_ = 0;
};

int main() {
    vehicle_sil::Simulation sim(vehicle_sil::SilKitOptions{});   // SIL Kit の仮想時間。registry はプロセス内に立つ
    sim.add<Engine>("Engine", 10ms);
    sim.run_for(3s);
}
```

受信、Request と応答、受信の監視、テストの書き方は [j1939-guide.md](j1939-guide.md) にあります。

信号を YAML で定義して型付きメッセージにするときは、`vehicle_sil_add_j1939_codec(<target> <definition.yaml>)` を呼び、`<target>` をリンクします。Python 3.11 以上と PyYAML が必要です（[j1939-codec.md](j1939-codec.md)）。

### 1 つの実行ファイルにする（`VEHICLE_SIL_STATIC`）

ECU の実行ファイルを、ほかのファイルなしで配布したいときは、`-DVEHICLE_SIL_STATIC=ON` を付けて configure します（既定は OFF）。SIL Kit を静的ライブラリとしてビルドし、SIL Kit をリンクする実行ファイルに、C++ のランタイムも静的にリンクします。

| ビルドするもの | 指定のしかた |
|---|---|
| vehicle-sil 自体 | `cmake --preset linux-gcc-static`（Windows は `windows-mingw-static`） |
| FetchContent で取り込む自分のプロジェクト | configure に `-DVEHICLE_SIL_STATIC=ON` を渡すか、`FetchContent_MakeAvailable` の前に `set(VEHICLE_SIL_STATIC ON)` を書きます。 |
| テンプレートのプロジェクト | `cmake --preset linux -DVEHICLE_SIL_STATIC=ON` |

| OS | 不要になるファイル | ビルドに追加で必要なもの |
|---|---|---|
| Linux | `libSilKit.so`、`libstdc++`、`libgcc_s` | 静的な libstdc++（Fedora は `libstdc++-static`。Debian と Ubuntu は `libstdc++-<version>-dev` に入っています） |
| Windows（MinGW） | `SilKit.dll`、`libstdc++-6.dll`、`libgcc_s_seh-1.dll`、`libwinpthread-1.dll` | なし（`-static` でリンクします） |

Linux の glibc は共有ライブラリのままです。glibc を静的にリンクしたプログラムは、名前の解決などのモジュールを読み込めず、かえって動く環境が限られるためです。

Windows で `VEHICLE_SIL_STATIC=ON` のときは、コピーするランタイム DLL がなくなるので、`vehicle_sil_copy_runtime_dlls()` は 0 個をコピーします。

実行ファイルは、SIL Kit の分だけ大きくなります。

#### 配布するときに添えるライセンスの表示

`VEHICLE_SIL_STATIC=ON` でリンクした実行ファイルには、SIL Kit、SIL Kit がコンパイルして取り込むコード、C++ のランタイムが入っています。配布するときは、次のライセンスの表示を実行ファイルに添えます。

| 入っているもの | 添えるもの | 補足 |
|---|---|---|
| vehicle-sil | `LICENSE`（MIT） | vehicle-sil のライブラリは静的ライブラリなので、`VEHICLE_SIL_STATIC` を付けない ECU の実行ファイルにも添えます。 |
| SIL Kit | `external/sil-kit/LICENSE` | — |
| SIL Kit がコンパイルして取り込むコード | `external/sil-kit/ThirdParty/LICENSES.rst`、`external/sil-kit/ThirdParty/` の下にある fmt、spdlog、asio のライセンスのファイル、`external/sil-kit/SilKitConfig/ThirdParty/rapidyaml/rapidyaml.hpp` の中の表示 | — |
| libstdc++、libgcc（Linux、Windows） | なし | GCC Runtime Library Exception は、GCC でコンパイルしたプログラムに表示を求めません。 |
| winpthreads、mingw-w64 の C ランタイム（Windows の MinGW） | MSYS2 が `/ucrt64/share/licenses/winpthreads/` と `/ucrt64/share/licenses/crt/` にインストールするファイル | C ランタイムとスタートアップコードは、`VEHICLE_SIL_STATIC` を付けなくても、MinGW のすべての実行ファイルに入っています。 |

ビルド済みのツールのアーカイブに、同じファイルが入っています。そのままコピーして添えられます。

| アーカイブの中のディレクトリ | 入っているもの |
|---|---|
| `licenses/sil-kit/` | 上の表の SIL Kit の 2 行のファイル一式です（`rapidyaml.hpp` の中の表示は、`rapidyaml-notices.txt` に抜き出してあります）。 |
| `licenses/msys2/`（Windows のアーカイブ） | MSYS2 がインストールする winpthreads と C ランタイムのライセンスのファイルです。 |

## 関連するドキュメント

- 最初に試すコマンド → README の「[クイックスタート](../../README.ja.md#クイックスタート)」
- 検証のスクリプト → [AGENTS.md](../../AGENTS.md)
- テストのラベルと実行方法 → [code-map.md](../code-map.md)
- ECU の書き方 → [j1939-guide.md](j1939-guide.md)
- SIL Kit の固定、パッチ、gRPC、Python の探し方 → [dependencies.md](dependencies.md)
