// SPDX-License-Identifier: MIT
//
// Running a scenario (scenario.hpp): the machine that decides, from virtual times alone, when each
// write goes out and what each step's result is. It has no thread, no clock and no SIL Kit: the
// run (run_scenario.cpp) calls it at every step of the launcher's controller, and tests call it
// with a model of the ECUs. Internal; what a user sees of it: docs/scenario.md.
#pragma once

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/core/sim_time.hpp"
#include "vehicle_sil/scenario/scenario.hpp"
#include "vehicle_sil/scenario/scenario_result.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>
#include <vector>

namespace vehicle_sil::scenario {

/// One observed raw CAN frame or reconstructed J1939 message delivered to ScenarioEngine.
struct CanObservation
{
    std::string network{};
    can_codec::MatchKind kind = can_codec::MatchKind::Raw;
    SimTime started_at{};          ///< TP: announcement time; single-frame/raw: frame time
    SimTime at{};                  ///< Trace representative time: single-frame/raw time, or TP last DT time
    SimTime observable_at{};       ///< When observation becomes complete: ack_at for RTS/CTS, else at
    std::optional<SimTime> ack_at{};
    std::optional<std::uint64_t> seq{};      ///< 1-based seq (Raw) or first_seq (J1939), only when --record-can is ON
    std::optional<std::uint64_t> last_seq{}; ///< optional last_seq for multi-frame TP
    std::uint32_t can_id = 0;
    bool extended = false;
    bool rtr = false;
    bool fd = false;
    std::uint32_t pgn = 0;
    std::uint8_t sa = 0;
    std::optional<std::uint8_t> da{};
    std::vector<std::uint8_t> payload{};
    can_codec::TransferStatus transfer_status = can_codec::TransferStatus::Complete;
};

/// Maximum nominal relative millisecond timestamp referenced by `scenario` (`end_ms`, step starts,
/// motion lengths, hold/within windows), saturated at `config::kMaxMillis + 1` on overflow.
[[nodiscard]] std::int64_t scenario_max_nominal_ms(const Scenario& scenario) noexcept;

struct EnginePeer;

/// Computes the dynamic scenario start origin `t >= min_origin` for `scenario` given controller
/// `step` and each participant's observed `first_step` in `peers` (in `Scenario::participants`
/// order).
///
/// Active participants are those referenced by non-skipped steps or top-level `inputs` that have a
/// positive declared step period.
/// - When every active participant has a valid non-negative `first_step` (`<= config::kMaxMillis`)
///   and the congruences `t == min_origin (mod step)` and `t == first_step_i (mod step_i)` admit a
///   common step whose combined period fits within `config::kMaxMillis`, returns the smallest such
///   step `t >= max(min_origin, max_i first_step_i)` (preserving exact 0-origin LCM alignment when
///   all active peers start at 0), or empty if that aligned step exceeds `config::kMaxMillis`.
/// - When no common step exists (e.g. non-coincident phases), any active participant has an
///   unobserved or out-of-range `first_step`, or the combined alignment period exceeds
///   `config::kMaxMillis`, returns `min_origin` immediately so dynamic start never hangs or waits
///   on an impossible grid.
/// - Returns empty if `step <= 0`, `min_origin < 0`, or `min_origin > config::kMaxMillis`.
[[nodiscard]] std::optional<SimTime> scenario_aligned_origin(const Scenario& scenario, SimDuration step,
                                                             SimTime min_origin,
                                                             const std::vector<EnginePeer>& peers);

/// True when anchoring `scenario` at `origin` keeps every nominal time (end_ms, steps, parallel
/// groups) AND every active write/motion's reflected ECU apply time within `config::kMaxMillis`,
/// using each participant's observed actual first step from `peers` (in the order of
/// `Scenario::participants`). Shared by static/dynamic preparation, dynamic post-alignment origin
/// checks, and post-wait checks. Returns false if any active write, overlay, or motion targets a
/// participant whose `first_step` is unobserved or invalid (< 0 or > `config::kMaxMillis`).
[[nodiscard]] bool scenario_fits_within_max_time(const Scenario& scenario, SimTime origin,
                                                 const std::vector<EnginePeer>& peers) noexcept;

/// Status of a ScenarioPort::peer_action() submission or poll.
enum class PeerActionStatus
{
    Pending,   ///< Action is in flight; keep polling on subsequent ticks without blocking.
    Success,   ///< Action completed cleanly (confirmed start or confirmed clean stop).
    Failure,   ///< Action failed; `reason` describes why (fails the step with `scenario-peer`).
    Cancelled, ///< Action was cancelled (e.g. operator stop/shutdown); cannot pass or retire state.
};

/// Explicit outcome returned by ScenarioPort::peer_action().
struct PeerActionResult
{
    PeerActionStatus status = PeerActionStatus::Pending;
    std::string reason{};

    [[nodiscard]] static PeerActionResult pending() noexcept
    {
        return PeerActionResult{PeerActionStatus::Pending, {}};
    }
    [[nodiscard]] static PeerActionResult success() noexcept
    {
        return PeerActionResult{PeerActionStatus::Success, {}};
    }
    [[nodiscard]] static PeerActionResult failure(std::string reason)
    {
        return PeerActionResult{PeerActionStatus::Failure, std::move(reason)};
    }
    [[nodiscard]] static PeerActionResult cancelled(std::string reason = {})
    {
        return PeerActionResult{PeerActionStatus::Cancelled, std::move(reason)};
    }
};

/// What the engine writes through (the run: the hub; a test: a model).
class ScenarioPort
{
public:
    virtual ~ScenarioPort() = default;
    /// Submits a peer lifecycle action (`submit == true`, called once when due) or polls an
    /// already submitted action (`submit == false`) without blocking the virtual-time gate.
    virtual PeerActionResult peer_action(const ScenarioStep& step, bool submit)
    {
        (void)step;
        (void)submit;
        return PeerActionResult::failure("this run does not support scenario peer actions");
    }
    /// Hands the writes to their agents, to take effect in each agent's first step at or after
    /// `at`, and returns without waiting for the agents. Writes of one time to one agent take
    /// effect in the order they were handed out, once they are queued (settle()).
    /// @returns a ticket for result().
    virtual std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at) = 0;
    /// Returns when every agent has queued or refused its part of every write handed out so far
    /// (or the run is ending). Until then result() may not know yet that a write was refused.
    virtual void settle() = 0;
    /// Where the writes of `ticket` stand now; empty if that is not known any more.
    virtual std::optional<control::OperationResult> result(std::uint64_t ticket) = 0;
    /// Waits until every target of `ticket` reaches a final status (or the run is ending) and
    /// returns the result; empty if that is not known any more.
    virtual std::optional<control::OperationResult> wait_done(std::uint64_t ticket) = 0;
};

