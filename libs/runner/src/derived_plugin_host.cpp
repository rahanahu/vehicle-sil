// SPDX-License-Identifier: MIT
#include "derived_plugin_host.hpp"

#include "vehicle_sil/json/json_writer.hpp"
#include "vehicle_sil/process/paths.hpp"

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstring>
#include <filesystem>
#include <limits>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#else
#include <dlfcn.h>
#endif

namespace vehicle_sil::runner::detail {

namespace {

/// Replaces any invalid UTF-8 bytes or control characters (except space) in a plugin-provided
/// error buffer so serialized JSON reports are always valid UTF-8.
std::string sanitize_utf8_message(std::string_view raw)
{
    std::string out;
    out.reserve(raw.size());
    std::size_t i = 0;
    while (i < raw.size())
    {
        const unsigned char b = static_cast<unsigned char>(raw[i]);
        if (b < 0x80u)
        {
            if (b >= 0x20u && b != 0x7Fu)
            {
                out.push_back(static_cast<char>(b));
            }
            else if (b == '\t' || b == '\n' || b == '\r')
            {
                out.push_back(' ');
            }
            ++i;
            continue;
        }
        const std::size_t n = json::utf8_sequence_length(raw.substr(i));
        if (n > 0 && i + n <= raw.size())
        {
            out.append(raw.substr(i, n));
            i += n;
        }
        else
        {
            out.push_back('?');
            ++i;
        }
    }
    return out;
}

#ifdef _WIN32

bool utf8_to_wide(std::string_view utf8, std::wstring& out)
{
    out.clear();
    if (utf8.empty())
    {
        return true;
    }
    if (utf8.find('\0') != std::string_view::npos)
    {
        return false;
    }
    if (utf8.size() > static_cast<std::size_t>((std::numeric_limits<int>::max)()))
    {
        return false;
    }
    const int needed = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8.data(),
                                           static_cast<int>(utf8.size()), nullptr, 0);
    if (needed <= 0)
    {
        return false;
    }
    out.resize(static_cast<std::size_t>(needed));
    const int written = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8.data(),
                                            static_cast<int>(utf8.size()), out.data(), needed);
    return written == needed;
}

std::string wide_to_utf8(std::wstring_view wide)
{
    if (wide.empty())
    {
        return {};
    }
    if (wide.size() > static_cast<std::size_t>((std::numeric_limits<int>::max)()))
    {
        return {};
    }
    const int needed = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide.data(),
                                           static_cast<int>(wide.size()), nullptr, 0, nullptr, nullptr);
    if (needed <= 0)
    {
        return {};
    }
    std::string out(static_cast<std::size_t>(needed), '\0');
    const int written = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide.data(),
                                            static_cast<int>(wide.size()), out.data(), needed, nullptr, nullptr);
    if (written != needed)
    {
        return {};
    }
    return out;
}

std::string format_win32_error_utf8(DWORD err)
{
    LPWSTR wbuf = nullptr;
    const DWORD flags = FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS;
    const DWORD len = FormatMessageW(flags, nullptr, err, 0, reinterpret_cast<LPWSTR>(&wbuf), 0, nullptr);
    std::string msg = "Win32 error " + std::to_string(err);
    if (len > 0 && wbuf != nullptr)
    {
        std::wstring_view wv(wbuf, len);
        while (!wv.empty() && (wv.back() == L'\r' || wv.back() == L'\n' || wv.back() == L' '))
        {
            wv.remove_suffix(1);
        }
        const std::string utf8 = wide_to_utf8(wv);
        if (!utf8.empty())
        {
            msg += ": " + sanitize_utf8_message(utf8);
        }
    }
    if (wbuf != nullptr)
    {
        LocalFree(wbuf);
    }
    return msg;
}

