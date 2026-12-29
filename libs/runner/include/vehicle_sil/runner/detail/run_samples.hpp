// SPDX-License-Identifier: MIT
//
// Every sample of the ECUs' control agents that the run's hub takes: the hub's one tap, what it
// keeps for the scenario (a queue) and for the traffic of the result (the latest samples of each
// participant). Internal.
#pragma once

#include "run_traffic.hpp"

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/core/sim_time.hpp"

#include <cstddef>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::runner::detail {

/// The samples of a run. The hub has one tap, and it is this one, in every run. For each sample
/// of a participant of the configuration it does two things:
/// - For the traffic: it puts the sample among the participant's latest ones (TrafficLatest),
///   which are a few however long the run lasts and however long nobody looks. No queue, so
///   nothing can fill up, and nobody has to take anything while the run lasts. finish() reads
///   them once, at the end.
/// - For the scenario: from scenario_begins() to scenario_ends(), it appends the samples of the
///   control agents named then to a queue, which take() empties. As before the traffic was
///   counted: only the scenario's participants, every sample of them, without a limit (the
///   scenario holds the controller's step while it works, so the queue holds a step's samples).
///
/// The state, who touches it, and under which lock (mutex_, the only one):
/// - kept_, scenario_, queue_: the hub's tap, on the controller's SIL Kit thread and inside the
///   hub's call (under the hub's lock); scenario_begins() (the start window's thread), take()
///   (the scenario's thread, then the main thread), scenario_ends() and finish() (the main
///   thread). Nothing is taken and nothing is called while it is held, but `now_` in the tap,
///   which must only read (the controller's time is an atomic). The tap does not wait, does not
///   call the hub, and allocates only where the scenario's queue or a participant's incarnation
///   grows.
/// - hub_, step_, now_: set by tap() before the hub's transport brings anything; never changed after.
/// - tapped_, finished_: the main thread only.
/// finish() asks the hub (peers()) without holding mutex_. The order of the locks: the hub's,
/// then mutex_ (the tap); never the other way round.
class RunSamples
{
public:
    /// The controller's time: the start of its step that runs or ran last. Called inside the
    /// tap, on the controller's SIL Kit thread: it must not wait.
    using Now = std::function<SimTime()>;

    /// One batch of virtual-timestamped ECU logs or Runner confirmations.
    struct EventBatch
    {
        std::string participant{};
        std::vector<control::Event> events{};
        std::uint64_t agent_dropped = 0;
    };

    /// One peer disconnect observed via Hub::set_disconnect_tap(), stamped with controller virtual
    /// time (`now_()`) rather than wall-clock time.
    struct DisconnectEvent
    {
        std::size_t participant = 0; ///< index in `names_`
        SimTime at{};                ///< controller virtual time when the disconnect was observed
    };

    /// One first-step (`sequence == 1`) lifecycle observation from Hub, keyed by participant index
    /// and authoritative generation so unsubscribed and restarted slots never lose first-step metadata.
    struct FirstStepEvent
    {
        std::size_t participant = 0; ///< index in `names_`
        std::uint64_t generation = 0;
        SimTime at{};
    };

    /// Samples, availability snapshots, disconnects, and lifecycle first-step events drained
    /// atomically under one mutex_ acquisition so a disconnect can never be observed ahead of an
    /// earlier snapshot.
    struct ScenarioEvents
    {
        std::vector<std::pair<std::size_t, std::shared_ptr<const control::Snapshot>>> samples{};
        std::vector<std::pair<std::size_t, std::shared_ptr<const control::AvailabilitySnapshot>>> availability{};
        std::vector<DisconnectEvent> disconnects{};
        std::vector<FirstStepEvent> first_steps{};
    };

    /// Ordered generation-aware recording stream item for RunRecorder (keyed by authoritative
    /// Hub generation, immune to ABA incarnation reuse).
    enum class RecorderItemKind : std::uint8_t
    {
        Connected,
        FirstStep,
        Reconnected,
        Disconnected,
        Sample,
    };

    struct RecorderItem
    {
        RecorderItemKind kind = RecorderItemKind::Sample;
        std::size_t participant = 0; ///< index in `names_`
        std::uint64_t generation = 0;
        std::optional<SimTime> first_step{};
        control::FirstStepOrigin first_step_origin = control::FirstStepOrigin::Zero;
        control::Hub::SchemaPtr schema{};
        std::shared_ptr<const control::Snapshot> sample{};
    };

