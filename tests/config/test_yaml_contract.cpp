// SPDX-License-Identifier: MIT
//
// Unit tests for the shared YAML 1.2 Core input contract parser, validator, and scalar resolver.
#include "test_harness.hpp"
#include "vehicle_sil/config/detail/yaml_contract.hpp"
#include "vehicle_sil/config/detail/yaml_tree.hpp"
#include "vehicle_sil/json/json_reader.hpp"

#include <cmath>
#include <cstdint>
#include <fstream>
#include <limits>
#include <sstream>
#include <string>
#include <string_view>
#include <vector>

using namespace vehicle_sil::config::detail;

namespace {

bool has_error_code(const YamlContractResult& r, std::string_view code)
{
    for (const auto& e : r.errors)
    {
        if (e.code == code)
        {
            return true;
        }
    }
    return false;
}

const YamlContractError* find_error_code(const YamlContractResult& r, std::string_view code)
{
    for (const auto& e : r.errors)
    {
        if (e.code == code)
        {
            return &e;
        }
    }
    return nullptr;
}

const YamlNode& parse_single_value(std::string_view value_expr, YamlContractResult& storage)
{
    const std::string doc = "v: " + std::string(value_expr) + "\n";
    storage = parse_yaml_contract_yaml(doc);
    CHECK(storage.ok());
    CHECK(storage.root != nullptr);
    CHECK(storage.root->is_mapping());
    const YamlNode* v = storage.root->find("v");
    CHECK(v != nullptr);
    return *v;
}

} // namespace

// ============================================================================
// 1. YAML vs JSON mode separation
// ============================================================================

TEST_CASE(yaml_contract_yaml_mode_parses_root_flow_map_starting_with_brace)
{
    // Unquoted keys and comments inside a root flow map starting with '{' must parse as YAML.
    const auto r = parse_yaml_contract_yaml("{x: 5, y: 2} # trailing comment\n");
    CHECK(r.ok());
    CHECK(r.root != nullptr);
    CHECK(r.root->is_mapping());
    CHECK(r.root->find("x")->as_int64() == std::int64_t{5});
    CHECK(r.root->find("y")->as_int64() == std::int64_t{2});

    // YamlDocument explicit YAML mode also accepts unquoted root flow maps, while Auto keeps
    // legacy JSON detection for '{'.
    YamlDocument explicit_yaml("{x: 5, y: 2}\n", YamlInputMode::Yaml);
    CHECK(explicit_yaml.mode() == YamlInputMode::Yaml);
    CHECK(explicit_yaml.tree().is_map(explicit_yaml.root()));

    bool auto_threw = false;
    try
    {
        YamlDocument legacy_auto("{x: 5, y: 2}\n");
        (void)legacy_auto;
    }
    catch (const YamlSyntaxError&)
    {
        auto_threw = true;
    }
    CHECK(auto_threw);
}

TEST_CASE(yaml_contract_json_mode_preserves_json_semantics_and_isolates_yaml_rules)
{
    // Valid JSON with raw tab whitespace, surrogate pair, 64-bit ints, and literal "<<" key.
    const std::string json = "{\n\t\"emoji\": \"\\uD83D\\uDE00\",\n"
                             "\t\"big_u64\": 18446744073709551615,\n"
                             "\t\"min_i64\": -9223372036854775808,\n"
                             "\t\"safe_plus_one\": 9007199254740993,\n"
                             "\t\"<<\": \"literal\",\n"
                             "\t\"flag\": true,\n"
                             "\t\"empty\": null\n}\n";
    const auto r = parse_yaml_contract_json(json);
    CHECK(r.ok());
    CHECK(r.root->find("emoji")->as_string() == "\xF0\x9F\x98\x80");
    CHECK(r.root->find("big_u64")->as_uint64() == std::numeric_limits<std::uint64_t>::max());
    CHECK(!r.root->find("big_u64")->as_int64().has_value());
    CHECK(r.root->find("min_i64")->as_int64() == std::numeric_limits<std::int64_t>::min());
    CHECK(r.root->find("safe_plus_one")->as_int64() == std::int64_t{9007199254740993LL});
    CHECK(r.root->find("<<")->as_string() == "literal");
    CHECK(r.root->find("flag")->as_bool() == true);
    CHECK(r.root->find("empty")->is_null());

    // JSON mode rejects lone surrogates, duplicate keys, and non-RFC 8259 numbers (.5, 1.)
    const auto lone = parse_yaml_contract_json(R"({"bad": "\uD83D"})");
    CHECK(!lone.ok());
    CHECK(has_error_code(lone, "yaml-syntax"));

    const auto dup = parse_yaml_contract_json(R"({"a": 1, "a": 2})");
    CHECK(!dup.ok());
    CHECK(has_error_code(dup, "yaml-duplicate-key"));

    CHECK(!parse_yaml_contract_json(R"({"a": .5})").ok());
    CHECK(!parse_yaml_contract_json(R"({"a": 1.})").ok());
    const auto json_ovf = parse_yaml_contract_json(R"({"a": 1e500})");
    CHECK(!json_ovf.ok());
    CHECK(has_error_code(json_ovf, "yaml-number-range"));
    CHECK(find_error_code(json_ovf, "yaml-number-range")->message.find("overflow") != std::string::npos);
}

// ============================================================================
// 2. Encoding, BOM, line endings, and forbidden raw control/line-break chars
// ============================================================================

TEST_CASE(yaml_contract_bom_lf_and_crlf_accepted)
{
    const auto lf = parse_yaml_contract_yaml("a: 1\nb: true\n");
    const auto crlf = parse_yaml_contract_yaml("a: 1\r\nb: true\r\n");
    const auto bom = parse_yaml_contract_yaml("\xEF\xBB\xBF" "a: 1\r\nb: true\r\n");

    CHECK(lf.ok());
    CHECK(crlf.ok());
    CHECK(bom.ok());
    CHECK(bom.root->find("a")->as_int64() == 1);
    CHECK(bom.root->find("b")->as_bool() == true);
    // Column after BOM is 1-based from the content start.
    CHECK(bom.root->find_entry("a")->key_location == (YamlLocation{1, 1}));
    CHECK(bom.root->find_entry("b")->key_location == (YamlLocation{2, 1}));

    // Duplicate leading UTF-8 BOM is rejected at 1:1
    const auto dup_bom = parse_yaml_contract_yaml("\xEF\xBB\xBF\xEF\xBB\xBF" "a: 1\n");
    CHECK(!dup_bom.ok());
    CHECK(has_error_code(dup_bom, "yaml-syntax"));
    CHECK(dup_bom.errors[0].location == (YamlLocation{1, 1}));
}