/// A scenario participant as the run found it when the simulation started.
struct EnginePeer
{
    /// Its agent is connected and takes commands.
    bool connected = false;
    /// The variables its agent offers, in the order of its samples' values.
    std::vector<control::VariableInfo> schema{};
    /// Observed virtual time of this participant's actual first simulation step, or empty if not
    /// observed yet. Defaults to known 0 for participants starting at virtual time 0; callers
    /// handling late-joining or restarted participants supply the observed first step for the
    /// current generation, or `std::nullopt` when unobserved (never silently replaced with 0).
    std::optional<SimTime> first_step = SimTime{};
};

/// Runs one scenario. Not thread safe: one caller at a time.
///
/// The contract with the caller (the launcher's controller steps every `tick`, at 0, tick, 2 tick,
/// ...; "a step at P" is one of those):
/// - begin(): once, while every participant waits before its first step (the start window). The
///   engine writes what the scenario sets at 0 there.
/// - sample(): every sample of a scenario participant, in the order its agent took them, at any
///   time before the tick() that may use it: a sample of a step that starts before P before
///   tick(P). Samples that arrive early (of steps at or after P) are kept and not looked at until
///   their turn, so the result does not depend on when a sample arrives.
/// - tick(P): at every step P of the controller in turn, while the simulation stands at P: every
///   participant has run or is running its steps that start at or before P and runs none after
///   P, until tick() has returned. The engine then
///   1. judges the writes whose result must be there (below),
///   2. looks at the samples of steps before P in the order of their times (ties: in the order of
///      Scenario::participants) and decides the expectations and waits whose time has come,
///   3. hands out the writes for the times in (P, P + tick] (ScenarioPort::write(), all of them
///      without waiting), then waits once until every agent has queued or refused them
///      (ScenarioPort::settle()): they are therefore queued in their agents before any step at
///      those times, and no write is late. Then it looks, in the order they went out, at whether
///      an agent refused one at once (below).
///   It returns true once the scenario is over (passed or failed): the caller stops the
///   simulation at P.
/// - stopped_at(P): instead of tick(P) when the simulation stopped by itself at the step P
///   (stop_at_ms): what can be decided from the samples before P is decided; an undecided
///   scenario is Incomplete, with begun steps unfinished and later steps not run.
/// - cut_short(): the simulation ended otherwise (a stop request, a failed participant, a
///   timeout): the scenario is Incomplete.
///
/// Times. A step's time T is at_ms, or after_ms after the end of the step before it. The end of
/// a set, of a dither and of an expect at one time is T; of a ramp T + over_ms; of a wave T + its longest
/// length (ScenarioMotion::length_ms); of an expect with hold_for_ms T + hold_for_ms: all known when the step before ends, so such steps keep their times whatever
/// happens. A wait_until, or an expect with within_ms, that becomes true at the sample of time t
/// is known to the engine at the first step P of the controller after t, and ends at P + tick:
/// the first time at which a write of the next step can still take effect.
///
/// Values. "The values at time T" are, per variable, those of its ECU's latest sample of a step
/// that starts at or before T. An expect at T compares them. A wait_until or an expect with
/// within_ms from T is true at the first time in [T, T + within] at which they compare true: at T
/// itself, or at a later sample. An expect with hold_for_ms from T passes if they compare true at
/// T and at every sample in (T, T + hold_for]. A variable without a sample yet compares false.
///
/// Writes. A set at T is one command per participant with the time T: it takes effect in that
/// ECU's first step at or after T. A ramp from T writes, per variable, at T, T + step, T + 2 step,
/// ... (the ECU's step) the value on the line from `from` to `to`, and `to` at T + over_ms; a
/// `from` that is not given is where the scenario left the variable: the value of its line (below)
/// at T, or, while the scenario has put nothing on that line, the one of the latest sample the
/// engine has looked at when it sends the writes for T. A wave is the same with another
/// function of the time since T (Waveform; the ramp's line is one): at each of those times the
/// function's value then, worked out when the write goes out, and at the end of its length
/// Waveform::end(); the base it swings around or starts from is found as a ramp's `from`. The
/// values depend on those times alone, not on the controller's tick or on what arrives when
/// (but for a base that is a sample: which sample is the latest then depends on the tick, and
/// with a tick so long that the writes for T go out before any sample is there, there is none).
///
/// Lines. Per variable the scenario writes there is a line: where the scenario left it, and the
/// motion (ramp or wave) that moves it now. When the engine hands out the writes of a time T, it
/// first puts on the lines what the steps that begin at T do, in the order of the steps (a set
/// its value, a ramp or a wave its motion, which reads its base there if it names none), and then
/// sends the writes for T. So the base of a motion is the value the line has at T: of a set at
/// or before T, or the end value of the motion before it, as the variable's type has it (an
/// integer rounded), also if that motion's length is not a multiple of its ECU's step. A motion
/// that finds no base fails its step at its first write. The values a motion writes come from
/// one function of the motion and the time (motion_number()), and every value that is written
/// goes through one function of the line (Line::written(): scenario_line.hpp).
///
/// Dithers. On top of a line there may be a dither (ScenarioOverlay): from the start for what
/// Scenario::inputs declares, and from a dither step's time T for what that step puts (or takes
/// off). The value of a write at t is the number of what is written (a set's value, a motion's
/// value at t before it is rounded) plus the dither's value at the virtual time t itself, as the
/// variable's type has it. A dither is put with the other things of its time, before any write
/// of that time goes out: every write of T carries the dither that was put last at T.
/// - The writes of the steps keep their times and carry the dither.
/// - A dither step writes once at T the inputs of it that have a value on their line (their
///   value at T with the dither it put; with none the value alone), and ends at T. If none of
///   its inputs has a value yet it writes nothing, and passes (at T) at the controller's first
///   step after T.
/// - Where a dither is all that moves an input, the engine writes it at the steps of its ECU,
///   k x step: at every such time at which the line has a value, no step writes the input, and
///   no motion of it runs (from a motion's time to its end, both included, the motion's own
///   writes carry the dither). So an input without a dither is written exactly as in a scenario
///   without any. These writes are no step's: of one time they go out after the steps' writes of
///   that time, as one command per participant (in the order of Scenario::variables); they are
///   not waited for when the last step is decided; and one that is refused or not applied fails
///   the first step that is not decided then ("scenario-write": which dither wrote what when; if
///   the command had several inputs and which one it was about is not known, all of them).
///   Which step that is, and whether a refused write of the controller's last step before the
///   scenario is over is sent at all, depends on the controller's tick.
///
/// The result of a write is judged
/// at a fixed step of the controller: the first after the ECU's step that applies it (by then it
/// has arrived). Anything but "applied" fails the step ("scenario-write").
///
/// An expect beside a ramp or a wave (ScenarioStep::conditions of those) is a watch from the step's
/// time T to U, the latest step of a written variable's ECU that applies an end value (E, the
/// step's end, if E is on that ECU's steps, else its next step). Per variable it judges every
/// sample of a time in [T, U], whichever ECU sends it; a sample before T (the value before the
/// motion) or after U is not its. So whether T and E fall on the ECU's steps does not change the
/// result. A variable without such a sample fails the step at U (it was not looked at). The
/// step's end stays E (the next step counts from there). The step is decided when both are over,
/// every write judged and the watch closed: it passes at E once both passed, and fails with what the engine learns
/// first, a write ("scenario-write") or a sample ("scenario-failed"). That is the order of tick()
/// (results of earlier writes, samples before P, then writes up to P + tick), not the order of the
/// virtual times: a write for P + tick that its agent refuses at once is said at P, before a
/// sample of an earlier time in (P, P + tick) that breaks the watch. A step that passed stays
/// passed.
///
/// The first failure in this order ends the scenario; steps that had begun are Unfinished, later
/// ones NotRun (their writes for times up to P + tick may have gone out).
///
/// A write that its agent refuses at once (the agent's check, no room, no link) fails its step
/// when the engine looks at the results of the writes it handed out at P, in the order they went
/// out: the first refused one fails, as if the writes after it had not been made (a step that
/// had not begun before them stays NotRun, and no step fails for them). Where the agent refused
/// it, they did go out before the engine knew of the refusal, so the record has them; no ECU
/// applies them, as the simulation stops at P. Where the hub refused it (no link, an unknown
/// variable, no room), result() says so when write() returns, and the engine sends nothing after
/// it. A write whose result is not known any more fails its step as in judging.
///
/// Skipped steps (ScenarioStep::skipped) write and compare nothing. One at T ends at T +
/// ScenarioStep::skipped_ms (the time its text says it takes; 0 for a set and for a step that
/// waits), and the step after it counts its after_ms from there: the times of the steps that run
/// are those of a configuration that skips nothing, except after a skipped step that waits. They
/// are reported (OnStep, once) when their time is known, with `start` and `end` and no `at`: the
/// scenario may be over before the simulation reaches those times.
///
/// The record (a TimelineRecord, for run --timeline; none: nothing of what follows happens, and
/// the engine does exactly what it does without one). The engine notes in it every write it
/// sends (submit_one()), what each step puts on a line and each dither that is put (place()), the value of every sample it
/// looks at (observe()), each step's watch and what a failed step failed of. When the scenario is over it closes the record at one time,
/// "recorded to": the `at` of the failed step; of a scenario that passed, the latest `at` of its
/// steps; of one that is Incomplete, the time of the last sample looked at (0 without one).
/// Nothing after that time stays in the record (no point, and no line put after it; nor a line
/// of which no write was sent: put, and then a write before its own failed), and the samples up to it that the engine had not
/// looked at yet (they do not decide anything any more) are noted first, if they are of steps
/// before the controller's step being handled (those have all arrived). So what the record has
/// of a scenario that passed, or failed at a sample, does not depend on the controller's tick
/// (while no limit of the record drops points). What may depend on it then: the end of a step
/// that waited and became true, with the times of the steps after it; in a run in which a step
/// failed, the status (Passed, Unfinished or NotRun) and the times of the other steps that were
/// under way or came after it (how far ahead the engine had sent and judged when it saw the
/// failure), so a step that passed may have an `at` after "recorded to", and its points are not
/// in the record; and everything of a run that a write ended (see "fails with what the engine
/// learns first" above). A write that was refused is a point of its series all the same (the
/// record marks it, TimelineRecord::failed()): a written point is what was sent. An ECU applies
/// the writes of one command one after the other and stops at the one it rejects, so a failed
/// set of several variables may have applied the first of them (failed_write()).
/// Outcome of evaluating derived variable plugins at one sample/disconnect event.
enum class DerivedEvalStatus
{
    Ok,
    Error,
};

