// SPDX-License-Identifier: MIT
//
// Command-line parsing and exit codes shared by the vehicle-sil executables.
#pragma once

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <initializer_list>
#include <map>
#include <optional>
#include <span>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::cli {

/// Process exit codes. Test launchers check them; executables may give code 1 a more specific
/// name (e.g. a verification failure).
enum ExitCode : int
{
    kExitOk = 0,
    kExitFailed = 1,      ///< Ran, but the result is wrong (error state, failed check, ...).
    kExitTimeout = 2,     ///< Did not finish in time.
    kExitSetupFailed = 3, ///< Could not connect or start.
    kExitUsage = 4,       ///< Bad command line.
};

/// A bad command line. Report it with the usage text and kExitUsage.
class UsageError : public std::runtime_error
{
public:
    using std::runtime_error::runtime_error;
};

/// Parses `--key value` pairs. Every option takes exactly one value. All accessors throw
/// UsageError for a missing required option or a malformed value.
///
/// The second constructor knows its options: value options (`--key value` or `--key=value`), flags
/// (`--key` or `--key=true|false`), repeatable value options (`--key a --key=b`: all() has every
/// value, the other accessors see the last one) and positional arguments (anything not starting
/// with '-', and everything after "--"); an unknown option, a repeated one (but a repeatable one),
/// an invalid flag value and a missing value are UsageErrors.
class Args
{
public:
    Args(const std::vector<std::string>& arguments, std::span<const std::string_view> value_options,
         std::span<const std::string_view> flags, std::span<const std::string_view> repeatable = {})
    {
        const auto known = [](std::span<const std::string_view> names, std::string_view name) {
            return std::find(names.begin(), names.end(), name) != names.end();
        };
        bool optionsEnded = false;
        for (std::size_t i = 0; i < arguments.size(); ++i)
        {
            const std::string& arg = arguments[i];
            if (!optionsEnded && arg == "--")
            {
                optionsEnded = true;
                continue;
            }
            if (optionsEnded || arg.empty() || arg[0] != '-')
            {
                positionals_.push_back(arg);
                continue;
            }
            if (arg.size() <= 2 || arg.substr(0, 2) != "--")
            {
                throw UsageError("unknown option " + arg);
            }
            const std::string_view body = std::string_view(arg).substr(2);
            const std::size_t eq = body.find('=');
            const bool hasEq = eq != std::string_view::npos;
            const std::string key(hasEq ? body.substr(0, eq) : body);
            const std::string inlineValue(hasEq ? body.substr(eq + 1) : std::string_view{});
            if (!key.empty() && known(repeatable, key))
            {
                if (hasEq)
                {
                    values_[key] = inlineValue;
                    repeated_[key].push_back(values_[key]);
                    continue;
                }
                if (i + 1 >= arguments.size() || arguments[i + 1].substr(0, 2) == "--")
                {
                    throw UsageError("missing value for " + arg);
                }
                values_[key] = arguments[++i];
                repeated_[key].push_back(values_[key]);
                continue;
            }
            if (key.empty() || (!known(value_options, key) && !known(flags, key)))
            {
                throw UsageError("unknown option " + arg);
            }
            if (values_.count(key) != 0 || flags_.count(key) != 0)
            {
                throw UsageError("--" + key + " is given twice");
            }
            if (known(flags, key))
            {
                if (hasEq)
                {
                    if (inlineValue == "true")
                    {
                        flags_[key] = true;
                    }
                    else if (inlineValue == "false")
                    {
                        flags_[key] = false;
                    }
                    else
                    {
                        throw UsageError("invalid value for --" + key + ": " + inlineValue + " (expected true or false)");
                    }
                }
                else
                {
                    flags_[key] = true;
                }
                continue;
            }
            if (hasEq)
            {
                values_[key] = inlineValue;
                continue;
            }
            if (i + 1 >= arguments.size() || arguments[i + 1].substr(0, 2) == "--")
            {
                throw UsageError("missing value for " + arg);
            }
            values_[key] = arguments[++i];
        }
    }

    Args(const std::vector<std::string>& arguments, std::initializer_list<std::string_view> value_options,
         std::initializer_list<std::string_view> flags, std::initializer_list<std::string_view> repeatable = {})
        : Args(arguments, std::span<const std::string_view>(value_options.begin(), value_options.size()),
               std::span<const std::string_view>(flags.begin(), flags.size()),
               std::span<const std::string_view>(repeatable.begin(), repeatable.size()))
    {
    }

    Args(int argc, char** argv)
    {
        for (int i = 1; i < argc; ++i)
        {
            const std::string_view key = argv[i];
            if (key.size() < 3 || key.substr(0, 2) != "--")
            {
                throw UsageError("unexpected argument: " + std::string(key));
            }
            if (i + 1 >= argc)
            {
                throw UsageError("missing value for " + std::string(key));
            }
            values_[std::string(key.substr(2))] = argv[++i];
        }
    }

    [[nodiscard]] bool has(const std::string& key) const { return values_.count(key) != 0; }

    /// Every value of the repeatable option `--key`, in order (none: empty).
    [[nodiscard]] std::vector<std::string> all(const std::string& key) const
    {
        const auto it = repeated_.find(key);
        return it == repeated_.end() ? std::vector<std::string>{} : it->second;
    }