void* load_shared_library(const std::string& utf8_path, std::string& err_out)
{
    std::wstring wpath;
    if (!utf8_to_wide(utf8_path, wpath) || wpath.empty())
    {
        err_out = "invalid UTF-8 plugin path '" + sanitize_utf8_message(utf8_path) + "'";
        return nullptr;
    }
    std::filesystem::path native_path(wpath);
    native_path.make_preferred();
    HMODULE mod = LoadLibraryExW(native_path.c_str(), nullptr, LOAD_WITH_ALTERED_SEARCH_PATH);
    if (mod == nullptr)
    {
        const DWORD err = GetLastError();
        err_out = "failed loading '" + sanitize_utf8_message(utf8_path) + "': " + format_win32_error_utf8(err);
        return nullptr;
    }
    return reinterpret_cast<void*>(mod);
}

VsilDerivedPluginEntryV1 resolve_entry_symbol(void* lib, const std::string& utf8_path, std::string& err_out)
{
    FARPROC sym = GetProcAddress(reinterpret_cast<HMODULE>(lib), "vsil_derived_plugin_v1");
    if (sym == nullptr)
    {
        const DWORD err = GetLastError();
        err_out = "missing symbol 'vsil_derived_plugin_v1' in '" + sanitize_utf8_message(utf8_path) +
                  "': " + format_win32_error_utf8(err);
        return nullptr;
    }
    VsilDerivedPluginEntryV1 entry = nullptr;
    static_assert(sizeof(entry) == sizeof(sym));
    std::memcpy(&entry, &sym, sizeof(entry));
    return entry;
}

void close_shared_library(void* lib) noexcept
{
    if (lib != nullptr)
    {
        FreeLibrary(reinterpret_cast<HMODULE>(lib));
    }
}

#else

void* load_shared_library(const std::string& utf8_path, std::string& err_out)
{
    (void)dlerror();
    void* lib = dlopen(utf8_path.c_str(), RTLD_NOW | RTLD_LOCAL);
    if (lib == nullptr)
    {
        const char* dl_err = dlerror();
        err_out = "failed loading '" + sanitize_utf8_message(utf8_path) + "': " +
                  (dl_err != nullptr ? sanitize_utf8_message(dl_err) : std::string("dlopen failed"));
        return nullptr;
    }
    return lib;
}

VsilDerivedPluginEntryV1 resolve_entry_symbol(void* lib, const std::string& utf8_path, std::string& err_out)
{
    (void)dlerror();
    void* sym = dlsym(lib, "vsil_derived_plugin_v1");
    const char* dl_err = dlerror();
    if (sym == nullptr || dl_err != nullptr)
    {
        err_out = "missing symbol 'vsil_derived_plugin_v1' in '" + sanitize_utf8_message(utf8_path) + "': " +
                  (dl_err != nullptr ? sanitize_utf8_message(dl_err) : std::string("symbol not found"));
        return nullptr;
    }
    VsilDerivedPluginEntryV1 entry = nullptr;
    static_assert(sizeof(entry) == sizeof(sym));
    std::memcpy(&entry, &sym, sizeof(entry));
    return entry;
}

void close_shared_library(void* lib) noexcept
{
    if (lib != nullptr)
    {
        (void)dlclose(lib);
    }
}

#endif

} // namespace

DerivedPluginHost::~DerivedPluginHost()
{
    unload();
}

void DerivedPluginHost::unload() noexcept
{
    // Destroy instances and unload libraries strictly in reverse load order.
    for (auto it = instances_.rbegin(); it != instances_.rend(); ++it)
    {
        if (it->vtbl != nullptr && it->vtbl->destroy != nullptr && it->handle != nullptr)
        {
            it->vtbl->destroy(it->handle);
            it->handle = nullptr;
        }
        if (it->lib != nullptr)
        {
            close_shared_library(it->lib);
            it->lib = nullptr;
        }
    }
    instances_.clear();
}