    /// `names`: the participants in the order of the configuration (the places the samples are
    /// given under). `plan`: who is counted where. `keep_history`: keep a 2-slot `(prev, curr)`
    /// snapshot cache per participant for dynamic scenario seeding (`allow_scenarios`).
    RunSamples(std::vector<std::string> names, TrafficPlan plan, bool keep_history = false);
    ~RunSamples();
    /// Watch thread, before the first spawn of a new name. The taps share the same lock.
    void add_participant(std::string name);
    RunSamples(const RunSamples&) = delete;
    RunSamples& operator=(const RunSamples&) = delete;

    /// Sets the tap on `hub`. `step`: the controller's step (> 0). `tap_events`: also attach
    /// Hub::set_events_tap() for opt-in virtual-time ECU event recording. `tap_generations`: also
    /// attach Hub::set_lifecycle_tap() and buffer generation-aware timeline recording state (for
    /// manual runs with RunRecorder::active()). `scenario_lifecycle`: attach Hub::set_lifecycle_tap()
    /// to capture generation connections and first-step metadata for static scenario peer actions.
    /// Main thread, in the setup (before the hub's transport brings anything). The hub and what
    /// `now` reads must live until untap().
    void tap(control::Hub& hub, SimDuration step, Now now, bool tap_events = false, bool tap_generations = false,
             bool scenario_lifecycle = false);
    /// Takes the tap(s) off (once it returns, no tap is running or called again). Main
    /// thread; before the hub's transport and the controller go. Does nothing without a tap.
    void untap();
    /// A tap is set (between tap() and untap()). Main thread.
    [[nodiscard]] bool tapped() const { return tapped_ || events_tapped_ || lifecycle_tapped_; }

