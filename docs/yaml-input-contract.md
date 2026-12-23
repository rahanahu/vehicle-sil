# YAML Input Contract

[日本語](ja/yaml-input-contract.md)

Every YAML file owned by `vehicle-sil` follows one shared input rule based on YAML 1.2 Core scalar resolution, with strict numeric spelling and syntax guards before field-level validation.

| To find | See |
|---|---|
| Required root headers and format versions | [Format identifiers and versions](#format-identifiers-and-versions) |
| Booleans, strings, integers, and reals | [Scalar rules](#scalar-rules) |
| Explicit `null` vs. omitting a key | [Null and omission](#null-and-omission) |
| Fractions, quoted hex, template forwarding, and 64-bit precision | [Dedicated string grammars and 64-bit integers](#dedicated-string-grammars-and-64-bit-integers) |
| Directives, single-document rule, forbidden syntax, and characters | [Syntax and encoding limits](#syntax-and-encoding-limits) |
| Checking legacy files before upgrading | [Migrating existing YAML files](#migrating-existing-yaml-files) |

## Format identifiers and versions

Each owned YAML file must declare its root format version as an exact unquoted integer (`1.0`, `"1"`, and `true` are rejected with `format-version` for `simulation`/`peer`/`scenario`/`scenario_template` or `yaml-format-version` for `dashboard`/`project`/`codec`). Legacy headers or unlabeled Codec files are rejected with guidance to inspect them using `python3 -m vehicle_sil_control migrate-check`.

| Owned YAML file | Required root header | Schema | Reference |
|---|---|---|---|
| Simulation configuration | `vehicle_sil_simulation: 3` | [schema/simulation.schema.json](../schema/simulation.schema.json) | [simulation-config.md](simulation-config.md) |
| Standalone peer definition | `vehicle_sil_peer: 1` | [schema/peer.schema.json](../schema/peer.schema.json) | [simulation-config.md](simulation-config.md#standalone-peer-definitions-peer-vehicle_sil_peer-1) |
| Scenario | `vehicle_sil_scenario: 2` | [schema/scenario.schema.json](../schema/scenario.schema.json) | [scenario.md](scenario.md) |
| Scenario template | `vehicle_sil_scenario_template: 2` | [schema/scenario-template.schema.json](../schema/scenario-template.schema.json) | [scenario.md](scenario.md#step-templates-template-vehicle_sil_scenario_template) |
| GUI project defaults (`vehicle-sil.yaml`) | `vehicle_sil_project: 2` | [schema/project.schema.json](../schema/project.schema.json) | [gui.md](gui.md#project-configuration-vehicle-silyaml) |
| GUI dashboard (`*.dashboard.yaml`) | `vehicle_sil_dashboard: 2` | [gui/protocol/dashboard.schema.json](../gui/protocol/dashboard.schema.json) | [gui-screens.md](gui-screens.md#dashboard-files) |
| CAN / J1939 Codec definition | `vehicle_sil_codec: 1` | [schema/codec.schema.json](../schema/codec.schema.json) | [j1939-codec.md](j1939-codec.md) |

In this repository, the canonical dashboard schema is [gui/protocol/dashboard.schema.json](../gui/protocol/dashboard.schema.json); distribution templates, `get_tools.py` user workspaces, and `vehicle_sil_launch init --kind dashboard` place or reference it at `schema/dashboard.schema.json`.

```yaml
# Example simulation configuration (vehicle_sil_simulation: 3)
vehicle_sil_simulation: 3
time_step_ms: 10
networks:
  - name: J1939_CAN
    kind: can
participants:
  - name: Engine
    command: [engine/vehicle_sil_engine_ecu, --port, "010"]
    step_ms: 10
```

```yaml
# Example CAN / J1939 Codec definition (vehicle_sil_codec: 1)
vehicle_sil_codec: 1
namespace: bench
messages:
  - name: Status
    proprietary_b: 0x0A
    signals:
      - {name: speed, start_bit: 0, length: 16, scale: 1/8, unit: rpm}
      - {name: pump, start_bit: 16, length: 2, values: {off: 0, on: 1}}
```

**Outside this YAML contract:**
- `.json` files (including legacy JSON format `2` for simulation configurations and legacy JSON scenarios) and JSON-only entrypoints (`--request`, `--timeline`, `--control-metrics`, canonical Codec JSON `schema_version: 1`, `serve` JSON commands/events) use JSON parsing rather than YAML rules.
- Vector `.dbc` files, external SIL Kit configurations (`--silkit-config`), Network Simulator configurations (`SchemaVersion: 1`), and repository CI/OpenAPI metadata keep their own formats.

## Scalar rules

Unquoted plain scalars are checked for forbidden numeric spellings first, then resolved in YAML 1.2 Core order (`null` -> `bool` -> `int` -> `real` -> `string`). Quoted scalars and block scalars (`|`, `>`) are always strings and are never implicitly converted to numbers or booleans by the parser.

| Scalar kind | Accepted unquoted forms | Rejected or treated differently |
|---|---|---|
| String | Any text that does not resolve as `null`, `bool`, `int`, `real`, or a forbidden numeric spelling; includes `on`, `off`, `yes`, `no`, `y`, `n`, `Engine_1`, `010_port`, `2026-12-07`, `1:10` | Quote strings that look like numbers, booleans, or null (`"010"`, `"true"`, `"10"`, `"null"`). |
| Boolean | `true`, `false` (recommended); Core variants `True`, `False`, `TRUE`, `FALSE` | `on`, `off`, `yes`, `no`, `y`, `n`, and mixed spellings such as `tRuE` are strings, not booleans. |
| Integer | Signed decimal `[-+]?(0|[1-9][0-9]*)` (e.g. `0`, `10`, `+5`, `-40`) or unsigned lowercase hex `0x[0-9a-fA-F]+` (e.g. `0x0A`, `0x000A`) | Write negative integers in decimal. Reals (`1.0`, `1e3`) are rejected in integer fields. |
| Real | Finite YAML 1.2 Core decimals with `.` or exponent (`0.5`, `.5`, `1.`, `1e3`, `-2.5e-3`) | Real fields accept both integers and reals. Overflow (`1e500`) and non-zero underflow to `0.0` (`1e-500`) fail with `yaml-number-range`. |

**Forbidden standalone numeric spellings (`yaml-number-spelling`):**
- Leading-zero decimals (including signed, decimal-point, or exponent forms): `010`, `-010`, `+010`, `00`, `01.5`, `01e3`
- Binary and octal prefixes: `0b1010`, `0B1010`, `0o10`, `0O10` (including signed forms)
- Digit separators: `1_000`, `0x1_0`, `1_0.5`
- Uppercase or signed hex: `0X1F`, `-0x10`, `+0x10`
- Non-finite floats: `.nan`, `.NaN`, `.NAN`, `.inf`, `+.inf`, `-.inf`, `.Inf`, `.INF`

These checks match standalone unquoted numeric tokens only—identifiers such as `Engine_1` or `010_port` remain valid strings.

## Null and omission

`null`, `Null`, `NULL`, `~`, and an empty value after `:` resolve to `null`; `""` is an empty string. Omitting an optional key applies its default or inherited value, whereas explicit `null` is accepted only on fields documented as nullable:

| File / field | Explicit `null` behavior |
|---|---|
| `simulation`: `variants.<name>` | Empty variant override (same as `{}`). |
| `simulation`: `participants[].variables.<name>.unit` | Clears any inherited ECU unit; omitting the key inherits the ECU's unit. |
| `dashboard`: `items[].options` (nested values) | Preserved as JSON `null` (`collapsed: null` is a type error; omit `collapsed` for `false`). |
| `codec`: `proprietary_a: null` | Legacy shorthand for PGN `0xEF00` (`proprietary_a: {}` is recommended). |
| All other optional keys (such as `namespace`, `selector`, `sa`, `da`, `simulation`, `paths.*`) | Rejected as `yaml-type`; omit the key when unused. |

## Dedicated string grammars and 64-bit integers

- **Codec `scale`, `offset`, `min`, and `max`**: accept finite integers/reals or exact decimal, exponent, or rational fraction strings (`1/8`, `"1/8"`, `"-1/2"`, `"1e-3"`, `"10"`, `"1.00000000000000001"`). Strings with leading zeros (`"010"`) or surrounding whitespace are rejected. Values are evaluated as exact rationals before computing raw bounds.
- **Simulation `networks[].external.ethertypes`**: accepts integer values and quoted hex strings (`"0x88b5"`).
- **Scenario template `"${name}"`**: passes the resolved parameter value with its original type (`bool`, `int`, `real`, or `string`) into the template without re-parsing the expanded text as YAML.
- **64-bit integer precision and Dashboard `options`**: C++ and Python readers convert integers directly from the source token without passing through 53-bit floating-point numbers. In free-form `items[].options` of `*.dashboard.yaml` (which are forwarded to browser JavaScript as JSON), integer values must stay within the JavaScript safe integer range `±(2^53 - 1)` (`±9007199254740991`); pass wider identifiers as quoted strings.

## Syntax and encoding limits

- **YAML version directive**: optional `%YAML 1.2` (must be followed by `---`). `%YAML 1.1`, other versions, duplicate `%YAML` directives, unknown directives, and `%TAG` directives are rejected (`yaml-version` / `yaml-syntax`).
- **Single document**: each file must contain exactly one YAML document (optional leading `---` and single trailing `...` are allowed; a second document or trailing empty `---` is rejected).
- **Owned `.yaml` / `.yml` files are always parsed as YAML**: even when the first non-whitespace character is `{`, owned YAML files and inline YAML are parsed as YAML flow mappings rather than JSON.
- **Duplicate keys**: duplicate keys in any mapping are rejected (`yaml-duplicate-key`) after decoding quoted/escaped key strings, reporting both the first and duplicate locations.
- **Forbidden YAML constructs**: anchors (`&name`), aliases (`*name`), merge keys (`<<`), explicit tags (`!tag`, `!!str`, `!!int`), and complex mapping keys (unquoted leading `?`, `:`, or `-` in flow collections) are rejected.
- **Encoding and characters**: UTF-8 with at most one leading BOM (`LF` or `CRLF` line endings; standalone `CR` and `NUL` bytes are rejected). Use spaces instead of raw tabs (write `\t` inside double quotes). Raw `NEL` (`U+0085`), `LS` (`U+2028`), `PS` (`U+2029`), lone UTF-16 surrogates, and active `\x80`..`\xFF` escapes inside double quotes are rejected; use direct UTF-8 characters or `\uXXXX` / `\UXXXXXXXX` instead.
- **Diagnostics**: errors report the file name, 1-based line and Unicode scalar column, field path, raw token, and error code (`yaml-syntax`, `yaml-version`, `yaml-limit`, `yaml-number-spelling`, `yaml-number-range`, `yaml-duplicate-key`, `yaml-type`, `format-version` for `simulation`/`peer`/`scenario`/`scenario_template`, or `yaml-format-version` for `dashboard`/`project`/`codec`). Note that JSON Schemas and `yaml-language-server` validate structure, keys, and JSON Schema types/ranges, whereas raw-text rules (such as `010`, `1.0` in an integer field, exact 64-bit bounds, and `yaml-duplicate-key`) are enforced by the `vehicle-sil` tools.

## Migrating existing YAML files

Run the read-only migration inspector before updating format versions on legacy YAML files. It never edits files—resolve the reported findings manually, then update the root format header.

**From a prebuilt tools archive** (`vehicle_sil_control` is bundled in `<tools>/python` and `migrate-check` requires PyYAML, so `-S` cannot be used):

```sh
# With a Python that already has PyYAML installed:
PYTHONPATH=<tools>/python python3 -m vehicle_sil_control migrate-check <file-or-dir>...

# Without system PyYAML (using uv and the bundled requirements.txt):
PYTHONPATH=<tools>/python uv run --no-project --with-requirements <tools>/python/requirements.txt \
  python -P -m vehicle_sil_control migrate-check <file-or-dir>...
```

On Windows Command Prompt, set `set "PYTHONPATH=<tools>\python"` first and run `uv run --no-project --with-requirements <tools>\python\requirements.txt python -P -m vehicle_sil_control migrate-check <file-or-dir>...`.

**When `vehicle_sil_control` and PyYAML are installed (or in a source checkout):**

```sh
python3 -m vehicle_sil_control migrate-check <file-or-dir>...
python3 -m vehicle_sil_control migrate-check --json <file-or-dir>...
```

In a `vehicle-sil` source checkout, `python3 tools/yaml_migrate_check.py <file-or-dir>...` is also available as a wrapper.

The inspector follows referenced templates, codecs (`networks[].codecs`, `codecs[].file`), and `vehicle-sil.yaml` project links, and reports findings in priority order (`both_ok_diff` for inputs that succeed under both rules with different types or values, `new_error`, `version_header`, and `unverified_legacy`) without modifying any file. In addition to comparing legacy per-tool interpretation against the unified YAML 1.2 Core contract, it:

- flags unquoted YAML 1.1 boolean words (`yes`/`no`/`on`/`off`/`y`/`n`, case-insensitive) on known boolean-only fields across owned YAML formats (for example `required`, `manual`, `enabled`, `describe`, `all_frames`, `absent`, `falling`, `settle`, `extended`, `signed`, `collapsed`, and `boolean` template parameters) with fixes to `true` or `false`;
- validates CAN/J1939 Codec YAML keys, structure, and semantics (including unknown keys such as canonical JSON-only `raw_min`/`raw_max`, enumerated-signal `values` mutual-exclusion rules, and `codec_yaml` layout/range rules) so files that pass `migrate-check` do not fail immediately on Codec schema checks.