bool DerivedPluginHost::load(const scenario::DerivedManifest& manifest,
                             const std::vector<AllowedDerivedPlugin>& allowed,
                             DerivedPluginLoadError& error)
{
    unload();
    derived_participants_.clear();
    watched_participants_.clear();
    watched_variables_.clear();
    error = {};

    std::unordered_map<std::string, std::string> allow_map;
    for (const AllowedDerivedPlugin& entry : allowed)
    {
        if (!scenario::is_valid_derived_plugin_name(entry.name))
        {
            error = {"derived-unpermitted",
                     "invalid plugin name '" + sanitize_utf8_message(entry.name) + "' in --allow-derived-plugin"};
            return false;
        }
        const std::filesystem::path p = process::path_from_utf8(entry.path);
        if (entry.path.empty() || !p.is_absolute())
        {
            error = {"derived-unpermitted",
                     "authorized path for plugin '" + entry.name + "' must be an absolute path: '" +
                         sanitize_utf8_message(entry.path) + "'"};
            return false;
        }
        if (!allow_map.emplace(entry.name, entry.path).second)
        {
            error = {"derived-unpermitted", "duplicate --allow-derived-plugin entry for plugin '" + entry.name + "'"};
            return false;
        }
    }

    // Verify all declared plugins are explicitly authorized before loading any binary.
    for (const scenario::DerivedPluginDecl& decl : manifest.plugins)
    {
        if (allow_map.find(decl.plugin) == allow_map.end())
        {
            error = {"derived-unpermitted",
                     "derived plugin '" + decl.plugin + "' (instance '" + decl.id +
                         "') is not authorized: pass --allow-derived-plugin " + decl.plugin + "=<abs-path>"};
            return false;
        }
    }

    for (const scenario::DerivedParticipantDecl& dp : manifest.participants)
    {
        derived_participants_.push_back(dp.name);
    }
    watched_participants_ = manifest.source_participants;
    watched_variables_ = manifest.source_variables;

    instances_.reserve(manifest.plugins.size());
    for (const scenario::DerivedPluginDecl& decl : manifest.plugins)
    {
        const std::string& lib_path = allow_map.at(decl.plugin);
        LoadedInstance inst;
        inst.decl = decl;

        std::string load_err;
        inst.lib = load_shared_library(lib_path, load_err);
        if (inst.lib == nullptr)
        {
            unload();
            error = {"derived-load-failed", "plugin '" + decl.plugin + "' (instance '" + decl.id + "'): " + load_err};
            return false;
        }

        const VsilDerivedPluginEntryV1 entry = resolve_entry_symbol(inst.lib, lib_path, load_err);
        if (entry == nullptr)
        {
            close_shared_library(inst.lib);
            unload();
            error = {"derived-load-failed", "plugin '" + decl.plugin + "' (instance '" + decl.id + "'): " + load_err};
            return false;
        }

        const VsilDerivedPluginV1* vtbl = entry();
        if (vtbl == nullptr)
        {
            close_shared_library(inst.lib);
            unload();
            error = {"derived-abi-invalid",
                     "plugin '" + decl.plugin + "' (instance '" + decl.id + "'): vsil_derived_plugin_v1() returned null"};
            return false;
        }
        const std::uint32_t abi_version = vtbl->abi_version;
        if (abi_version != VSIL_DERIVED_ABI_VERSION)
        {
            close_shared_library(inst.lib);
            unload();
            error = {"derived-abi-invalid",
                     "plugin '" + decl.plugin + "' (instance '" + decl.id + "'): unsupported ABI version " +
                         std::to_string(abi_version) + " (expected " + std::to_string(VSIL_DERIVED_ABI_VERSION) + ")"};
            return false;
        }
        if (vtbl->name == nullptr || vtbl->name[0] == '\0')
        {
            close_shared_library(inst.lib);
            unload();
            error = {"derived-abi-invalid",
                     "plugin '" + decl.plugin + "' (instance '" + decl.id + "'): ABI vtable name is null or empty"};
            return false;
        }
        if (std::string_view(vtbl->name) != decl.plugin)
        {
            const std::string got = sanitize_utf8_message(vtbl->name);
            close_shared_library(inst.lib);
            unload();
            error = {"derived-abi-invalid",
                     "plugin '" + decl.plugin + "' (instance '" + decl.id + "'): ABI vtable name '" + got +
                         "' does not match declared plugin name '" + decl.plugin + "'"};
            return false;
        }
        if (vtbl->create == nullptr || vtbl->destroy == nullptr || vtbl->reset == nullptr || vtbl->step == nullptr)
        {
            close_shared_library(inst.lib);
            unload();
            error = {"derived-abi-invalid",
                     "plugin '" + decl.plugin + "' (instance '" + decl.id +
                         "'): ABI vtable must provide non-null create, destroy, reset, and step callbacks"};
            return false;
        }

        void* handle = nullptr;
        const int crc = vtbl->create(decl.config_json.data(), decl.config_json.size(), &handle);
        if (crc != 0 || handle == nullptr)
        {
            if (handle != nullptr)
            {
                vtbl->destroy(handle);
            }
            close_shared_library(inst.lib);
            unload();
            error = {"derived-abi-invalid",
                     "plugin '" + decl.plugin + "' (instance '" + decl.id + "'): create() failed (rc=" +
                         std::to_string(crc) + (handle == nullptr ? ", null handle" : "") + ")"};
            return false;
        }

        inst.vtbl = vtbl;
        inst.handle = handle;
        inst.input_indices.reserve(decl.inputs.size());
        for (std::size_t ii = 0; ii < decl.inputs.size(); ++ii)
        {
            const auto pos = std::find(watched_variables_.begin(), watched_variables_.end(), decl.inputs[ii]);
            if (pos == watched_variables_.end())
            {
                vtbl->destroy(handle);
                close_shared_library(inst.lib);
                unload();
                error = {"derived-abi-invalid",
                         "internal error: input '" + decl.inputs[ii] + "' missing from watched variables"};
                return false;
            }
            inst.input_indices.push_back(static_cast<std::size_t>(pos - watched_variables_.begin()));
            const auto dot = decl.inputs[ii].find('.');
            if (dot != std::string::npos)
            {
                std::string sp = decl.inputs[ii].substr(0, dot);
                if (std::find(inst.source_participants.begin(), inst.source_participants.end(), sp) ==
                    inst.source_participants.end())
                {
                    inst.source_participants.push_back(std::move(sp));
                }
            }
            if (decl.inputs[ii] == decl.trigger)
            {
                inst.trigger_input_slot = ii;
            }
        }
        instances_.push_back(std::move(inst));
    }
    return true;
}

