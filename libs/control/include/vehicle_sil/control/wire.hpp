// SPDX-License-Identifier: MIT
//
// The messages between a control agent and a hub as bytes, for a transport that carries opaque
// messages (vehicle_sil::control_silkit carries them over SIL Kit's publish/subscribe). No
// dependency: an ECU needs nothing but this library to speak it (vehicle_sil::control).
#pragma once

#include "vehicle_sil/control/agent.hpp"

#include <cstddef>
#include <cstdint>
#include <functional>
#include <optional>
#include <span>
#include <string>
#include <vector>

namespace vehicle_sil::control::wire {

/// The version of the format. Every message says which version wrote it, and both sides read and
/// write kVersion only: nothing is negotiated, and a message of another version is not read. A
/// hello of another version can still be read far enough to name its participant (decode_hello()),
/// so that a mismatch is reported instead of looking like silence.
///
/// What never moves, in any version: the eight bytes of the header ('V' 'S' 'C' 'W', the version
/// u16, the kind u8, and one more byte), the participant of a hello right behind the header, and
/// the session of every other message right behind the header.
///
/// The format can grow without a new version:
/// - The last byte of the header is the revision of the writer (kRevision).
/// - Each variable, write, result and event begins with its size (u32: the bytes that follow).
/// - A new field goes to the end of its element, or to the end of the message if it belongs to
///   the message, and kRevision goes up by one. A reader reads a field that revision k added
///   only from a writer of revision k or later.
/// - A reader skips what it does not know (the rest of an element, the rest of a message, flag
///   bits) only in a message whose revision is newer than its own. From a writer of its own
///   revision or an older one, every size has to be exactly what the reader reads, and bytes left
///   over are ErrorCode::Malformed.
/// - What a reader must not skip (a new enumerator, a field whose meaning changes) is
///   ErrorCode::Malformed for it, so a writer must not send it to an older side. The revision of
///   the other side arrives in the header (the agent's in its hello, the hub's in a probe:
///   Header::revision), but nothing reads it yet: whoever raises kRevision and adds such a thing
///   makes the transport keep that revision and look at it before sending.
/// - A new kind that the other side may ignore changes neither the version nor the revision.
///
/// Version 1 (vehicle-sil 0.1.0) had no sizes and no revision; it is not read any more.
///
/// Revision 1 added the availability of the variables (control::Availability), which either side
/// may skip:
/// - a variable of a hello ends with one byte: 0 if the variable does not report its
///   availability, else 1 + the state it starts with (VariableInfo::availability);
/// - a step message may carry, behind the values and announced by a flag of its own, a part of
///   the availability of all variables (AvailabilityPart).
/// A reader of revision 0 skips both and so takes every variable as Active; from a writer of
/// revision 0 neither arrives, which a reader of revision 1 takes as "no variable reports".
inline constexpr std::uint16_t kVersion = 2;
/// The revision this build writes, and up to which it knows the fields.
inline constexpr std::uint8_t kRevision = 1;

/// The largest command, submitted and step message. What an agent has to say in a step (results,
/// events, the values) is split into as many step messages as it takes (encode_step()); a command
/// is not split (its writes take effect together): one that does not fit is not sent.
inline constexpr std::size_t kMaxMessageBytes = 64 * 1024;
/// The smallest limit encode_step() takes (every single result and event fits it).
inline constexpr std::size_t kMinMessageBytes = 2048;
/// The largest hello. A hello is one message (a late subscriber gets only the last message of a
/// publisher): a schema that does not fit is refused when it is encoded.
inline constexpr std::size_t kMaxHelloBytes = 4 * 1024 * 1024;
/// A reason or an event text beyond this many bytes is cut (at a UTF-8 character) when encoded.
inline constexpr std::size_t kMaxTextBytes = 1024;
/// The largest AgentOptions::max_pending a hello may announce.
inline constexpr std::size_t kMaxPending = 65536;
/// The most variables a hello may describe.
inline constexpr std::size_t kMaxVariables = 65536;
/// The longest participant name and variable name of a hello, in bytes (and at least one).
inline constexpr std::size_t kMaxNameBytes = 256;

using Bytes = std::vector<std::uint8_t>;

enum class Kind : std::uint8_t
{
    Hello = 1,     ///< agent -> hub, once, kept for late subscribers
    Command = 2,   ///< hub -> agent
    Submitted = 3, ///< agent -> hub: what Agent::submit() returned
    Step = 4,      ///< agent -> hub: what a step produced, or the agent's last word
    Probe = 5,     ///< hub -> agent: "do you receive my commands?" (sent again until answered)
    Ready = 6,     ///< agent -> hub: the answer to a probe: commands sent from now on arrive
    /// hub -> agent: the answer to the agent's last word (a step message with StepMessage::final):
    /// it has arrived and the hub has ended the connection. Added without a new version: an agent
    /// that does not know it takes it for a message it cannot read and ignores it, and a hub that
    /// does not know it never sends it.
    LastWordReceived = 7,
};

enum class ErrorCode
{
    Ok,
    Truncated,       ///< the message ends before its content does
    NotAMessage,     ///< it does not begin like a message of this format
    VersionMismatch, ///< written in another version than kVersion (Error::version)
    WrongKind,       ///< a message of another kind than asked for (or of none)
    TooLarge,        ///< larger than the limit for its kind, or it announces more than it can hold
    /// A value out of range, an unknown enumerator, bytes after the end of the message or of an
    /// element, or an element whose size is smaller than its content.
    Malformed,
};

struct Error
{
    ErrorCode code = ErrorCode::Ok;
    /// The version the message says it has, once it could be read (also when `code` is Ok).
    std::uint16_t version = 0;
    /// The revision the message says it has (also when `code` is Ok); 0 for another version.
    std::uint8_t revision = 0;
    std::string text;          ///< what is wrong, for a log
    explicit operator bool() const noexcept { return code != ErrorCode::Ok; }
};

/// What an agent says about itself (control::PeerHello, and what the hub's transport needs).
struct Hello
{
    std::string participant;       ///< not empty
    std::uint64_t session = 0;     ///< new for every transport; every other message carries it
    bool virtual_time = false;     ///< the agent's steps run in the time synchronisation
    SimDuration step{};            ///< its step (virtual time), else 0
    SimDuration sample_period{};   ///< AgentOptions::sample_period
    std::size_t max_pending = 256; ///< AgentOptions::max_pending, 1..kMaxPending
    std::vector<VariableInfo> schema;

