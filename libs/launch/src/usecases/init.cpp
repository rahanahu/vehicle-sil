// SPDX-License-Identifier: MIT
#include "vehicle_sil/launch/init.hpp"

#include "vehicle_sil/process/paths.hpp"

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <functional>
#include <random>
#include <string>
#include <string_view>
#include <system_error>
#include <thread>
#include <vector>

#ifndef _WIN32
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#else
#include <cwctype>
#endif

namespace vehicle_sil::launch {

namespace {

namespace fs = std::filesystem;

/// Components of a normalized absolute path, for exact containment checks.
std::vector<fs::path> path_components(const fs::path& p)
{
    std::vector<fs::path> parts;
    for (const fs::path& part : p)
    {
        if (!part.empty())
        {
            parts.push_back(part);
        }
    }
    // Strip trailing empty filename from paths ending with a separator.
    while (parts.size() > 1 && parts.back().empty())
    {
        parts.pop_back();
    }
    return parts;
}

bool component_equal(const fs::path& a, const fs::path& b)
{
#ifdef _WIN32
    const std::wstring wa = a.wstring();
    const std::wstring wb = b.wstring();
    if (wa.size() != wb.size())
    {
        return false;
    }
    return std::equal(wa.begin(), wa.end(), wb.begin(),
                      [](wchar_t ca, wchar_t cb) { return std::towlower(ca) == std::towlower(cb); });
#else
    return a == b;
#endif
}

/// true if `target` is strictly inside `base` (more components than `base`, and all leading
/// components match). Both paths must be absolute and lexically normalized.
bool is_strictly_under(const fs::path& base, const fs::path& target)
{
    const auto base_parts = path_components(base);
    const auto target_parts = path_components(target);
    if (target_parts.size() <= base_parts.size())
    {
        return false;
    }
    for (std::size_t i = 0; i < base_parts.size(); ++i)
    {
        if (!component_equal(base_parts[i], target_parts[i]))
        {
            return false;
        }
    }
    return true;
}

/// true if `target` is equal to `base` or strictly inside `base`.
bool is_equal_or_under(const fs::path& base, const fs::path& target)
{
    const auto base_parts = path_components(base);
    const auto target_parts = path_components(target);
    if (target_parts.size() < base_parts.size())
    {
        return false;
    }
    for (std::size_t i = 0; i < base_parts.size(); ++i)
    {
        if (!component_equal(base_parts[i], target_parts[i]))
        {
            return false;
        }
    }
    return true;
}

bool has_control_or_nul(std::string_view text) noexcept
{
    for (const char c : text)
    {
        const auto uc = static_cast<unsigned char>(c);
        if (uc < 0x20 || uc == 0x7F)
        {
            return true;
        }
    }
    return false;
}

std::string relative_schema_ref(InitKind kind, std::size_t parent_depth)
{
    std::string ref;
    for (std::size_t i = 0; i < parent_depth; ++i)
    {
        ref += "../";
    }
    ref += init_schema_path(kind);
    return ref;
}

std::string format_display_rel(const std::vector<fs::path>& rel_parts)
{
    std::string out;
    for (const fs::path& part : rel_parts)
    {
        if (!out.empty())
        {
            out += '/';
        }
        out += process::shown_path(part);
    }
    return out;
}

#ifndef _WIN32
/// Writes all bytes in `text` to `fd`. Returns 0 on success or an errno value on failure.
int write_all_fd(int fd, std::string_view text) noexcept
{
    std::size_t written = 0;
    while (written < text.size())
    {
        const ssize_t n = ::write(fd, text.data() + written, text.size() - written);
        if (n < 0)
        {
            if (errno == EINTR)
            {
                continue;
            }
            return errno;
        }
        written += static_cast<std::size_t>(n);
    }
    return 0;
}
#endif

InitResult write_exclusive_or_replace(const fs::path& final_path, const std::string& display_path,
                                      std::string_view content, bool force)
{
#ifndef _WIN32
    if (!force)
    {
        const int fd = ::open(final_path.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0644);
        if (fd < 0)
        {
            const int err = errno;
            if (err == EEXIST)
            {
                return InitResult{InitStatus::AlreadyExists, display_path,
                                  "file '" + display_path + "' already exists: pass --force to overwrite it"};
            }
            if (err == ELOOP)
            {
                return InitResult{InitStatus::InvalidPath, display_path,
                                  "refusing to write through symbolic link '" + display_path + "'"};
            }
            if (err == EISDIR)
            {
                return InitResult{InitStatus::InvalidPath, display_path,
                                  "path '" + display_path + "' is an existing directory, not a file"};
            }
            return InitResult{InitStatus::WriteFailed, display_path,
                              "cannot create '" + display_path + "': " + std::strerror(err)};
        }
        const int write_err = write_all_fd(fd, content);
        const int close_err = (::close(fd) != 0) ? errno : 0;
        if (write_err != 0 || close_err != 0)
        {
            std::error_code ignored;
            fs::remove(final_path, ignored);
            const int err = write_err != 0 ? write_err : close_err;
            return InitResult{InitStatus::WriteFailed, display_path,
                              "cannot write '" + display_path + "': " + std::strerror(err)};
        }
        return InitResult{InitStatus::Created, display_path, {}};
    }

    // --force: re-check leaf is not a symlink or directory, then write sibling temp file with
    // O_EXCL | O_NOFOLLOW and atomically rename into place.
    std::error_code ec;
    const fs::file_status st = fs::symlink_status(final_path, ec);
    if (!ec)
    {
        if (fs::is_symlink(st))
        {
            return InitResult{InitStatus::InvalidPath, display_path,
                              "refusing to overwrite symbolic link '" + display_path + "'"};
        }
        if (fs::is_directory(st))
        {
            return InitResult{InitStatus::InvalidPath, display_path,
                              "path '" + display_path + "' is an existing directory, not a file"};
        }
    }
    std::random_device rd;
    const auto now = static_cast<std::uint64_t>(std::chrono::steady_clock::now().time_since_epoch().count());
    const auto tid = static_cast<std::uint64_t>(std::hash<std::thread::id>{}(std::this_thread::get_id()));
    std::uint64_t nonce = (static_cast<std::uint64_t>(rd()) << 32) ^ static_cast<std::uint64_t>(rd());
    nonce ^= now * 0x9e3779b97f4a7c15ULL;
    nonce ^= tid + 0xbf58476d1ce4e5b9ULL;
    fs::path tmp = final_path;
    tmp += ".init-" + std::to_string(nonce);
    const int fd = ::open(tmp.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0644);
    if (fd < 0)
    {
        return InitResult{InitStatus::WriteFailed, display_path,
                          "cannot create temporary file for '" + display_path + "': " + std::strerror(errno)};
    }
    const int write_err = write_all_fd(fd, content);
    const int close_err = (::close(fd) != 0) ? errno : 0;
    if (write_err != 0 || close_err != 0)
    {
        std::error_code ignored;
        fs::remove(tmp, ignored);
        const int err = write_err != 0 ? write_err : close_err;
        return InitResult{InitStatus::WriteFailed, display_path,
                          "cannot write '" + display_path + "': " + std::strerror(err)};
    }
    ec.clear();
    fs::rename(tmp, final_path, ec);
    if (ec)
    {
        std::error_code ignored;
        fs::remove(tmp, ignored);
        return InitResult{InitStatus::WriteFailed, display_path,
                          "cannot replace '" + display_path + "': " + ec.message()};
    }
    return InitResult{InitStatus::Created, display_path, {}};
#else
    std::error_code ec;
    const fs::file_status st = fs::symlink_status(final_path, ec);
    if (!ec)
    {
        if (fs::is_symlink(st))
        {
            return InitResult{InitStatus::InvalidPath, display_path,
                              "refusing to write through symbolic link '" + display_path + "'"};
        }
        if (fs::is_directory(st))
        {
            return InitResult{InitStatus::InvalidPath, display_path,
                              "path '" + display_path + "' is an existing directory, not a file"};
        }
        if (st.type() != fs::file_type::not_found && !force)
        {
            return InitResult{InitStatus::AlreadyExists, display_path,
                              "file '" + display_path + "' already exists: pass --force to overwrite it"};
        }
    }
    std::random_device rd;
    const auto now = static_cast<std::uint64_t>(std::chrono::steady_clock::now().time_since_epoch().count());
    const auto tid = static_cast<std::uint64_t>(std::hash<std::thread::id>{}(std::this_thread::get_id()));
    std::uint64_t nonce = (static_cast<std::uint64_t>(rd()) << 32) ^ static_cast<std::uint64_t>(rd());
    nonce ^= now * 0x9e3779b97f4a7c15ULL;
    nonce ^= tid + 0xbf58476d1ce4e5b9ULL;
    fs::path tmp = final_path;
    tmp += ".init-" + std::to_string(nonce);
    {
        std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
        if (!out)
        {
            return InitResult{InitStatus::WriteFailed, display_path,
                              "cannot create '" + display_path + "'"};
        }
        out.write(content.data(), static_cast<std::streamsize>(content.size()));
        out.close();
        if (out.fail())
        {
            std::error_code ignored;
            fs::remove(tmp, ignored);
            return InitResult{InitStatus::WriteFailed, display_path,
                              "cannot write '" + display_path + "'"};
        }
    }
    ec.clear();
    fs::rename(tmp, final_path, ec);
    if (ec)
    {
        std::error_code ignored;
        fs::remove(tmp, ignored);
        return InitResult{InitStatus::WriteFailed, display_path,
                          "cannot place '" + display_path + "': " + ec.message()};
    }
    return InitResult{InitStatus::Created, display_path, {}};
#endif
}

} // namespace

std::optional<InitKind> parse_init_kind(std::string_view text) noexcept
{
    if (text == "simulation")
    {
        return InitKind::Simulation;
    }
    if (text == "scenario")
    {
        return InitKind::Scenario;
    }
    if (text == "template")
    {
        return InitKind::Template;
    }
    if (text == "codec")
    {
        return InitKind::Codec;
    }
    if (text == "dashboard")
    {
        return InitKind::Dashboard;
    }
    if (text == "project")
    {
        return InitKind::Project;
    }
    return std::nullopt;
}

const char* to_string(InitKind kind) noexcept
{
    switch (kind)
    {
    case InitKind::Simulation:
        return "simulation";
    case InitKind::Scenario:
        return "scenario";
    case InitKind::Template:
        return "template";
    case InitKind::Codec:
        return "codec";
    case InitKind::Dashboard:
        return "dashboard";
    case InitKind::Project:
        return "project";
    }
    return "simulation";
}

std::string_view default_init_filename(InitKind kind) noexcept
{
    switch (kind)
    {
    case InitKind::Simulation:
        return "simulation.yaml";
    case InitKind::Scenario:
        return "scenario.yaml";
    case InitKind::Template:
        return "template.yaml";
    case InitKind::Codec:
        return "codec.yaml";
    case InitKind::Dashboard:
        return "simulation.dashboard.yaml";
    case InitKind::Project:
        return "vehicle-sil.yaml";
    }
    return "simulation.yaml";
}

std::string_view init_schema_path(InitKind kind) noexcept
{
    switch (kind)
    {
    case InitKind::Simulation:
        return "schema/simulation.schema.json";
    case InitKind::Scenario:
        return "schema/scenario.schema.json";
    case InitKind::Template:
        return "schema/scenario-template.schema.json";
    case InitKind::Codec:
        return "schema/codec.schema.json";
    case InitKind::Dashboard:
        return "gui/protocol/dashboard.schema.json";
    case InitKind::Project:
        return "schema/project.schema.json";
    }
    return "schema/simulation.schema.json";
}

std::string init_template(InitKind kind, std::string_view schema_ref)
{
    const std::string_view ref = schema_ref.empty() ? init_schema_path(kind) : schema_ref;
    std::string out = "# yaml-language-server: $schema=";
    out += ref;
    out += "\n";
    switch (kind)
    {
    case InitKind::Simulation:
        out += "vehicle_sil_simulation: 3\n"
               "\n"
               "networks:\n"
               "  - name: CAN1\n"
               "    kind: can\n"
               "\n"
               "participants:\n"
               "  - name: Engine\n"
               "    command: [./build/engine_ecu]\n"
               "    step_ms: 10\n";
        break;
    case InitKind::Scenario:
        out += "vehicle_sil_scenario: 2\n"
               "name: example scenario\n"
               "\n"
               "steps:\n"
               "  - at_ms: 0\n"
               "    set:\n"
               "      Engine.engine.throttle: 50\n"
               "  - after_ms: 500\n"
               "    expect:\n"
               "      Engine.engine.speed: { ge: 1000 }\n";
        break;
    case InitKind::Template:
        out += "vehicle_sil_scenario_template: 2\n"
               "name: example template\n"
               "\n"
               "parameters:\n"
               "  target_throttle:\n"
               "    type: number\n"
               "    default: 50\n"
               "  settle_ms:\n"
               "    type: integer\n"
               "    default: 200\n"
               "\n"
               "steps:\n"
               "  - set:\n"
               "      Engine.engine.throttle: ${target_throttle}\n"
               "  - after_ms: ${settle_ms}\n"
               "    expect:\n"
               "      Engine.engine.speed: { ge: 0 }\n";
        break;
    case InitKind::Codec:
        out += "vehicle_sil_codec: 1\n"
               "indicators: j1939\n"
               "\n"
               "messages:\n"
               "  - name: EngineStatus\n"
               "    pgn: 0xf004\n"
               "    length: 8\n"
               "    signals:\n"
               "      - name: engine_speed\n"
               "        start_bit: 24\n"
               "        length: 16\n"
               "        scale: 0.125\n"
               "        offset: 0\n"
               "        unit: rpm\n";
        break;
    case InitKind::Dashboard:
        out += "vehicle_sil_dashboard: 2\n"
               "title: Vehicle SIL Dashboard\n"
               "\n"
               "sections:\n"
               "  - title: Engine\n"
               "    items:\n"
               "      - variable: Engine.engine.throttle\n"
               "        widget: slider\n"
               "      - variable: Engine.engine.speed\n"
               "        widget: value\n"
               "      - auto: Engine\n";
        break;
    case InitKind::Project:
        out += "vehicle_sil_project: 2\n"
               "simulation: simulation.yaml\n"
               "paths:\n"
               "  scenarios: scenarios\n"
               "  dashboard: simulation.dashboard.yaml\n"
               "  recordings: recordings\n";
        break;
    }
    return out;
}

InitResult run_init(const InitRequest& request)
{
    const std::string raw_target =
        request.path.empty() ? std::string(default_init_filename(request.kind)) : request.path;
    if (has_control_or_nul(raw_target))
    {
        return InitResult{InitStatus::InvalidPath, raw_target,
                          "output path contains control characters"};
    }
    if (!raw_target.empty() && (raw_target.back() == '/' || raw_target.back() == '\\'))
    {
        return InitResult{InitStatus::InvalidPath, raw_target,
                          "output path '" + raw_target + "' names a directory, not a file"};
    }

    std::error_code ec;
    const fs::path base_input =
        request.working_directory.empty() ? fs::current_path(ec) : request.working_directory;
    if (ec || base_input.empty())
    {
        return InitResult{InitStatus::WriteFailed, raw_target,
                          "cannot determine current working directory" +
                              (ec ? ": " + ec.message() : std::string{})};
    }
    const fs::path canonical_cwd = fs::canonical(base_input, ec);
    if (ec || !fs::is_directory(canonical_cwd, ec))
    {
        return InitResult{InitStatus::WriteFailed, raw_target,
                          "working directory does not exist or cannot be resolved" +
                              (ec ? ": " + ec.message() : std::string{})};
    }

    const fs::path target_input = process::path_from_utf8(raw_target);
    if (target_input.empty())
    {
        return InitResult{InitStatus::InvalidPath, raw_target, "output path is empty"};
    }

    // Reject any path containing ".." if an earlier component is a symbolic link (prevents
    // symlink + ".." divergence between lexical normalization and kernel resolution).
    {
        fs::path probe = target_input.is_absolute() ? fs::path{} : canonical_cwd;
        bool saw_symlink = false;
        for (const fs::path& part : target_input)
        {
            if (part == "..")
            {
                if (saw_symlink)
                {
                    return InitResult{InitStatus::InvalidPath, raw_target,
                                      "output path '" + raw_target +
                                          "' traverses '..' across a symbolic link"};
                }
                probe = probe.parent_path();
                continue;
            }
            if (part == "." || part.empty())
            {
                continue;
            }
            probe = probe.empty() ? part : (probe / part);
            ec.clear();
            const fs::file_status st = fs::symlink_status(probe, ec);
            if (!ec && fs::is_symlink(st))
            {
                saw_symlink = true;
            }
        }
    }

    // Lexical confinement check first: reject absolute paths outside CWD, `..` escaping CWD,
    // CWD itself, and empty/dot leaf names.
    const fs::path combined = target_input.is_absolute() ? target_input : (canonical_cwd / target_input);
    const fs::path normalized = combined.lexically_normal();
    if (!is_strictly_under(canonical_cwd, normalized))
    {
        return InitResult{InitStatus::InvalidPath, raw_target,
                          "output path '" + raw_target +
                              "' must stay within the current working directory (refusing path outside CWD)"};
    }
    const fs::path rel = normalized.lexically_relative(canonical_cwd);
    const std::vector<fs::path> rel_parts = path_components(rel);
    if (rel_parts.empty())
    {
        return InitResult{InitStatus::InvalidPath, raw_target,
                          "output path '" + raw_target + "' names the working directory itself, not a file"};
    }
    for (const fs::path& part : rel_parts)
    {
        if (part.empty() || part == "." || part == "..")
        {
            return InitResult{InitStatus::InvalidPath, raw_target,
                              "output path '" + raw_target + "' contains an invalid path segment"};
        }
    }
    const std::string display_path = format_display_rel(rel_parts);

    // Walk every parent directory component from canonical_cwd to verify no symlink escapes CWD.
    fs::path last_existing = canonical_cwd;
    std::size_t first_missing = rel_parts.size() - 1;
    for (std::size_t i = 0; i + 1 < rel_parts.size(); ++i)
    {
        const fs::path next = last_existing / rel_parts[i];
        ec.clear();
        const fs::file_status st = fs::symlink_status(next, ec);
        if (st.type() == fs::file_type::not_found)
        {
            first_missing = i;
            break;
        }
        if (ec)
        {
            return InitResult{InitStatus::WriteFailed, display_path,
                              "cannot inspect parent directory for '" + display_path + "': " + ec.message()};
        }
        const fs::path resolved = fs::canonical(next, ec);
        if (ec)
        {
            return InitResult{InitStatus::InvalidPath, display_path,
                              "parent path component for '" + display_path +
                                  "' cannot be resolved (broken symlink or inaccessible directory)"};
        }
        if (!is_equal_or_under(canonical_cwd, resolved))
        {
            return InitResult{InitStatus::InvalidPath, display_path,
                              "output path '" + raw_target +
                                  "' escapes the current working directory through a symbolic link"};
        }
        if (!fs::is_directory(resolved, ec) || ec)
        {
            return InitResult{InitStatus::InvalidPath, display_path,
                              "parent path component for '" + display_path + "' is not a directory"};
        }
        last_existing = resolved;
    }

    // Create any missing parent directories under the verified canonical directory.
    fs::path parent_dir = last_existing;
    for (std::size_t i = first_missing; i + 1 < rel_parts.size(); ++i)
    {
        parent_dir /= rel_parts[i];
        ec.clear();
        fs::create_directory(parent_dir, ec);
        if (ec)
        {
            return InitResult{InitStatus::WriteFailed, display_path,
                              "cannot create directory for '" + display_path + "': " + ec.message()};
        }
    }

    // Verify canonical parent one final time before touching the leaf.
    const fs::path canonical_parent = fs::canonical(parent_dir, ec);
    if (ec || !is_equal_or_under(canonical_cwd, canonical_parent) || !fs::is_directory(canonical_parent, ec))
    {
        return InitResult{InitStatus::InvalidPath, display_path,
                          "parent directory for '" + display_path +
                              "' escapes the current working directory"};
    }

    const fs::path final_path = canonical_parent / rel_parts.back();
    ec.clear();
    const fs::file_status leaf_st = fs::symlink_status(final_path, ec);
    if (!ec && fs::is_symlink(leaf_st))
    {
        return InitResult{InitStatus::InvalidPath, display_path,
                          "refusing to write through symbolic link '" + display_path + "'"};
    }
    if (!ec && fs::is_directory(leaf_st))
    {
        return InitResult{InitStatus::InvalidPath, display_path,
                          "path '" + display_path + "' is an existing directory, not a file"};
    }
    if (!ec && leaf_st.type() != fs::file_type::not_found && !request.force)
    {
        return InitResult{InitStatus::AlreadyExists, display_path,
                          "file '" + display_path + "' already exists: pass --force to overwrite it"};
    }

    const std::string schema_ref = relative_schema_ref(request.kind, rel_parts.size() - 1);
    const std::string content = init_template(request.kind, schema_ref);
    return write_exclusive_or_replace(final_path, display_path, content, request.force);
}

} // namespace vehicle_sil::launch