std::vector<std::string> DerivedPluginHost::derived_participants_for_source(std::string_view source_participant) const
{
    std::vector<std::string> out;
    for (const LoadedInstance& inst : instances_)
    {
        if (std::find(inst.source_participants.begin(), inst.source_participants.end(), source_participant) ==
            inst.source_participants.end())
        {
            continue;
        }
        if (std::find(out.begin(), out.end(), inst.decl.participant) == out.end())
        {
            out.push_back(inst.decl.participant);
        }
    }
    return out;
}

scenario::DerivedEvalResult DerivedPluginHost::evaluate(
    std::int64_t at_ns,
    std::int64_t tick_ns,
    const std::vector<scenario::DerivedInputSample>& inputs,
    std::vector<scenario::DerivedOutputValue>& outputs)
{
    return evaluate_impl(at_ns, tick_ns, inputs, outputs, std::nullopt);
}

scenario::DerivedEvalResult DerivedPluginHost::evaluate_for_source(
    std::string_view source_participant,
    std::int64_t at_ns,
    std::int64_t tick_ns,
    const std::vector<scenario::DerivedInputSample>& inputs,
    std::vector<scenario::DerivedOutputValue>& outputs)
{
    return evaluate_impl(at_ns, tick_ns, inputs, outputs, source_participant);
}