    friend bool operator==(const Hello&, const Hello&) = default;
};

struct CommandMessage
{
    std::uint64_t session = 0; ///< the agent it is for
    Command command;
};

struct SubmittedMessage
{
    std::uint64_t session = 0;
    std::uint64_t seq = 0;
    SubmitResult result;
};

/// A part of a sample: `values` are the variables first, first + 1, ... of `total`.
struct ValuesPart
{
    SimTime time{};
    std::uint64_t sequence = 0;
    std::uint32_t total = 0;
    std::uint32_t first = 0;
    std::vector<Value> values;
};

/// A part of the availability of an agent's variables: `states` are the variables first,
/// first + 1, ... of `total` (all variables in schema order; one that does not report is Active).
struct AvailabilityPart
{
    std::uint64_t version = 0; ///< Agent::availability_version() of the states: the parts of one list share it
    std::uint32_t total = 0;
    std::uint32_t first = 0;
    std::vector<Availability> states;
};

/// The availability of all variables of an agent, for encode_step().
struct AvailabilityView
{
    std::uint64_t version = 0;               ///< Agent::availability_version()
    std::span<const Availability> states{};  ///< Agent::availability()
};

struct StepMessage
{
    std::uint64_t session = 0;
    SimTime time{};     ///< the start of the step that produced it (the agent's last step for the last word)
    bool final = false; ///< the agent's last word: nothing follows from this session
    std::vector<CommandResult> results;
    std::vector<Event> events;
    bool has_values = false;
    ValuesPart values; ///< with has_values (not an optional: a decoder that is given the same message object again reuses its storage)
    bool has_availability = false; ///< always false in a message of a writer of revision 0
    AvailabilityPart availability; ///< with has_availability (as `values`)
};

/// The kind and version of a message, without decoding it. An Error for bytes that do not begin
/// like a message; a message of another version is not an error here.
struct Header
{
    std::uint16_t version = 0;
    Kind kind = Kind::Hello;
    std::uint8_t revision = 0; ///< 0 for another version than kVersion
};
[[nodiscard]] std::optional<Header> peek(std::span<const std::uint8_t> bytes, Error& error);

/// Each encoder replaces `out` and writes the message in kVersion and kRevision.
/// false (`out` empty, `why` says what to do): the hello would exceed kMaxHelloBytes, its
/// participant name or a variable's name is empty or longer than kMaxNameBytes, it has more than
/// kMaxVariables variables, max_pending is not within 1..kMaxPending, or a variable's availability
/// is none of Unknown, Active and Inactive.
[[nodiscard]] bool encode_hello(const Hello& hello, Bytes& out, std::string& why);
/// false (`out` empty): the command would exceed kMaxMessageBytes.
[[nodiscard]] bool encode_command(const CommandMessage& message, Bytes& out);
void encode_submitted(const SubmittedMessage& message, Bytes& out);
/// A message that is the session of an agent and nothing else: a probe for it, its ready answer,
/// or the answer to its last word (`kind`: Kind::Probe, Kind::Ready or Kind::LastWordReceived;
/// std::invalid_argument otherwise).
void encode_session(Kind kind, std::uint64_t session, Bytes& out);
/// What a step at `time` produced, as step messages of at most `max_bytes` each (kMinMessageBytes
/// ..kMaxMessageBytes; std::invalid_argument otherwise), given to `emit` in order: when the whole
/// step fits in one message, `sample` (null: none) and `availability` (null: none) travel
/// together in that message (with `availability` encoded behind `sample`); when the step splits
/// across messages, the results come first, then the events, then `availability` in as many parts
/// as it takes, and then `sample` in as many parts as it takes (a message has at most one part of
/// each, so availability always arrives before the sample completes). Nothing is emitted for
/// nothing to say, unless `final` (the last message then has StepMessage::final). `scratch` is
/// the buffer the messages are built in (kept by the caller, so that a step allocates nothing
/// once it has grown).
void encode_step(std::uint64_t session, SimTime time, bool final, std::span<const CommandResult> results,
                 std::span<const Event> events, const Snapshot* sample, const AvailabilityView* availability,
                 std::size_t max_bytes, Bytes& scratch, const std::function<void(const Bytes& message)>& emit);

/// The decoders never throw and never read outside `bytes`; `out` is unspecified after an error.
/// They read kVersion only, and Error::revision of what they return says which revision wrote it.
/// A decoder that is given the same `out` again reuses its storage. The size limit of the kind is
/// looked at before the version: a message of another version is not read beyond it either.
/// A hello of another version: ErrorCode::VersionMismatch with Error::version, and
/// `out.participant` is set if it could be read and is not longer than kMaxNameBytes (the
/// beginning of a hello, up to the participant, is the same in every version).
[[nodiscard]] Error decode_hello(std::span<const std::uint8_t> bytes, Hello& out);
[[nodiscard]] Error decode_command(std::span<const std::uint8_t> bytes, CommandMessage& out);
[[nodiscard]] Error decode_submitted(std::span<const std::uint8_t> bytes, SubmittedMessage& out);
[[nodiscard]] Error decode_step(std::span<const std::uint8_t> bytes, StepMessage& out);
/// The session of a command, probe, ready or last-word-received message of kVersion, without
/// decoding the rest (an agent looks at it first: it also receives the commands of other agents), and the
/// revision it was written in. Empty for anything else, also for a message of another version.
struct Addressed
{
    Kind kind = Kind::Command;
    std::uint64_t session = 0;
    std::uint8_t revision = 0;
};
[[nodiscard]] std::optional<Addressed> addressed(std::span<const std::uint8_t> bytes);

} // namespace vehicle_sil::control::wire
