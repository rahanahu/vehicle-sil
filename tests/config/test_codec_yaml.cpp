// SPDX-License-Identifier: MIT
//
// Cross-language Codec YAML 1.2 golden corpus tests binding C++ `config::parse_codec_yaml_to_document`
// to `tests/can_codec/corpus_codec_yaml.json` (shared with `tests/can_log/test_codec_yaml_unit.py`).
#include "test_harness.hpp"
#include "vehicle_sil/config/codec_loader.hpp"
#include "vehicle_sil/json/json_reader.hpp"

#include <cmath>
#include <cstdint>
#include <fstream>
#include <sstream>
#include <string>
#include <string_view>

namespace {

using namespace vehicle_sil::can_codec;
using namespace vehicle_sil::config;
using namespace vehicle_sil::json;

std::string read_file_text(const char* path)
{
    std::ifstream in(path, std::ios::binary);
    CHECK(in.is_open());
    std::ostringstream ss;
    ss << in.rdbuf();
    return ss.str();
}

std::string format_raw_bits(std::uint64_t raw_bits, bool is_signed)
{
    if (is_signed)
    {
        return std::to_string(static_cast<std::int64_t>(raw_bits));
    }
    return std::to_string(raw_bits);
}

void check_signal_matches_json(const SignalDef& sig, const JsonObject& exp)
{
    CHECK(sig.name == *exp.find("name")->as_string());
    CHECK_EQ(sig.layout.start_bit, static_cast<std::uint32_t>(*exp.find("start_bit")->as_uint64()));
    CHECK_EQ(sig.layout.length, static_cast<std::uint8_t>(*exp.find("length")->as_uint64()));
    CHECK(to_string(sig.layout.byte_order) == *exp.find("byte_order")->as_string());
    CHECK_EQ(sig.layout.is_signed, *exp.find("signed")->as_bool());
    CHECK((sig.kind == SignalKind::Enum ? std::string_view("enum") : std::string_view("numeric")) ==
          *exp.find("kind")->as_string());
    CHECK(std::fabs(sig.layout.scale - *exp.find("scale")->as_double()) <= 1e-12);
    CHECK(std::fabs(sig.layout.offset - *exp.find("offset")->as_double()) <= 1e-12);
    CHECK(format_raw_bits(sig.layout.raw_min, sig.layout.is_signed) == *exp.find("raw_min")->as_string());
    CHECK(format_raw_bits(sig.layout.raw_max, sig.layout.is_signed) == *exp.find("raw_max")->as_string());
    CHECK(sig.unit == *exp.find("unit")->as_string());
    CHECK(sig.comment == *exp.find("comment")->as_string());

    if (const auto* spn_v = exp.find("spn"))
    {
        CHECK(sig.spn.has_value());
        CHECK_EQ(*sig.spn, static_cast<std::uint32_t>(*spn_v->as_uint64()));
    }
    else
    {
        CHECK(!sig.spn.has_value());
    }

    if (const auto* sv_v = exp.find("special_values"))
    {
        const auto& arr = *sv_v->as_array();
        CHECK_EQ(sig.special_values.size(), arr.size());
        for (std::size_t i = 0; i < arr.size(); ++i)
        {
            const auto& eo = *arr[i].as_object();
            CHECK(sig.special_values[i].name == *eo.find("name")->as_string());
            CHECK(format_raw_bits(sig.special_values[i].first, sig.layout.is_signed) ==
                  *eo.find("first")->as_string());
            CHECK(format_raw_bits(sig.special_values[i].last, sig.layout.is_signed) ==
                  *eo.find("last")->as_string());
            CHECK(format_raw_bits(sig.special_values[i].send, sig.layout.is_signed) ==
                  *eo.find("send")->as_string());
        }
    }
    else
    {
        CHECK(sig.special_values.empty());
    }

    if (const auto* en_v = exp.find("enumerators"))
    {
        const auto& arr = *en_v->as_array();
        CHECK_EQ(sig.enumerators.size(), arr.size());
        for (std::size_t i = 0; i < arr.size(); ++i)
        {
            const auto& eo = *arr[i].as_object();
            CHECK(sig.enumerators[i].name == *eo.find("name")->as_string());
            CHECK(format_raw_bits(sig.enumerators[i].value, sig.layout.is_signed) ==
                  *eo.find("value")->as_string());
        }
    }
    else
    {
        CHECK(sig.enumerators.empty());
    }
}

void check_document_matches_json(const DefinitionDocument& doc, const JsonObject& exp)
{
    CHECK(doc.source_name == *exp.find("source_name")->as_string());
    const auto& exp_msgs = *exp.find("messages")->as_array();
    CHECK_EQ(doc.messages.size(), exp_msgs.size());
    for (std::size_t i = 0; i < exp_msgs.size(); ++i)
    {
        const auto& m = doc.messages[i];
        const auto& em = *exp_msgs[i].as_object();
        CHECK(m.name == *em.find("name")->as_string());
        CHECK(to_string(m.kind) == *em.find("kind")->as_string());
        CHECK_EQ(m.length, static_cast<std::uint32_t>(*em.find("length")->as_uint64()));
        CHECK(m.comment == *em.find("comment")->as_string());

        if (m.kind == MatchKind::Raw)
        {
            CHECK_EQ(m.can_id, static_cast<std::uint32_t>(*em.find("can_id")->as_uint64()));
            CHECK_EQ(m.extended, *em.find("extended")->as_bool());
        }
        else
        {
            CHECK_EQ(m.pgn, static_cast<std::uint32_t>(*em.find("pgn")->as_uint64()));
            if (const auto* sa_v = em.find("sa"))
            {
                CHECK(m.sa.has_value());
                CHECK_EQ(*m.sa, static_cast<std::uint8_t>(*sa_v->as_uint64()));
            }
            else
            {
                CHECK(!m.sa.has_value());
            }
            if (const auto* da_v = em.find("da"))
            {
                CHECK(m.da.has_value());
                CHECK_EQ(*m.da, static_cast<std::uint8_t>(*da_v->as_uint64()));
            }
            else
            {
                CHECK(!m.da.has_value());
            }
        }

        if (const auto* sel_v = em.find("selector"))
        {
            CHECK(m.selector.has_value());
            const auto& es = *sel_v->as_object();
            CHECK_EQ(m.selector->layout.start_bit, static_cast<std::uint32_t>(*es.find("start_bit")->as_uint64()));
            CHECK_EQ(m.selector->layout.length, static_cast<std::uint8_t>(*es.find("length")->as_uint64()));
            CHECK(to_string(m.selector->layout.byte_order) == *es.find("byte_order")->as_string());
            CHECK(std::to_string(m.selector->value) == *es.find("value")->as_string());
        }
        else
        {
            CHECK(!m.selector.has_value());
        }

        const auto& exp_sigs = *em.find("signals")->as_array();
        CHECK_EQ(m.signals.size(), exp_sigs.size());
        for (std::size_t j = 0; j < exp_sigs.size(); ++j)
        {
            check_signal_matches_json(m.signals[j], *exp_sigs[j].as_object());
        }
    }
}

} // namespace

TEST_CASE(codec_yaml_shared_corpus)
{
    const std::string raw = read_file_text(VEHICLE_SIL_CODEC_YAML_CORPUS_PATH);
    const auto parsed = parse_json(raw);
    CHECK(parsed.ok());
    const auto& root = *parsed.value->as_object();
    const auto& cases = *root.find("cases")->as_array();
    CHECK(!cases.empty());

    for (const auto& entry : cases)
    {
        const auto& obj = *entry.as_object();
        const std::string& filename = *obj.find("filename")->as_string();
        const std::string& yaml_text = *obj.find("yaml")->as_string();
        const std::string& expect = *obj.find("expect")->as_string();

        const auto res = parse_codec_yaml_to_document(yaml_text, filename);
        if (expect == "ok")
        {
            CHECK(res.ok());
            CHECK(res.document.has_value());
            check_document_matches_json(*res.document, *obj.find("expected")->as_object());
        }
        else
        {
            CHECK(!res.ok());
        }
    }
}