scenario::DerivedEvalResult DerivedPluginHost::evaluate_impl(
    std::int64_t /*at_ns*/,
    std::int64_t /*tick_ns*/,
    const std::vector<scenario::DerivedInputSample>& inputs,
    std::vector<scenario::DerivedOutputValue>& outputs,
    std::optional<std::string_view> source_filter)
{
    outputs.clear();
    scenario::DerivedEvalResult ok;
    std::vector<VsilDerivedInput> c_inputs;
    std::vector<VsilDerivedOutput> c_outputs;

    for (LoadedInstance& inst : instances_)
    {
        if (source_filter.has_value() &&
            std::find(inst.source_participants.begin(), inst.source_participants.end(), *source_filter) ==
                inst.source_participants.end())
        {
            continue;
        }
        bool all_healthy = true;
        for (const std::size_t wi : inst.input_indices)
        {
            if (wi >= inputs.size())
            {
                all_healthy = false;
                break;
            }
            const scenario::DerivedInputSample& s = inputs[wi];
            const bool connected = (s.flags & VSIL_SAMPLE_CONNECTED) != 0;
            const bool stopped = (s.flags & VSIL_SAMPLE_STOPPED) != 0;
            const bool valid = (s.flags & VSIL_SAMPLE_VALID) != 0 && s.value.has_value() && s.sample_ns.has_value();
            if (!connected || stopped || !valid)
            {
                all_healthy = false;
                break;
            }
        }

        if (!all_healthy)
        {
            if (inst.was_healthy)
            {
                const int rrc = inst.vtbl->reset(inst.handle);
                if (rrc != 0)
                {
                    return scenario::DerivedEvalResult{
                        scenario::DerivedEvalStatus::Error,
                        "derived-error",
                        inst.decl.id,
                        "reset() failed during dependency invalidation",
                        "rc=" + std::to_string(rrc),
                    };
                }
            }
            inst.was_healthy = false;
            inst.need_new_trigger_after_reset = true;
            // Advance the consumed trigger watermark for any trigger sample observed while a
            // dependency is unhealthy so that neither an earlier trigger nor a mid-outage trigger
            // can be retroactively consumed when the dependency later recovers off the trigger grid.
            const std::size_t trig_wi = inst.input_indices[inst.trigger_input_slot];
            if (trig_wi < inputs.size())
            {
                const scenario::DerivedInputSample& trig_unhealthy = inputs[trig_wi];
                const bool trig_valid = (trig_unhealthy.flags & VSIL_SAMPLE_CONNECTED) != 0 &&
                                        (trig_unhealthy.flags & VSIL_SAMPLE_STOPPED) == 0 &&
                                        (trig_unhealthy.flags & VSIL_SAMPLE_VALID) != 0 &&
                                        trig_unhealthy.value.has_value() && trig_unhealthy.sample_ns.has_value();
                if (trig_valid)
                {
                    const auto un_key = std::tuple<std::uint64_t, std::uint64_t, std::int64_t>{
                        trig_unhealthy.gen, trig_unhealthy.seq, *trig_unhealthy.sample_ns};
                    const bool same_gen =
                        inst.has_consumed_trigger && (std::get<0>(un_key) == std::get<0>(inst.last_trigger_key));
                    if (!inst.has_consumed_trigger || !same_gen ||
                        std::get<2>(un_key) >= std::get<2>(inst.last_trigger_key))
                    {
                        inst.has_consumed_trigger = true;
                        inst.last_trigger_key = un_key;
                    }
                }
            }
            for (const std::string& oname : inst.decl.outputs)
            {
                outputs.push_back(scenario::DerivedOutputValue{
                    inst.decl.participant, oname, scenario::DerivedOutputState::Invalid, std::nullopt});
            }
            continue;
        }

        const scenario::DerivedInputSample& trig = inputs[inst.input_indices[inst.trigger_input_slot]];
        const auto trig_key = std::tuple<std::uint64_t, std::uint64_t, std::int64_t>{
            trig.gen, trig.seq, trig.sample_ns.value_or(-1)};
        const bool same_gen =
            inst.has_consumed_trigger && (std::get<0>(trig_key) == std::get<0>(inst.last_trigger_key));
        const bool is_new_trigger =
            !inst.has_consumed_trigger || !same_gen ||
            (std::get<2>(trig_key) > std::get<2>(inst.last_trigger_key)) ||
            (std::get<2>(trig_key) == std::get<2>(inst.last_trigger_key) &&
             std::get<1>(trig_key) != std::get<1>(inst.last_trigger_key));
        if (!is_new_trigger)
        {
            const scenario::DerivedOutputState hold_or_invalid =
                inst.need_new_trigger_after_reset ? scenario::DerivedOutputState::Invalid
                                                  : scenario::DerivedOutputState::Held;
            for (const std::string& oname : inst.decl.outputs)
            {
                outputs.push_back(scenario::DerivedOutputValue{
                    inst.decl.participant, oname, hold_or_invalid, std::nullopt});
            }
            continue;
        }

        inst.has_consumed_trigger = true;
        inst.last_trigger_key = trig_key;
        inst.need_new_trigger_after_reset = false;
        inst.was_healthy = true;

        c_inputs.clear();
        c_inputs.reserve(inst.input_indices.size());
        for (std::size_t slot = 0; slot < inst.input_indices.size(); ++slot)
        {
            const scenario::DerivedInputSample& s = inputs[inst.input_indices[slot]];
            VsilDerivedInput ci{};
            ci.name = s.name.c_str();
            ci.value = s.value.value_or(0.0);
            ci.sample_ns = s.sample_ns.value_or(-1);
            ci.seq = s.seq;
            ci.gen = s.gen;
            ci.flags = static_cast<std::uint8_t>(
                (s.flags & (VSIL_SAMPLE_CONNECTED | VSIL_SAMPLE_STOPPED | VSIL_SAMPLE_VALID)) |
                (slot == inst.trigger_input_slot ? static_cast<std::uint8_t>(VSIL_SAMPLE_IS_TRIGGER) : std::uint8_t{0}));
            c_inputs.push_back(ci);
        }

        c_outputs.assign(inst.decl.outputs.size(), VsilDerivedOutput{0.0, VSIL_OUTPUT_INVALID});
        char err_buf[512] = {};
        const int rc = inst.vtbl->step(inst.handle,
                                       trig.sample_ns.value_or(-1),
                                       trig.gen,
                                       c_inputs.data(),
                                       c_inputs.size(),
                                       c_outputs.data(),
                                       c_outputs.size(),
                                       err_buf,
                                       sizeof(err_buf));
        err_buf[sizeof(err_buf) - 1] = '\0';
        if (rc != 0)
        {
            const std::string msg = sanitize_utf8_message(err_buf);
            return scenario::DerivedEvalResult{
                scenario::DerivedEvalStatus::Error,
                "derived-error",
                inst.decl.id,
                msg.empty() ? std::string("plugin step failed") : msg,
                "rc=" + std::to_string(rc),
            };
        }

        for (std::size_t oi = 0; oi < inst.decl.outputs.size(); ++oi)
        {
            const VsilDerivedOutput& co = c_outputs[oi];
            if (co.state == VSIL_OUTPUT_NEW_SAMPLE)
            {
                if (!std::isfinite(co.value))
                {
                    return scenario::DerivedEvalResult{
                        scenario::DerivedEvalStatus::Error,
                        "derived-error",
                        inst.decl.id,
                        "output '" + inst.decl.participant + "." + inst.decl.outputs[oi] + "' is non-finite",
                        {},
                    };
                }
                outputs.push_back(scenario::DerivedOutputValue{
                    inst.decl.participant, inst.decl.outputs[oi], scenario::DerivedOutputState::NewSample, co.value});
            }
            else if (co.state == VSIL_OUTPUT_HELD)
            {
                outputs.push_back(scenario::DerivedOutputValue{
                    inst.decl.participant, inst.decl.outputs[oi], scenario::DerivedOutputState::Held, std::nullopt});
            }
            else if (co.state == VSIL_OUTPUT_INVALID)
            {
                outputs.push_back(scenario::DerivedOutputValue{
                    inst.decl.participant, inst.decl.outputs[oi], scenario::DerivedOutputState::Invalid, std::nullopt});
            }
            else
            {
                return scenario::DerivedEvalResult{
                    scenario::DerivedEvalStatus::Error,
                    "derived-error",
                    inst.decl.id,
                    "output '" + inst.decl.participant + "." + inst.decl.outputs[oi] + "' returned unknown state " +
                        std::to_string(co.state),
                    {},
                };
            }
        }
    }

    return ok;
}

} // namespace vehicle_sil::runner::detail