/// Tri-state output produced by a derived variable plugin instance.
enum class DerivedOutputState
{
    NewSample,
    Held,
    Invalid,
};

/// One real ECU input sample passed from ScenarioEngine into DerivedEvaluator.
struct DerivedInputSample
{
    std::string name{};
    std::optional<double> value{};
    std::optional<std::int64_t> sample_ns{};
    std::uint64_t seq = 0;
    std::uint64_t gen = 1;
    std::uint8_t flags = 0; // bit0=connected, bit1=stopped, bit2=valid
};

/// One derived variable output returned by DerivedEvaluator to ScenarioEngine.
struct DerivedOutputValue
{
    std::string participant{};
    std::string name{};
    DerivedOutputState state = DerivedOutputState::Invalid;
    std::optional<double> value{};
};

/// Result of one DerivedEvaluator::evaluate() call.
struct DerivedEvalResult
{
    DerivedEvalStatus status = DerivedEvalStatus::Ok;
    std::string code{};
    std::string plugin_id{};
    std::string reason{};
    std::string detail{};
};

/// Pure host interface through which ScenarioEngine evaluates stateful derived variable plugins
/// without depending on dynamic library loading or process/OS APIs.
class DerivedEvaluator
{
public:
    virtual ~DerivedEvaluator() = default;
    [[nodiscard]] virtual const std::vector<std::string>& derived_participant_names() const = 0;
    [[nodiscard]] virtual const std::vector<std::string>& watched_participants() const = 0;
    [[nodiscard]] virtual const std::vector<std::string>& watched_variables() const = 0;
    /// Returns the derived participant names that declare at least one input owned by
    /// `source_participant`. Default returns all `derived_participant_names()`.
    [[nodiscard]] virtual std::vector<std::string> derived_participants_for_source(
        std::string_view source_participant) const
    {
        (void)source_participant;
        return derived_participant_names();
    }
    [[nodiscard]] virtual DerivedEvalResult evaluate(std::int64_t at_ns,
                                                     std::int64_t tick_ns,
                                                     const std::vector<DerivedInputSample>& inputs,
                                                     std::vector<DerivedOutputValue>& outputs) = 0;
    /// Evaluates only derived plugin instances that depend on `source_participant`, leaving
    /// unrelated instances' internal state, trigger watermarks, and outputs untouched. Default
    /// delegates to `evaluate(...)` and filters `outputs` to `derived_participants_for_source()`.
    [[nodiscard]] virtual DerivedEvalResult evaluate_for_source(
        std::string_view source_participant,
        std::int64_t at_ns,
        std::int64_t tick_ns,
        const std::vector<DerivedInputSample>& inputs,
        std::vector<DerivedOutputValue>& outputs)
    {
        DerivedEvalResult res = evaluate(at_ns, tick_ns, inputs, outputs);
        if (res.status == DerivedEvalStatus::Ok)
        {
            const std::vector<std::string> allowed = derived_participants_for_source(source_participant);
            std::vector<DerivedOutputValue> filtered;
            filtered.reserve(outputs.size());
            for (DerivedOutputValue& dv : outputs)
            {
                bool keep = false;
                for (const std::string& name : allowed)
                {
                    if (dv.participant == name)
                    {
                        keep = true;
                        break;
                    }
                }
                if (keep)
                {
                    filtered.push_back(std::move(dv));
                }
            }
            outputs = std::move(filtered);
        }
        return res;
    }
};