    /// From here on the scenario gets samples (and, when `capture_availability` is true,
    /// availability snapshots): those the tap takes after this call, of the control agents
    /// `incarnations` names (per participant of the configuration; "": none of it).
    /// When `approved_generations` is non-empty, tracks the initially approved Hub generation per
    /// participant for lifecycle first-step capture (independent of variable subscriptions).
    void scenario_begins(std::vector<std::string> incarnations, bool capture_availability = false,
                         std::vector<std::uint64_t> approved_generations = {});
    /// Starts sample collection for a dynamic scenario anchored at guard step `p`:
    /// - Sets `scenario_` to `incarnations` and resets `scenario_queue_` (and `availability_queue_`).
    /// - For each active participant whose cached `incarnation` matches `incarnations[i]`:
    ///   - If `curr->time < p`, returns `curr` as the seed snapshot for `begin_at(p)`.
    ///   - If `curr->time >= p`, queues `curr` into `scenario_queue_` so `drain(p)` sees it, and
    ///     returns `prev` (if `prev && prev->time < p`) as the seed snapshot.
    /// - When `availability_seeds` is non-null, also enables availability capture for this scenario,
    ///   populates `*availability_seeds` with the latest cached `AvailabilitySnapshot` strictly `< p`
    ///   per participant, and queues any cached snapshots `>= p` into `availability_queue_`.
    [[nodiscard]] std::vector<std::shared_ptr<const control::Snapshot>> dynamic_scenario_begins(
        std::vector<std::string> incarnations, SimTime p,
        std::vector<std::shared_ptr<const control::AvailabilitySnapshot>>* availability_seeds = nullptr);
    /// The scenario gets no sample any more; what it has not taken is dropped. Does not affect
    /// timeline recording (`recorder_`, `events_recording_`).
    void scenario_ends();
    /// Arms private early-observation buffering for the single in-flight static scenario start of
    /// `participant`. Must be called before submitting the start request.
    void arm_start(const std::string& participant);
    /// Discards any privately buffered observations for an unapproved, failed, or cancelled start
    /// of `participant`.
    void disarm_start(const std::string& participant);
    /// Validates that the armed lifecycle capture matches `peer`'s `(generation, incarnation)` and
    /// atomically commits its buffered first-step metadata (and samples/availability/disconnects
    /// when `subscribe_samples` is true) into the scenario queues. Discards armed data and returns
    /// false on any mismatch.
    [[nodiscard]] bool commit_start(const control::PeerInfo& peer, bool subscribe_samples = true);
    /// Clears scenario sample and generation subscriptions for `participant` on confirmed clean stop.
    void commit_stop(const std::string& participant);
    /// From here on the manual timeline recorder gets samples of `incarnations`.
    void recording_begins(std::vector<std::string> incarnations);
    /// Starts generation-aware manual timeline recording: atomically seeds currently known
    /// generations, any pre-begin samples on the live generation, and current disconnect state
    /// under `mutex_` so no pre-begin `seq == 1` sample or generation transition is lost.
    void recording_generations_begins();
    /// The manual timeline recorder gets no sample any more; what it has not taken is dropped.
    void recording_ends();
    /// From here on structured ECU events from all connected agents are queued for timeline recording.
    void events_begins();
    /// Before the first drain, put confirmed initial starts before any step-zero ECU logs.
    void record_initial_starts(const std::vector<std::string>& participants);
    /// Before the first drain, register launcher-started optional ECUs still waiting for Running.
    /// Only the event consumer queries the runtime, outside the tap mutex, until its last drain.
    using FirstRunning = std::function<std::optional<SimTime>(const std::string&)>;
    void watch_optional_starts(std::vector<std::string> names, FirstRunning first_running);
    /// Main thread, after the result is committed. Shares the ECU log queue and its cutoff.
    void record_ecu_event(const std::string& participant, control::Event event);
    /// Stops queueing structured ECU events and clears any unread batches.
    void events_ends();
    /// The scenario's samples since the last call, in the order taken: the participant's place in
    /// the configuration, the sample.
    [[nodiscard]] std::vector<std::pair<std::size_t, std::shared_ptr<const control::Snapshot>>> take();
    /// The scenario's availability snapshots since the last call, in the order taken.
    [[nodiscard]] std::vector<std::pair<std::size_t, std::shared_ptr<const control::AvailabilitySnapshot>>> take_availability();
    /// Peer disconnect events observed for the active scenario since the last call, in arrival order.
    [[nodiscard]] std::vector<DisconnectEvent> take_disconnects();
    /// Atomically drains scenario samples, availability snapshots, peer disconnect events, and
    /// approved first-step metadata under a single lock acquisition.
    [[nodiscard]] ScenarioEvents take_scenario_events();
    /// Drains only pending first-step metadata for already approved generations (used on shutdown
    /// before cut_short() without touching armed starts or scenario sample/action queues).
    [[nodiscard]] std::vector<FirstStepEvent> take_first_steps();
    /// The manual timeline recorder's samples since the last call.
    [[nodiscard]] std::vector<std::pair<std::size_t, std::shared_ptr<const control::Snapshot>>> take_recorded();
    /// Atomically returns all remaining queued recorder samples and stops queueing new ones.
    [[nodiscard]] std::vector<std::pair<std::size_t, std::shared_ptr<const control::Snapshot>>> take_recorded_and_end();
    /// Drains the generation-aware recorder stream since the last call.
    [[nodiscard]] std::vector<RecorderItem> take_recorded_items();
    /// Atomically drains the remaining generation-aware recorder items and stops queueing new ones.
    [[nodiscard]] std::vector<RecorderItem> take_recorded_items_and_end();
    /// Structured ECU event batches received since the last call, in arrival order.
    [[nodiscard]] std::vector<EventBatch> take_events();
    /// Atomically returns all remaining queued event batches and stops queueing new ones.
    [[nodiscard]] std::vector<EventBatch> take_events_and_end();

    struct ObservedSampleSummary
    {
        std::uint64_t count = 0;
        std::shared_ptr<const control::Snapshot> first{};
    };

    /// First live sample accepted on the currently connected connection of `incarnation` for
    /// participant `index` (cleared on disconnect, reconnect, or incarnation switch).
    [[nodiscard]] std::shared_ptr<const control::Snapshot> current_connection_first_sample(
        std::size_t index, std::string_view incarnation) const;

    /// Total live sample count and first observed live sample for participant `index` across the
    /// run (preserved even if the participant disconnects before startup confirmation completes).
    [[nodiscard]] ObservedSampleSummary observed_samples(std::size_t index) const;

