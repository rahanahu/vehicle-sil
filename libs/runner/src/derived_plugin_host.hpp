// SPDX-License-Identifier: MIT
//
// Runtime host for trusted native shared-library derived variable plugins (v1).
// Loaded strictly during `run` setup after explicit `--allow-derived-plugin <name>=<abs-path>`
// authorization. Never invoked during `check`.
#pragma once

#include "vehicle_sil/runner/run_plan.hpp"
#include "vehicle_sil/scenario/derived_manifest.hpp"
#include "vehicle_sil/scenario/derived_plugin_v1.h"
#include "vehicle_sil/scenario/scenario_run.hpp"

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <tuple>
#include <vector>

namespace vehicle_sil::runner::detail {

/// Error returned when loading or validating derived plugins fails during run setup.
struct DerivedPluginLoadError
{
    std::string code{};    ///< "derived-unpermitted", "derived-load-failed", or "derived-abi-invalid"
    std::string message{}; ///< valid UTF-8 diagnostic message
};

/// Owns loaded native derived plugin libraries and instances for one static-scenario run.
/// Implements `scenario::DerivedEvaluator` for `ScenarioEngine`.
/// RAII: destroys all plugin instances and closes shared libraries in reverse load order on
/// destruction or partial-load rollback.
class DerivedPluginHost final : public scenario::DerivedEvaluator
{
public:
    DerivedPluginHost() = default;
    ~DerivedPluginHost() override;

    DerivedPluginHost(const DerivedPluginHost&) = delete;
    DerivedPluginHost& operator=(const DerivedPluginHost&) = delete;
    DerivedPluginHost(DerivedPluginHost&&) = delete;
    DerivedPluginHost& operator=(DerivedPluginHost&&) = delete;

    /// Validates explicit authorizations, loads each declared shared library, checks ABI v1
    /// (`abi_version == 1`, `vtbl->name == decl.plugin`, all four callbacks non-null), and calls
    /// `create()`. On any error, rolls back all previously created instances in reverse order and
    /// populates `error`.
    [[nodiscard]] bool load(const scenario::DerivedManifest& manifest,
                            const std::vector<AllowedDerivedPlugin>& allowed,
                            DerivedPluginLoadError& error);

    /// Destroys all plugin instances and unloads shared libraries in reverse order. Idempotent.
    void unload() noexcept;

    [[nodiscard]] const std::vector<std::string>& derived_participant_names() const override
    {
        return derived_participants_;
    }
    [[nodiscard]] const std::vector<std::string>& watched_participants() const override
    {
        return watched_participants_;
    }
    [[nodiscard]] const std::vector<std::string>& watched_variables() const override
    {
        return watched_variables_;
    }
    [[nodiscard]] std::vector<std::string> derived_participants_for_source(
        std::string_view source_participant) const override;

    [[nodiscard]] scenario::DerivedEvalResult evaluate(
        std::int64_t at_ns,
        std::int64_t tick_ns,
        const std::vector<scenario::DerivedInputSample>& inputs,
        std::vector<scenario::DerivedOutputValue>& outputs) override;

    [[nodiscard]] scenario::DerivedEvalResult evaluate_for_source(
        std::string_view source_participant,
        std::int64_t at_ns,
        std::int64_t tick_ns,
        const std::vector<scenario::DerivedInputSample>& inputs,
        std::vector<scenario::DerivedOutputValue>& outputs) override;

private:
    struct LoadedInstance
    {
        scenario::DerivedPluginDecl decl{};
        void* lib = nullptr; // HMODULE on Windows, void* from dlopen on POSIX
        const VsilDerivedPluginV1* vtbl = nullptr;
        void* handle = nullptr;
        std::vector<std::size_t> input_indices{};
        std::vector<std::string> source_participants{};
        std::size_t trigger_input_slot = 0;

        // Consumed trigger watermark is strictly separated from post-reset gating so a
        // non-trigger dependency outage + restart can never re-consume an older slow trigger.
        bool has_consumed_trigger = false;
        std::tuple<std::uint64_t, std::int64_t, std::uint64_t> last_trigger_key{0, -1, 0}; // (gen, sample_ns, seq)
        bool need_new_trigger_after_reset = false;
        bool was_healthy = false;
    };

    [[nodiscard]] scenario::DerivedEvalResult evaluate_impl(
        std::int64_t at_ns,
        std::int64_t tick_ns,
        const std::vector<scenario::DerivedInputSample>& inputs,
        std::vector<scenario::DerivedOutputValue>& outputs,
        std::optional<std::string_view> source_filter);

    std::vector<std::string> derived_participants_{};
    std::vector<std::string> watched_participants_{};
    std::vector<std::string> watched_variables_{};
    std::vector<LoadedInstance> instances_{};
};

} // namespace vehicle_sil::runner::detail