class ScenarioEngine
{
public:
    /// Called when a step begins (status Running) and when it is decided (Passed, Failed, Skipped).
    using OnStep = std::function<void(const ScenarioStepRun& step)>;

    /// Targeted virtual-time settle request returned by `tick_begin(p)` (and optionally by
    /// `tick_after_settle(p, &next_settle)` when chained checks open at `<= p`) before any write
    /// in `(p, p + tick]` is handed to `ScenarioPort::write()`.
    struct SettleRequest
    {
        std::vector<std::size_t> participants{};   ///< Scenario::participants indices to wait_settled at p
        std::vector<std::uint64_t> write_tickets{}; ///< sent_ tickets with applied_step(w) <= p to wait_done
        bool can = false;                           ///< CanWatch at <= p gating a write in (p, p + tick]

        [[nodiscard]] bool needed() const noexcept
        {
            return !participants.empty() || !write_tickets.empty() || can;
        }
    };

    /// `scenario`, `port` and `record` (may be null) must outlive the engine. `tick` > 0.
    /// `record_after_fail`: optional positive virtual-time window to keep recording samples into
    /// `record` after a normal assertion or wait-timeout failure (no writes or steps execute).
    ScenarioEngine(const Scenario& scenario, SimDuration tick, ScenarioPort& port, OnStep on_step = {},
                   TimelineRecord* record = nullptr, std::optional<SimTime> stop_at = {},
                   std::optional<std::chrono::milliseconds> record_after_fail = {},
                   SimTime origin = SimTime{});
    ~ScenarioEngine();

    /// `peers` in the order of Scenario::participants (static scenario starting at virtual time 0).
    void begin(const std::vector<EnginePeer>& peers);
    /// Dynamic scenario starting at guarded controller step `p` with `origin == p + tick`:
    /// sets `now_ = p`, seeds variables from `seed_samples` (strictly `< p`), issues steps
    /// relative to `origin_`, and submits writes for `(p, p + tick]`.
    void begin_at(SimTime p, const std::vector<EnginePeer>& peers,
                  const std::vector<std::shared_ptr<const control::Snapshot>>& seed_samples = {},
                  const std::vector<std::shared_ptr<const control::AvailabilitySnapshot>>& seed_availability = {});
    /// Extra-only participants referenced by TimelineRecord::extra_variables() that are not in
    /// Scenario::participants, in first-seen order.
    [[nodiscard]] const std::vector<std::string>& extra_participants() const noexcept { return extra_participants_; }
    /// Provides control-agent schemas for extra_participants() (same order). Disconnected or
    /// mismatched peers are skipped cleanly without affecting scenario steps or verdicts.
    void begin_extra(const std::vector<EnginePeer>& peers);
    /// Rebinds only `name` after a confirmed mid-run start without disturbing other peers.
    /// Must be called on the scenario thread at a drain boundary, before delivering any sample of
    /// the new peer and before `peer_action()` reports `PeerActionStatus::Success`.
    void peer_started(std::string_view name, const EnginePeer& peer);
    void sample(std::size_t participant, std::shared_ptr<const control::Snapshot> sample);
    /// Queues one accepted availability snapshot of a scenario participant (ignored when
    /// `!scenario.uses_availability()` so availability-free scenarios are completely unaffected).
    void availability(std::size_t participant, std::shared_ptr<const control::AvailabilitySnapshot> snapshot);
    /// Records that a scenario participant disconnected at virtual time `at`. From `at` onward
    /// (until a newer sample with `sample->time > at` arrives from that participant), its
    /// variables are unavailable and cannot satisfy conditions or seed motions.
    void peer_disconnected(std::size_t participant, SimTime at);
    /// Queues a sample for an extra-only participant (index in extra_participants()). Recorded
    /// only into TimelineRecord; never participates in scenario condition evaluation or verdicts.
    void extra_sample(std::size_t extra_participant, std::shared_ptr<const control::Snapshot> sample);
    /// Queues one observed raw CAN frame or reconstructed J1939 message for deterministic
    /// `expect_can` evaluation during `observe()` (never coalesced by timestamp).
    void can_observation(CanObservation obs);
    bool tick(SimTime p);
    /// Phase 1 of targeted-settle tick at controller step `p`.
    /// Runs `< p` judgment/observation/issuance; when `phase_ == Running`, a write is due in
    /// `(p, p + tick]`, and an undecided check at `<= p` exists, returns a non-empty
    /// `SettleRequest` without calling `submit()`. Otherwise submits immediately and returns
    /// `std::nullopt` (zero extra waits; caller checks `over()`).
    /// Pass `allow_can_settle = false` when the caller has no bus-level CAN step barrier at `p`
    /// (keeping CAN observation/closure strictly `< p` while still settling control-agent peers
    /// and write tickets at `p`).
    [[nodiscard]] std::optional<SettleRequest> tick_begin(SimTime p, bool allow_can_settle = true);
    /// Phase 2 of targeted-settle tick at controller step `p`, called after `tick_begin(p)` (or a
    /// previous `tick_after_settle(p, &next_settle)`) returned a `SettleRequest` and the caller
    /// settled those peers/tickets and drained `<= p` samples and CAN observations.
    /// When `settled_participants` is non-null, only the participant indices present in
    /// `*settled_participants` are marked settled at `p`; any requested participant omitted from
    /// `*settled_participants` (e.g. a peer without a step-completion barrier at `p`) is recorded
    /// as unsettleable for tick `p` so its observations stay strictly `< p`. When null, every
    /// participant in the request is marked settled.
    /// When `next_settle` is non-null and passing a check at `p` opens another unsettled check at
    /// `<= p` before a write in `(p, p + tick]`, populates `*next_settle` and returns `false`
    /// without calling `submit()`. Returns `true` once the scenario is over.
    bool tick_after_settle(SimTime p, SettleRequest* next_settle = nullptr,
                           const std::vector<std::size_t>* settled_participants = nullptr);
    void stopped_at(SimTime p);
    void cut_short();
    /// The simulation ended because a participant failed: a scenario that failed (possibly of
    /// that) is Incomplete instead, its failed step Unfinished. Passed stays.
    void superseded();

    [[nodiscard]] bool over() const noexcept { return phase_ == Phase::Over; }
    /// Attaches an optional derived-variable evaluator (must outlive the engine, or be detached
    /// via `set_derived_evaluator(nullptr)` before destruction). Pass null when unused.
    void set_derived_evaluator(DerivedEvaluator* evaluator);
    /// Fails the scenario closed with a derived-plugin error if still running.
    void fail_derived(SimTime at, std::string code, std::string message);