    /// The run ended at `end_ms` (RunTiming::sim_ms): the traffic, from each participant's last
    /// step that began before it; then the tap goes. Main thread, once.
    [[nodiscard]] RunTraffic finish(std::int64_t end_ms);

private:
    struct Kept
    {
        TrafficLatest latest;
        std::string incarnation;        ///< of the samples in `latest`; "": none came
        std::uint64_t incarnations = 0; ///< how many control agents' samples came
        /// 2-slot recent history when `keep_history_` is true (allow_scenarios). Cleared on incarnation change.
        std::shared_ptr<const control::Snapshot> prev;
        std::shared_ptr<const control::Snapshot> curr;
        /// Bounded recent availability history when `keep_history_` is true (allow_scenarios).
        /// Cleared on incarnation change or disconnect.
        std::deque<std::shared_ptr<const control::AvailabilitySnapshot>> avail_history;
        /// Latest step virtual time seen from values_tap or availability_tap on this incarnation.
        SimTime last_step_time{};
        /// First live sample accepted on the current active connection (cleared on disconnect/reconnect).
        std::shared_ptr<const control::Snapshot> current_first_sample{};
        /// First live sample ever observed for this participant in this run (never erased on disconnect).
        std::shared_ptr<const control::Snapshot> first_observed_sample{};
        /// Total live samples observed for this participant in this run (never erased on disconnect).
        std::uint64_t total_samples = 0;
        // Generation-aware recording state (separate from traffic & scenario caches):
        bool rec_connected = false;
        bool rec_closed_at_end = false;
        std::uint64_t rec_generation = 0;
        std::string rec_incarnation{};
        std::optional<SimTime> rec_first_step{};
        control::FirstStepOrigin rec_first_step_origin = control::FirstStepOrigin::Zero;
        control::Hub::SchemaPtr rec_schema{};
        std::string rec_disconnected_before_seed{};
        std::uint64_t rec_reconnects_before_seed = 0;
        std::deque<RecorderItem> rec_pre_begin_items{};
        std::uint64_t rec_pre_begin_overflow_reconnects = 0;
        bool rec_pre_begin_overflow_disconnected = false;
    };

    enum class GenerationRecordingPhase : std::uint8_t
    {
        Inactive,     ///< not recording (tap_generations == false, or after end/untap): never buffers
        PendingBegin, ///< tap_generations == true, before recording_generations_begins()
        Active,       ///< recording_generations_begins() ran; streaming into recorder_items_
    };

    static constexpr std::size_t kMaxPreBeginItems = 64;

    static void switch_incarnation_locked(Kept& kept, const std::string& incarnation);
    void stop_generation_recording_locked();

    std::vector<std::string> names_; ///< same lock and indices as kept_
    const TrafficPlan plan_;
    const bool keep_history_ = false;
    control::Hub* hub_ = nullptr;
    SimDuration step_{1};
    Now now_;
    mutable std::mutex mutex_;
    // Guarded by mutex_:
    std::vector<Kept> kept_;
    std::vector<std::string> scenario_; ///< per participant: the agent whose samples the scenario gets; empty: no scenario runs
    std::vector<std::uint64_t> scenario_generations_; ///< per participant: approved Hub generation (0: none)
    bool scenario_begun_ = false;
    bool scenario_lifecycle_ = false;
    /// At most one static scenario start action in flight. Holds its observed generation and
    /// pre-confirmation samples, availability, disconnects, and first-step metadata privately
    /// until commit_start() admits that exact `(generation, incarnation)`.
    struct ArmedStart
    {
        std::string participant{};
        std::string incarnation{};
        std::uint64_t generation = 0;
        ScenarioEvents events{};
    };
    std::optional<ArmedStart> armed_{};
    bool scenario_availability_ = false;
    std::vector<std::pair<std::size_t, std::shared_ptr<const control::Snapshot>>> scenario_queue_;
    std::vector<std::pair<std::size_t, std::shared_ptr<const control::AvailabilitySnapshot>>> availability_queue_;
    std::vector<DisconnectEvent> disconnect_queue_;
    std::vector<FirstStepEvent> first_step_queue_;
    std::vector<std::string> recorder_; ///< per participant: the agent whose samples RunRecorder gets; empty: not recording
    std::vector<std::pair<std::size_t, std::shared_ptr<const control::Snapshot>>> recorder_queue_;
    GenerationRecordingPhase generation_phase_ = GenerationRecordingPhase::Inactive;
    std::vector<RecorderItem> recorder_items_;
    bool events_recording_ = false;
    std::vector<EventBatch> event_queue_;
    // The single event consumer (scenario thread, then main after join, or main alone).
    std::vector<std::string> pending_starts_;
    FirstRunning first_running_;
    [[nodiscard]] std::vector<EventBatch> take_events(bool end);
    // The main thread's:
    bool tapped_ = false;
    bool events_tapped_ = false;
    bool lifecycle_tapped_ = false;
};

} // namespace vehicle_sil::runner::detail
