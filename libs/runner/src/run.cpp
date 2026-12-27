// SPDX-License-Identifier: MIT
//
// vehicle_sil_launch run: the order of a run from its setup to the end of the participants
// (Runner::run(), detail/runner.hpp, which forwards to its RunnerImpl: runner_impl.hpp). run_file() drives
// a Runner (run_file.cpp). The parts of a run are in the files beside this one:
//
//   run_plan.*           RunPlan, plan_run(), planned_outcome()   what is settled before the run: a value
//   run_context.hpp      RunContext                 what the run is given (the plan, the observers,
//                        the controls it borrows); never written
//   run_output.*         RunOutput        the lines, the log files, the events
//   run_connection.hpp   ConnectionOf     the hub with the registry, the controller and the hub's
//                        transport: what the closing thread takes over at the end
//   run_control.*        RunControl       the participants' control links, their variable maps on the hub
//   run_participants.*   RunParticipants  the participants' processes: start, look, end
//   run_notes.*          RunNotes         serve / serve --once: what has been written already
//   run_samples.*        RunSamples       the hub's tap: every sample, for the scenario and the traffic
//   run_traffic.*        TrafficLatest, count_traffic()   the result's traffic, from the samples
//   run_scenario.*       RunScenario      run --scenario: the engine between hub, gate and result
//   run_start.*          RunStart, RunStartWindow, StartShared   the wait, the start window, the limits
//   run_start_limit.hpp  StartLimit       when the start is given up
//   run_close.hpp        close_within()   the wait for the end of the SIL Kit objects, with a limit
//   run_watch.*          RunWatch         the watch of the running simulation, then what is settled at its end
//   time_commands.cpp    TimeCommands     pause, resume, step, run_until, speed
//   run_assess.cpp, run_format.cpp, run_words.hpp   the findings, the result, its text and JSON
//                        (the outcome: run_outcome.hpp; the tools the parts share: run_detail.hpp)
//   run_connect.cpp      with_bridges()   run --connect: the bridges as participants of the run only
//   run_outside.cpp      read_outside_counts(), OutsideNote, OutsideState   run --connect: the counts in a
//                        bridge's statistics lines, its link line, and when the event "outside" goes out
//   timeline.cpp         TimelineRecord   run --timeline: what the scenario's engine notes
//   timeline_format.cpp  format_timeline_json()   the file made of it (run_file(); the Runner opens the file
//                        and writes the text: open_timeline(), write_timeline())
//
// The threads of a run, and what each may touch:
// - The main thread (run_file()'s caller): everything, and alone the RunOutcome, RunParticipants,
//   RunNotes, RunWatch and RunStart's own members.
// - The start window's thread (one that SimulationController::start() makes for the window, not
//   its SIL Kit thread; RunStartWindow::run()): the StartShared, RunScenario::begin(),
//   RunControl::expected_agents() and hub(), TimeCommands::hold_before_start(), and RunOutput;
//   it reads the peers' states (gone_before_start(): the required participants and the bridges of
//   --connect, whose mark RunPlan::members is fixed before the run).
// - The scenario's thread (RunScenario::loop()): the scenario's engine and, with --timeline, the
//   TimelineRecord it fills, from RunScenario::start() until the main thread joins it,
//   RunSamples::take(), and RunOutput. The record is filled on this thread (and on the window's,
//   in begin()) only: never in the hub's tap, and nothing of it is touched under a lock. The
//   timeline file is the main thread's (opened before anything starts, written after the
//   participants have ended).
// - The controller's SIL Kit thread: the hub's tap (what RunSamples keeps).
// - Each participant's reader thread (process::Process): RunOutput::on_line() (which keeps a bridge's
//   last line and its counts under RunOutput's mutex, and writes the event "outside" there; the
//   main thread writes the counts held back while it watches the simulation (poll_output()), and
//   takes the last ones, with their event, into the result after the end (take_counts()), before
//   the result's event).
// - The closing thread (RunnerImpl::close_connection(), at the end of run()): destroys the hub's
//   transport, the controller and the registry (the RunConnection, which it holds from then on),
//   and touches nothing else of the run. The main thread waits for it with a limit. What a closing
//   thread that was left at the limit may still reach is listed below.
// - Whoever applies a time command (the thread that reads commands, a control server's):
//   TimeCommands.
//
// The locks, in the only orders they are taken together (a lock not named under another is never
// taken while that one is held):
// - TimeCommands' mutex, then the event stream's, the controller's time gate's, or what
//   the caller's callbacks take (on_detach, the `accepted` of a stop).
// - RunOutput's mutex, then the event stream's (and RunObservers::write_line).
// - RunOutput's mutex, then TimeCommands' (RunOutput::tell_outside() calls RunControls::set_outside(),
//   which tells the state of the bridges). The reverse is never taken: what runs under TimeCommands'
//   mutex (OnCommand, OnChange, the state's observer, `accepted`, on_detach) writes events and
//   does not call RunOutput (checked: the only callers of say(), hold(), on_line(), outside_*()
//   are the run's own threads, none of them from such a callback).
// - The hub's mutex, then RunSamples' mutex (the tap).
// - StartLimit's mutex, StartShared::found_mutex, RunSamples' mutex, RunScenario's error mutex:
//   nothing under them.
// The controls (RunControls) add no lock: the main thread sets the phase with none of the locks
// above held, and the phase's observer takes the event stream's only, under TimeCommands' mutex
// (set_phase() tells the phase and its state as one step; RunNotes::note_time() likewise reads the
// time gate once and tells the time event and its state as one step under TimeCommands' mutex). The
// run's state is put together and told under TimeCommands' mutex (RunControls::publish(),
// RunNotes::note_time(), TimeCommands::OnChange), which reads the time gate and then takes the
// event stream's: the order of the first line. So publish() and note_time() are called with none of
// the locks above held (set_phase() and RunNotes::note_time() on the main thread; the hold's begin
// and end on the window's thread, where TimeCommands' mutex is taken already).
//
// What a run is given is of three kinds:
// - The request (RunRequest) and the limits (RunLimits), of which run_file() makes the plan
//   (RunPlan, by plan_run() before the Runner): values only. The Runner keeps the plan, by value,
//   and no thread writes it, so every thread of the run reads it without a lock. The request
//   itself is not kept: no thread of the run reads it, so a run whose closing thread was left
//   (OutcomeClose::not_closed_ms) holds nothing of it.
// - The observers (RunObservers: write_line, interrupt_name, before_start): the caller's
//   functions, of which the Runner keeps a copy. The threads that call each, and the locks held
//   then, are those of the lists above (RunOutput's mutex for write_line and the lines' events,
//   TimeCommands' mutex for interrupt_name, the window's thread for before_start).
// - What it borrows: the controls (RunControls, the caller's or run_file()'s own), and what it
//   tells through (RunEvents: the stream of RunLent::events, or none), which outlive the Runner.
//   The Runner holds a reference to each and never destroys them.
//
// A control server (RunHost::control) is run_file()'s, not the Runner's. run_file() makes it
// before the check, and before the phase "checking" is told, from what the request names
// (make_control_server_of_run(): the address, the files of TLS, the credentials, the audit log);
// a request that is wrong there is a usage error of the run, and nothing is checked or started.
// It starts the server on the main thread between the Runner's two stages (prepare(), then
// run()), on the hub that prepare() gives it, and tells run() how that went (ControlServerStart);
// the Runner never calls the server. When run_file() returns or throws, after the phase "ended"
// has been told and the Runner has gone, it ends the server: every call of a client returns and
// none comes any more (control_grpc::ControlServer::shutdown(): gRPC's Shutdown(), which cancels
// the calls that are still open after 2 s, then Wait(), which waits for their handlers to return
// and has no limit of its own; the handlers leave when they are cancelled or the server stops).
// That is before the caller writes the result, as it always was.
// run_file() does not destroy the server: the report holds it (RunReport::ended_control_server),
// and the caller lets it go after it has written the result; in a run whose closing thread was
// left (OutcomeClose::not_closed_ms), before it ends the process without destructors. Why not
// here, before the result: the server's destruction frees the last gRPC object of the process,
// which may run the shutdown of gRPC itself on this thread (its threads, its I/O), and how long
// that may take is not established. Whatever it takes, the result is out by then. The rest of
// the destruction is short: the second shutdown() returns at once; the server's monitor joins a
// thread that sleeps on a condition variable or is in one look at the time
// (TimeCommands::inspect(), which returns at once once the run has detached its controller); the
// server's share of the hub goes (in a run whose closing thread was left, that thread's
// RunConnection has one too, so the hub stays); the audit log's file is closed, each line having
// been flushed when it was written.
// A server that the caller lends instead (RunLent::control_endpoint; the tests') is started at
// the same point and stays the caller's, to end and to destroy.
// The server has threads of its own. Of the run they touch the
// hub (thread safe; its subscriptions are bounded and never make the simulation wait; the server
// holds the hub itself, so it may use it after the run) and the TimeCommands. With a scenario the
// server refuses its clients' calls that would write a variable, before they reach the hub; the
// time operations go to the TimeCommands as in any run.
//
// What the closing thread reaches, also when it is left at the limit and ends later (or never).
// Everything that the three SIL Kit objects call was read for this list; a change that gives the
// controller, its participant or the hub a new function must keep it true.
// - The RunConnection itself (the thread's own hold): the transport, the controller, the registry,
//   and through the transport's destructor the hub (control::Hub::agent_ended() for every link
//   that is still open). The hub then tells its subscriptions, which keep themselves (the hub
//   holds them weakly), and no tap: Runner::run() takes the tap off before the hand-over. The
//   thread's share of the hub may be the last one (the Runner and a control server have gone
//   meanwhile): then the hub is destroyed on the closing thread, which frees the hub's own only.
// - The functions given to the controller's participant by the transport (the observer of the
//   peers' states, the three subscribers) hold the transport's own state, which keeps itself and
//   does nothing once the transport has gone. Those of the controller (the step, the hold, the
//   stop observer, the opening of the start window) use the controller's members only, plus the
//   before-stop hook which captures only the connection's shared_ptr<control::Hub>.
// - The start window's function (Runner::run() gives it to the controller; it names the Runner,
//   the transport and the controller): never called by the closing thread. It runs only inside
//   SimulationController::start(), which waits for it before it returns or throws, and the
//   controller's destructor completes a window that opens later without calling it. The
//   controller keeps the function until it goes, so the Runner it names may be gone by then:
//   the function is destroyed there, not called (it holds pointers only).
// - Nothing of TimeCommands: it is detached on the main thread before the hand-over, and has no
//   function in the controller (it calls the controller, never the other way round). The same
//   holds for the watch of the simulation (FailureCheck, SimulationWatch: they ask the controller
//   on the main thread and leave nothing in it) and for the scenario's thread (joined before).
// So a closing thread that was left touches the RunConnection only, and run_file() destroys the
// Runner of such a run as that of any other: nothing of the Runner has to outlive run(). What is
// left for the caller is to end the process without the destructors of static objects (the thread
// is inside SIL Kit): OutcomeClose::not_closed_ms.
#include "runner_impl.hpp"
#include "run_can_simulator.hpp"
#include "time_commands_internal.hpp"