    /// True while the engine is recording post-failure tail samples after a normal assertion or
    /// wait-timeout failure (no writes, dithers, motions, or steps execute).
    [[nodiscard]] bool in_failing_tail() const noexcept { return phase_ == Phase::FailingTail; }
    /// True once the engine has entered FailingTail for an established assertion/timeout failure.
    [[nodiscard]] bool had_failing_tail() const noexcept { return tail_entered_; }
    /// The steps and the status so far (`file` and `name` are the caller's to set).
    [[nodiscard]] const ScenarioRun& run() const noexcept { return run_; }

private:
    enum class Phase
    {
        Running,
        FailingTail,
        Over,
    };
    struct Variable
    {
        std::optional<std::size_t> index; ///< in its participant's samples
        std::string problem;              ///< why it cannot be used in this run, or ""
        bool peer_disconnected_at_bind = false; ///< true when bind_peers saw !connected
        std::optional<control::Value> value; ///< of the latest sample looked at
        std::optional<SimTime> value_time;
        std::optional<SimTime> disconnected_at; ///< set on peer disconnect at t_disc; cleared by sample/availability with t > t_disc
        std::optional<SimTime> derived_invalid_at; ///< set when a derived variable emits Invalid at t; cleared on NewSample
        bool availability_supported = false; ///< PeerInfo::schema[idx].availability.has_value()
        std::optional<control::Availability> observed_availability; ///< nullopt until first live AvailabilitySnapshot
        std::optional<SimTime> availability_time; ///< last accepted AvailabilitySnapshot time (never advanced by ValueSample)
        std::optional<SimTime> availability_since_time; ///< transition time from AvailabilitySnapshot::since[idx]
    };
    struct ParticipantSampling
    {
        std::optional<SimTime> observed_first_step{};   ///< read-side observed first step (from EnginePeer or seq==1)
        std::optional<SimTime> last_sample_time{};      ///< last accepted ValueSample time (incl. begin_at seed)
        std::optional<SimTime> last_grid_sample_time{}; ///< last accepted on-grid ValueSample time
        std::uint64_t last_sequence = 0;                ///< last accepted non-zero Snapshot::sequence (0 = none/synthetic)
        std::optional<SimTime> disconnected_at{};       ///< last disconnect time until a sample at t > disconnected_at arrives
        bool seq_gap = false;                           ///< true if a sequence jump was observed in the current generation
        std::uint64_t seq_gap_from = 0;
        std::uint64_t seq_gap_to = 0;
        std::optional<SimTime> seq_gap_at{};
    };
    struct PendingCondition
    {
        std::size_t step = 0;
        SimTime at{};
    };
    struct BeforePVariable
    {
        std::optional<control::Value> value{};
        std::optional<SimTime> value_time{};
        std::optional<control::Availability> availability{};
        std::optional<SimTime> availability_time{};
        std::optional<SimTime> availability_since_time{};
        bool availability_supported = false;
        bool peer_disconnected_at_bind = false;
        std::optional<SimTime> disconnected_at{};
        std::optional<SimTime> derived_invalid_at{};
        std::string problem{};
    };
    struct BeforePParticipant
    {
        std::optional<SimTime> observed_first_step{};
        std::optional<SimTime> last_sample_time{};
        std::optional<SimTime> last_grid_sample_time{};
        std::uint64_t generation = 0;
        std::optional<SimTime> disconnected_at{};
        bool seq_gap = false;
        std::uint64_t seq_gap_from = 0;
        std::uint64_t seq_gap_to = 0;
        std::optional<SimTime> seq_gap_at{};
    };
    struct WatchParticipantState
    {
        std::size_t participant = 0;
        bool has_sample_at_from = false;                ///< non-beside: true if step_at_or_before(from) was observed when watch opened
        std::uint64_t grid_samples_in_window = 0;       ///< distinct on-grid samples in [segment_from, until], [from, until] (beside), or (from, until] (non-beside)
        std::optional<SimTime> last_counted_time{};     ///< deduplicates duplicate/same-t samples
        bool seq_gap_in_window = false;
        std::optional<SimTime> seq_gap_at{};
        std::uint64_t seq_gap_from = 0;
        std::uint64_t seq_gap_to = 0;
        std::string prior_incomplete_code{};            ///< latched incomplete code ("scenario-missing-sample" or "scenario-first-step-unobserved"); never cleared
        std::string prior_missing_message{};            ///< latched at Disconnect/off-grid reconnect if coverage was broken; never cleared
        std::optional<SimTime> segment_from{};          ///< set to t_reconn on reconnect/restart so post-reconnect coverage checks closed [t_reconn, hi]
    };
    struct Watch
    {
        std::size_t step = 0;
        SimTime from{};
        std::optional<SimTime> until{}; ///< empty: decided at `from`
        bool hold = false;              ///< until: true all the time (else: true at some time)
        bool beside = false;            ///< the expect beside a ramp or a wave: only samples from `from` count
        bool opened = false;
        std::vector<WatchParticipantState> participants{}; ///< distinct value-watched participants under EveryStep
    };
    struct CanWatch
    {
        std::size_t step = 0;
        SimTime from{};
        SimTime until{};
        bool opened = false;
        bool decided = false;
        std::uint64_t matched_count = 0;
        std::optional<CanEvidence> last_mismatch{};
        std::string last_mismatch_reason{};
        SimTime last_mismatch_at{};
    };
    struct QueuedCanObservation
    {
        std::uint64_t arrival_seq = 0;
        CanObservation obs{};
    };
    struct Write
    {
        std::size_t step = 0;
        SimTime at{};
        /// The earliest ECU step that can apply this write (rounded up to the target ECU's step).
        /// Used by submit() so writes whose target ECU step is strictly after p + tick_ are not
        /// sent prematurely across a pending failure check.
        SimTime due_at{};
        std::vector<ScenarioWrite> writes;
        /// Original indices in step.writes (for Set) or step.overlays (for Dither) when grouped
        /// by applied step; empty means 0..size-1.
        std::vector<std::size_t> parts{};
        /// Per write, once its value is worked out: what it was made of before the dither and
        /// the variable's type (TimelineRecord::Written::base).
        std::vector<double> bases{};
        /// Per write, once sent: what the record named its point (TimelineRecord::written()).
        std::vector<std::optional<std::uint64_t>> sent{};
        std::optional<std::size_t> motion{}; ///< of motions_: its value is worked out when it is sent
        /// A dither step's one write: its values (of the inputs that have one) are worked out
        /// when it is sent. It may have none, and is then decided at `judge` all the same.
        bool dither = false;
        /// Of no step (`step` is not used): what the dithers of one time write, where nothing
        /// else writes their inputs. Not counted in open_writes_; refused, it fails the first
        /// step that is not decided (fail_grid()).
        bool grid = false;
        std::uint64_t ticket = 0;
        SimTime judge{};
    };
    /// A ramp or a wave of one variable that is being written.
    struct Motion
    {
        std::size_t step = 0;
        ScenarioMotion motion;
        std::size_t part = 0; ///< its index in the step's motions
        SimTime from_time{};
        SimDuration period{};
        std::int64_t next = 0; ///< the next write is at from_time + next * period (or the end)
    };

