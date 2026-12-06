// SPDX-License-Identifier: MIT
//
// Unit tests for vehicle_sil::json::parse_json (strict RFC 8259 JSON reader).
#include "test_harness.hpp"
#include "vehicle_sil/json/json_reader.hpp"

#include <cstdint>
#include <limits>
#include <string>

using vehicle_sil::json::parse_json;

TEST_CASE(json_reader_parses_primitives_and_containers)
{
    const auto res = parse_json(R"json({
        "n": null,
        "t": true,
        "f": false,
        "i": -42,
        "u": 18446744073709551615,
        "d": -0.125,
        "e": 1.5e-3,
        "s": "hello\n\t\"\\\/world",
        "a": [1, "two", {"k": "v"}]
    })json");
    CHECK(res.ok());
    const auto* obj = res.value->as_object();
    CHECK(obj != nullptr);
    CHECK(obj->find("n")->is_null());
    CHECK_EQ(*obj->find("t")->as_bool(), true);
    CHECK_EQ(*obj->find("f")->as_bool(), false);
    CHECK_EQ(*obj->find("i")->as_int64(), std::int64_t{-42});
    CHECK_EQ(*obj->find("u")->as_uint64(), std::numeric_limits<std::uint64_t>::max());
    CHECK(!obj->find("u")->as_int64().has_value());
    CHECK_EQ(*obj->find("d")->as_double(), -0.125);
    CHECK_EQ(*obj->find("e")->as_double(), 0.0015);
    CHECK(*obj->find("s")->as_string() == "hello\n\t\"\\/world");
    const auto* arr = obj->find("a")->as_array();
    CHECK(arr != nullptr);
    CHECK_EQ(arr->size(), std::size_t{3});
    CHECK(*(*arr)[2].as_object()->find("k")->as_string() == "v");
}

TEST_CASE(json_reader_handles_unicode_escapes_and_surrogate_pairs)
{
    // Degree sign (\u00B0 -> 0xC2 0xB0) and grinning face (\uD83D\uDE00 -> 0xF0 0x9F 0x98 0x80).
    const auto res = parse_json(R"({"deg": "\u00B0C", "emoji": "\uD83D\uDE00", "utf8": "日本語"})");
    CHECK(res.ok());
    const auto* obj = res.value->as_object();
    CHECK(*obj->find("deg")->as_string() == "\xC2\xB0" "C");
    CHECK(*obj->find("emoji")->as_string() == "\xF0\x9F\x98\x80");
    CHECK(*obj->find("utf8")->as_string() == "日本語");

    // Lone high surrogate and lone low surrogate must fail.
    CHECK(!parse_json(R"("\uD83D")").ok());
    CHECK(!parse_json(R"("\uD83Dabc")").ok());
    CHECK(!parse_json(R"("\uD83D\u0041")").ok());
    CHECK(!parse_json(R"("\uDC00")").ok());
}

TEST_CASE(json_reader_rejects_duplicate_keys_trailing_tokens_and_bad_syntax)
{
    const auto dup = parse_json(R"({"a": 1, "a": 2})");
    CHECK(!dup.ok());
    CHECK(dup.error.find("duplicate object key 'a'") != std::string::npos);

    CHECK(!parse_json("").ok());
    CHECK(!parse_json("   ").ok());
    CHECK(!parse_json("{} []").ok());
    CHECK(!parse_json("123 trailing").ok());
    CHECK(!parse_json("{,}").ok());
    CHECK(!parse_json("[1,]").ok());
    CHECK(!parse_json(R"({"a": 01})").ok());
    CHECK(!parse_json(R"({"a": +1})").ok());
    CHECK(!parse_json(R"({"a": 1.})").ok());
    CHECK(!parse_json(R"({"a": 1e})").ok());
    CHECK(!parse_json(R"({"a": NaN})").ok());
    CHECK(!parse_json(R"({"a": Infinity})").ok());
    CHECK(!parse_json(R"({"a": 1e400})").ok());
    CHECK(!parse_json(std::string("\"bad\x01" "ctrl\"")).ok());
    CHECK(!parse_json(std::string("\"\xFF\"")).ok()); // Invalid raw UTF-8 byte.
}

TEST_CASE(json_reader_enforces_nesting_depth_limit)
{
    std::string deep;
    for (int i = 0; i < 65; ++i)
    {
        deep.push_back('[');
    }
    for (int i = 0; i < 65; ++i)
    {
        deep.push_back(']');
    }
    const auto res = parse_json(deep, 64);
    CHECK(!res.ok());
    CHECK(res.error.find("nesting depth") != std::string::npos);

    std::string ok_deep;
    for (int i = 0; i < 64; ++i)
    {
        ok_deep.push_back('[');
    }
    for (int i = 0; i < 64; ++i)
    {
        ok_deep.push_back(']');
    }
    CHECK(parse_json(ok_deep, 64).ok());
}

TEST_CASE(json_reader_edge_cases_escapes_utf8_and_64bit_boundaries)
{
    // Duplicate key via \uXXXX escape equivalence must be rejected.
    const auto dup_esc = parse_json(R"({"a": 1, "\u0061": 2})");
    CHECK(!dup_esc.ok());
    CHECK(dup_esc.error.find("duplicate object key 'a'") != std::string::npos);

    // Embedded NUL (\u0000) in keys: distinct keys survive, duplicate keys rejected.
    const auto nul_ok = parse_json(R"({"a\u0000b": 1, "a\u0000c": 2})");
    CHECK(nul_ok.ok());
    const std::string k_ab("a\0b", 3);
    const std::string k_ac("a\0c", 3);
    CHECK_EQ(*nul_ok.value->as_object()->find(k_ab)->as_int64(), std::int64_t{1});
    CHECK_EQ(*nul_ok.value->as_object()->find(k_ac)->as_int64(), std::int64_t{2});
    CHECK(!parse_json(R"({"a\u0000b": 1, "a\u0000b": 2})").ok());

    // Overlong UTF-8 sequences and raw UTF-8 encoded surrogate must be rejected.
    CHECK(!parse_json(std::string("\"\xC0\xAF\"")).ok());
    CHECK(!parse_json(std::string("\"\xE0\x80\xAF\"")).ok());
    CHECK(!parse_json(std::string("\"\xF0\x80\x80\xAF\"")).ok());
    CHECK(!parse_json(std::string("\"\xED\xA0\x80\"")).ok());

    // 64-bit integer boundaries: INT64_MIN, INT64_MAX+1 (uint64_t), UINT64_MAX+1 (double fallback).
    const auto bounds = parse_json(R"({
        "i64_min": -9223372036854775808,
        "u64_gt_i64_max": 9223372036854775808,
        "u64_overflow_to_double": 18446744073709551616
    })");
    CHECK(bounds.ok());
    const auto* obj = bounds.value->as_object();
    CHECK(obj->find("i64_min")->is_int64());
    CHECK_EQ(*obj->find("i64_min")->as_int64(), (std::numeric_limits<std::int64_t>::min)());
    CHECK(obj->find("u64_gt_i64_max")->is_uint64());
    CHECK_EQ(*obj->find("u64_gt_i64_max")->as_uint64(), std::uint64_t{1} << 63);
    CHECK(!obj->find("u64_gt_i64_max")->as_int64().has_value());
    CHECK(obj->find("u64_overflow_to_double")->is_double());
    CHECK_EQ(*obj->find("u64_overflow_to_double")->as_double(), 18446744073709551616.0);
}
