// SPDX-License-Identifier: MIT
//
// The reader of a simulation configuration's text (read_config()): one class, whose definitions
// are split by subject: config.cpp (top-level orchestration, primitive values, and general
// helpers), config_networks.cpp (networks and external bus settings), config_participants.cpp
// (participants, commands, and network_names), config_variables.cpp (variable mappings),
// config_variants.cpp (variants, overrides, and placeholder expansion), config_j1939.cpp
// (j1939_nodes reading, validation, and argument expansion), and config_match.cpp (edit distance
// and fuzzy-match suggestions). Internal.
#pragma once

#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/config/detail/yaml_contract.hpp"

#include <cstddef>
#include <cstdint>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <tuple>
#include <vector>

namespace vehicle_sil::config::reader {

/// true for the launcher of a Windows build: an executable it starts gets its arguments in the
/// code page, and ecu_main refuses a --map-network or a --j1939-node that is not ASCII there
/// (network-map-not-ascii, j1939-node-not-ascii).
#ifdef _WIN32
inline constexpr bool kArgumentsInCodePage = true;
#else
inline constexpr bool kArgumentsInCodePage = false;
#endif

using detail::join;

/// ASCII letters in lower case.
[[nodiscard]] std::string lower(std::string_view text);
[[nodiscard]] bool is_word_char(char c);
/// true if no byte of `text` is above 0x7F.
[[nodiscard]] bool all_ascii(const std::string& text);
/// true if `name` can be passed as the `<key>` of `--map-network <key>=<value>`.
[[nodiscard]] bool is_valid_map_network_key(std::string_view name) noexcept;
/// true if `text` is valid single-line UTF-8 text without control characters (as Reader::name()).
[[nodiscard]] bool is_valid_network_name_text(std::string_view text) noexcept;
/// The launcher argument that `argument` is (also "--name=x"), or "".
[[nodiscard]] std::string_view launcher_argument(std::string_view argument);
/// The words with one space between them.
[[nodiscard]] std::string join_words(const std::vector<std::string>& words);

/// The kinds a network may have (kNetworkKinds), each between `before` and `after`: "can or lin",
/// "kind: can or kind: lin".
[[nodiscard]] std::string kinds_text(const std::string& before = {}, const std::string& after = {});

/// One piece of a command's text: as it is, "{{word}}" (written for the literal "{word}") or a
/// placeholder-like "{word}". Only these forms are special: any other brace is text.
struct BracePiece
{
    enum class Kind
    {
        Text,
        Escaped, ///< `text` is the "{word}" it stands for
        Word,    ///< `text` is "{word}"
    };
    Kind kind;
    std::string text;
};

[[nodiscard]] std::vector<BracePiece> brace_pieces(std::string_view text);
/// The placeholder-like words "{word}" in `text` (not those written "{{word}}").
[[nodiscard]] std::vector<std::string> braced_words(std::string_view text);
[[nodiscard]] bool is_placeholder(std::string_view word);

/// Lays a variant's network_names over the common ones: a line with the same key (the simulation's
/// name) takes the place of the common line, a new one goes after them.
void lay_network_names(std::vector<NetworkName>& names, const std::vector<NetworkName>& over);

/// Lays a variant's j1939_nodes over the common ones: an entry for the same node (the same network
/// and the same from, or both without from) takes the place of the common entry whole (the
/// settings are not mixed), a new one goes after them.
void lay_j1939_nodes(std::vector<J1939NodeEntry>& entries, const std::vector<J1939NodeEntry>& over);

/// Applies --disable, --enable and --manual to `config` and returns their usage errors (then
/// nothing is applied). Names the file does not have are errors only if `check_names`; else they
/// are ignored.
[[nodiscard]] std::vector<Finding> apply_overrides(SimulationConfig& config, const EnabledOverrides& overrides,
                                                   bool check_names);

/// Applies --variant to `config` and returns its usage errors.
[[nodiscard]] std::vector<Finding> choose_variant(SimulationConfig& config, const std::optional<std::string>& variant,
                                                  bool check_names);

/// The note "network-map-not-checked" of each participant of `config` that is not described, is in
/// the simulation, and has lines that rename a network.
void note_unchecked_network_names(const SimulationConfig& config, std::vector<Finding>& findings);

/// The note "j1939-node-not-checked" of each participant of `config` that is not described, is in
/// the simulation, and has entries that change something.
void note_unchecked_j1939_nodes(const SimulationConfig& config, std::vector<Finding>& findings);

/// Reads the resolved YAML 1.2 Core (or JSON) tree of a simulation configuration into a
/// SimulationConfig, collecting findings.
class Reader
{
public:
    Reader(const detail::YamlNode& root, const std::vector<detail::YamlContractError>& contract_errors,
           bool json_mode, std::vector<Finding>& findings, const PeerFileReader& read_peer = {});