    void bind_peers(const std::vector<EnginePeer>& peers);
    void bind_variable(std::size_t index, const EnginePeer* peer);
    void retire_peer(std::string_view name);
    [[nodiscard]] bool grid_enabled(std::size_t variable) const;
    [[nodiscard]] bool writes_drained() const noexcept
    {
        return !scenario_.has_peer_actions || sent_.empty();
    }
    void snapshot_before_p(SimTime p);
    void snapshot_before_p_participant(std::size_t participant);
    void snapshot_before_p_variable(std::size_t variable);
    void snapshot_before_p_derived(SimTime p);
    struct ConditionEvalOutcome
    {
        enum class Kind
        {
            Matched,
            NotMatched,
            FailClosed,
        };
        Kind kind = Kind::NotMatched;
        std::string fail_code{};
        std::string fail_message{};
        std::shared_ptr<const StepConditionResult> result{};
    };
    [[nodiscard]] ConditionEvalOutcome evaluate_step_condition(std::size_t step_index, SimTime at) const;
    void settle_peer_failure();
    void issue(std::optional<SimTime> window_end = std::nullopt, bool observing = false);
    void issue_step(std::size_t index, SimTime time, bool update_base = true);
    void submit(SimTime from_exclusive, SimTime to_inclusive, bool at_start);
    /// Puts on the lines what `write` begins, if it is the first write of its step for a
    /// variable: before any write of its time is sent.
    void place(const Write& write);
    /// Hands out `write` (without waiting) and puts it on sent_. false: the scenario is over (a
    /// motion without a base, or a write the hub refused at once; a write handed out before it,
    /// from sent_[`unchecked`] on, that was refused at once comes first: taken_at_once()).
    bool submit_one(Write write, std::size_t unchecked);
    /// Waits until the agents have answered the writes handed out (ScenarioPort::settle()), then
    /// goes through sent_ from `from` in the order sent: begins their steps, and fails the step
    /// of the first write an agent refused at once (or whose result is not known any more). Those
    /// after it are taken off sent_ (as if they had not been made). false: the scenario is over.
    bool taken_at_once(std::size_t from);
    /// A write of no step (Write::grid) that `target` (of `result`; null: no result is known)
    /// refused or did not apply (`did_not`: which, as the message says it, "did not take";
    /// `hint`: what to add to the reason): the first step that is not decided yet fails. The
    /// message names the input that is the reason if that can be told (failed_write()), else the
    /// participant with every input and value of the command; and it says which writes of the
    /// command the ECU applied all the same (applied_text()).
    void fail_grid(const Write& write, const control::OperationResult* result, const control::TargetResult& target,
                   const std::string& did_not, const std::string& hint = {});
    /// Fails a step write that could not be sent (missing/invalid base, range/enum violation)
    /// after checking earlier in-flight writes (`taken_at_once(unchecked)`). Always returns false.
    bool fail_step_write(std::size_t unchecked, std::size_t step, SimTime at, std::size_t variable, std::string reason,
                         std::string message, std::optional<control::Value> failed_value = std::nullopt);
    /// Fails a grid-dither write against the first undecided step, or at the scenario level once
    /// all steps have already Passed/Skipped.
    void fail_grid_write(SimTime at, std::string message, TimelineFailure failure, const ScenarioOverlay* dither);
    /// The step of the variable's ECU (the controller's, if that is not known).
    [[nodiscard]] SimDuration step_of(std::size_t variable) const;
    /// Valid non-negative write-grid first step time in nanoseconds for `participant` (from EnginePeer only).
    [[nodiscard]] std::optional<std::int64_t> participant_first_step_ns(std::size_t participant) const noexcept;
    /// Valid non-negative read-side observed first step time in nanoseconds for `participant`
    /// (from EnginePeer or latched from sequence == 1).
    [[nodiscard]] std::optional<std::int64_t> observed_first_step_ns(std::size_t participant) const noexcept;
    /// Valid non-negative first step time in nanoseconds for `variable`'s participant, or empty
    /// if unobserved or negative.
    [[nodiscard]] std::optional<std::int64_t> variable_first_step_ns(std::size_t variable) const noexcept;
    /// True when `participant` has a fresh on-grid sample for `t` under EveryStep (or always true under AsSent).
    [[nodiscard]] bool is_participant_fresh_at(std::size_t participant, SimTime t) const noexcept;
    /// True when `participant` is fresh at `t` OR delivered a live ValueSample at exact `t` (for anomaly detection).
    [[nodiscard]] bool is_participant_fresh_for_anomaly_at(std::size_t participant, SimTime t) const noexcept;
    struct TransitionState;
    struct TransitionEval;
    /// True when `condition` is authoritatively unmet at `t` (fresh/live anomaly, availability-only, transition, or disconnect).
    [[nodiscard]] bool is_condition_authoritatively_unmet_at(const ScenarioCondition& condition,
                                                             std::optional<SimTime> since, SimTime t) const noexcept;
    void transition_on_sample(std::size_t participant, SimTime t, const control::Snapshot& snap,
                              bool reconnected, bool implicit_reset, bool on_grid,
                              std::optional<std::int64_t> first_ns, std::int64_t period_ns) noexcept;
    void transition_on_disconnect(std::size_t participant, SimTime t) noexcept;
    void transition_on_peer_lifecycle(std::size_t participant, bool restarted) noexcept;
    void record_watch_transition_eval(std::size_t step_index, const ScenarioCondition& condition, SimTime t);
    [[nodiscard]] TransitionEval evaluate_transition_at(const ScenarioCondition& condition, SimTime t) const noexcept;
    [[nodiscard]] TransitionEval resolve_watch_close_transition(const ScenarioCondition& condition,
                                                                std::size_t step_index, SimTime t) const noexcept;
    /// True when every failed condition in `failure` was caused solely by participant disconnect
    /// (`disconnected_at`) or derived variable invalidation (`derived_invalid_at`).
    [[nodiscard]] bool is_disconnect_only_failure(const ScenarioStep& step, const TimelineFailure& failure,
                                                  std::optional<SimTime> since,
                                                  std::optional<SimTime> authoritative_at = std::nullopt) const noexcept;
    void populate_watch_participants(Watch& watch, const ScenarioStep& step) const;
    void open_watch(Watch& watch);
    /// True if a write to `variable` at `at` applies before `stop_at_` (or no `stop_at_` is set).
    [[nodiscard]] bool applies_before_stop(SimTime at, std::size_t variable) const noexcept;
    /// True if `t` falls on `variable`'s ECU step grid (`first_step + n * step`, `n >= 0`).
    [[nodiscard]] bool is_on_variable_step(SimTime t, std::size_t variable) const noexcept;
    /// The ECU step that applies a write targeting `variable` at virtual time `at` (`at` itself
    /// when the participant has no declared step).
    [[nodiscard]] SimTime variable_applied_step(SimTime at, std::size_t variable) const;
    [[nodiscard]] SimTime applied_step(const Write& write) const;
    [[nodiscard]] bool can_settle_at(SimTime p) const;
    void settle_at(SimTime p);
    void settle_and_check_passed(SimTime p);
    [[nodiscard]] bool has_write_in_window(SimTime from_exclusive, SimTime to_inclusive) const;
    [[nodiscard]] SettleRequest collect_settle_request(SimTime p) const;
    [[nodiscard]] bool watch_participants_settled(const Watch& watch) const noexcept;
    [[nodiscard]] static bool watch_participants_in_mask(const Scenario& scenario, const Watch& watch,
                                                         const std::vector<bool>& mask) noexcept;
    [[nodiscard]] std::vector<bool> consumable_participants_at(SimTime p) const;
    [[nodiscard]] bool has_settled_ready_watch_at(SimTime p) const;
    void judge(SimTime p, bool inclusive = false);
    void judge_write(const Write& write, const std::optional<control::OperationResult>& result, SimTime p);
    void observe(SimTime p, bool final_boundary = false, bool inclusive_p = false);
    void observe_extra(SimTime p, bool inclusive_p = false);
    void observe_started_peer_before_p(std::string_view name, SimTime p);
    void apply_observed_disconnect(std::size_t participant, SimTime t, bool update_watches);
    void latch_watch_coverage_before_unavailable(std::size_t participant, SimTime t, std::string_view event_label);
    void apply_observed_availability(std::size_t participant, SimTime t, const control::AvailabilitySnapshot& snap);
    void apply_observed_sample(std::size_t participant, SimTime t, const control::Snapshot& sample,
                               bool update_watches);
    void observe_tail(std::optional<SimTime> before_exclusive, SimTime max_inclusive);
    void record_tail_sample(std::size_t participant, bool extra_only, const control::Snapshot& sample, SimTime max_inclusive);
    void evaluate(Watch& watch, SimTime t);
    void close(Watch& watch, SimTime t, bool final_boundary = false);
    void evaluate_can_observation(CanWatch& watch, const CanObservation& obs);
    void close_can_watch(CanWatch& watch, SimTime until);
    void started(std::size_t step);
    void pass(std::size_t step, SimTime at, SimTime end);
    void fail(std::size_t step, SimTime at, std::string code, std::string message, TimelineFailure failure = {},
              bool allow_tail = false, std::optional<bool> independent_failure = std::nullopt);
    void incomplete_observation(std::size_t step, SimTime at, std::string code, std::string message);
    void begin_failing_tail(SimTime at);
    [[nodiscard]] bool step_failing_tail(SimTime p);
    void finish_failing_tail(SimTime to);
    void finish(ScenarioStatus status);
    [[nodiscard]] bool unusable(std::size_t step, SimTime time);
    /// Once the scenario is over: closes the record (see the class comment).
    void close_record();
    [[nodiscard]] SimTime judge_time(const std::vector<ScenarioWrite>& writes, SimTime at) const;
    [[nodiscard]] SimTime next_tick_after(SimTime t) const;