TEST_CASE(yaml_contract_rejects_nul_lone_cr_raw_tabs_and_raw_unicode_linebreaks)
{
    // NUL byte
    const std::string with_nul("a: 1\0\n", 6);
    CHECK(has_error_code(parse_yaml_contract_yaml(with_nul), "yaml-syntax"));

    // Standalone CR (not followed by LF)
    CHECK(has_error_code(parse_yaml_contract_yaml("a: 1\rb: 2\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: 1\r"), "yaml-syntax"));

    // Raw tab in indentation, token separator, plain text, double-quoted, comment
    CHECK(has_error_code(parse_yaml_contract_yaml("a:\n\tb: 1\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a:\t1\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: foo\tbar\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"foo\tbar\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: 1 # \tcomment\n"), "yaml-syntax"));

    // Escaped \t in double quotes is valid
    const auto esc_tab = parse_yaml_contract_yaml("a: \"foo\\tbar\"\n");
    CHECK(esc_tab.ok());
    CHECK(esc_tab.root->find("a")->as_string() == "foo\tbar");

    // Raw NEL (U+0085), LS (U+2028), PS (U+2029) rejected
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"x\xC2\x85y\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"x\xE2\x80\xA8y\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"x\xE2\x80\xA9y\"\n"), "yaml-syntax"));

    // Escaped \u0085, \u2028, \u2029, \N, \L, \P in double quotes are valid
    const auto esc_uni = parse_yaml_contract_yaml(
        "nel: \"\\u0085\"\nls: \"\\u2028\"\nps: \"\\u2029\"\nn2: \"\\N\"\nl2: \"\\L\"\np2: \"\\P\"\n");
    CHECK(esc_uni.ok());
    CHECK(esc_uni.root->find("nel")->as_string() == "\xC2\x85");
    CHECK(esc_uni.root->find("ls")->as_string() == "\xE2\x80\xA8");
    CHECK(esc_uni.root->find("ps")->as_string() == "\xE2\x80\xA9");
    CHECK(esc_uni.root->find("n2")->as_string() == "\xC2\x85");
    CHECK(esc_uni.root->find("l2")->as_string() == "\xE2\x80\xA8");
    CHECK(esc_uni.root->find("p2")->as_string() == "\xE2\x80\xA9");

    // Unescaped C0/DEL/C1 control characters rejected in YAML mode (YAML 1.2 c-printable)
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"x\x01y\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: x\x01y\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: x\x7Fy\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"x\xC2\x80y\"\n"), "yaml-syntax"));
    // Escaped C0 controls in double quotes remain valid
    const auto esc_c0 = parse_yaml_contract_yaml("a: \"\\x01\\x7F\"\n");
    CHECK(esc_c0.ok());
    CHECK(esc_c0.root->find("a")->as_string() == "\x01\x7F");

    // Invalid UTF-8 rejected, and utf8_scalar_location still tracks subsequent line numbers
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \xFF\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \xED\xA0\x80\n"), "yaml-syntax"));
    CHECK(utf8_scalar_location("a\xFF\nb\nc", 5) == (YamlLocation{3, 1}));
}

// ============================================================================
// 3. Directives and single-document boundaries
// ============================================================================