    /// The keys of what decides the commands that run whose text has an error (ConfigRead::
    /// command_parts_with_errors), after read().
    [[nodiscard]] const std::vector<std::string>& command_parts_with_errors() const { return command_parts_with_errors_; }

    /// Empty if the file is not a configuration of a known version (the finding says why).
    std::optional<SimulationConfig> read();

    /// Empty if the file is not a valid standalone peer definition (vehicle_sil_peer: 1).
    std::optional<PeerConfig> read_peer();

    /// Checks a standalone peer's command arguments under standard ecu_main (describe: true) rules.
    bool check_standalone_peer_arguments(const PeerConfig& peer);

private:
    using ValueErrorKey = std::tuple<std::string, std::size_t, std::size_t>;

    void add(Severity severity, std::string code, detail::YamlLocation loc, std::string path, std::string message,
             std::string participant = {}, std::string network = {}, std::string detail_text = {});
    void error(std::string code, std::size_t line, std::string message, std::string participant = {},
               std::string network = {});
    void error_at(std::string code, const detail::YamlNode& node, std::string message, std::string participant = {},
                  std::string network = {});
    void error_at(std::string code, const detail::YamlMapEntry& entry, std::string message,
                  std::string participant = {}, std::string network = {});
    void note(std::string code, std::size_t line, std::string message, std::string participant = {});
    void note_at(std::string code, const detail::YamlNode& node, std::string message, std::string participant = {});
    void unreadable(std::string code, detail::YamlLocation loc, std::string path, std::string message);
    [[nodiscard]] bool any_error_since(std::size_t before) const;
    static bool has_error(const std::vector<Finding>& findings);
    void add_with_prefix(const Finding& f, const std::string& prefix);
    void record_command_part(const std::string& key);
    void note_command_part(const std::string& key, std::size_t before);
    void emit_contract_errors();
    [[nodiscard]] bool has_contract_error_at(const detail::YamlNode& node) const;
    void unknown_key(const detail::YamlMapEntry& entry, const std::string& prefix,
                     const std::vector<std::string>& known, std::string participant = {}, std::string network = {});
    [[nodiscard]] static std::string shown_value(const detail::YamlNode& node);

    // --- values, params, faults (config.cpp) ---
    std::optional<std::int64_t> millis(const detail::YamlNode& node, const std::string& prefix, const std::string& key,
                                       const std::string& meaning, const std::string& participant = {});
    std::optional<bool> boolean(const detail::YamlNode& node, const std::string& prefix, const std::string& key,
                                const std::string& participant);
    std::optional<std::string> registry_uri(const detail::YamlNode& node);
    std::optional<std::string> name(const detail::YamlNode& node, const std::string& prefix, const std::string& what,
                                    const std::string& participant = {});
    [[nodiscard]] static std::optional<std::uint32_t> whole_number(const detail::YamlNode& node, std::uint32_t max);
    std::vector<ParamValue> read_params(const detail::YamlNode& node, const std::string& prefix, ParamSource source);
    std::vector<CanFaultConfig> read_faults(const detail::YamlNode& node, const std::string& prefix = {});