    // Why a step failed, for its message and the record (scenario_failure.cpp).

    /// The conditions of `step` that the values do not meet ("" if none); with `since`, only those
    /// whose latest sample is at or after it are judged. With `authoritative_at`, under EveryStep
    /// only conditions authoritative at that time are included.
    [[nodiscard]] std::string unmet(const ScenarioStep& step, std::optional<SimTime> since = std::nullopt,
                                    std::optional<SimTime> authoritative_at = std::nullopt,
                                    std::optional<SimTime> eval_time = std::nullopt,
                                    const TransitionEval* transition_override = nullptr) const;
    /// The same conditions, for the record: which, with the value and the time of its sample.
    [[nodiscard]] TimelineFailure unmet_values(const ScenarioStep& step, std::optional<SimTime> since = std::nullopt,
                                               std::optional<SimTime> authoritative_at = std::nullopt,
                                               std::optional<SimTime> eval_time = std::nullopt,
                                               const TransitionEval* transition_override = nullptr) const;
    /// Permanent `not_reported` conditions of `step` only (for immediate failure on wait_until / within_ms).
    [[nodiscard]] std::string unmet_not_reported(const ScenarioStep& step) const;
    [[nodiscard]] TimelineFailure unmet_not_reported_values(const ScenarioStep& step) const;
    [[nodiscard]] bool is_unmet(const ScenarioCondition& condition, std::optional<SimTime> since, bool& judged,
                                std::optional<SimTime> eval_time = std::nullopt,
                                const TransitionEval* transition_override = nullptr) const;
    enum class AnyBranchState
    {
        Unhealthy,
        True,
        False,
    };
    [[nodiscard]] AnyBranchState eval_any_branch(const ScenarioCondition& condition,
                                                 std::optional<SimTime> authoritative_at) const noexcept;
    [[nodiscard]] bool is_any_branch_authoritatively_unhealthy(const ScenarioCondition& condition,
                                                               SimTime t) const noexcept;
    [[nodiscard]] std::string any_failure_text(const ScenarioStep& step, const std::vector<std::size_t>& branches,
                                               bool unhealthy_only) const;
    [[nodiscard]] TimelineFailure any_failure_values(const ScenarioStep& step,
                                                     const std::vector<std::size_t>& branches) const;
    /// What a step failed of when `failed` (a target of `result`) did not apply its part of
    /// `write`: every write of the request with whether it was applied, as the results of
    /// their participants say, and which one is the reason, if that is known: both from the
    /// positions in control::TargetResult (applied_writes, failed_write), never from the text
    /// of a reason. Without a result (null) nothing is known.
    [[nodiscard]] TimelineFailure failed_write(const Write& write, const control::OperationResult* result,
                                               const control::TargetResult& failed) const;
    /// For the message of that failure: which writes of the participant's command took effect
    /// ("; ..."); empty for a command of one write.
    [[nodiscard]] std::string applied_text(const TimelineFailure& failure, const std::string& peer) const;
    /// The time of the watch beside a ramp or a wave, for the messages: "from 40 ms to 120 ms, ...".
    [[nodiscard]] std::string during(std::size_t step, const Watch& watch) const;

    struct ExtraVariable
    {
        std::size_t timeline_index = 0;                ///< index in TimelineRecord (>= scenario_.variables.size())
        std::optional<std::size_t> scenario_participant{}; ///< set if participant is in scenario_.participants
        std::optional<std::size_t> extra_participant{};    ///< set if participant is in extra_participants_
        std::string name{};
        control::ValueType type = control::ValueType::Real;
        std::vector<control::EnumItem> items{};
        std::optional<std::size_t> index{}; ///< index in participant's snapshot values
    };

