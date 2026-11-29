// SPDX-License-Identifier: MIT
//
// Parameter type system, YAML 1.2 scalar inference, value validation, and root parameter
// constraint lattice (template constraints + direct step usages + CLI string inference). Internal.
#pragma once

#include "vehicle_sil/scenario/scenario.hpp"

#include <cstddef>
#include <cstdint>
#include <functional>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::scenario::reader {

enum class ParamType
{
    Integer,
    Number,
    Boolean,
    String,
};

struct ParameterDef
{
    std::string name;
    ParamType type = ParamType::String;
    std::size_t line = 0;
    std::optional<config::ParamValue> default_value{};
    std::vector<config::ParamValue> allowed_values{};
    std::string description{};
};

const char* param_type_name(ParamType type) noexcept;
bool is_yaml12_non_string_literal(std::string_view text);
bool is_whole_param_ref(std::string_view text, std::string& name);
std::optional<ParamType> join_param_types(ParamType a, ParamType b) noexcept;
std::optional<std::int64_t> exact_int64_value(const config::ParamValue& pv);
bool value_fits_type_quiet(const config::ParamValue& pv, ParamType type);
std::optional<config::ParamValue> normalize_param_for_type(config::ParamValue pv, ParamType type, bool force_decimal);
bool param_values_equal(ParamType type, const config::ParamValue& a, const config::ParamValue& b);
bool validate_param_value(config::ParamValue& val, ParamType type, std::string_view label, std::string& error_message);

/// Parameter constraint lattice accumulated for root scenario parameters across called templates
/// and direct steps, together with CLI `--param` string-typed inference.
class ParamConstraintTracker
{
public:
    using ErrorSink = std::function<void(std::string)>;

    /// Records a constraint from a template ParameterDef on root parameter `root_name`.
    void record_template_constraint(const std::string& root_name, const ParameterDef& def,
                                    const std::string& origin_loc, bool emit_errors, const ErrorSink& on_error);

    /// Records a direct typed step usage of a whole-value `${param}` (conflict check only, not emitted as metadata).
    void record_direct_usage(const std::string& root_name, ParamType usage_type, const std::string& origin_loc,
                             const ErrorSink& on_error);

    void set_cli_string_params(std::set<std::string> names) { cli_string_params_ = std::move(names); }
    void clear_cli_string_params() { cli_string_params_.clear(); }
    [[nodiscard]] bool is_cli_string_param(const std::string& root_name) const
    {
        return cli_string_params_.count(root_name) != 0;
    }

    [[nodiscard]] bool is_unconflicted_string_constraint(const std::string& name) const;

    /// Emits template-derived parameter metadata into `out`, ordering `leading_names` first,
    /// followed by any remaining constrained parameters in discovery order.
    void emit_metadata(const std::vector<std::string>& leading_names, std::vector<ScenarioParamMeta>& out) const;

private:
    /// Only `template_type` / `allowed_values` / `description` (from template ParameterDefs)
    /// are emitted as metadata; `effective_type` also tracks direct step usages for static conflict checks.
    struct ParamConstraint
    {
        std::optional<ParamType> template_type{};
        std::vector<config::ParamValue> allowed_values{};
        bool has_values = false;
        bool saw_number = false;
        std::string description{};
        std::optional<ParamType> effective_type{};
        std::string first_origin{};
        bool conflict_reported = false;
    };

    std::map<std::string, ParamConstraint> constraints_{};
    std::vector<std::string> order_{};
    std::set<std::string> cli_string_params_{};
};

} // namespace vehicle_sil::scenario::reader