TEST_CASE(yaml_contract_directives_and_document_markers)
{
    // %YAML 1.2 + --- yields identical result to undeclared YAML
    const auto undeclared = parse_yaml_contract_yaml("a: 10\nb: on\nc: true\n");
    const auto declared = parse_yaml_contract_yaml("%YAML 1.2\n---\na: 10\nb: on\nc: true\n");
    const auto with_comment = parse_yaml_contract_yaml("# lead\n%YAML 1.2 # ok\n---\na: 10\nb: on\nc: true\n...\n# end\n");

    CHECK(undeclared.ok());
    CHECK(!undeclared.has_yaml_directive);
    CHECK(declared.ok());
    CHECK(declared.has_yaml_directive);
    CHECK(with_comment.ok());
    CHECK(with_comment.has_yaml_directive);

    CHECK(declared.root->find("a")->as_int64() == undeclared.root->find("a")->as_int64());
    CHECK(declared.root->find("b")->as_string() == undeclared.root->find("b")->as_string());
    CHECK(declared.root->find("c")->as_bool() == undeclared.root->find("c")->as_bool());
    CHECK(with_comment.root->find("a")->as_int64() == 10);

    // Rejected directives
    CHECK(has_error_code(parse_yaml_contract_yaml("%YAML 1.1\n---\na: 1\n"), "yaml-version"));
    CHECK(has_error_code(parse_yaml_contract_yaml("%YAML 1.3\n---\na: 1\n"), "yaml-version"));
    CHECK(has_error_code(parse_yaml_contract_yaml("%YAML 1.2\n%YAML 1.2\n---\na: 1\n"), "yaml-version"));
    CHECK(has_error_code(parse_yaml_contract_yaml("%YAML 1.2\na: 1\n"), "yaml-version"));
    CHECK(has_error_code(parse_yaml_contract_yaml("%YAML 1.2\n"), "yaml-version"));
    CHECK(has_error_code(parse_yaml_contract_yaml("%TAG !e! tag:example.com,2000:app/\n---\na: 1\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("%FOO bar\n---\na: 1\n"), "yaml-version"));
    CHECK(has_error_code(parse_yaml_contract_yaml("---\n%YAML 1.1\n"), "yaml-version"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: 1\n...\n...\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("---\na: 1\n...\n...\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: 1\n...\n\n...\n"), "yaml-syntax"));

    // Valid single documents (including empty)
    CHECK(parse_yaml_contract_yaml("").ok());
    CHECK(parse_yaml_contract_yaml("").empty);
    CHECK(parse_yaml_contract_yaml("# comment only\n").ok());
    CHECK(parse_yaml_contract_yaml("# comment only\n").empty);
    CHECK(parse_yaml_contract_yaml("---\n").ok());
    CHECK(parse_yaml_contract_yaml("---\n").root->is_null());
    CHECK(parse_yaml_contract_yaml("---\n...\n").ok());
    CHECK(parse_yaml_contract_yaml("a: 1\n...\n").ok());
    CHECK(parse_yaml_contract_yaml("---\na: 1\n...\n").ok());

    // Multiple documents (including empty trailing --- and second {} / null) must all be rejected
    CHECK(!parse_yaml_contract_yaml("a: 1\n---\n").ok());
    CHECK(!parse_yaml_contract_yaml("---\na: 1\n---\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: 1\n---\n{}\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: 1\n---\nnull\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: 1\n---\nb: 2\n").ok());
    CHECK(!parse_yaml_contract_yaml("---\n---\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: 1\n...\n---\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: 1\n...\nb: 2\n").ok());
    CHECK(!parse_yaml_contract_yaml("...\n").ok());
    CHECK(!parse_yaml_contract_yaml("...\na: 1\n").ok());
    CHECK(!parse_yaml_contract_yaml("---\n%YAML 1.2\n---\na: 1\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: 1\n--- # trailing doc\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: 1\n---").ok());
    // Trailing --- error reports the line of '---', not line 1
    {
        const auto r = parse_yaml_contract_yaml("a: 1\n---   \n");
        CHECK(!r.ok());
        CHECK(r.errors[0].location == (YamlLocation{2, 1}));
    }
    {
        const auto r = parse_yaml_contract_yaml("a: |\n  hi\n---\n");
        CHECK(!r.ok());
        CHECK(r.errors[0].location == (YamlLocation{3, 1}));
    }
    CHECK(!parse_yaml_contract_yaml("a: 1\n...\n%YAML 1.1\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: 1\n...\n%YAML 1.2\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: 1\n...\n%FOO bar\n").ok());
    CHECK(parse_yaml_contract_yaml("a: 1\n... # end comment\n").ok());

    // Indented --- / ... inside block scalars and %YAML 1.1 inside comments/strings must NOT be misread
    const auto safe_block = parse_yaml_contract_yaml(
        "# %YAML 1.1 in comment is fine\n"
        "note: \"%YAML 1.1\"\n"
        "text: |\n"
        "  ---\n"
        "  body\n"
        "  ...\n");
    CHECK(safe_block.ok());
    CHECK(safe_block.root->find("note")->as_string() == "%YAML 1.1");
    CHECK(safe_block.root->find("text")->as_string() == "---\nbody\n...\n");
}

// ============================================================================
// 4. Anchors, aliases, merge key, and explicit tags
// ============================================================================

TEST_CASE(yaml_contract_rejects_anchors_aliases_merge_and_explicit_tags)
{
    // Anchors and aliases (error location points at '&' / '*')
    {
        const auto anc = parse_yaml_contract_yaml("a: &anc 1\n");
        CHECK(has_error_code(anc, "yaml-syntax"));
        CHECK(anc.errors[0].location == (YamlLocation{1, 4}));

        const auto ref = parse_yaml_contract_yaml("a: *anc\n");
        CHECK(has_error_code(ref, "yaml-syntax"));
        CHECK(ref.errors[0].location == (YamlLocation{1, 4}));
    }
    CHECK(has_error_code(parse_yaml_contract_yaml("a: &anc {x: 1}\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: &anc [1, 2]\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: &anc 1\nb: *anc\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("&root\na: 1\n"), "yaml-syntax"));

    // Merge key '<<' reserved as a key (plain and quoted), allowed as a value
    CHECK(has_error_code(parse_yaml_contract_yaml("<<: {a: 1}\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("\"<<\": 1\n"), "yaml-syntax"));
    const auto val_shift = parse_yaml_contract_yaml("op: <<\nop2: \"<<\"\n");
    CHECK(val_shift.ok());
    CHECK(val_shift.root->find("op")->as_string() == "<<");
    CHECK(val_shift.root->find("op2")->as_string() == "<<");

    // Explicit tags on values, keys, and containers
    CHECK(has_error_code(parse_yaml_contract_yaml("a: ! 123\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: !!str 123\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: !!int 10\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: !local foo\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("!!str a: 1\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: !custom {x: 1}\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: !seq [1, 2]\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("! {x: 1}\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("!!map\na: 1\n"), "yaml-syntax"));
}

// ============================================================================
// 5. Duplicate keys (after decoding) & string-only mapping keys
// ============================================================================

TEST_CASE(yaml_contract_detects_duplicate_keys_after_decoding_with_both_locations)
{
    // Direct duplicate
    {
        const auto r = parse_yaml_contract_yaml("a: 1\nb: 2\na: 3\n");
        CHECK(!r.ok());
        const auto* err = find_error_code(r, "yaml-duplicate-key");
        CHECK(err != nullptr);
        CHECK(err->path == "a");
        CHECK(err->location == (YamlLocation{3, 1}));
        CHECK(err->first_location.has_value());
        CHECK(*err->first_location == (YamlLocation{1, 1}));
    }

    // Quote and escape equivalence
    {
        const auto r = parse_yaml_contract_yaml("foo: 1\n\"foo\": 2\n");
        CHECK(has_error_code(r, "yaml-duplicate-key"));
    }
    {
        const auto r = parse_yaml_contract_yaml("'foo': 1\nfoo: 2\n");
        CHECK(has_error_code(r, "yaml-duplicate-key"));
    }
    {
        const auto r = parse_yaml_contract_yaml("A: 1\n\"\\x41\": 2\n");
        CHECK(has_error_code(r, "yaml-duplicate-key"));
    }
    {
        const auto r = parse_yaml_contract_yaml("\"\\u0041\": 1\nA: 2\n");
        CHECK(has_error_code(r, "yaml-duplicate-key"));
    }

    // Non-string unquoted keys rejected; quoted or YAML 1.2 string keys accepted
    CHECK(has_error_code(parse_yaml_contract_yaml("true: 1\n"), "yaml-type"));
    CHECK(has_error_code(parse_yaml_contract_yaml("123: 1\n"), "yaml-type"));
    CHECK(has_error_code(parse_yaml_contract_yaml("null: 1\n"), "yaml-type"));
    CHECK(has_error_code(parse_yaml_contract_yaml("010: 1\n"), "yaml-number-spelling"));

    const auto valid_keys = parse_yaml_contract_yaml("values: {off: 0, on: 1, \"true\": 2, \"010\": 3}\n");
    CHECK(valid_keys.ok());
    const YamlNode* vals = valid_keys.root->find("values");
    CHECK(vals->find("off")->as_int64() == 0);
    CHECK(vals->find("on")->as_int64() == 1);
    CHECK(vals->find("true")->as_int64() == 2);
    CHECK(vals->find("010")->as_int64() == 3);
}

// ============================================================================
// 6. Double-quoted escapes, surrogates, and quoted/block string rules
// ============================================================================

TEST_CASE(yaml_contract_double_quoted_escapes_and_surrogates)
{
    // Active \x80..\xFF rejected
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"\\x80\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"\\xE9\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"\\xFF\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"\\xE3\\x81\\x82\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"\\\\\\\\\\xE9\"\n"), "yaml-syntax"));

    // Escaped backslash before xE9, single-quoted '\xE9', and ASCII \x41 are valid
    const auto ok_x = parse_yaml_contract_yaml("a: \"\\\\xE9\"\nb: '\\xE9'\nc: \"\\x41\"\n");
    CHECK(ok_x.ok());
    CHECK(ok_x.root->find("a")->as_string() == "\\xE9");
    CHECK(ok_x.root->find("b")->as_string() == "\\xE9");
    CHECK(ok_x.root->find("c")->as_string() == "A");

    // Valid surrogate pair and \U escape decode to UTF-8 U+1F600
    const auto pair = parse_yaml_contract_yaml("a: \"\\uD83D\\uDE00\"\nb: \"\\U0001F600\"\n");
    CHECK(pair.ok());
    CHECK(pair.root->find("a")->as_string() == "\xF0\x9F\x98\x80");
    CHECK(pair.root->find("b")->as_string() == "\xF0\x9F\x98\x80");

    // Lone surrogates and out-of-range \U rejected
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"\\uD800\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"\\uD83Dabc\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"\\uD83D\\u0041\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"\\uDC00\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"\\uD83D\\uD83D\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"\\U00110000\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"\\UFFFFFFFF\"\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"\\U0000D800\"\n"), "yaml-syntax"));

    // Multi-line double-quoted folding & escaped line breaks & escaped trailing space
    const auto ml = parse_yaml_contract_yaml(
        "a: \"hello\n  world\"\n"
        "b: \"hello\\\n  world\"\n"
        "b1: \"hello\\\n\n  world\"\n"
        "b2: \"hello\\\n\n\n  world\"\n"
        "b3: \"hello\\\n   \n  world\"\n"
        "c: \"hello\n\n  world\"\n"
        "d: \"hello\\ \n  world\"\n"
        "e: \"hello  \n  world\"\n"
        "sq: 'it''s ok'\n"
        "nul_esc: \"\\0\"\n"
        "x00_esc: \"\\x00\"\n"
        "mp:\n  hello\n  world\n");
    CHECK(ml.ok());
    CHECK(ml.root->find("a")->as_string() == "hello world");
    CHECK(ml.root->find("b")->as_string() == "helloworld");
    CHECK(ml.root->find("b1")->as_string() == "hello\nworld");
    CHECK(ml.root->find("b2")->as_string() == "hello\n\nworld");
    CHECK(ml.root->find("b3")->as_string() == "hello\nworld");
    CHECK(ml.root->find("c")->as_string() == "hello\nworld");
    CHECK(ml.root->find("d")->as_string() == "hello  world");
    CHECK(ml.root->find("e")->as_string() == "hello world");
    CHECK(ml.root->find("sq")->as_string() == "it's ok");
    CHECK(ml.root->find("nul_esc")->as_string() == std::string_view("\0", 1));
    CHECK(ml.root->find("x00_esc")->as_string() == std::string_view("\0", 1));
    CHECK(ml.root->find("mp")->as_string() == "hello world");

    // Empty block scalars at EOF must decode cleanly to "" without crashing
    for (std::string_view eof_block : {"a: |\n", "a: |-\n", "a: |+\n", "a: >-\n", "a: |", "a: >"})
    {
        const auto eb = parse_yaml_contract_yaml(eof_block);
        CHECK(eb.ok());
        CHECK(eb.root->find("a")->as_string() == "");
        CHECK(eb.root->find("a")->location == (YamlLocation{1, 4}));
    }
    for (std::string_view root_block : {"|\n", ">\n", "- |\n"})
    {
        const auto rb = parse_yaml_contract_yaml(root_block);
        CHECK(rb.ok());
    }

    // Block scalar indicator locations and empty null value column
    {
        const auto lit = parse_yaml_contract_yaml("v: |\n  010\n");
        CHECK(lit.ok());
        CHECK(lit.root->find("v")->as_string() == "010\n");
        CHECK(lit.root->find("v")->location == (YamlLocation{1, 4}));

        const auto fld = parse_yaml_contract_yaml("v: >-\n  true\n");
        CHECK(fld.ok());
        CHECK(fld.root->find("v")->as_string() == "true");
        CHECK(fld.root->find("v")->location == (YamlLocation{1, 4}));

        const auto empty_null = parse_yaml_contract_yaml("v:\n");
        CHECK(empty_null.ok());
        CHECK(empty_null.root->find("v")->is_null());
        CHECK(empty_null.root->find("v")->location == (YamlLocation{1, 3}));

        // Sequence block scalar with '|' inside trailing comment still points to indicator at 1:3
        const auto seq_blk = parse_yaml_contract_yaml("- | # a | b\n  hello\n");
        CHECK(seq_blk.ok());
        CHECK(seq_blk.root->sequence_items[0]->as_string() == "hello\n");
        CHECK(seq_blk.root->sequence_items[0]->location == (YamlLocation{1, 3}));
    }

    // Quoted and block scalars are ALWAYS String
    const auto blocks = parse_yaml_contract_yaml(
        "q1: \"010\"\n"
        "q2: \"true\"\n"
        "q3: ''\n"
        "q4: \"\"\n"
        "lit: |-\n"
        "  010\n"
        "fld: >-\n"
        "  true\n");
    CHECK(blocks.ok());
    CHECK(blocks.root->find("q1")->as_string() == "010");
    CHECK(blocks.root->find("q2")->as_string() == "true");
    CHECK(blocks.root->find("q3")->as_string() == "");
    CHECK(blocks.root->find("q4")->as_string() == "");
    CHECK(blocks.root->find("lit")->as_string() == "010");
    CHECK(blocks.root->find("lit")->is_block_scalar());
    CHECK(blocks.root->find("fld")->as_string() == "true");
    CHECK(blocks.root->find("fld")->is_block_scalar());
}

// ============================================================================
// 7. Flow context leading '?', ':', standalone '-', and explicit '?' keys
// ============================================================================

TEST_CASE(yaml_contract_flow_special_prefixes_and_explicit_keys)
{
    // Unquoted leading ?, :, or '-' indicator inside flow containers must be rejected
    CHECK(!parse_yaml_contract_yaml("a: [ ?foo ]\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: [ :bar ]\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: [ - ]\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: [ - 1 ]\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: { ?foo: 1 }\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: { :bar: 1 }\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: { x: ?foo }\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: { x: :bar }\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: { x: - }\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: { x: - 1 }\n").ok());

    // Block sequence entry on the same line as mapping key rejected; next-line block sequence accepted
    CHECK(!parse_yaml_contract_yaml("a: -\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: - 1\n").ok());
    {
        const auto next_line_seq = parse_yaml_contract_yaml("a:\n- 1\n");
        CHECK(next_line_seq.ok());
        CHECK(next_line_seq.root->find("a")->sequence_items[0]->as_int64() == 1);
    }

    // Explicit '?' key syntax (single-line and multi-line) rejected, while value ending with '?' on previous line is valid
    CHECK(!parse_yaml_contract_yaml("? foo\n: bar\n").ok());
    CHECK(!parse_yaml_contract_yaml("a: [ ? foo ]\n").ok());
    CHECK(!parse_yaml_contract_yaml("?\n  foo\n: bar\n").ok());
    CHECK(!parse_yaml_contract_yaml("?\nfoo\n: bar\n").ok());
    CHECK(!parse_yaml_contract_yaml("?\n  \"foo\"\n: bar\n").ok());
    CHECK(!parse_yaml_contract_yaml("a:\n  ?\n    k\n  : v\n").ok());
    CHECK(!parse_yaml_contract_yaml("prev: ?\nnext: 1\n").ok());
    // rapidyaml internal assertion lines must never leak out as huge line numbers
    {
        const auto bad_q = parse_yaml_contract_yaml("a: ?\nb: 1\n");
        CHECK(!bad_q.ok());
        CHECK(bad_q.errors[0].location.line <= 2);
    }
    {
        const auto prev_q = parse_yaml_contract_yaml("prev: a?\nnext: 1\n");
        CHECK(prev_q.ok());
        CHECK(prev_q.root->find("prev")->as_string() == "a?");
        CHECK(prev_q.root->find("next")->as_int64() == 1);
    }
    // Block scalars containing '?' / '- ?' lines followed by a sibling key are valid YAML 1.2
    for (std::string_view valid_blk : {
             "a: |\n  ?\nb: 1\n",
             "a: >\n  line1\n  ?\nb: 1\n",
             "a: |\n  - ?\nb: 1\n",
             "a:\n  x: |\n    ?\nb: 1\n",
         })
    {
        const auto res = parse_yaml_contract_yaml(valid_blk);
        CHECK(res.ok());
        CHECK(res.root->find("b")->as_int64() == 1);
    }
    // Multiline explicit '?' after a previous sibling is still rejected
    CHECK(!parse_yaml_contract_yaml("a: 1\n?\n  b\n: 2\n").ok());

    // Quoted versions and non-standalone -foo / -1 inside flow are valid
    const auto quoted = parse_yaml_contract_yaml(
        "arr: [\"?foo\", \":bar\", \"-\", '?q', ':c', '-', -1, -foo]\n"
        "obj: {\"?foo\": 1, \":bar\": 2, \"-\": 3}\n");
    CHECK(quoted.ok());
    const YamlNode* arr = quoted.root->find("arr");
    CHECK_EQ(arr->sequence_items.size(), std::size_t{8});
    CHECK(arr->sequence_items[0]->as_string() == "?foo");
    CHECK(arr->sequence_items[1]->as_string() == ":bar");
    CHECK(arr->sequence_items[2]->as_string() == "-");
    CHECK(arr->sequence_items[3]->as_string() == "?q");
    CHECK(arr->sequence_items[4]->as_string() == ":c");
    CHECK(arr->sequence_items[5]->as_string() == "-");
    CHECK(arr->sequence_items[6]->as_int64() == -1);
    CHECK(arr->sequence_items[7]->as_string() == "-foo");
    CHECK(quoted.root->find("obj")->find("?foo")->as_int64() == 1);
    CHECK(quoted.root->find("obj")->find(":bar")->as_int64() == 2);
    CHECK(quoted.root->find("obj")->find("-")->as_int64() == 3);
}

// ============================================================================
// 8. YAML 1.2 Core scalar resolution + forbidden number spelling + 64-bit math
// ============================================================================

TEST_CASE(yaml_contract_core_scalar_resolution)
{
    YamlContractResult r;

    // Null variants
    for (std::string_view tok : {"null", "Null", "NULL", "~", ""})
    {
        const YamlNode& n = parse_single_value(tok, r);
        CHECK(n.is_null());
        CHECK(!n.as_bool().has_value());
        CHECK(!n.as_int64().has_value());
        CHECK(!n.as_string().has_value());
    }

    // Bool variants
    for (std::string_view tok : {"true", "True", "TRUE"})
    {
        const YamlNode& n = parse_single_value(tok, r);
        CHECK(n.is_bool());
        CHECK(n.as_bool() == true);
        CHECK(!n.as_int64().has_value());
    }
    for (std::string_view tok : {"false", "False", "FALSE"})
    {
        const YamlNode& n = parse_single_value(tok, r);
        CHECK(n.is_bool());
        CHECK(n.as_bool() == false);
    }

    // YAML 1.1 booleans and mixed-case variants remain String
    for (std::string_view tok : {"on", "off", "yes", "no", "y", "n", "tRuE", "fAlSe", "nUlL"})
    {
        const YamlNode& n = parse_single_value(tok, r);
        CHECK(n.is_string());
        CHECK(n.as_string() == tok);
        CHECK(!n.as_bool().has_value());
    }

    // Non-numeric strings (including trailing/leading '_') must NOT be caught by forbidden number spelling
    for (std::string_view tok : {"Engine_1", "010_port", "1_foo", "2026-12-07", "1:10", "1/8", "1.2.3",
                                 "0x10_port", "0b10_port", "0o10_port", "1_", "_1", "0x1_", "0b1_", "0o1_", "0x_1"})
    {
        const YamlNode& n = parse_single_value(tok, r);
        CHECK(n.is_string());
        CHECK(n.as_string() == tok);
    }

    // Forbidden numeric spellings -> yaml-number-spelling
    const std::vector<std::string_view> forbidden = {
        "010",   "-010",  "+010",  "00",    "-00",    "+00",    "01.5",  "-01.5", "01e3",  "00e3",
        "0o10",  "0O10",  "-0o10", "+0o10", "0b1010", "0B1010", "-0b1010", "+0b1010",
        "1_000", "-1_000", "1_0",  "0x1_0", "1_000.5", "1.5_0", "1e1_0", ".5_0",
        "0X1F",  "-0x10", "+0x10", "-0X1F",
        ".nan",  ".NaN",  ".NAN",  ".inf",  ".Inf",   ".INF",   "-.inf", "+.inf", "-.Inf", "+.INF",
    };
    for (std::string_view tok : forbidden)
    {
        const auto res = parse_yaml_contract_yaml("v: " + std::string(tok) + "\n");
        CHECK(!res.ok());
        CHECK(has_error_code(res, "yaml-number-spelling"));
    }
}

TEST_CASE(yaml_contract_integers_64bit_boundaries_and_overflow)
{
    YamlContractResult r;

    // Basic signed decimal and unsigned lowercase hex
    CHECK(parse_single_value("0", r).as_int64() == 0);
    CHECK(parse_single_value("-0", r).as_int64() == 0);
    CHECK(parse_single_value("+0", r).as_int64() == 0);
    CHECK(parse_single_value("+5", r).as_int64() == 5);
    CHECK(parse_single_value("-42", r).as_int64() == -42);
    CHECK(parse_single_value("0x0A", r).as_int64() == 10);
    CHECK(parse_single_value("0x000A", r).as_int64() == 10);
    CHECK(parse_single_value("0x0A", r).int_value.is_hex);
    CHECK(parse_single_value("0x0A", r).int_value.canonical_decimal == "10");

    // 53-bit+ and exact 64-bit boundaries (no double rounding!)
    {
        const YamlNode& n = parse_single_value("9007199254740993", r);
        CHECK(n.is_int());
        CHECK(n.as_int64() == std::int64_t{9007199254740993LL});
        CHECK(n.as_uint64() == std::uint64_t{9007199254740993ULL});
        CHECK(n.int_value.canonical_decimal == "9007199254740993");
    }
    {
        const YamlNode& n = parse_single_value("18446744073709551615", r);
        CHECK(n.is_int());
        CHECK(!n.as_int64().has_value());
        CHECK(n.as_uint64() == std::numeric_limits<std::uint64_t>::max());
        CHECK(n.int_value.canonical_decimal == "18446744073709551615");
    }
    {
        const YamlNode& n = parse_single_value("0xffffffffffffffff", r);
        CHECK(n.is_int());
        CHECK(n.as_uint64() == std::numeric_limits<std::uint64_t>::max());
        CHECK(n.int_value.canonical_decimal == "18446744073709551615");
    }
    {
        const YamlNode& n = parse_single_value("-9223372036854775808", r);
        CHECK(n.is_int());
        CHECK(n.as_int64() == std::numeric_limits<std::int64_t>::min());
        CHECK(!n.as_uint64().has_value());
        CHECK(n.int_value.canonical_decimal == "-9223372036854775808");
    }

    // Overflow beyond 64-bit: MUST remain Kind::Int (never fall back to Real or String) and
    // reject int64 / uint64 / real conversions.
    for (const auto& [tok, dec] : std::vector<std::pair<std::string_view, std::string_view>>{
             {"18446744073709551616", "18446744073709551616"},
             {"-9223372036854775809", "-9223372036854775809"},
             {"0x10000000000000000", "18446744073709551616"},
         })
    {
        const YamlNode& n = parse_single_value(tok, r);
        CHECK(n.is_int());
        CHECK(!n.is_real());
        CHECK(!n.is_string());
        CHECK(!n.int_value.fits_64bit());
        CHECK(!n.as_int64().has_value());
        CHECK(!n.as_uint64().has_value());
        CHECK(!n.as_real().has_value());
        CHECK(!n.as_string().has_value());
        CHECK(n.int_value.canonical_decimal == dec);
    }
}

TEST_CASE(yaml_contract_reals_and_field_type_separation)
{
    YamlContractResult r;

    // Valid finite reals
    CHECK(parse_single_value(".5", r).as_real() == 0.5);
    CHECK(parse_single_value("-.5", r).as_real() == -0.5);
    CHECK(parse_single_value("+.5", r).as_real() == 0.5);
    CHECK(parse_single_value("0.5", r).as_real() == 0.5);
    CHECK(parse_single_value("1.", r).as_real() == 1.0);
    CHECK(parse_single_value("0.", r).as_real() == 0.0);
    CHECK(parse_single_value("1.0", r).as_real() == 1.0);
    CHECK(parse_single_value("1e3", r).as_real() == 1000.0);
    CHECK(parse_single_value("1E-3", r).as_real() == 0.001);
    CHECK(parse_single_value("1e+03", r).as_real() == 1000.0);
    CHECK(parse_single_value("1e-05", r).as_real() == 1e-5);
    CHECK(parse_single_value("0e-1000", r).as_real() == 0.0);
    {
        const YamlNode& n = parse_single_value("1.00000000000000001", r);
        CHECK(n.is_real());
        CHECK(n.raw == "1.00000000000000001");
    }

    // Integer fields MUST reject Real values (1e3, 1.0)
    CHECK(!parse_single_value("1e3", r).as_int64().has_value());
    CHECK(!parse_single_value("1e3", r).as_uint64().has_value());
    CHECK(!parse_single_value("1.0", r).as_int64().has_value());
    CHECK(!parse_single_value("1.0", r).as_uint64().has_value());

    // Real fields accept both Int (64-bit) and Real
    CHECK(parse_single_value("0x0A", r).as_real() == 10.0);
    CHECK(parse_single_value("+5", r).as_real() == 5.0);

    // Overflow and non-zero underflow to zero rejected with accurate overflow vs underflow diagnostics
    for (std::string_view ovf : {"1e500", "-1e500", "1e9999", "-1e9999", "1e309", "1.8e308", "0.0001e315"})
    {
        const auto res = parse_yaml_contract_yaml("v: " + std::string(ovf) + "\n");
        CHECK(!res.ok());
        const auto* err = find_error_code(res, "yaml-number-range");
        CHECK(err != nullptr);
        CHECK(err->message.find("overflow") != std::string::npos);
    }
    for (std::string_view udf : {"1e-500", "-1e-500", "1e-9999", "-1e-9999", "1000e-330"})
    {
        const auto res = parse_yaml_contract_yaml("v: " + std::string(udf) + "\n");
        CHECK(!res.ok());
        const auto* err = find_error_code(res, "yaml-number-range");
        CHECK(err != nullptr);
        CHECK(err->message.find("underflow") != std::string::npos);
    }
    // Boundary finite doubles (DBL_MAX and denorm_min) remain valid
    CHECK(parse_single_value("1.7976931348623157e308", r).is_real());
    CHECK(parse_single_value("5e-324", r).is_real());
}

// ============================================================================
// 9. 1-based Unicode scalar columns (Kanji + Emoji) & resource budgets
// ============================================================================

TEST_CASE(yaml_contract_unicode_scalar_columns_with_kanji_and_emoji)
{
    // "日本語😀: 010"
    // Scalar columns: 1='日', 2='本', 3='語', 4='😀'(U+1F600, 4 UTF-8 bytes, 2 UTF-16 units), 5=':', 6=' ', 7='0'
    const std::string line = "日本語😀: 010\n";
    const auto r = parse_yaml_contract_yaml(line);
    CHECK(!r.ok());
    const auto* err = find_error_code(r, "yaml-number-spelling");
    CHECK(err != nullptr);
    CHECK(err->location == (YamlLocation{1, 7}));

    // Duplicate key after Kanji + Emoji on the same flow line:
    // "{ \"日本語😀\": 1, dup: 2, dup: 3 }"
    // Cols: 1='{', 2=' ', 3='"', 4='日', 5='本', 6='語', 7='😀', 8='"', 9=':', 10=' ', 11='1',
    //       12=',', 13=' ', 14='d', 15='u', 16='p', 17=':', 18=' ', 19='2', 20=',', 21=' ', 22='d'
    const auto dup = parse_yaml_contract_yaml("{ \"日本語😀\": 1, dup: 2, dup: 3 }\n");
    CHECK(!dup.ok());
    const auto* derr = find_error_code(dup, "yaml-duplicate-key");
    CHECK(derr != nullptr);
    CHECK(derr->first_location.has_value());
    CHECK(*derr->first_location == (YamlLocation{1, 14}));
    CHECK(derr->location == (YamlLocation{1, 22}));

    // Active \xE9 escape position after Kanji + Emoji:
    // "v: \"日本語😀\\xE9\""
    // Cols: 1='v', 2=':', 3=' ', 4='"', 5='日', 6='本', 7='語', 8='😀', 9='\'
    const auto xesc = parse_yaml_contract_yaml("v: \"日本語😀\\xE9\"\n");
    CHECK(!xesc.ok());
    const auto* xerr = find_error_code(xesc, "yaml-syntax");
    CHECK(xerr != nullptr);
    CHECK(xerr->location == (YamlLocation{1, 9}));
}

TEST_CASE(yaml_contract_optional_resource_budgets)
{
    YamlContractOptions opts;
    opts.max_bytes = 10;
    CHECK(has_error_code(parse_yaml_contract("a: 123456789012345\n", opts), "yaml-limit"));

    opts = {};
    opts.max_depth = 2;
    CHECK(has_error_code(parse_yaml_contract("a: {b: {c: 1}}\n", opts), "yaml-limit"));

    opts = {};
    opts.max_nodes = 2;
    const auto node_lim = parse_yaml_contract("a: 1\nb: 2\nc: 3\nd: 4\ne: 5\n", opts);
    CHECK(has_error_code(node_lim, "yaml-limit"));
    // Budget breach stops immediately with a single yaml-limit diagnostic
    CHECK_EQ(node_lim.errors.size(), std::size_t{1});

    opts = {};
    opts.max_scalar_length = 4;
    CHECK(has_error_code(parse_yaml_contract("a: hello\n", opts), "yaml-limit"));
}

TEST_CASE(yaml_contract_parity_reserved_indicators_adjacent_comment_and_markers)
{
    // 1. Plain scalars starting with YAML 1.2 reserved/indicator chars (%, @, `, ,, ], })
    //    must be rejected in both block and flow contexts.
    for (std::string_view bad : {
             std::string_view("unit: %\n"),
             std::string_view("{unit: %}\n"),
             std::string_view("v: %foo\n"),
             std::string_view("v: @todo\n"),
             std::string_view("{v: @todo}\n"),
             std::string_view("v: `code\n"),
             std::string_view("{v: `code}\n"),
             std::string_view("v: ,foo\n"),
             std::string_view("v: ]foo\n"),
             std::string_view("v: }foo\n"),
             std::string_view("@key: 1\n"),
         })
    {
        const auto r = parse_yaml_contract_yaml(bad);
        CHECK(!r.ok());
        CHECK(has_error_code(r, "yaml-syntax"));
    }

    // Valid controls: quoted indicator and non-leading '%'.
    {
        const auto quoted_pct = parse_yaml_contract_yaml("unit: \"%\"\n");
        CHECK(quoted_pct.ok());
        CHECK(quoted_pct.root->find("unit")->as_string() == "%");

        const auto flow_quoted_pct = parse_yaml_contract_yaml("{unit: \"%\"}\n");
        CHECK(flow_quoted_pct.ok());
        CHECK(flow_quoted_pct.root->find("unit")->as_string() == "%");

        const auto mid_pct = parse_yaml_contract_yaml("unit: 100%\n");
        CHECK(mid_pct.ok());
        CHECK(mid_pct.root->find("unit")->as_string() == "100%");
    }

    // 2. Quoted scalar immediately followed by '#' comment without whitespace is rejected;
    //    spaced '#' comment is accepted.
    CHECK(has_error_code(parse_yaml_contract_yaml("unit: \"rpm\"#speed\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("unit: 'rpm'#speed\n"), "yaml-syntax"));
    {
        const auto ok_comment = parse_yaml_contract_yaml("unit: \"rpm\" #speed\n");
        CHECK(ok_comment.ok());
        CHECK(ok_comment.root->find("unit")->as_string() == "rpm");
    }

    // 3. Indented '...' document-end marker is rejected; column-1 '...', indented '...' continuing
    //    a plain scalar ("1 ..."), and indented '...' inside a block scalar match YAML 1.2 / PyYAML.
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"hello\"\n  ...\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: \"hello\"\n  ... # trailing\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: [1]\n  ...\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a:\n  - 1\n  ...\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("a: 1\n...\n  ...\n"), "yaml-syntax"));
    CHECK(has_error_code(
        parse_yaml_contract_yaml("vehicle_sil_codec: 1\nmessages:\n  - name: M\n    can_id: 1\n  ...\n"),
        "yaml-syntax"));
    {
        const auto ok_plain_cont = parse_yaml_contract_yaml("a: 1\n  ...\n");
        CHECK(ok_plain_cont.ok());
        CHECK(ok_plain_cont.root->find("a")->as_string() == "1 ...");

        const auto ok_doc_end = parse_yaml_contract_yaml("a: 1\n...\n");
        CHECK(ok_doc_end.ok());
        CHECK(ok_doc_end.root->find("a")->as_int64() == std::int64_t{1});

        const auto ok_block_dots = parse_yaml_contract_yaml("a: |\n  hello\n  ...\n");
        CHECK(ok_block_dots.ok());
        CHECK(ok_block_dots.root->find("a")->as_string() == "hello\n...\n");
    }

    // 4. '---' same-line block mapping / sequence is rejected; next-line block mapping,
    //    same-line comment, same-line flow mapping, and same-line scalar remain valid.
    CHECK(has_error_code(parse_yaml_contract_yaml("--- vehicle_sil_codec: 1\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("%YAML 1.2\n--- vehicle_sil_codec: 1\n"), "yaml-syntax"));
    CHECK(has_error_code(parse_yaml_contract_yaml("--- - item\n"), "yaml-syntax"));
    {
        const auto ok_next = parse_yaml_contract_yaml("---\nvehicle_sil_codec: 1\n");
        CHECK(ok_next.ok());
        CHECK(ok_next.root->find("vehicle_sil_codec")->as_int64() == std::int64_t{1});

        const auto ok_comment = parse_yaml_contract_yaml("--- # header\nvehicle_sil_codec: 1\n");
        CHECK(ok_comment.ok());
        CHECK(ok_comment.root->find("vehicle_sil_codec")->as_int64() == std::int64_t{1});

        const auto ok_flow = parse_yaml_contract_yaml("--- {vehicle_sil_codec: 1}\n");
        CHECK(ok_flow.ok());
        CHECK(ok_flow.root->find("vehicle_sil_codec")->as_int64() == std::int64_t{1});

        const auto ok_scalar = parse_yaml_contract_yaml("--- \"a: b\"\n");
        CHECK(ok_scalar.ok());
        CHECK(ok_scalar.root->as_string() == "a: b");
    }

    // 5. Block mapping entry on the same line as an outer mapping key (`a: ? foo`, `a: foo: bar`, etc.)
    //    is invalid YAML 1.2 (and explicit '?' keys are forbidden); must fail with yaml-syntax.
    for (std::string_view bad_same_line_map : {
             std::string_view("a: ? foo\n"),
             std::string_view("a: ?\n"),
             std::string_view("a: ? 1\n"),
             std::string_view("a: : foo\n"),
             std::string_view("a: :\n"),
             std::string_view("a: foo: bar\n"),
             std::string_view("a: foo:\n"),
             std::string_view("a:\n  b: ? foo\n"),
             std::string_view("a:\n  - b: ? foo\n"),
         })
    {
        const auto r = parse_yaml_contract_yaml(bad_same_line_map);
        CHECK(!r.ok());
        CHECK(has_error_code(r, "yaml-syntax"));
    }
    // Valid controls: next-line block mapping, comment after colon, flow mapping, compact sequence mapping,
    // quoted "? foo", and non-indicator plain "?foo".
    {
        const auto ok_next_map = parse_yaml_contract_yaml("a:\n  b: 1\n");
        CHECK(ok_next_map.ok());
        CHECK(ok_next_map.root->find("a")->find("b")->as_int64() == std::int64_t{1});

        const auto ok_comment_map = parse_yaml_contract_yaml("a: # comment\n  b: 1\n");
        CHECK(ok_comment_map.ok());
        CHECK(ok_comment_map.root->find("a")->find("b")->as_int64() == std::int64_t{1});

        const auto ok_flow_map = parse_yaml_contract_yaml("a: {b: 1}\n");
        CHECK(ok_flow_map.ok());
        CHECK(ok_flow_map.root->find("a")->find("b")->as_int64() == std::int64_t{1});

        const auto ok_seq_map = parse_yaml_contract_yaml("a:\n  - b: 1\n");
        CHECK(ok_seq_map.ok());
        CHECK(ok_seq_map.root->find("a")->sequence_items[0]->find("b")->as_int64() == std::int64_t{1});

        const auto ok_quoted_q = parse_yaml_contract_yaml("a: \"? foo\"\n");
        CHECK(ok_quoted_q.ok());
        CHECK(ok_quoted_q.root->find("a")->as_string() == "? foo");

        const auto ok_plain_q = parse_yaml_contract_yaml("a: ?foo\n");
        CHECK(ok_plain_q.ok());
        CHECK(ok_plain_q.root->find("a")->as_string() == "?foo");
    }
}

namespace {

bool yaml_node_matches_json_value(const YamlNode& node, const vehicle_sil::json::JsonValue& expected)
{
    if (expected.is_null())
    {
        return node.is_null();
    }
    if (const auto* b = expected.as_bool())
    {
        return node.is_bool() && node.bool_value == *b;
    }
    if (expected.is_integer())
    {
        if (!node.is_int())
        {
            return false;
        }
        if (const auto i64 = expected.as_int64(); i64.has_value())
        {
            return node.as_int64() == i64;
        }
        if (const auto u64 = expected.as_uint64(); u64.has_value())
        {
            return node.as_uint64() == u64;
        }
        return false;
    }
    if (expected.is_double())
    {
        return node.is_real() && node.real_value == *expected.as_double();
    }
    if (const auto* s = expected.as_string())
    {
        return node.is_string() && node.string_value == *s;
    }
    if (const auto* arr = expected.as_array())
    {
        if (!node.is_sequence() || node.sequence_items.size() != arr->size())
        {
            return false;
        }
        for (std::size_t i = 0; i < arr->size(); ++i)
        {
            if (!yaml_node_matches_json_value(*node.sequence_items[i], (*arr)[i]))
            {
                return false;
            }
        }
        return true;
    }
    if (const auto* obj = expected.as_object())
    {
        if (!node.is_mapping() || node.mapping_entries.size() != obj->size())
        {
            return false;
        }
        for (const auto& kv : *obj)
        {
            const YamlNode* child = node.find(kv.first);
            if (child == nullptr || !yaml_node_matches_json_value(*child, kv.second))
            {
                return false;
            }
        }
        return true;
    }
    return false;
}

std::string_view yaml_kind_name(YamlNodeKind kind) noexcept
{
    switch (kind)
    {
        case YamlNodeKind::Null: return "null";
        case YamlNodeKind::Bool: return "bool";
        case YamlNodeKind::Int: return "int";
        case YamlNodeKind::Real: return "real";
        case YamlNodeKind::String: return "string";
        case YamlNodeKind::Sequence: return "sequence";
        case YamlNodeKind::Mapping: return "mapping";
    }
    return "unknown";
}

void assert_yaml_corpus_case(const vehicle_sil::json::JsonObject& c, std::string_view text, std::size_t line_offset)
{
    CHECK(!c.find("id")->as_string()->empty());
    const std::string& expect = *c.find("expect")->as_string();
    const auto res = parse_yaml_contract_yaml(text);

    if (expect == "ok")
    {
        CHECK(res.ok());
        CHECK(res.root != nullptr);
        const YamlNode* target = res.root.get();
        if (const auto* tp = c.find("target_path"); tp != nullptr && tp->is_string() && !tp->as_string()->empty())
        {
            CHECK(target->is_mapping());
            target = target->find(*tp->as_string());
            CHECK(target != nullptr);
        }

        const std::string& kind = *c.find("kind")->as_string();
        CHECK(yaml_kind_name(target->kind) == kind);

        const auto* val = c.find("value");
        CHECK(val != nullptr);
        if (kind == "int")
        {
            CHECK(target->is_int());
            CHECK(target->int_value.canonical_decimal == *val->as_string());
        }
        else if (kind == "real")
        {
            CHECK(target->is_real());
            CHECK(target->real_value == *val->as_double());
        }
        else
        {
            CHECK(yaml_node_matches_json_value(*target, *val));
        }

        if (const auto* raw_v = c.find("raw"))
        {
            std::string actual_raw = target->raw;
            if (target->style == YamlScalarStyle::DoubleQuoted)
            {
                actual_raw = "\"" + actual_raw + "\"";
            }
            else if (target->style == YamlScalarStyle::SingleQuoted)
            {
                actual_raw = "'" + actual_raw + "'";
            }
            CHECK(actual_raw == *raw_v->as_string());
        }
        if (const auto* quoted_v = c.find("quoted"))
        {
            const bool actual_quoted = target->is_quoted() || target->is_block_scalar();
            CHECK_EQ(actual_quoted, *quoted_v->as_bool());
        }
        if (const auto* line_v = c.find("line"))
        {
            CHECK_EQ(target->location.line, static_cast<std::size_t>(*line_v->as_uint64()) + line_offset);
        }
        if (const auto* col_v = c.find("column"))
        {
            CHECK_EQ(target->location.column, static_cast<std::size_t>(*col_v->as_uint64()));
        }
    }
    else
    {
        CHECK(!res.ok());
        const std::string& code = *c.find("error_code")->as_string();
        const YamlContractError* err = find_error_code(res, code);
        CHECK(err != nullptr);
        if (const auto* line_v = c.find("line"))
        {
            const std::size_t exp_line = static_cast<std::size_t>(*line_v->as_uint64()) + line_offset;
            CHECK_EQ(err->location.line, exp_line);
        }
        if (const auto* col_v = c.find("column"))
        {
            CHECK_EQ(err->location.column, static_cast<std::size_t>(*col_v->as_uint64()));
        }
        if (const auto* fl_v = c.find("first_line"))
        {
            CHECK(err->first_location.has_value());
            CHECK_EQ(err->first_location->line, static_cast<std::size_t>(*fl_v->as_uint64()) + line_offset);
        }
        if (const auto* fc_v = c.find("first_column"))
        {
            CHECK(err->first_location.has_value());
            CHECK_EQ(err->first_location->column, static_cast<std::size_t>(*fc_v->as_uint64()));
        }
        if (const auto* path_v = c.find("path"))
        {
            const std::string& exp_path = *path_v->as_string();
            CHECK(err->path == exp_path);
        }
        if (const auto* raw_v = c.find("raw"))
        {
            CHECK(err->raw == *raw_v->as_string());
        }
    }
}

} // namespace

TEST_CASE(yaml_contract_shared_corpus)
{
    std::ifstream in(VEHICLE_SIL_YAML_CONTRACT_CORPUS_PATH, std::ios::binary);
    CHECK(in.is_open());
    std::ostringstream ss;
    ss << in.rdbuf();
    const auto parsed = vehicle_sil::json::parse_json(ss.str());
    CHECK(parsed.ok());
    const auto& root = *parsed.value->as_object();

    const auto& scalar_cases = *root.find("scalar_cases")->as_array();
    CHECK(!scalar_cases.empty());
    for (const auto& entry : scalar_cases)
    {
        const auto& c = *entry.as_object();
        const std::string& yaml_text = *c.find("yaml")->as_string();
        assert_yaml_corpus_case(c, yaml_text, 0);
        const std::string prefixed = "%YAML 1.2\n---\n" + yaml_text;
        assert_yaml_corpus_case(c, prefixed, 2);
    }

    const auto& doc_cases = *root.find("document_cases")->as_array();
    CHECK(!doc_cases.empty());
    for (const auto& entry : doc_cases)
    {
        const auto& c = *entry.as_object();
        const std::string& yaml_text = *c.find("yaml")->as_string();
        assert_yaml_corpus_case(c, yaml_text, 0);
    }
}

TEST_CASE(yaml_contract_diagnostic_metadata_alignment)
{
    // Non-identifier keys (such as merge key '<<') use bracket-quoted paths matching Python format_path().
    {
        const auto root_merge = parse_yaml_contract_yaml("<<: {a: 1}\n");
        CHECK(!root_merge.ok());
        const YamlContractError* err = find_error_code(root_merge, "yaml-syntax");
        CHECK(err != nullptr);
        CHECK(err->path == "[\"<<\"]");
        CHECK_EQ(err->location.line, std::size_t{1});
        CHECK_EQ(err->location.column, std::size_t{1});
    }
    {
        const auto nested_merge = parse_yaml_contract_yaml("outer:\n  <<: {a: 1}\n");
        CHECK(!nested_merge.ok());
        const YamlContractError* err = find_error_code(nested_merge, "yaml-syntax");
        CHECK(err != nullptr);
        CHECK(err->path == "outer[\"<<\"]");
        CHECK_EQ(err->location.line, std::size_t{2});
        CHECK_EQ(err->location.column, std::size_t{3});
    }
    {
        const auto spaced_key = parse_yaml_contract_yaml("outer:\n  \"a b\": 010\n");
        CHECK(!spaced_key.ok());
        const YamlContractError* err = find_error_code(spaced_key, "yaml-number-spelling");
        CHECK(err != nullptr);
        CHECK(err->path == "outer[\"a b\"]");
    }
    {
        // Dotted Participant.variable keys keep their dot-joined diagnostic path.
        const auto dotted_key = parse_yaml_contract_yaml("inputs:\n  Door.level: 010\n");
        CHECK(!dotted_key.ok());
        const YamlContractError* err = find_error_code(dotted_key, "yaml-number-spelling");
        CHECK(err != nullptr);
        CHECK(err->path == "inputs.Door.level");
    }

    // Unspaced '#' after quoted scalars reports the actual 1-based YAML line and column (including line > 1).
    {
        const auto dbl_line1 = parse_yaml_contract_yaml("unit: \"rpm\"#speed\n");
        CHECK(!dbl_line1.ok());
        const YamlContractError* err = find_error_code(dbl_line1, "yaml-syntax");
        CHECK(err != nullptr);
        CHECK_EQ(err->location.line, std::size_t{1});
        CHECK_EQ(err->location.column, std::size_t{12});
    }
    {
        const auto sgl_line1 = parse_yaml_contract_yaml("unit: 'rpm'#speed\n");
        CHECK(!sgl_line1.ok());
        const YamlContractError* err = find_error_code(sgl_line1, "yaml-syntax");
        CHECK(err != nullptr);
        CHECK_EQ(err->location.line, std::size_t{1});
        CHECK_EQ(err->location.column, std::size_t{12});
    }
    {
        const auto dbl_line3 = parse_yaml_contract_yaml("a: 1\nb: 2\nunit: \"rpm\"#speed\n");
        CHECK(!dbl_line3.ok());
        const YamlContractError* err = find_error_code(dbl_line3, "yaml-syntax");
        CHECK(err != nullptr);
        CHECK_EQ(err->location.line, std::size_t{3});
        CHECK_EQ(err->location.column, std::size_t{12});
    }
    {
        const auto sgl_line4 = parse_yaml_contract_yaml("%YAML 1.2\n---\na: 1\nunit: 'rpm'#speed\n");
        CHECK(!sgl_line4.ok());
        const YamlContractError* err = find_error_code(sgl_line4, "yaml-syntax");
        CHECK(err != nullptr);
        CHECK_EQ(err->location.line, std::size_t{4});
        CHECK_EQ(err->location.column, std::size_t{12});
    }
}