    const Scenario& scenario_;
    SimDuration tick_;
    SimTime origin_{};
    std::optional<SimTime> stop_at_;
    std::optional<SimTime> end_ms_;
    ScenarioPort& port_;
    OnStep on_step_;
    ScenarioRun run_;
    Phase phase_ = Phase::Running;
    bool begun_ = false;
    std::optional<std::chrono::milliseconds> record_after_fail_{};
    bool tail_entered_ = false;
    std::optional<SimTime> tail_fail_at_{};
    std::optional<SimTime> tail_end_{};
    std::optional<SimTime> tail_last_seen_{};
    SimTime now_{};                  ///< the tick being handled
    bool settled_at_now_ = false;
    bool pending_settle_ = false;
    bool allow_can_settle_at_p_ = true;
    bool settled_can_at_p_ = false;
    std::vector<bool> settled_participants_at_p_;
    std::vector<bool> unsettleable_participants_at_p_;
    SettleRequest last_settle_req_{};
    std::vector<bool> participants_read_; ///< participants whose samples scenario conditions or motions read
    bool any_read_ = false;          ///< true if any scenario participant is read by conditions or sample-based motions
    bool uses_availability_ = false; ///< true if any non-skipped scenario condition checks availability
    struct InternalInputVar
    {
        std::size_t participant = 0;
        std::string var_name{};
        std::string full_name{};
        std::optional<std::size_t> schema_index{};
        std::optional<double> value{};
        std::optional<SimTime> value_time{};
        std::uint64_t seq = 0;
    };

    std::unique_ptr<TransitionState> transitions_; ///< non-null only when scenario uses transition conditions
    std::vector<bool> peer_connected_; ///< per participant: currently connected in this generation
    std::vector<std::vector<control::VariableInfo>> peer_schemas_;
    std::vector<std::uint64_t> peer_generation_; ///< per participant: 1-based incarnation counter (0 if standby/unstarted)
    std::vector<bool> peer_stopped_; ///< per participant: currently stopped
    DerivedEvaluator* derived_evaluator_ = nullptr;
    std::vector<std::size_t> derived_participant_indices_{};
    std::vector<std::size_t> derived_source_participants_{};
    std::vector<InternalInputVar> internal_inputs_{};
    std::vector<std::tuple<std::uint64_t, std::uint64_t, std::int64_t, std::uint8_t>> derived_last_var_keys_{};
    struct DerivedBeforePUpdate
    {
        std::size_t participant = 0;
        SimTime at{};
        bool stepped = false;
    };
    [[nodiscard]] bool is_derived_participant(std::size_t p) const noexcept;
    void resolve_internal_inputs_for_peer(std::size_t p);
    [[nodiscard]] DerivedInputSample build_derived_input_sample(std::string_view full) const;
    void apply_derived_outputs(SimTime t, const std::vector<DerivedOutputValue>& outs,
                               const std::vector<bool>* allowed_dp, const std::vector<bool>* protect_healthy_vars,
                               std::vector<std::size_t>* affected_vars,
                               std::vector<DerivedBeforePUpdate>* affected_peers);
    void evaluate_derived(SimTime t, SimTime p);
    void evaluate_derived_for_started_peer(std::size_t started_participant, SimTime t, SimTime p,
                                           bool use_before_p_for_others,
                                           const std::vector<bool>* protect_healthy_vars,
                                           std::vector<std::size_t>* affected_vars,
                                           std::vector<DerivedBeforePUpdate>* affected_peers);
    bool before_p_derived_valid_ = false;
    SimTime before_p_derived_boundary_{};
    std::vector<DerivedInputSample> before_p_derived_inputs_{};
    std::vector<bool> before_p_derived_var_healthy_{};
    std::vector<std::optional<SimTime>> peer_first_step_; ///< per participant: observed first step (nullopt if unobserved)
    std::vector<ParticipantSampling> sampling_;           ///< per participant: accepted sample/sequence tracking
    bool before_p_valid_ = false;
    SimTime before_p_boundary_{};
    std::vector<BeforePVariable> before_p_vars_;
    std::vector<BeforePParticipant> before_p_peers_;
    std::deque<PendingCondition> pending_conditions_;
    std::vector<Variable> variables_;
    std::vector<std::deque<std::shared_ptr<const control::Snapshot>>> samples_; ///< per participant, not looked at yet
    std::vector<std::deque<std::shared_ptr<const control::AvailabilitySnapshot>>> availabilities_; ///< per participant
    std::vector<std::deque<SimTime>> disconnects_; ///< per participant, disconnect timestamps not looked at yet
    std::vector<std::string> extra_participants_;
    std::vector<ExtraVariable> extra_variables_;
    std::vector<std::deque<std::shared_ptr<const control::Snapshot>>> extra_samples_;
    std::string_view stopping_{}; ///< stop barrier reached: suppresses new background grid writes for this ECU
    std::size_t next_ = 0;           ///< the next step to issue (or start_order row inside active_group_)
    std::optional<SimTime> base_{SimTime{}}; ///< the end of the step before it; empty while that step waits
    /// Active `parallel` group currently being progressively registered across windows (Plan A cursor).
    std::optional<std::size_t> active_group_{};
    SimTime active_group_origin_{};
    SimTime active_group_join_{};
    /// Latest planned join time (G + L) among opened parallel groups so scenario completion waits until G + L.
    std::optional<SimTime> max_parallel_join_{};
    /// For parallel scenarios: true once a failure independent of participant loss is established.
    bool independent_failure_established_ = false;
    std::deque<Watch> watches_;      ///< in step order
    std::deque<CanWatch> can_watches_; ///< active `expect_can` watches in step order
    std::deque<QueuedCanObservation> can_observations_; ///< queued CAN/J1939 observations in exact arrival order
    std::uint64_t next_can_arrival_ = 0;
    std::deque<Write> to_send_;      ///< sets, by step
    std::deque<Write> sent_;         ///< in the order sent
    std::deque<Motion> motions_;
    /// The lines of the variables (scenario_line.hpp), and each of motions_ as it was put on its.
    struct Lines;
    std::unique_ptr<Lines> lines_;
    /// Per step: what has yet to happen before it passes: writes not judged yet (motions not done
    /// count their writes to come), and 1 for the watch beside a ramp or a wave until it closes.
    std::vector<std::size_t> open_writes_;
    /// Per step: latest ECU applied_at observed across its writes (for Set/Dither split by step).
    std::vector<std::optional<SimTime>> step_applied_;
    std::size_t done_ = 0; ///< steps that passed or were skipped
    TimelineRecord* record_ = nullptr;
    bool record_closed_ = false;
    std::optional<SimTime> last_seen_{}; ///< the time of the last sample looked at
    /// With a record, once the scenario is over: the samples that were not looked at.
    std::vector<std::pair<std::size_t, std::shared_ptr<const control::Snapshot>>> left_;
    std::vector<std::pair<std::size_t, std::shared_ptr<const control::Snapshot>>> extra_left_;
    std::vector<std::pair<std::size_t, std::shared_ptr<const control::AvailabilitySnapshot>>> avail_left_;
    std::vector<std::pair<std::size_t, SimTime>> disconnect_left_;
};

} // namespace vehicle_sil::scenario