    // --- networks (config_networks.cpp) ---
    void read_networks(const detail::YamlNode& node, SimulationConfig& config);
    std::optional<NetworkKind> read_kind(const detail::YamlNode& node, const std::string& prefix,
                                         const std::string& network);
    std::optional<NetworkExternal> read_external(const detail::YamlNode& node, const std::string& prefix,
                                                 NetworkKind kind, const std::string& network);
    void read_network_codecs(const detail::YamlMapEntry& entry, const std::string& prefix, NetworkKind kind,
                             const std::string& network, std::vector<NetworkCodecConfig>& out);
    void connect_in_file(const detail::YamlMapEntry& entry, const std::string& what,
                         const std::vector<std::string>& keys, const std::string& network);
    static bool is_external_key(const std::string& key);
    bool read_ethertypes(const detail::YamlNode& node, const std::string& at, const std::string& network,
                         std::vector<std::uint16_t>& out);
    [[nodiscard]] static std::optional<std::uint16_t> ethertype(const detail::YamlNode& node);

    // --- participants, commands, and network_names (config_participants.cpp) ---
    std::optional<ParticipantRole> read_role(const detail::YamlNode& node, const std::string& prefix,
                                             const std::string& participant);
    std::optional<std::string> read_peer_path(const detail::YamlNode& node, const std::string& prefix,
                                              const std::string& participant);
    bool check_participant_name(const detail::YamlNode& nameNode, const std::string& nameValue,
                                const std::string& prefix, const std::string& who);
    void read_participants(const detail::YamlNode& node, SimulationConfig& config);
    bool read_network_names(const detail::YamlNode& node, const std::string& prefix, const std::string& who,
                            std::vector<NetworkName>& names);
    static std::string written_network_names(const std::vector<std::string>& command, std::size_t at);
    void check_network_names(SimulationConfig& config);
    void check_network_name_lines(const SimulationConfig& config, const std::string& prefix, const std::string& who,
                                  const std::vector<NetworkName>& names);
    void check_network_name_set(const std::string& prefix, const ParticipantConfig& participant,
                                const std::vector<std::string>& command, std::size_t command_line,
                                const std::vector<NetworkName>& names, const ParticipantConfig* common,
                                const VariantParticipant* change = nullptr);
    void read_command(const detail::YamlNode& node, const std::string& prefix, const std::string& who,
                      ParticipantConfig& participant);
    bool check_arguments(const std::string& prefix, const std::string& who, ParticipantConfig& participant);

    // --- variants (config_variants.cpp) ---
    void read_variants(const detail::YamlNode& node, SimulationConfig& config);
    void read_variant(const detail::YamlNode& node, const std::string& prefix, const SimulationConfig& config,
                      VariantConfig& variant);
    void read_variant_participants(const detail::YamlNode& node, const std::string& prefix,
                                   const SimulationConfig& config, VariantConfig& variant);

    // --- J1939 nodes (config_j1939.cpp) ---
    bool read_j1939_nodes(const detail::YamlNode& node, const std::string& prefix, const std::string& who,
                          std::vector<J1939NodeEntry>& entries);
    std::optional<J1939NodeEntry> read_j1939_node(const detail::YamlNode& node, const std::string& prefix,
                                                  const std::string& who);
    static std::string written_j1939_nodes(const std::vector<std::string>& command, std::size_t at);
    void check_j1939_nodes(SimulationConfig& config);
    std::vector<Finding> j1939_node_findings(const SimulationConfig& config, const ParticipantConfig& participant,
                                             const ParticipantConfig* common,
                                             const VariantParticipant* change) const;

    // --- variable map (config_variables.cpp) ---
    void read_variables(const detail::YamlNode& node, const std::string& prefix, const std::string& who,
                        ParticipantConfig& participant);
    std::optional<control::VariableMapping> read_variable(const detail::YamlNode& node, const std::string& name,
                                                          const std::string& prefix, const std::string& who);
    std::optional<std::vector<control::EnumItem>> read_value_names(const detail::YamlNode& node,
                                                                   const std::string& prefix, const std::string& who);

    const detail::YamlNode& root_;
    const std::vector<detail::YamlContractError>& contract_errors_;
    bool json_mode_ = false;
    std::vector<Finding>& findings_;
    const PeerFileReader& read_peer_;
    std::set<ValueErrorKey> contract_value_errors_{};
    std::set<std::string> reported_peer_files_{};

    /// The prefix of each of config.participants in the messages ("participant 'Engine': ").
    std::vector<std::string> participant_prefixes_{};

    /// See command_parts_with_errors().
    std::vector<std::string> command_parts_with_errors_{};
};

} // namespace vehicle_sil::config::reader