    /// true if the flag `--key` was given with value true (or bare `--key`).
    [[nodiscard]] bool flag(const std::string& key) const
    {
        const auto it = flags_.find(key);
        return it != flags_.end() && it->second;
    }

    /// true if the flag `--key` was explicitly given (as `--key`, `--key=true`, or `--key=false`).
    [[nodiscard]] bool has_flag(const std::string& key) const { return flags_.count(key) != 0; }

    /// The explicit value of flag `--key`, or nullopt if the flag was not given.
    [[nodiscard]] std::optional<bool> optional_flag(const std::string& key) const
    {
        const auto it = flags_.find(key);
        return it == flags_.end() ? std::nullopt : std::optional<bool>(it->second);
    }

    /// The arguments that are not options, in order (second constructor).
    [[nodiscard]] const std::vector<std::string>& positionals() const noexcept { return positionals_; }

    [[nodiscard]] std::string str(const std::string& key, const std::string& fallback) const
    {
        const auto it = values_.find(key);
        return it == values_.end() ? fallback : it->second;
    }

    [[nodiscard]] std::string required(const std::string& key) const
    {
        const auto it = values_.find(key);
        if (it == values_.end())
        {
            throw UsageError("missing required option --" + key);
        }
        return it->second;
    }

    /// Accepts decimal or 0x-prefixed hexadecimal values up to `max`.
    [[nodiscard]] std::uint64_t u64(const std::string& key, std::uint64_t fallback, std::uint64_t max) const
    {
        const auto it = values_.find(key);
        return it == values_.end() ? fallback : parse_u64(key, it->second, max);
    }

    /// Like u64(), for a required option.
    [[nodiscard]] std::uint64_t required_u64(const std::string& key, std::uint64_t max) const
    {
        return parse_u64(key, required(key), max);
    }

    /// Like u64(), or nullopt if the option is absent.
    [[nodiscard]] std::optional<std::uint64_t> optional_u64(const std::string& key, std::uint64_t max) const
    {
        const auto it = values_.find(key);
        return it == values_.end() ? std::nullopt : std::optional(parse_u64(key, it->second, max));
    }

    /// A duration in milliseconds (at most kMaxMillis).
    [[nodiscard]] std::chrono::milliseconds millis(const std::string& key, std::chrono::milliseconds fallback) const
    {
        return std::chrono::milliseconds(u64(key, static_cast<std::uint64_t>(fallback.count()), kMaxMillis));
    }

    /// Like millis(), or nullopt if the option is absent.
    [[nodiscard]] std::optional<std::chrono::milliseconds> optional_millis(const std::string& key) const
    {
        const auto value = optional_u64(key, kMaxMillis);
        return value ? std::optional(std::chrono::milliseconds(*value)) : std::nullopt;
    }

    /// Upper limit of millis() values: about 31 years.
    static constexpr std::uint64_t kMaxMillis = 1'000'000'000'000;

    /// A positive, finite floating-point value, or nullopt if the option is absent.
    [[nodiscard]] std::optional<double> positive_double(const std::string& key) const
    {
        const auto it = values_.find(key);
        if (it == values_.end())
        {
            return std::nullopt;
        }
        std::size_t used = 0;
        double value = 0.0;
        try
        {
            value = std::stod(it->second, &used);
        }
        catch (const std::exception&)
        {
            used = 0;
        }
        if (used != it->second.size() || !std::isfinite(value) || !(value > 0.0))
        {
            throw UsageError("invalid value for --" + key + ": " + it->second);
        }
        return value;
    }

    /// A comma-separated list; empty items are skipped.
    [[nodiscard]] std::vector<std::string> list(const std::string& key) const
    {
        std::vector<std::string> out;
        std::stringstream in(required(key));
        std::string item;
        while (std::getline(in, item, ','))
        {
            if (!item.empty())
            {
                out.push_back(item);
            }
        }
        return out;
    }

private:
    /// Decimal digits, or "0x" followed by hexadecimal digits. No sign, no whitespace, and a
    /// leading 0 does not mean octal.
    static std::uint64_t parse_u64(const std::string& key, const std::string& text, std::uint64_t max)
    {
        const bool hex = text.size() > 2 && text[0] == '0' && (text[1] == 'x' || text[1] == 'X');
        const std::string digits = hex ? text.substr(2) : text;
        const bool wellFormed =
            !digits.empty() && std::all_of(digits.begin(), digits.end(), [hex](char c) {
                return hex ? std::isxdigit(static_cast<unsigned char>(c)) != 0 : std::isdigit(static_cast<unsigned char>(c)) != 0;
            });
        std::size_t used = 0;
        std::uint64_t value = 0;
        if (wellFormed)
        {
            try
            {
                value = std::stoull(digits, &used, hex ? 16 : 10);
            }
            catch (const std::exception&)
            {
                used = 0; // out of range
            }
        }
        if (!wellFormed || used != digits.size() || value > max)
        {
            throw UsageError("invalid value for --" + key + ": " + text);
        }
        return value;
    }

    std::map<std::string, std::string> values_;
    std::map<std::string, std::vector<std::string>> repeated_;
    std::map<std::string, bool> flags_;
    std::vector<std::string> positionals_;
};

} // namespace vehicle_sil::cli