#include "vehicle_sil/runner/detail/run_detail.hpp"

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"

#include <silkit/config/IParticipantConfiguration.hpp>
#include <silkit/services/orchestration/string_utils.hpp>
#include <silkit/vendor/CreateSilKitRegistry.hpp>

#include <algorithm>
#include <atomic>
#include <cassert>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <random>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <cerrno>
#include <fcntl.h>
#include <unistd.h>
#endif

namespace vehicle_sil::runner {

std::string detail::uri_for_participants(std::string uri)
{
    for (const auto& [any, loopback] : {std::pair<std::string, std::string>{"silkit://0.0.0.0:", "silkit://127.0.0.1:"},
                                        std::pair<std::string, std::string>{"silkit://[::]:", "silkit://[::1]:"}})
    {
        if (uri.rfind(any, 0) == 0)
        {
            return loopback + uri.substr(any.size());
        }
    }
    return uri;
}

namespace detail {

namespace {

std::vector<std::string> participant_names(const config::SimulationConfig& config)
{
    std::vector<std::string> names;
    for (const auto& p : config.participants)
    {
        names.push_back(p.name);
    }
    return names;
}

std::string new_run_simulation_path()
{
    static std::atomic<std::uint64_t> seq{0};
    std::random_device device;
    std::uint64_t value = (std::uint64_t{device()} << 32) ^ std::uint64_t{device()};
    value ^= static_cast<std::uint64_t>(std::chrono::high_resolution_clock::now().time_since_epoch().count());
    value ^= seq.fetch_add(1, std::memory_order_relaxed) * 0x9E3779B97F4A7C15ULL;
    char text[22];
    std::snprintf(text, sizeof(text), "vsil-%016llx", static_cast<unsigned long long>(value));
    return text;
}

std::string new_staging_nonce()
{
    static std::atomic<std::uint64_t> seq{0};
    std::random_device device;
    const auto now = static_cast<std::uint64_t>(std::chrono::steady_clock::now().time_since_epoch().count());
    const auto tid = static_cast<std::uint64_t>(std::hash<std::thread::id>{}(std::this_thread::get_id()));
    std::uint64_t value = (std::uint64_t{device()} << 32) ^ std::uint64_t{device()};
    value ^= now * 0x9E3779B97F4A7C15ULL;
    value ^= tid + 0xBF58476D1CE4E5B9ULL;
    value ^= seq.fetch_add(1, std::memory_order_relaxed) * 0x94D049BB133111EBULL;
    char text[17];
    std::snprintf(text, sizeof(text), "%016llx", static_cast<unsigned long long>(value));
    return std::string(text);
}

std::optional<std::filesystem::path> create_unique_staging_file(const std::filesystem::path& target,
                                                                std::string_view tag)
{
    const std::filesystem::path dir = target.has_parent_path() ? target.parent_path() : std::filesystem::path(".");
    const std::filesystem::path base = target.filename();
    for (int attempt = 0; attempt < 16; ++attempt)
    {
        std::filesystem::path candidate = dir / base;
        candidate += ".";
        candidate += tag;
        candidate += "-";
        candidate += new_staging_nonce();
        candidate += ".tmp";
#ifdef _WIN32
        const HANDLE h = ::CreateFileW(candidate.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
                                       FILE_ATTRIBUTE_NORMAL, nullptr);
        if (h == INVALID_HANDLE_VALUE || h == nullptr)
        {
            const DWORD err = ::GetLastError();
            if (err == ERROR_FILE_EXISTS || err == ERROR_ALREADY_EXISTS)
            {
                continue;
            }
            return std::nullopt;
        }
        ::CloseHandle(h);
        return candidate;
#else
        int fd = -1;
        do
        {
            fd = ::open(candidate.c_str(), O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0666);
        } while (fd < 0 && errno == EINTR);
        if (fd < 0)
        {
            if (errno == EEXIST)
            {
                continue;
            }
            return std::nullopt;
        }
        ::close(fd);
        return candidate;
#endif
    }
    return std::nullopt;
}

std::chrono::milliseconds fault_close_timeout(std::chrono::milliseconds fallback)
{
#ifdef VEHICLE_SIL_FAULT_INJECTION
    const char* const text = std::getenv("VEHICLE_SIL_FAULT_CLOSE_TIMEOUT_MS");
    if (text == nullptr || *text == '\0')
    {
        return fallback;
    }
    char* end = nullptr;
    const long long ms = std::strtoll(text, &end, 10);
    return *end == '\0' && ms > 0 && ms <= 3'600'000 ? std::chrono::milliseconds(ms) : fallback;
#else
    return fallback;
#endif
}

} // namespace

std::optional<UnconfirmedShutdownCandidate> find_unconfirmed_shutdown_exit(
    const std::vector<ParticipantRun>& participants, std::chrono::steady_clock::time_point stop_deadline,
    const UnconfirmedShutdownCheck& ops)
{
    namespace orch = SilKit::Services::Orchestration;
    const auto reached_terminal = [](const PeerStatus& s) noexcept {
        return s.state == orch::ParticipantState::Shutdown || s.state == orch::ParticipantState::Error;
    };
    const auto now_fn = ops.now ? ops.now : [] { return std::chrono::steady_clock::now(); };
    std::optional<UnconfirmedShutdownCandidate> candidate;
    for (const ParticipantRun& run : participants)
    {
        if (!run.enabled || !run.required || run.manual || stops_run(run))
        {
            continue;
        }
        if (run.ending != Ending::Exited || !run.exit || run.exit->code != 0 || run.exit->signal)
        {
            continue;
        }
        PeerStatus status = ops.peer_status(run.name);
        if (!reached_terminal(status))
        {
            ops.refresh_peer_statuses();
            status = ops.peer_status(run.name);
        }
        if (!reached_terminal(status) && !ops.cut_short())
        {
            constexpr auto kSlice = std::chrono::milliseconds(50);
            while (!ops.cut_short())
            {
                const auto now = now_fn();
                if (now >= stop_deadline)
                {
                    break;
                }
                const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(stop_deadline - now);
                if (ops.wait_for_peer(run.name, reached_terminal,
                                      std::min(std::max(remaining, std::chrono::milliseconds(1)), kSlice)))
                {
                    break;
                }
            }
            status = ops.peer_status(run.name);
        }
        if (status.state == orch::ParticipantState::Shutdown)
        {
            continue;
        }
        if (status.state == orch::ParticipantState::Error)
        {
            return UnconfirmedShutdownCandidate{run.name, status};
        }
        if (!candidate)
        {
            candidate = UnconfirmedShutdownCandidate{run.name, status};
        }
    }
    return candidate;
}

RunnerImpl::RunnerImpl(RunPlan plan, RunObservers observers, RunEvents* events, RunControls& controls) :
  plan_(std::move(plan)), observers_(std::move(observers)),
  ctx_{plan_.config(), plan_.check, plan_, observers_, events, plan_.scenario(), controls, controls.time()},
  outcome_(planned_outcome(plan_)), out_(ctx_), control_(ctx_, out_),
  samples_(participant_names(ctx_.config), detail::traffic_plan(ctx_.config, ctx_.check, ctx_.plan.members),
           ctx_.plan.allow_scenarios),
  can_recorder_(), notes_(ctx_, participants_),
  scenario_(ctx_, out_, control_, samples_, can_recorder_), recorder_(ctx_, control_, samples_, can_recorder_),
  start_(ctx_, out_, control_, notes_, scenario_, recorder_, can_recorder_, samples_, participants_, fault_sim_, outcome_),
  watch_(ctx_, out_, notes_, samples_, scenario_, recorder_, can_recorder_, start_, participants_, fault_sim_, outcome_,
         {}, control_.shared_hub().get()),
  participants_(ctx_, out_, outcome_, plan_.base),
  fault_sim_(ctx_, out_)
{
}

RunnerImpl::~RunnerImpl()
{
    discard_timeline();
}

void RunnerImpl::discard_timeline()
{
    if (timeline_file_.is_open())
    {
        timeline_file_.close();
    }
    std::error_code ignored;
    if (!timeline_staging_path_.empty())
    {
        std::filesystem::remove(timeline_staging_path_, ignored);
        timeline_staging_path_.clear();
    }
    if (!canlog_staging_path_.empty())
    {
        std::filesystem::remove(canlog_staging_path_, ignored);
        canlog_staging_path_.clear();
    }
    timeline_direct_ = false;
    canlog_path_.clear();
    canlog_prepared_ = false;
    outcome_.scenario.timeline.clear();
}

std::shared_ptr<control::Hub> RunnerImpl::prepare()
{
    if (ctx_.stop_requested())
    {
        ctx_.note_interrupt(outcome_.end);
        return nullptr;
    }
    ctx_.controls.set_phase(Phase::Starting);
    if (!out_.open_logs(outcome_) || !fault_sim_.prepare(outcome_) || !open_timeline())
    {
        return nullptr;
    }
    if (plan_.detailed_can && plan_.faults.empty() && !plan_.can_networks.empty())
    {
        std::string can_sim_error;
        if (!validate_in_process_can_simulator(ctx_.config, plan_.faults, plan_.can_networks,
                                               plan_.autonomous_batch_start, can_sim_error))
        {
            outcome_.setup.error = std::move(can_sim_error);
            discard_timeline();
            return nullptr;
        }
    }
    if (plan_.record_can && (!plan_.timeline.empty() || plan_.live_can || plan_.control_server))
    {
        can_log::CanRingOptions can_opts;
        can_opts.max_bytes = plan_.can_max_bytes > 0 ? plan_.can_max_bytes : can_log::kDefaultCanMaxBytes;
        can_log_ = std::make_shared<can_log::CanRingLog>(plan_.can_networks, can_opts);
    }
    prepared_ = true;
    return control_.shared_hub();
}

RunOutcome RunnerImpl::run(const ControlServerStart& server)
{
    // The registry, the controller and the hub's transport of this run (the hub's end of the
    // ECUs' control agents, on the controller's participant), with the hub. Before the guards
    // below, so that it goes after them: if run() leaves before close_connection(), the three
    // go here, on this thread, in the connection's order (transport, controller, registry).
    // run() is its only holder until it gives it to close_connection(). Its hub is the run's
    // one hub (RunControl's, which got the variable maps in prepare() or gets them here): the
    // transport below is made on the connection's hub, so what the closing thread reaches is
    // what the connection keeps.
    auto connection = std::make_shared<RunConnection>(control_.shared_hub());
    // Whatever happens, the time commands end with the run (they are refused from then on),
    // and before the controller they are given to goes: the thread that reads the commands
    // may apply one at any time.
    struct Detach
    {
        TimeCommands& commands;
        ~Detach() { commands.detach(); }
    } const detach{ctx_.commands};
    const bool in_process_can_sim =
        ctx_.plan.detailed_can && ctx_.plan.faults.empty() && !ctx_.plan.can_networks.empty();
    // Detaches any RunCanSimulator log callback before RunConnection is destroyed or handed over
    // to close_connection_within(), so a detached closing thread can never touch RunOutput.
    struct DetachCanSimLog
    {
        RunConnection* conn = nullptr;
        void detach() noexcept
        {
            if (conn != nullptr && conn->can_simulator)
            {
                conn->can_simulator->detach_log();
            }
            conn = nullptr;
        }
        ~DetachCanSimLog() noexcept { detach(); }
    } detachCanSimLog{connection.get()};
    // The hub's tap and the scenario's thread end with the run, before the controller (whose
    // time the tap reads) and the transport go (declared after them); the thread first.
    struct EndSamples
    {
        RunnerImpl& runner;
        ~EndSamples()
        {
            runner.samples_.untap();
            runner.can_recorder_.untap();
        }
    } const endSamples{*this};
    struct EndScenario
    {
        RunnerImpl& runner;
        ~EndScenario()
        {
            runner.scenario_.end();
            runner.recorder_.end();
            runner.can_recorder_.scenario_ends();
            runner.can_recorder_.tp_history_ends();
            runner.can_recorder_.ring_ends();
            runner.can_recorder_.live_ends();
        }
    } const endScenario{*this};
    if (!prepared_)
    {
        discard_timeline();
        return outcome_;
    }
    const auto no_server = [this](const std::string& why) {
        outcome_.setup.error = "the control server cannot be started: " + one_line(why);
        discard_timeline();
    };
    if (server.error)
    {
        no_server(*server.error);
        return outcome_;
    }
    if (server.listening)
    {
        try
        {
            const ControlServerInfo& at = *server.listening;
            out_.event([&at](RunEvents& e) { e.control_server(at.address, at.tls, at.credentials); });
            out_.say("control server at " + at.address);
        }
        catch (const std::exception& e)
        {
            no_server(e.what());
            return outcome_;
        }
    }
    std::string uri;
    std::string listened;
    bool listen_on_network = false;
    const bool external_registry = !ctx_.plan.external_registry_uri.empty();
    try
    {
        std::string listen;
        if (external_registry)
        {
            listen = ctx_.plan.external_registry_uri;
            uri = uri_for_participants(listen) + "/" + new_run_simulation_path();
        }
        else
        {
            connection->registry = SilKit::Vendor::Vector::CreateSilKitRegistry(
                SilKit::Config::ParticipantConfigurationFromString(std::string(default_registry_configuration())));
            // A participant started by hand gets a command that stays the same from run to run.
            const bool fixed = !ctx_.config.registry_uri && config::waits_for_manual(ctx_.config);
            listen =
                ctx_.config.registry_uri.value_or(fixed ? std::string(kManualRegistryUri) : std::string("silkit://127.0.0.1:0"));
            try
            {
                listened = connection->registry->StartListening(listen);
                uri = uri_for_participants(listened);
            }
            catch (const std::exception& e)
            {
                throw std::runtime_error("the registry cannot listen at " + listen + ": " + one_line(e.what()) +
                                         detail::registry_listen_hint(listen, ctx_.config.registry_uri.has_value(), fixed,
                                                                      detail::host_addresses(true, true)));
            }
            outcome_.setup.registry_uri = uri;
            out_.event([&uri](RunEvents& e) { e.registry(uri); });
            out_.say("registry at " + uri);
            if (!is_loopback_registry_uri(listen))
            {
                // On [::]: IPv6, and IPv4 too where such a socket takes it.
                const bool any6 = listened.rfind("silkit://[::]:", 0) == 0;
                const bool ipv4 = !any6 || detail::ipv6_any_takes_ipv4();
                out_.say(detail::other_computers_line(listened, detail::host_addresses(ipv4, any6), any6 && !ipv4,
                                                      listen.substr(listen.rfind(':') + 1)));
            }
        }
        SimulationControllerOptions c;
        c.participant_name = std::string(config::kControllerName);
        c.registry_uri = uri;
        // A registry that other computers may reach: they must reach the controller too.
        listen_on_network = !is_loopback_registry_uri(listen);
        c.listen_on_network = listen_on_network;
        if (ctx_.plan.individual_initial_start && !ctx_.config.participants.empty())
        {
            c.required_participants.push_back(ctx_.config.participants[0].name);
        }
        else
        {
            for (const auto& p : ctx_.config.participants)
            {
                if (p.required && p.enabled)
                {
                    c.required_participants.push_back(p.name);
                }
            }
        }
        if (fault_sim_.active() || in_process_can_sim)
        {
            c.required_participants.emplace_back(kFaultSimulatorName);
        }
        if (ctx_.plan.stop_at_ms)
        {
            c.stop_at = std::chrono::milliseconds(*ctx_.plan.stop_at_ms);
        }
        // The time gate, always (also as fast as possible): one way for every run. The step
        // divides stop_at_ms (detail::plan_time_step()), so the simulation stops at stop_at_ms
        // itself.
        TimeControlOptions time;
        time.step = std::chrono::milliseconds(ctx_.plan.timing.time_step_ms);
        time.late_tolerance = std::chrono::milliseconds(ctx_.plan.timing.late_tolerance_ms);
        c.time_control = time;
        c.autonomous_participants = ctx_.plan.autonomous_batch_start;
        // The controller's stop may wait that long by itself for a participant that does not
        // answer; beyond it, stop_timeout_ms as for every other wait of the end, but never
        // less than kCloseMargin: a small stop_timeout_ms must not cut a close that is going on.
        close_limit_ = c.shutdown_timeout + std::max(std::chrono::milliseconds(ctx_.plan.stop_timeout_ms), kCloseMargin);
        if (external_registry)
        {
            try
            {
                connection->controller = std::make_unique<SimulationController>(std::move(c));
            }
            catch (const std::exception& e)
            {
                throw std::runtime_error("cannot connect to the external registry at " + ctx_.plan.external_registry_uri +
                                         " (--external-registry): " + one_line(e.what()) +
                                         "; start sil-kit-registry first (e.g. sil-kit-registry --listen-uri " +
                                         ctx_.plan.external_registry_uri +
                                         " --dashboard-uri http://localhost:8082), or leave --external-registry out");
            }
            outcome_.setup.registry_uri = uri;
            out_.event([&uri](RunEvents& e) { e.registry(uri); });
            out_.say("registry at " + uri);
        }
        else
        {
            connection->controller = std::make_unique<SimulationController>(std::move(c));
        }
        // Before the participants start and before the controller does: SIL Kit connects the
        // publisher of the commands and the subscribers with every participant that starts.
        connection->transport =
            std::make_unique<control_silkit::HubTransport>(*connection->hub, connection->controller->runtime());
        // Latch currently connected peers on the hub before SIL Kit delivers Stop/Abort to any
        // participant so post-end snapshots distinguish normal end-of-run disconnects from earlier
        // mid-run disconnects. Captures only connection->hub (part of RunConnection).
        connection->controller->set_before_stop([hub = connection->hub] { hub->mark_run_ending(); });
        // Called inside SimulationController::start() only (wait_for_start() below), never
        // once that has returned: not by the closing thread, which may outlive this Runner.
        connection->controller->set_start_window(
            [this, t = connection->transport.get(), c = connection->controller.get()](const StartWindow& window) {
                start_.window(*t, *c, window);
            });
        detail::attach_controller(ctx_.commands, *connection->controller, ctx_.plan.timing.time_step_ms, ctx_.plan.timing.speed);
        // Every sample the hub takes, in every run: for the traffic of the result, and for
        // the scenario; opt-in structured ECU events when --timeline and --record-events are set.
        const bool tap_events = !ctx_.plan.timeline.empty() && ctx_.plan.record_events;
        samples_.tap(control_.hub(), std::chrono::milliseconds(ctx_.plan.timing.time_step_ms),
                     [c = connection->controller.get()] { return c->runtime().now(); }, tap_events);
        const bool want_live_can = ctx_.plan.live_can;
        const bool want_scenario_can =
            (ctx_.scenario != nullptr && ctx_.scenario->uses_can_assertions()) || plan_.allow_scenarios;
        if ((can_log_ != nullptr || want_live_can || want_scenario_can) && !ctx_.plan.can_networks.empty())
        {
            can_recorder_.tap(connection->controller->runtime(), ctx_.plan.can_networks,
                              RunCanRecorder::TapOptions{
                                  .live = want_live_can,
                                  .scenario = want_scenario_can,
                                  .ring_log = can_log_,
                              });
        }
        if (ctx_.scenario != nullptr)
        {
            // The scenario decides at every step of the controller, from the one at 0 on.
            connection->controller->guard_from(SimTime{});
            scenario_.prepare(std::chrono::milliseconds(ctx_.plan.timing.time_step_ms));
        }
        else if (ctx_.plan.allow_scenarios)
        {
            // Hold step 0 until wait_for_start() has emitted control_link, registered the dynamic
            // scenario handler, and entered Phase::Running. Otherwise a run_until/step command
            // releasing --start-paused can reach and pause at a later virtual time before
            // start_dynamic() runs.
            connection->controller->guard_from(SimTime{});
            scenario_.prepare(std::chrono::milliseconds(ctx_.plan.timing.time_step_ms));
        }
        else if (ctx_.plan.individual_initial_start)
        {
            // Hold step 0 until wait_for_start() verifies initial control readiness, the step 0
            // live sample, child liveness, and post-startup monitoring obligation before entering
            // Phase::Running.
            connection->controller->guard_from(SimTime{});
        }
    }
    catch (const std::exception& e)
    {
        outcome_.setup.error = one_line(e.what());
        discard_timeline();
        return outcome_;
    }

    bool ran = false;
    std::exception_ptr run_exception;
    // Drain live CAN before any settled paused `state` event is emitted from any thread
    // (RunStart::wait_for_start, stdin/gRPC pause while held, after_scenario handover, or
    // RunWatch polls). Cleared under TimeCommands' mutex before untap() / RunnerImpl destruction.
    {
        struct BeforePausedStateGuard
        {
            RunControls& controls;
            BeforePausedStateGuard(RunControls& c, std::function<void()> hook) : controls(c)
            {
                controls.set_before_paused_state(std::move(hook));
            }
            ~BeforePausedStateGuard() { controls.set_before_paused_state({}); }
            BeforePausedStateGuard(const BeforePausedStateGuard&) = delete;
            BeforePausedStateGuard& operator=(const BeforePausedStateGuard&) = delete;
        } const beforePausedState(ctx_.controls, [this] { watch_.drain_live_can(); });
        // The bridges of --connect first, each Running in SIL Kit before an ECU starts: a frame an
        // ECU sends before its bridge has joined would not reach the bus outside. A bridge does not
        // take part in the coordinated start (it runs in real time), so it does not hold it up.
        const auto start_in_process_can_sim = [&]() -> bool {
            if (!in_process_can_sim)
            {
                return true;
            }
            try
            {
                RunCanSimulatorOptions sim_opts;
                sim_opts.participant_name = std::string(kFaultSimulatorName);
                sim_opts.registry_uri = uri;
                sim_opts.listen_on_network = listen_on_network;
                sim_opts.time_step_ms = ctx_.plan.timing.time_step_ms;
                sim_opts.can_networks = ctx_.plan.can_networks;
                sim_opts.autonomous_batch_start = ctx_.plan.autonomous_batch_start;
                sim_opts.controller_name = std::string(config::kControllerName);
                connection->can_simulator = std::make_unique<RunCanSimulator>(
                    std::move(sim_opts),
                    [this](can::CanBusSimulator::LogLevel, std::string_view message) {
                        out_.on_extra_line(std::string(kFaultSimulatorName), message);
                    });
                connection->can_simulator->start_async();
                return true;
            }
            catch (const std::exception& e)
            {
                outcome_.setup.error =
                    std::string(kFaultSimulatorName) + " could not be started: " + one_line(e.what());
                out_.say(outcome_.setup.error);
                return false;
            }
        };
        try
        {
            if (participants_.start_children(uri, RunParticipants::Which::Bridges) &&
                start_.wait_for_bridges(*connection->controller) &&
                fault_sim_.start(uri, participants_.ensure_socket_dir(), outcome_) &&
                start_in_process_can_sim() &&
                participants_.start_children(uri, RunParticipants::Which::Others))
            {
                ctx_.controls.set_phase(Phase::Waiting);
                if (start_.wait_for_start(*connection->controller, *connection->transport))
                {
                    ran = true;
                    scenario_.start(*connection->controller, outcome_);
                    const RunWatch::Watched watched =
                        watch_.watch(*connection->controller, connection->transport.get());
                    interrupts_at_end_ = watch_.settle(*connection->controller, watched);
                    if (outcome_.end.simulation != SimulationEnd::Aborted && outcome_.end.interrupted_by.empty())
                    {
                        participants_.note_bridges_ended_with_run();
                    }
                    control_.note_late_values(outcome_, *connection->transport);
                    control_.note_late_maps(
                        outcome_, [this](std::size_t i, control::ConnectionId conn, std::string_view inc) {
                            return participants_.is_uncommitted_mid_run_peer(i, conn, inc);
                        });
                }
            }
        }
        catch (...)
        {
            // Preserve the exact exception for rethrow AFTER child reaping and SIL Kit teardown so
            // throwing user callbacks neither std::terminate nor skip end_children().
            run_exception = std::current_exception();
            if ((ran || connection->controller->runtime().started()) &&
                !connection->controller->runtime().stop_requested())
            {
                connection->controller->abort();
            }
        }
        // RunStart publishes Running before watch() enters. Drain a request made in that
        // window even if startup or watch setup threw. Already consumed requests stay consumed.
        if (run_exception || !ran)
        {
            watch_.close_peer_ops(run_exception);
        }
    }
    // No time command from here on, also if the simulation did not start: a stop accepted from
    // now on would only cut short the end of the participants. A simulation that ran was detached
    // with how it ended (RunWatch); one that did not gets why it did not (the first detach() keeps
    // its clause).
    connection->hub->mark_run_ending();
    try_notify(run_exception, [&] { ctx_.commands.detach(ran ? std::string{} : start_failure_clause(outcome_)); });
    if (!ran || run_exception)
    {
        try_notify(run_exception, [&] { watch_.finish_live_can(); });
        // As RunWatch::settle() does: an interrupt from here on comes while the participants end (a stop
        // accepted before the detach counts as one of the run).
        interrupts_at_end_ = ctx_.interrupts();
    }
    // What is known for good when the simulation is over (why it ended), before the
    // participants end. Skip on escaping exception (watch_.settle() did not run).
    if (!run_exception)
    {
        try_notify(run_exception, [&] { publish_findings(false); });
    }
    try_notify(run_exception, [&] { ctx_.controls.set_phase(Phase::Stopping); });
    const auto stop_deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(ctx_.plan.stop_timeout_ms);
    const bool started = ran || start_.before_start_failed();
    participants_.end_children(started, interrupts_at_end_, run_exception, &fault_sim_);
    participants_.end_manual(*connection->controller, started, interrupts_at_end_, run_exception);
    // In autonomous batch-start mode, verify that every required managed ECU that naturally exited
    // with code 0 after a started run also reached SIL Kit Shutdown (catches sudden _exit(0) racing
    // with stop_at_ms or Stop). Share the single existing stop_timeout_ms deadline that started
    // with end_children(); an extra interrupt only skips additional waiting, never judgment of
    // already-observed exit facts. Preserve any already-known failure, timeout, or abort cause.
    if (!run_exception && ran && ctx_.plan.autonomous_batch_start && outcome_.end.failed_participant.empty() &&
        !outcome_.end.timed_out && outcome_.start.before_start_error.empty() &&
        outcome_.end.simulation != SimulationEnd::Aborted)
    {
        namespace orch = SilKit::Services::Orchestration;
        const UnconfirmedShutdownCheck check{
            .peer_status = [&](const std::string& name) { return connection->controller->runtime().peer_status(name); },
            .refresh_peer_statuses = [&] { connection->controller->runtime().refresh_peer_statuses(); },
            .wait_for_peer = [&](const std::string& name, const std::function<bool(const PeerStatus&)>& pred,
                                 std::chrono::milliseconds timeout) {
                return connection->controller->runtime().wait_for_peer(name, pred, timeout);
            },
            .cut_short = [&] { return ctx_.interrupts() > interrupts_at_end_; },
            .now = [] { return std::chrono::steady_clock::now(); },
        };
        if (const auto candidate = find_unconfirmed_shutdown_exit(outcome_.participants, stop_deadline, check))
        {
            outcome_.end.failed_participant = candidate->name;
            outcome_.end.failure_reason =
                "exited with code 0 without confirmed SIL Kit Shutdown (last observed state: " +
                (candidate->status.state ? std::string(orch::to_string(*candidate->status.state))
                                         : std::string("unknown")) +
                ")";
            try_notify(run_exception, [&] { notes_.note_failed(outcome_, candidate->name, "process_ended"); });
            try_notify(run_exception, [&] { out_.say("participant '" + candidate->name + "' " + outcome_.end.failure_reason); });
        }
    }
    // Their output is read to the end: the line connect-failed and connect-lost quote.
    try_notify(run_exception, [&] { participants_.note_last_lines(); });
    // Read --fault-report JSON (or build fallback telemetry), emit Events v4 "fault" events while
    // the run window is open, and remove the per-run temporary fault simulator directory.
    try_notify(run_exception, [&] { fault_sim_.collect_report(outcome_, ran); });
    // The agents have said their last word and waited for this side's answer (their processes
    // have ended); what is still open in the hub (of a process that was killed, or whose last
    // word did not arrive within its wait) is settled here. No sample is taken any more: the
    // tap goes before the transport does (a run that did not get to its watch still has it).
    bool any_observed_samples = false;
    for (std::size_t i = 0; i < outcome_.participants.size(); ++i)
    {
        const RunSamples::ObservedSampleSummary summary = samples_.observed_samples(i);
        outcome_.participants[i].observed_samples = summary.count;
        if (summary.count > 0)
        {
            any_observed_samples = true;
            if (!outcome_.participants[i].initial_sample && summary.first)
            {
                outcome_.participants[i].initial_sample = *summary.first;
            }
        }
    }
    if (!ran && any_observed_samples && recorder_.active())
    {
        try_notify(run_exception, [&] { recorder_.finish(*connection->controller, WatchResult{}, outcome_); });
    }
    samples_.untap();
    can_recorder_.untap();
    if (can_log_)
    {
        std::optional<can_log::CanCutoff> can_cutoff;
        if (ctx_.scenario != nullptr && !scenario_.can_handover() && scenario_.can_cutoff())
        {
            can_cutoff = scenario_.can_cutoff();
        }
        else if (ctx_.scenario == nullptr && outcome_.end.simulation == SimulationEnd::ReachedStopAt &&
                 ctx_.plan.stop_at_ms)
        {
            can_cutoff = can_log::CanCutoff{.max_at_ns = *ctx_.plan.stop_at_ms * 1'000'000LL};
        }
        can_log_->close(can_cutoff);
        outcome_.scenario.can_log = can_log_;
    }
    participants_.finalize_initial_input_cleanup();
    if (connection->can_simulator && outcome_.end.failed_participant == kFaultSimulatorName &&
        outcome_.end.failure_reason.empty())
    {
        std::string reason = connection->can_simulator->step_error();
        if (reason.empty())
        {
            reason = connection->can_simulator->start_error();
        }
        if (!reason.empty())
        {
            outcome_.end.failure_reason = one_line(std::move(reason));
        }
    }
    detachCanSimLog.detach();
    // From here on the connection is the closing thread's: nothing of it is named after this.
    try_notify(run_exception, [&] { close_connection(std::move(connection)); });
    if (run_exception)
    {
        std::rethrow_exception(run_exception);
    }
    return outcome_;
}

std::string RunnerImpl::write_timeline(const std::string& text)
{
    if (!timeline_file_.is_open())
    {
        return {};
    }
    timeline_file_.write(text.data(), static_cast<std::streamsize>(text.size()));
    timeline_file_.close();
    const auto cleanup_staging = [this]() {
        std::error_code ignored;
        if (!timeline_staging_path_.empty())
        {
            std::filesystem::remove(timeline_staging_path_, ignored);
            timeline_staging_path_.clear();
        }
        if (!canlog_staging_path_.empty())
        {
            std::filesystem::remove(canlog_staging_path_, ignored);
            canlog_staging_path_.clear();
        }
    };
    if (timeline_file_.fail())
    {
        cleanup_staging();
        outcome_.scenario.timeline_error = "writing " + std::to_string(text.size()) + " bytes to it failed (is the disk full?)";
        return outcome_.scenario.timeline_error;
    }
    if (!canlog_staging_path_.empty())
    {
        const std::filesystem::path staged_can = std::move(canlog_staging_path_);
        canlog_staging_path_.clear();
        if (const std::string can_err = can_log::atomic_replace_file(staged_can, canlog_path_); !can_err.empty())
        {
            std::error_code ignored;
            std::filesystem::remove(staged_can, ignored);
            cleanup_staging();
            outcome_.scenario.timeline_error = "writing CAN log " + canlog_path_.string() + " failed: " + can_err;
            return outcome_.scenario.timeline_error;
        }
    }
    if (!timeline_direct_ && !timeline_staging_path_.empty())
    {
        const std::filesystem::path staged = std::move(timeline_staging_path_);
        timeline_staging_path_.clear();
        if (const std::string replace_err = can_log::atomic_replace_file(staged, ctx_.plan.timeline); !replace_err.empty())
        {
            std::error_code ignored;
            std::filesystem::remove(staged, ignored);
            outcome_.scenario.timeline_error = replace_err;
            return outcome_.scenario.timeline_error;
        }
    }
    if (!outcome_.scenario.timeline_error.empty())
    {
        return {};
    }
    const std::uint64_t dropped = outcome_.scenario.timeline_record ? outcome_.scenario.timeline_record->dropped() : 0;
    const std::uint64_t dropped_events =
        outcome_.scenario.timeline_record ? outcome_.scenario.timeline_record->dropped_events() : 0;
    const std::uint64_t dropped_can =
        outcome_.scenario.timeline_record ? outcome_.scenario.timeline_record->dropped_can() : 0;
    const std::uint64_t untimed_can =
        outcome_.scenario.timeline_record ? outcome_.scenario.timeline_record->untimed_can_dropped() : 0;
    std::string note;
    if (dropped_can == 0 && untimed_can == 0)
    {
        if (dropped > 0 && dropped_events > 0)
        {
            note = " (without " + std::to_string(dropped) + (dropped == 1 ? " older point" : " older points") + " and " +
                   std::to_string(dropped_events) + (dropped_events == 1 ? " ECU event" : " ECU events") +
                   ", dropped at its limits: limits.dropped and limits.events_dropped in the file)";
        }
        else if (dropped > 0)
        {
            note = " (without " + std::to_string(dropped) + (dropped == 1 ? " older point" : " older points") +
                   ", dropped at its limits: limits.dropped in the file)";
        }
        else if (dropped_events > 0)
        {
            note = " (without " + std::to_string(dropped_events) + (dropped_events == 1 ? " ECU event" : " ECU events") +
                   ", dropped at its limits: limits.events_dropped in the file)";
        }
    }
    else
    {
        const auto join_and = [](const std::vector<std::string>& items) {
            std::string s;
            for (std::size_t i = 0; i < items.size(); ++i)
            {
                if (i > 0)
                {
                    s += (i + 1 == items.size()) ? " and " : ", ";
                }
                s += items[i];
            }
            return s;
        };
        std::vector<std::string> parts;
        std::vector<std::string> keys;
        if (dropped > 0)
        {
            parts.push_back(std::to_string(dropped) + (dropped == 1 ? " older point" : " older points"));
            keys.emplace_back("limits.dropped");
        }
        if (dropped_events > 0)
        {
            parts.push_back(std::to_string(dropped_events) + (dropped_events == 1 ? " ECU event" : " ECU events"));
            keys.emplace_back("limits.events_dropped");
        }
        if (dropped_can > 0)
        {
            parts.push_back(std::to_string(dropped_can) + (dropped_can == 1 ? " older CAN frame" : " older CAN frames"));
        }
        if (untimed_can > 0)
        {
            parts.push_back(std::to_string(untimed_can) + (untimed_can == 1 ? " untimed CAN frame" : " untimed CAN frames"));
        }
        keys.emplace_back("limits.can_dropped");
        note = " (without " + join_and(parts) + ", dropped: " + join_and(keys) + " in the file)";
    }
    out_.say("timeline: " + outcome_.scenario.timeline + note);
    return {};
}

bool RunnerImpl::open_timeline()
{
    if (ctx_.plan.timeline.empty() || (ctx_.scenario == nullptr && ctx_.plan.recorded_variables.empty() &&
                                       !ctx_.plan.record_events && !ctx_.plan.record_can))
    {
        return true;
    }
    const std::filesystem::path target = ctx_.plan.timeline;
    const std::filesystem::path filename = target.filename();
    std::error_code ec;
    const auto timeline_setup_error = [&]() {
        outcome_.setup.error = "cannot write the timeline " + ctx_.plan.timeline_shown +
                               ": check that --timeline names a file in a directory you can write to (the file is opened "
                               "before anything starts, so that a run is not lost for it)";
        return false;
    };
    if (filename.empty() || filename == "." || filename == ".." || std::filesystem::is_directory(target, ec))
    {
        return timeline_setup_error();
    }
    ec.clear();
    const std::filesystem::file_status st = std::filesystem::status(target, ec);
    const bool is_non_regular = !ec && std::filesystem::exists(st) && !std::filesystem::is_regular_file(st);
    if (is_non_regular)
    {
        timeline_file_.open(target, std::ios::binary | std::ios::trunc);
        if (!timeline_file_)
        {
            return timeline_setup_error();
        }
        timeline_direct_ = true;
        timeline_staging_path_.clear();
    }
    else
    {
        if (target.has_parent_path())
        {
            ec.clear();
            std::filesystem::create_directories(target.parent_path(), ec);
        }
        const std::optional<std::filesystem::path> staged = create_unique_staging_file(target, "writing");
        if (!staged)
        {
            return timeline_setup_error();
        }
        timeline_file_.open(*staged, std::ios::binary | std::ios::trunc);
        if (!timeline_file_)
        {
            std::error_code ignored;
            std::filesystem::remove(*staged, ignored);
            return timeline_setup_error();
        }
        timeline_direct_ = false;
        timeline_staging_path_ = *staged;
    }
    if (ctx_.plan.record_can)
    {
        canlog_path_ = can_log::can_log_path_for(target);
        ec.clear();
        const bool is_dir = std::filesystem::is_directory(canlog_path_, ec);
        const std::optional<std::filesystem::path> probe =
            is_dir ? std::nullopt : create_unique_staging_file(canlog_path_, "canlog-probe");
        if (!probe)
        {
            timeline_file_.close();
            if (!timeline_staging_path_.empty())
            {
                std::error_code ignored;
                std::filesystem::remove(timeline_staging_path_, ignored);
                timeline_staging_path_.clear();
            }
            outcome_.setup.error = "cannot write the CAN log " + canlog_path_.string() +
                                   ": check that the directory of --timeline is writable";
            canlog_path_.clear();
            canlog_prepared_ = false;
            return false;
        }
        std::error_code ignored;
        std::filesystem::remove(*probe, ignored);
        canlog_prepared_ = true;
    }
    else
    {
        canlog_path_.clear();
        canlog_prepared_ = false;
    }
    outcome_.scenario.timeline = ctx_.plan.timeline_shown;
    return true;
}

can_log::CanLogWriteResult RunnerImpl::write_can_log()
{
    can_log::CanLogWriteResult empty;
    if (!canlog_prepared_ || !can_log_ || !outcome_.scenario.can_log)
    {
        canlog_prepared_ = false;
        return empty;
    }
    canlog_prepared_ = false;
    can_log::CanLogWriteResult res = can_log_->stage_file(canlog_path_);
    if (!res.ok())
    {
        outcome_.scenario.timeline_error = "writing CAN log " + canlog_path_.string() + " failed: " + res.error;
        res.error = outcome_.scenario.timeline_error;
        return res;
    }
    canlog_staging_path_ = std::move(res.staging_path);
    res.staging_path.clear();
    return res;
}

void RunnerImpl::close_connection(std::shared_ptr<RunConnection> connection)
{
    // The tap reads the controller's time and belongs to this Runner, which may be destroyed
    // while the closing thread still closes: it is off before the thread has the connection.
    assert(!samples_.tapped());
    assert(!can_recorder_.tapped());
    const int interrupts = ctx_.interrupts();
    // Opt-in (--control-metrics): capture HubTransport::stats() inside the closing thread right
    // before close(), sharing the exact same close_limit_ / close_cut budget. The slot is owned
    // by shared_ptr and guarded by mutex so a detached closing thread that outlives RunnerImpl
    // never races or dangles. Normal runs without --control-metrics never call stats() here.
    struct SharedTransportStats
    {
        std::mutex mutex;
        std::optional<ControlTransportStats> stats;
    };
    std::shared_ptr<SharedTransportStats> stats_slot;
    std::function<void(const RunConnection&)> before_close;
    if (ctx_.plan.collect_control_metrics)
    {
        stats_slot = std::make_shared<SharedTransportStats>();
        before_close = [stats_slot](const RunConnection& closing) {
            if (closing.transport)
            {
                const ControlTransportStats captured = detail::snapshot_transport_stats(*closing.transport);
                const std::lock_guard lock(stats_slot->mutex);
                stats_slot->stats = captured;
            }
        };
    }
    // The thread keeps the connection (and stats_slot if opt-in), and reaches nothing else of
    // this run (the list at the top of this file): the Runner may be destroyed while the thread
    // is still closing. `interrupted` is asked on this thread, during the wait only: the caller's
    // rule (RunObservers::close_cut, serve), else a stop request that comes after the wait began.
    const auto left = detail::close_connection_within(
      std::move(connection), fault_close_timeout(close_limit_), ctx_.plan.poll,
      [this, interrupts] { return ctx_.observers.close_cut ? ctx_.observers.close_cut(interrupts) : ctx_.interrupts() > interrupts; },
      detail::fault_close_delay(), std::move(before_close));
    if (stats_slot)
    {
        const std::lock_guard lock(stats_slot->mutex);
        if (stats_slot->stats)
        {
            outcome_.control.transport_stats = *stats_slot->stats;
        }
    }
    if (!left)
    {
        return;
    }
    outcome_.close.not_closed_ms = left->waited.count();
    outcome_.close.interrupted = left->interrupted;
    out_.say("the launcher's own connection to the simulation (SIL Kit) has not closed " + std::to_string(left->waited.count()) +
             " ms after the participants ended" +
             (left->interrupted ? " and the launcher was asked to stop once more" : std::string{}) +
             ": the launcher ends without closing it");
}

Runner::Runner(RunPlan plan, RunObservers observers, RunEvents* events, RunControls& controls) :
  impl_(std::make_unique<RunnerImpl>(std::move(plan), std::move(observers), events, controls))
{
}

Runner::~Runner() = default;

std::shared_ptr<control::Hub> Runner::prepare() { return impl_->prepare(); }

RunOutcome Runner::run(const ControlServerStart& server) { return impl_->run(server); }

void Runner::publish_findings(bool final) { impl_->publish_findings(final); }

const RunPlan& Runner::plan() const { return impl_->plan(); }

bool Runner::timeline_open() const { return impl_->timeline_open(); }

bool Runner::timeline_direct() const { return impl_->timeline_direct(); }

std::shared_ptr<can_log::CanRingLog> Runner::can_log() const { return impl_->can_log(); }

std::string Runner::write_timeline(const std::string& text) { return impl_->write_timeline(text); }

can_log::CanLogWriteResult Runner::write_can_log() { return impl_->write_can_log(); }

void Runner::discard_timeline() { impl_->discard_timeline(); }

} // namespace detail

} // namespace vehicle_sil::runner
