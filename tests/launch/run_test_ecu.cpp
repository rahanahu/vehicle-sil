// SPDX-License-Identifier: MIT
//
// An ecu_main executable for the tests of vehicle_sil_launch run, without networks unless its
// behaviour names some. With
// "--autonomous <name> <registry URI>" it is instead a participant that runs on its own (autonomous,
// in real time, as a hand-started peer outside the file): it writes "<name>.running" in its working
// directory once it runs and stays until it is ended.
// It steps every
// 10 ms, or every <n> ms if the file "test-ecu-step-ms" in its working directory holds <n> (every
// test ECU started there, and its --describe). What it does besides comes from the file
// "<name>.behaviour" in its working directory (none: nothing), words separated by spaces:
//   pid                     writes its process ID to "<name>.pid" in its first step
//   exit-at-ms <t> <code>   ends the process at once with <code> in its step at <t> ms
//   throw-at-ms <t>         its step at <t> ms throws (the ECU fails)
//   hang-at-ms <t>          its step at <t> ms never returns
//   slow-ms <t>             each step at a multiple of 10 ms takes <t> ms of wall-clock time (sleeps)
//   slow-at-ms <t> <d>      its step at <t> ms takes <d> ms of wall-clock time (sleeps)
//   slow-first-step-ms <d>  its very first step (whatever virtual time it starts at) takes <d> ms
//                           of wall-clock time (sleeps once)
//   exit-after-wall-ms <t> <code>  ends the process with <code> <t> ms of wall-clock time after its
//                           first step, whatever the simulation does (also while it stands still)
//   chatter <n>             writes <n> lines of about 100 bytes to stdout in every step, and flushes them
//   linger-ms <t>           after the run, ends only <t> ms later (its process outlives its part in the
//                           simulation by that long)
//   print <word>            writes <word> and a line end to stdout with printf() when it is set up,
//                           without flushing (for --describe too, where it goes to stderr)
//   hang-after-end          after the run, does not end (its destructor writes its process ID to
//                           "<name>.hanging" and waits for ever), until:
//   stop-exit <code>          a stop request (POSIX SIGTERM, Windows Ctrl+Break) ends it with <code>
//   ignore-stop               a stop request is ignored
//                           main() installs the handler before ecu_main, which handles stop requests
//                           itself during the run and puts the handler back after it: no stop request
//                           after the run meets the default effect. One that comes before
//                           "<name>.hanging" is written may still reach ecu_main and be spent on the
//                           run that has stopped, so a test that stops the ECU waits for the file.
//   grandchild <helper>     in its first step, starts <helper> (tests/process/process_helper.cpp)
//                           as a process that sleeps, writes "<name>-grandchild.pid", and is not
//                           ended with the ECU; the step waits until the file is written
//   variables               declares the input "level", the parameter "gain", and the outputs
//                           "gain_at_0" (the parameter as the step at 0 saw it) and "ticks" (the
//                           number of its 10 ms steps so far)
//   scenario-variables      declares the input "level" (0 to 100), the enum input "mode" (off 0, on 1,
//                           auto 2), the parameter "gain", and the outputs "gain_at_0", "ticks",
//                           "level_changed_at_ms" (the start of the 10 ms step that first saw the
//                           level it has now; -1 before a change), "mode_now" (the mode, as an
//                           enum) and "pulse" (true in the step at 200 ms only). A level of 13
//                           is refused (the setter throws)
//   availability            an ECU that decides in its first steps which inputs and outputs it uses
//                           (as one that reads a configuration from its non-volatile memory): the
//                           parameter "nvm.profile" (bit i: "io.in<i>" and "io.out<i>" are used; 1 at
//                           first), the inputs "io.in0" and "io.in1", the outputs "io.out0" and "io.out1"
//                           (twice the input, in every step, used or not) and "nvm.decided" (true from
//                           its third 10 ms step on). The four io variables report their availability,
//                           Unknown at first; in its third step it sets them Active or Inactive by the
//                           profile
//   availability-silent     the same variables and steps without reporting the availability (declared
//                           without it, never set)
//   request                 declares the input "request" (a bool that always reads false; its setter
//                           counts every write, whatever its value) and the output "requests" (the
//                           writes counted so far)
//   parallel-variables      declares inputs "X" (real), "Y" (real), "switch" (bool), "complete" (bool)
//                           and parameter "cal" (real) for parallel-scenario E2E tests
//   log-writes              with parallel-variables, appends "<ns>,<var>,<value>" rows stamped at
//                           the ECU step to "<name>.writes.csv" (lazily opened on first write)
//   reject-y-80             with parallel-variables, throws from the setter when Y == 80
//   reject-switch-true      with parallel-variables, throws from the setter when switch == true
//   step-ms <n>             overrides this ECU's step period to <n> ms (takes precedence over test-ecu-step-ms)
//   step-variables          declares outputs "first_step_ms", "last_step_ms", and "step_count",
//                           updated on every ECU step (independent of 10 ms periodic ticks)
//   wait-file-before-connect <file>  before connecting to SIL Kit (not for --describe), waits until <file> exists
//   exit-before-start <code>         after connecting to SIL Kit and before StartLifecycle (not for --describe),
//                                    exits at once with <code>
//   exit-on-file <file> <code>       after step 0, watches for <file> and calls std::_Exit(<code>) once it exists
//   exit-on-stop <code>              registers a runtime stop observer that calls std::_Exit(<code>) before
//                                    delivering SIL Kit Stop/Shutdown (exercises post-reap unconfirmed-Shutdown check)
//   clean-stop-on-file <file>        after step 0, watches for <file> and calls Peer::request_stop() once it exists
//   clean-stop-at-ms <t>             in its step at <t> ms, calls Peer::request_stop() (voluntary clean Shutdown)
//   mark-at-ms <t> <file>            in its step at <t> ms (before faults), writes "<t>\n" atomically to <file>
//   gate-at-ms <t> <in> <go>         in its step at <t> ms, writes "<t>\n" atomically to <in> and waits until <go> exists
//   glitch <t>              declares the output "healthy": true, but false in the one step of the ECU
//                           that begins at <t> ms (with a step of 1 ms, shorter than the 10 ms between
//                           two samples of an ECU that sends them as its code says)
//   sample-ms <n>           its code asks for a sample of its variables every <n> ms
//                           (Ecu::set_agent_options(); the first word of the behaviour)
//   diagnostic-query <network>   sends one fault-count query with the initial query_id
//   diagnostic-reply <network>   replies once, then replays that old answer for subsequent queries
//   talk <network>          has the raw CAN network <network> (the name in its code) and sends one frame
//                           there in every 10 ms step (may be given for several networks)
//   talk-id <network> <hex_id> [std|ext] [len]
//                           has the raw CAN network <network> and sends one frame with <hex_id>
//                           (optional 0x prefix), format std|ext (default std if <= 0x7FF else ext),
//                           and payload length 0..8 (default 8) carrying a monotonic 1-based
//                           little-endian sequence number in every 10 ms step
//   can-bitrate <network> <bps>
//                           sets RawChannelOptions::port_bitrate to <bps> (> 0) for <network>
//                           (calls SetBaudRate() at CommunicationReady)
//   hear <network>          has the raw CAN network <network> and writes "<name>.heard" in its working
//                           directory when the first frame arrives there
//   hear-count <network>    has the raw CAN network <network> and exposes output "heard_frames" counting
//                           each received CAN frame
//   hear-log <network> <file>
//                           has the raw CAN network <network> and atomically writes received frames as
//                           "<timestamp_ns>,0x<hex_id>,<std|ext>,<len>,<seq>" lines to <file>
//   hear-wall-log <network> <file>
//                           like hear-log, prefixed with steady_clock nanoseconds:
//                           "<wall_ns>,<timestamp_ns>,0x<hex_id>,<std|ext>,<len>,<seq>"
//   j1939 <network> <address>  has the J1939 network <network> (the name in its code) with one node at
//                           <address> (decimal, no NAME), which sends one message (PGN 0xFF20, to all)
//                           in every 10 ms step (may be given for several networks)
//   j1939name <network> <address> <identity number>  the same with a node that has a NAME (Manufacturer
//                           Code 0x7F0, not arbitrary address capable, the other fields 0): it claims
//                           its address, so two of them with the same values are a name-conflict
// With the file "test-ecu-old" in its working directory, the participants it names (words separated
// by spaces) are executables of a vehicle-sil before --map-network: their --describe has no
// "features" (and the raw CAN network "OLD_CAN"), and started for a run they write
// "<name>.started" and end with exit code 4, as for an argument they do not know.
// With the file "test-ecu-own-sample-period" in its working directory, the ECUs started there do
// not follow --sample-every-step (the argument is taken away before ecu_main sees it; their
// --describe still says that they take it): an executable whose control agent is not ecu_main's.
// With the file "test-ecu-no-control" in its working directory, the ECUs started there run with
// --no-control (their --describe still has the variables): an executable that describes
// variables and never offers them.
// With the file "test-ecu-no-variables" in its working directory, the --describe of every test ECU
// there has no variables at all and offers its control agent (wire version 2): an executable
// that is not built with ecu_main, whose ECUs always have the built-in variables.
#include "spawn_sleeper.hpp"
#include "topics.hpp"

#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/control_silkit/agent_transport.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/peer/peer.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/simulation/ecu_main.hpp"

#include <silkit/services/pubsub/all.hpp>

#ifdef _WIN32
#include <shellapi.h>
#endif

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <random>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

using namespace std::chrono_literals;

namespace {

// What a stop request does: kStopDefault its default effect, -1 nothing (ignore-stop), else end
// the process with this code (stop-exit). A hang-after-end ECU sets it in its first step.
constexpr int kStopDefault = -2;
volatile std::sig_atomic_t g_stop_code = kStopDefault;
std::atomic<bool> g_clean_stop_exit_zero{false};
volatile const char g_test_binary_stamp[] = "VEHICLE_SIL_TEST_BINARY_STAMP_0";
volatile std::int64_t g_step_probe_sink = 0;

} // namespace

// Non-inlined C-linkage entry probe called at the beginning of TestEcu's first step when
// `step-variables` is active so native debuggers (e.g. GDB) can break cleanly before step 0 body.
extern "C"
#if defined(__GNUC__) || defined(__clang__)
__attribute__((noinline))
#endif
void vehicle_sil_test_ecu_step_entry(std::int64_t now_ms, std::int64_t u_value, std::int64_t step_count)
{
    g_step_probe_sink = now_ms + u_value + step_count;
}

namespace {

bool try_write_path_atomic(const std::filesystem::path& path, const std::string& content,
                           std::string* error_out = nullptr) noexcept
{
    try
    {
#ifdef _WIN32
        const unsigned long pid = static_cast<unsigned long>(GetCurrentProcessId());
#else
        const unsigned long pid = static_cast<unsigned long>(::getpid());
#endif
        static std::atomic<std::uint64_t> seq{0};
        std::filesystem::path tmp = path;
        tmp += ".tmp." + std::to_string(pid) + "." + std::to_string(++seq);
        bool wrote_ok = false;
        {
            std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
            if (out)
            {
                out.write(content.data(), static_cast<std::streamsize>(content.size()));
                out.flush();
                wrote_ok = static_cast<bool>(out);
            }
        }
        if (!wrote_ok)
        {
            std::error_code remove_ec;
            std::filesystem::remove(tmp, remove_ec);
            if (error_out != nullptr)
            {
                *error_out = "failed to write temp file for " + vehicle_sil::process::utf8_from_path(path);
            }
            return false;
        }
#ifdef _WIN32
        if (!::MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING))
        {
            const DWORD err = ::GetLastError();
            std::error_code remove_ec;
            std::filesystem::remove(tmp, remove_ec);
            if (error_out != nullptr)
            {
                *error_out = "MoveFileExW failed (err=" + std::to_string(err) + ") for " +
                             vehicle_sil::process::utf8_from_path(path);
            }
            return false;
        }
#else
        std::error_code rename_ec;
        std::filesystem::rename(tmp, path, rename_ec);
        if (rename_ec)
        {
            std::error_code remove_ec;
            std::filesystem::remove(tmp, remove_ec);
            if (error_out != nullptr)
            {
                *error_out = "rename failed (" + rename_ec.message() + ") for " +
                             vehicle_sil::process::utf8_from_path(path);
            }
            return false;
        }
#endif
        return true;
    }
    catch (const std::exception& e)
    {
        if (error_out != nullptr)
        {
            try
            {
                *error_out = e.what();
            }
            catch (...)
            {
            }
        }
        return false;
    }
    catch (...)
    {
        return false;
    }
}

void write_path_atomic(const std::filesystem::path& path, const std::string& content)
{
    std::string err;
    if (!try_write_path_atomic(path, content, &err))
    {
        throw std::runtime_error(err.empty()
                                     ? ("write_path_atomic failed for " + vehicle_sil::process::utf8_from_path(path))
                                     : err);
    }
}

std::vector<std::string> utf8_command_line_args(int argc, char** argv)
{
#ifdef _WIN32
    int wargc = 0;
    if (LPWSTR* const wargv = ::CommandLineToArgvW(::GetCommandLineW(), &wargc); wargv != nullptr)
    {
        std::vector<std::string> out;
        out.reserve(static_cast<std::size_t>(wargc));
        for (int i = 0; i < wargc; ++i)
        {
            const int len = ::WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, nullptr, 0, nullptr, nullptr);
            if (len > 1)
            {
                std::string s(static_cast<std::size_t>(len - 1), '\0');
                ::WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, s.data(), len - 1, nullptr, nullptr);
                out.push_back(std::move(s));
            }
            else
            {
                out.emplace_back();
            }
        }
        ::LocalFree(wargv);
        return out;
    }
#endif
    std::vector<std::string> out;
    out.reserve(static_cast<std::size_t>(argc > 0 ? argc : 0));
    for (int i = 0; i < argc; ++i)
    {
        out.emplace_back(argv[i] != nullptr ? argv[i] : "");
    }
    return out;
}

#ifdef _WIN32
BOOL WINAPI on_stop(DWORD event)
{
    const int code = g_stop_code;
    if ((event != CTRL_BREAK_EVENT && event != CTRL_C_EVENT) || code == kStopDefault)
    {
        return FALSE;
    }
    if (code >= 0)
    {
        TerminateProcess(GetCurrentProcess(), static_cast<UINT>(code));
    }
    return TRUE;
}
#else
extern "C" void on_stop(int signal)
{
    const int code = g_stop_code;
    if (code >= 0)
    {
        ::_exit(code);
    }
    if (code == kStopDefault)
    {
        std::signal(signal, SIG_DFL);
        std::raise(signal);
    }
}
#endif

bool wait_for_file(const std::string& path, const std::atomic<bool>* stop = nullptr)
{
    const auto deadline = std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(std::chrono::seconds(60));
    while (std::chrono::steady_clock::now() < deadline)
    {
        if (stop != nullptr && stop->load(std::memory_order_acquire))
        {
            return false;
        }
        std::error_code ec;
        if (std::filesystem::exists(path, ec) && !ec)
        {
            return true;
        }
        std::this_thread::sleep_for(5ms);
    }
    return false;
}

class CustomWireTransport
{
public:
    struct Options
    {
        bool drop_first_sample = false;
        bool wrong_wire_version = false;
    };

    CustomWireTransport(vehicle_sil::control::Agent& agent, vehicle_sil::ParticipantRuntime& runtime, Options opts) :
      wrong_wire_version_(opts.wrong_wire_version)
    {
        namespace pubsub = SilKit::Services::PubSub;
        namespace wire = vehicle_sil::control::wire;
        namespace topics = vehicle_sil::control_silkit::detail;

        agent.complete_schema();
        auto state = std::make_shared<State>();
        state->agent = &agent;
        state->drop_first_sample = opts.drop_first_sample;
        state->session = make_session(state.get());

        wire::Hello hello;
        hello.participant = runtime.name();
        hello.session = state->session;
        hello.virtual_time = runtime.uses_virtual_time();
        hello.step = runtime.uses_virtual_time() ? runtime.virtual_time_step() : vehicle_sil::SimDuration::zero();
        hello.sample_period = agent.options().sample_period;
        hello.max_pending = agent.options().max_pending;
        hello.schema = agent.schema();

        wire::Bytes hello_bytes;
        std::string why;
        if (!wire::encode_hello(hello, hello_bytes, why))
        {
            throw std::invalid_argument("CustomWireTransport: failed to encode hello: " + why);
        }
        if (opts.wrong_wire_version && hello_bytes.size() >= 6)
        {
            const auto bad_ver = static_cast<std::uint16_t>(wire::kVersion + 1);
            hello_bytes[4] = static_cast<std::uint8_t>(bad_ver & 0xFFu);
            hello_bytes[5] = static_cast<std::uint8_t>((bad_ver >> 8) & 0xFFu);
        }

        if (opts.wrong_wire_version)
        {
            agent.set_step_sink([](vehicle_sil::SimTime, const vehicle_sil::control::Snapshot*) {});
            auto& participant = runtime.participant();
            state->hello = participant.CreateDataPublisher(topics::kHelloTopic, topics::spec(topics::kHelloTopic), 1);
            state->hello->Publish(topics::span_of(hello_bytes));
            lease_ = std::make_unique<vehicle_sil::control::TransportLease>(agent);
            state_ = std::move(state);
            return;
        }

        agent.set_step_sink([state](vehicle_sil::SimTime now, const vehicle_sil::control::Snapshot* sample) {
            state->on_step(now, sample);
        });
        {
            const std::lock_guard lock(state->step_mutex);
            state->step_closed = true;
        }
        auto& participant = runtime.participant();
        state->hello = participant.CreateDataPublisher(topics::kHelloTopic, topics::spec(topics::kHelloTopic), 1);
        state->step = participant.CreateDataPublisher(topics::kStepTopic, topics::spec(topics::kStepTopic), 0);
        state->submitted =
            participant.CreateDataPublisher(topics::kSubmittedTopic, topics::spec(topics::kSubmittedTopic), 0);
        state->emit = [s = state.get()](const wire::Bytes& message) {
            s->step->Publish(topics::span_of(message));
        };
        {
            const std::lock_guard lock(state->command_mutex);
            state->command_closed = true;
        }
        participant.CreateDataSubscriber(topics::kCommandTopic,
                                         topics::command_spec(topics::command_group(runtime.name())),
                                         [state](pubsub::IDataSubscriber*, const pubsub::DataMessageEvent& event) {
                                             state->on_command(event.data);
                                         });
        state->hello->Publish(topics::span_of(hello_bytes));
        lease_ = std::make_unique<vehicle_sil::control::TransportLease>(agent);
        {
            const std::lock_guard lock(state->command_mutex);
            state->command_closed = false;
        }
        {
            const std::lock_guard lock(state->step_mutex);
            state->step_closed = false;
        }
        state_ = std::move(state);
    }

    ~CustomWireTransport()
    {
        if (!state_)
        {
            return;
        }
        if (wrong_wire_version_)
        {
            lease_.reset();
            return;
        }
        bool wait = false;
        {
            const std::lock_guard lock(state_->command_mutex);
            state_->command_closed = true;
            wait = state_->hub_heard;
        }
        {
            const std::lock_guard lock(state_->step_mutex);
            state_->step_closed = true;
            try
            {
                state_->publish(state_->last_step, nullptr, true);
            }
            catch (const std::exception&)
            {
                wait = false;
            }
        }
        if (wait)
        {
            std::unique_lock lock(state_->command_mutex);
            state_->last_word_answer.wait_for(lock, std::chrono::seconds(2),
                                              [this] { return state_->last_word_received; });
        }
        lease_.reset();
    }

    CustomWireTransport(const CustomWireTransport&) = delete;
    CustomWireTransport& operator=(const CustomWireTransport&) = delete;

private:
    static std::uint64_t make_session(const void* salt)
    {
        std::uint64_t x = 0;
        try
        {
            std::random_device device;
            x = (static_cast<std::uint64_t>(device()) << 32) ^ device();
        }
        catch (const std::exception&)
        {
        }
        const auto mix = [&x](std::uint64_t v) {
            x ^= v + 0x9E3779B97F4A7C15ULL + (x << 6) + (x >> 2);
            x *= 0xBF58476D1CE4E5B9ULL;
            x ^= x >> 31;
        };
        mix(static_cast<std::uint64_t>(std::chrono::steady_clock::now().time_since_epoch().count()));
        mix(reinterpret_cast<std::uintptr_t>(salt));
        return x != 0 ? x : 1;
    }

    struct State
    {
        vehicle_sil::control::Agent* agent = nullptr;
        bool drop_first_sample = false;
        std::uint64_t session = 0;
        SilKit::Services::PubSub::IDataPublisher* hello = nullptr;
        SilKit::Services::PubSub::IDataPublisher* step = nullptr;
        SilKit::Services::PubSub::IDataPublisher* submitted = nullptr;

        std::mutex step_mutex;
        bool step_closed = false;
        vehicle_sil::SimTime last_step{};
        std::vector<vehicle_sil::control::CommandResult> results;
        std::vector<vehicle_sil::control::Event> events;
        vehicle_sil::control::wire::Bytes step_bytes;
        std::function<void(const vehicle_sil::control::wire::Bytes&)> emit;

        std::mutex command_mutex;
        bool command_closed = false;
        bool hub_heard = false;
        bool last_word_received = false;
        std::condition_variable last_word_answer;
        vehicle_sil::control::wire::CommandMessage command;
        vehicle_sil::control::wire::Bytes submitted_bytes;

        void publish(vehicle_sil::SimTime now, const vehicle_sil::control::Snapshot* sample, bool final)
        {
            results.clear();
            events.clear();
            agent->drain_results(results);
            agent->drain_events(events);
            vehicle_sil::control::wire::encode_step(session, now, final, results, events, sample, nullptr,
                                                    vehicle_sil::control::wire::kMaxMessageBytes, step_bytes, emit);
        }

        void on_step(vehicle_sil::SimTime now, const vehicle_sil::control::Snapshot* sample)
        {
            const std::lock_guard lock(step_mutex);
            if (step_closed)
            {
                return;
            }
            last_step = now;
            const vehicle_sil::control::Snapshot* filtered =
                (drop_first_sample && sample != nullptr && sample->sequence == 1) ? nullptr : sample;
            publish(now, filtered, false);
        }

        void on_command(SilKit::Util::Span<const std::uint8_t> data)
        {
            namespace wire = vehicle_sil::control::wire;
            namespace topics = vehicle_sil::control_silkit::detail;
            const std::lock_guard lock(command_mutex);
            const std::span<const std::uint8_t> bytes(data.data(), data.size());
            const auto to = wire::addressed(bytes);
            if (command_closed)
            {
                if (to && to->kind == wire::Kind::LastWordReceived && to->session == session)
                {
                    last_word_received = true;
                    last_word_answer.notify_all();
                }
                return;
            }
            if (!to || to->kind == wire::Kind::Ready || to->session != session ||
                to->kind == wire::Kind::LastWordReceived)
            {
                return;
            }
            hub_heard = true;
            if (to->kind == wire::Kind::Probe)
            {
                wire::encode_session(wire::Kind::Ready, session, submitted_bytes);
                submitted->Publish(topics::span_of(submitted_bytes));
                return;
            }
            if (wire::decode_command(bytes, command))
            {
                return;
            }
            wire::SubmittedMessage answer;
            answer.session = session;
            answer.seq = command.command.seq;
            try
            {
                answer.result = agent->submit(std::move(command.command));
            }
            catch (const std::exception& e)
            {
                answer.result = vehicle_sil::control::SubmitResult{vehicle_sil::control::SubmitStatus::Invalid, e.what()};
            }
            wire::encode_submitted(answer, submitted_bytes);
            submitted->Publish(topics::span_of(submitted_bytes));
        }
    };

    bool wrong_wire_version_ = false;
    std::shared_ptr<State> state_;
    std::unique_ptr<vehicle_sil::control::TransportLease> lease_;
};

// Test-only exchange. A reply carries a correlation byte AND an explicit count.
// Replaying the first answer while withholding the next exercises a stale response
// on the correct bus, with the correct format and within the new query's deadline.
struct DiagnosticExchange
{
    std::int64_t query_id = 0;
    std::int64_t queries = 0;
    std::int64_t faults = -1;
    std::int64_t timed_out = 0;
    std::int64_t stale = 0;
    std::uint8_t first_id = 0;
    std::optional<vehicle_sil::SimTime> sent{};

    void reply(vehicle_sil::Ecu& ecu, vehicle_sil::can::RawChannel& channel)
    {
        ecu.output("received_query", &query_id);
        ecu.output("queries", &queries);
        channel.on_frame([this, &channel](const vehicle_sil::can::TimedFrame& rx) {
            const auto& f = rx.frame;
            if (f.format == vehicle_sil::can::IdFormat::Standard && f.id == 0x701 && f.length == 1)
            {
                query_id = f.data[0];
                if (++queries == 1)
                {
                    first_id = f.data[0];
                }
                static_cast<void>(channel.send(vehicle_sil::can::Frame::standard(0x709, {first_id, 0})));
            }
        });
    }

    void query(vehicle_sil::Ecu& ecu, vehicle_sil::can::RawChannel& channel)
    {
        ecu.input("query_id", &query_id);
        ecu.output("fault_count", &faults);
        ecu.output("timed_out", &timed_out);
        ecu.output("stale_replies", &stale);
        channel.on_frame([this](const vehicle_sil::can::TimedFrame& rx) {
            const auto& f = rx.frame;
            if (!sent || faults >= 0 || timed_out || rx.time < *sent || rx.time >= *sent + 100ms ||
                f.format != vehicle_sil::can::IdFormat::Standard || f.id != 0x709 || f.length != 2)
            {
                return;
            }
            if (f.data[0] != query_id)
            {
                ++stale;
                return;
            }
            faults = f.data[1];
        });
        ecu.on_step([this, &channel](vehicle_sil::SimTime now) {
            if (!sent)
            {
                sent = now;
                const auto id = static_cast<std::uint8_t>(query_id);
                static_cast<void>(channel.send(vehicle_sil::can::Frame::standard(0x701, {id})));
            }
            else if (faults < 0 && now >= *sent + 100ms)
            {
                timed_out = 1;
            }
        });
    }
};

class TestEcu
{
public:
    TestEcu(vehicle_sil::Ecu& ecu, bool for_run) :
      name_(ecu.describe().name), peer_(dynamic_cast<vehicle_sil::Peer*>(&ecu))
    {
        std::ifstream in(name_ + ".behaviour");
        std::string pending_word;
        auto read_word = [&](std::string& out) -> bool {
            if (!pending_word.empty())
            {
                out = std::move(pending_word);
                pending_word.clear();
                return true;
            }
            return static_cast<bool>(in >> out);
        };
        auto parse_hex_id = [](const std::string& text) -> std::uint64_t {
            std::size_t pos = 0;
            if (text.size() >= 2 && text[0] == '0' && (text[1] == 'x' || text[1] == 'X'))
            {
                pos = 2;
            }
            if (pos >= text.size())
            {
                throw std::invalid_argument("talk-id: invalid hex CAN id \"" + text + "\"");
            }
            std::uint64_t value = 0;
            for (; pos < text.size(); ++pos)
            {
                const char c = text[pos];
                std::uint64_t digit = 0;
                if (c >= '0' && c <= '9')
                {
                    digit = static_cast<std::uint64_t>(c - '0');
                }
                else if (c >= 'a' && c <= 'f')
                {
                    digit = static_cast<std::uint64_t>(10 + (c - 'a'));
                }
                else if (c >= 'A' && c <= 'F')
                {
                    digit = static_cast<std::uint64_t>(10 + (c - 'A'));
                }
                else
                {
                    throw std::invalid_argument("talk-id: invalid hex CAN id \"" + text + "\"");
                }
                if (value > (std::uint64_t{0xFFFF'FFFF'FFFF'FFFFULL} >> 4u))
                {
                    throw std::invalid_argument("talk-id: CAN id out of range \"" + text + "\"");
                }
                value = (value << 4u) | digit;
            }
            return value;
        };
        auto parse_u32_decimal = [](const std::string& text, const char* flag) -> std::uint32_t {
            if (text.empty())
            {
                throw std::invalid_argument(std::string(flag) + ": missing unsigned integer");
            }
            std::uint64_t value = 0;
            for (const char c : text)
            {
                if (c < '0' || c > '9')
                {
                    throw std::invalid_argument(std::string(flag) + ": invalid integer \"" + text + "\"");
                }
                value = value * 10u + static_cast<std::uint64_t>(c - '0');
                if (value > 0xFFFF'FFFFULL)
                {
                    throw std::invalid_argument(std::string(flag) + ": integer out of range \"" + text + "\"");
                }
            }
            return static_cast<std::uint32_t>(value);
        };
        std::vector<std::string> talk_nets;
        std::vector<std::string> hear_nets;
        std::vector<std::string> hear_count_nets;
        std::string word;
        while (read_word(word))
        {
            if (word == "pid")
            {
                pid_ = true;
            }
            else if (word == "dump-coop-env")
            {
                dump_coop_env_ = true;
            }
            else if (word == "exit-at-ms")
            {
                in >> exit_at_ >> exit_code_;
            }
            else if (word == "throw-at-ms")
            {
                in >> throw_at_;
            }
            else if (word == "hang-at-ms")
            {
                in >> hang_at_;
            }
            else if (word == "slow-ms")
            {
                in >> slow_;
            }
            else if (word == "slow-at-ms")
            {
                in >> slow_at_ >> slow_at_for_;
            }
            else if (word == "slow-first-step-ms")
            {
                in >> slow_first_step_ms_;
            }
            else if (word == "exit-after-wall-ms")
            {
                in >> exit_after_ >> exit_after_code_;
            }
            else if (word == "print")
            {
                std::string text;
                in >> text;
                std::printf("%s\n", text.c_str()); // no flush: stdout is a pipe, so it stays in the buffer
            }
            else if (word == "chatter")
            {
                in >> chatter_;
            }
            else if (word == "linger-ms")
            {
                in >> linger_;
            }
            else if (word == "hang-after-end")
            {
                hang_ = true;
            }
            else if (word == "stop-exit")
            {
                in >> stop_code_;
            }
            else if (word == "ignore-stop")
            {
                stop_code_ = -1;
            }
            else if (word == "grandchild")
            {
                in >> grandchild_;
            }
            else if (word == "detached-stdout-holder")
            {
                in >> detached_stdout_holder_;
                detached_stdout_holder_pipes_only_ = false;
            }
            else if (word == "detached-pipe-only-holder")
            {
                in >> detached_stdout_holder_;
                detached_stdout_holder_pipes_only_ = true;
            }
            else if (word == "variables")
            {
                ecu.input("level", &level_);
                ecu.input("gain", &gain_, {.parameter = true});
                ecu.output("gain_at_0", &gain_at_0_);
                ecu.output("ticks", &ticks_);
            }
            else if (word == "scenario-variables")
            {
                const std::vector<vehicle_sil::control::EnumItem> modes{{"off", 0}, {"on", 1}, {"auto", 2}};
                ecu.agent().input(
                    "level", [this] { return level_; },
                    [this](std::int64_t v) {
                        if (v == 13)
                        {
                            throw std::runtime_error("13 is not a level");
                        }
                        level_ = v;
                    },
                    {.min = 0.0, .max = 100.0});
                ecu.agent().input_enum("mode", &mode_, modes);
                ecu.input("gain", &gain_, {.parameter = true});
                ecu.output("gain_at_0", &gain_at_0_);
                ecu.output("ticks", &ticks_);
                ecu.output("level_changed_at_ms", &level_changed_at_);
                ecu.agent().output_enum("mode_now", [this] { return mode_; }, modes);
                ecu.output("pulse", &pulse_);
            }
            else if (word == "range-variables")
            {
                const std::vector<vehicle_sil::control::EnumItem> gears{{"D", 1}, {"R", 2}};
                ecu.input("big", &big_, {.max = 9007199254740992.0});
                ecu.input("neg", &neg_, {.min = -9007199254740992.0});
                ecu.agent().input_enum("gear", &gear_, gears, {.max = 1.0});
                ecu.agent().input(
                    "u", [this] { return u_; },
                    [this](std::int64_t v) {
                        u_ = v;
                        ++u_writes_;
                        if (!u_setter_marker_.empty())
                        {
                            write_path_atomic(vehicle_sil::process::path_from_utf8(u_setter_marker_),
                                              std::to_string(u_writes_) + "\n");
                        }
                    });
                ecu.input("cap", &cap_, {.min = 0.0, .max = 100.0});
                ecu.output("u_writes", &u_writes_);
            }
            else if (word == "u-setter-marker")
            {
                in >> u_setter_marker_;
            }
            else if (word == "u-init")
            {
                in >> u_;
            }
            else if (word == "sample-ms")
            {
                long long period = 0;
                in >> period;
                ecu.set_agent_options({.sample_period = std::chrono::milliseconds(period)});
            }
            else if (word == "glitch")
            {
                in >> glitch_at_;
                ecu.output("healthy", &healthy_);
                ecu.on_step([this](vehicle_sil::SimTime now) {
                    healthy_ = std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count() != glitch_at_;
                });
            }
            else if (word == "diagnostic-query" || word == "diagnostic-reply")
            {
                std::string network;
                in >> network;
                auto& channel = *can_channel(ecu, network);
                if (word == "diagnostic-query")
                {
                    diagnostic_.query(ecu, channel);
                }
                else
                {
                    diagnostic_.reply(ecu, channel);
                }
            }
            else if (word == "talk")
            {
                std::string network;
                in >> network;
                talk_nets.push_back(std::move(network));
            }
            else if (word == "talk-id")
            {
                std::string network;
                std::string id_text;
                if (!(in >> network >> id_text))
                {
                    throw std::invalid_argument("talk-id: expected <network> <hex_id> [std|ext] [len]");
                }
                const std::uint64_t raw_id = parse_hex_id(id_text);
                bool has_format = false;
                vehicle_sil::can::IdFormat format = raw_id <= vehicle_sil::can::kMaxStandardId
                                                        ? vehicle_sil::can::IdFormat::Standard
                                                        : vehicle_sil::can::IdFormat::Extended;
                std::uint8_t length = static_cast<std::uint8_t>(vehicle_sil::can::kMaxPayload);
                std::string opt;
                if (in >> opt)
                {
                    if (opt == "std")
                    {
                        format = vehicle_sil::can::IdFormat::Standard;
                        has_format = true;
                    }
                    else if (opt == "ext")
                    {
                        format = vehicle_sil::can::IdFormat::Extended;
                        has_format = true;
                    }
                    else if (opt.size() == 1 && opt[0] >= '0' && opt[0] <= '8')
                    {
                        length = static_cast<std::uint8_t>(opt[0] - '0');
                        opt.clear();
                    }
                    else
                    {
                        pending_word = std::move(opt);
                    }
                }
                if (has_format && pending_word.empty() && (in >> opt))
                {
                    if (opt.size() == 1 && opt[0] >= '0' && opt[0] <= '8')
                    {
                        length = static_cast<std::uint8_t>(opt[0] - '0');
                    }
                    else
                    {
                        pending_word = std::move(opt);
                    }
                }
                const std::uint32_t max_id = format == vehicle_sil::can::IdFormat::Extended
                                                 ? vehicle_sil::can::kMaxExtendedId
                                                 : vehicle_sil::can::kMaxStandardId;
                if (raw_id > max_id)
                {
                    throw std::invalid_argument("talk-id: CAN id out of range for format: " + id_text);
                }
                talk_ids_.push_back(TalkIdSpec{.network = std::move(network),
                                               .id = static_cast<std::uint32_t>(raw_id),
                                               .format = format,
                                               .length = length});
            }
            else if (word == "can-bitrate")
            {
                std::string network;
                std::string bps_text;
                if (!(in >> network >> bps_text))
                {
                    throw std::invalid_argument("can-bitrate: expected <network> <bps>");
                }
                const std::uint32_t bps = parse_u32_decimal(bps_text, "can-bitrate");
                if (bps == 0)
                {
                    throw std::invalid_argument("can-bitrate: bitrate must be > 0");
                }
                can_bitrates_[std::move(network)] = bps;
            }
            else if (word == "j1939")
            {
                std::string network;
                int address = 0;
                in >> network >> address;
                nodes_.push_back(&ecu.j1939(network).add_node({.address = static_cast<std::uint8_t>(address)}));
            }
            else if (word == "j1939name")
            {
                std::string network;
                int address = 0;
                std::uint32_t identity = 0;
                in >> network >> address >> identity;
                vehicle_sil::j1939::Name name;
                name.set_manufacturer_code(0x7F0).set_identity_number(identity);
                nodes_.push_back(&ecu.j1939(network).add_node({.address = static_cast<std::uint8_t>(address), .name = name}));
            }
            else if (word == "hear")
            {
                std::string network;
                in >> network;
                hear_nets.push_back(std::move(network));
            }
            else if (word == "hear-count")
            {
                std::string network;
                in >> network;
                ecu.output("heard_frames", &heard_frames_);
                hear_count_nets.push_back(std::move(network));
            }
            else if (word == "hear-log" || word == "hear-wall-log")
            {
                const bool include_wall_ns = word == "hear-wall-log";
                std::string network;
                std::string file;
                if (!(in >> network >> file))
                {
                    throw std::invalid_argument(word + ": expected <network> <file>");
                }
                hear_logs_.push_back(std::make_unique<HearLogSpec>(HearLogSpec{.network = std::move(network),
                                                                               .file = std::move(file),
                                                                               .include_wall_ns = include_wall_ns}));
            }
            else if (word == "availability" || word == "availability-silent")
            {
                nvm_report_ = word == "availability";
                const std::optional<vehicle_sil::control::Availability> declared =
                    nvm_report_ ? std::optional(vehicle_sil::control::Availability::Unknown) : std::nullopt;
                ecu.input("nvm.profile", &nvm_profile_, {.parameter = true});
                for (std::size_t i = 0; i < nvm_in_.size(); ++i)
                {
                    ecu.input("io.in" + std::to_string(i), &nvm_in_[i], {.availability = declared});
                    ecu.output("io.out" + std::to_string(i), &nvm_out_[i], {.availability = declared});
                }
                ecu.output("nvm.decided", &nvm_decided_);
                ecu.every(10ms, [this, &ecu](vehicle_sil::SimTime) { nvm_step(ecu); });
            }
            else if (word == "availability-pulse" || word == "availability-pulse-silent")
            {
                pulse_report_ = word == "availability-pulse";
                const std::optional<vehicle_sil::control::Availability> declared =
                    pulse_report_ ? std::optional(vehicle_sil::control::Availability::Unknown) : std::nullopt;
                vehicle_sil::control::AgentOptions opts;
                opts.sample_period = 100ms;
                ecu.set_agent_options(opts);
                ecu.output("x", &pulse_x_, {.availability = declared});
                ecu.every(10ms, [this, &ecu](vehicle_sil::SimTime now) {
                    const long long ms = vehicle_sil::to_ns(now) / 1'000'000;
                    if (ms == 30)
                    {
                        pulse_x_ = 0.0;
                        if (pulse_report_)
                        {
                            ecu.set_availability("x", vehicle_sil::control::Availability::Active);
                        }
                    }
                    else if (ms == 40)
                    {
                        pulse_x_ = 0.8;
                    }
                    else if (ms == 60 && pulse_report_)
                    {
                        ecu.set_availability("x", vehicle_sil::control::Availability::Inactive);
                    }
                });
            }
            else if (word == "aux-lever")
            {
                in >> aux_mode_;
                ecu.input("raw_lever", &aux_lever_,
                          {.min = 0.0, .max = 1.0, .availability = vehicle_sil::control::Availability::Unknown});
                ecu.output("aux.valve_cmd", &aux_valve_,
                           {.min = 0.0, .max = 1000.0, .availability = vehicle_sil::control::Availability::Unknown});
                ecu.every(10ms, [this, &ecu](vehicle_sil::SimTime now) {
                    const long long ms = vehicle_sil::to_ns(now) / 1'000'000;
                    if (aux_mode_ == "fitted")
                    {
                        if (ms == 120)
                        {
                            ecu.set_availability("raw_lever", vehicle_sil::control::Availability::Active);
                            ecu.set_availability("aux.valve_cmd", vehicle_sil::control::Availability::Active);
                        }
                        aux_valve_ = (ms >= 120 && aux_lever_ >= 0.5) ? 500.0 : 0.0;
                    }
                    else if (aux_mode_ == "unfitted" || aux_mode_ == "unfitted-stuck-active")
                    {
                        if (ms == 80)
                        {
                            ecu.set_availability("raw_lever", vehicle_sil::control::Availability::Inactive);
                            ecu.set_availability("aux.valve_cmd", vehicle_sil::control::Availability::Inactive);
                        }
                        if (aux_mode_ == "unfitted-stuck-active" && ms == 150)
                        {
                            ecu.set_availability("raw_lever", vehicle_sil::control::Availability::Active);
                        }
                        aux_valve_ = 0.0;
                    }
                });
            }
            else if (word == "request")
            {
                ecu.input("request", [] { return false; }, [this](bool) { ++requests_; });
                ecu.output("requests", &requests_);
            }
            else if (word == "parallel-variables")
            {
                parallel_vars_ = true;
                register_parallel_input(ecu, "X", px_);
                register_parallel_input(ecu, "Y", py_);
                register_parallel_input(ecu, "switch", pswitch_);
                register_parallel_input(ecu, "complete", pcomplete_);
                ecu.agent().input("cal", &pcal_, {.parameter = true});
            }
            else if (word == "log-writes")
            {
                log_writes_ = true;
            }
            else if (word == "reject-y-80")
            {
                reject_y_80_ = true;
            }
            else if (word == "reject-switch-true")
            {
                reject_switch_true_ = true;
            }
            else if (word == "step-ms")
            {
                long long ignored = 0;
                in >> ignored;
            }
            else if (word == "step-variables")
            {
                step_variables_ = true;
            }
            else if (word == "wait-file-before-connect")
            {
                std::string ignored;
                in >> ignored;
            }
            else if (word == "exit-before-start")
            {
                int code = 0;
                in >> code;
                exit_before_start_ = code;
            }
            else if (word == "exit-on-file")
            {
                in >> exit_on_file_ >> exit_on_file_code_;
            }
            else if (word == "exit-on-file-before-start")
            {
                in >> exit_before_start_file_ >> exit_before_start_file_code_;
            }
            else if (word == "stall-in-comm-ready")
            {
                stall_in_comm_ready_ = true;
            }
            else if (word == "drop-control-on-file")
            {
                in >> drop_control_on_file_ >> drop_control_done_file_;
            }
            else if (word == "drop-first-sample")
            {
                drop_first_sample_ = true;
            }
            else if (word == "wrong-wire-version")
            {
                wrong_wire_version_ = true;
            }
            else if (word == "exit-on-stop")
            {
                int code = 0;
                in >> code;
                exit_on_stop_ = code;
            }
            else if (word == "clean-stop-on-file")
            {
                in >> clean_stop_on_file_;
            }
            else if (word == "clean-exit0-on-file")
            {
                in >> clean_stop_on_file_;
                clean_stop_exit_zero_ = true;
            }
            else if (word == "clean-stop-at-ms")
            {
                in >> clean_stop_at_;
            }
            else if (word == "mark-at-ms")
            {
                in >> mark_at_ >> mark_file_;
            }
            else if (word == "gate-at-ms")
            {
                in >> gate_at_ >> gate_entered_file_ >> gate_release_file_;
            }
        }
        for (const std::string& network : talk_nets)
        {
            talk_.push_back(can_channel(ecu, network));
        }
        for (TalkIdSpec& spec : talk_ids_)
        {
            spec.channel = can_channel(ecu, spec.network);
        }
        for (const std::string& network : hear_nets)
        {
            can_channel(ecu, network)->on_frame([this](const vehicle_sil::can::TimedFrame&) {
                if (!heard_)
                {
                    heard_ = true;
                    vehicle_sil::test::write_text_atomic(name_ + ".heard", "heard\n");
                }
            });
        }
        for (const std::string& network : hear_count_nets)
        {
            can_channel(ecu, network)->on_frame([this](const vehicle_sil::can::TimedFrame&) { ++heard_frames_; });
        }
        for (const std::unique_ptr<HearLogSpec>& spec : hear_logs_)
        {
            HearLogSpec* const spec_ptr = spec.get();
            can_channel(ecu, spec_ptr->network)->on_frame([spec_ptr](const vehicle_sil::can::TimedFrame& tf) {
                std::uint64_t seq = 0;
                const std::size_t n = std::min<std::size_t>(tf.frame.length, vehicle_sil::can::kMaxPayload);
                for (std::size_t i = 0; i < n; ++i)
                {
                    seq |= static_cast<std::uint64_t>(tf.frame.data[i]) << (8u * i);
                }
                char buf[128];
                int written = 0;
                if (spec_ptr->include_wall_ns)
                {
                    const auto wall_ns = std::chrono::duration_cast<std::chrono::nanoseconds>(
                                             std::chrono::steady_clock::now().time_since_epoch())
                                             .count();
                    written = std::snprintf(
                        buf, sizeof(buf), "%lld,%lld,0x%x,%s,%u,%llu\n",
                        static_cast<long long>(wall_ns),
                        static_cast<long long>(vehicle_sil::to_ns(tf.time)),
                        static_cast<unsigned>(tf.frame.id),
                        tf.frame.format == vehicle_sil::can::IdFormat::Extended ? "ext" : "std",
                        static_cast<unsigned>(tf.frame.length),
                        static_cast<unsigned long long>(seq));
                }
                else
                {
                    written = std::snprintf(
                        buf, sizeof(buf), "%lld,0x%x,%s,%u,%llu\n",
                        static_cast<long long>(vehicle_sil::to_ns(tf.time)),
                        static_cast<unsigned>(tf.frame.id),
                        tf.frame.format == vehicle_sil::can::IdFormat::Extended ? "ext" : "std",
                        static_cast<unsigned>(tf.frame.length),
                        static_cast<unsigned long long>(seq));
                }
                if (written > 0)
                {
                    const std::size_t count =
                        std::min<std::size_t>(static_cast<std::size_t>(written), sizeof(buf) - 1);
                    spec_ptr->content.append(buf, count);
                    spec_ptr->dirty = true;
                }
            });
        }
        if (slow_first_step_ms_ > 0)
        {
            ecu.on_step([this](vehicle_sil::SimTime) {
                if (!first_step_slowed_)
                {
                    first_step_slowed_ = true;
                    std::this_thread::sleep_for(std::chrono::milliseconds(slow_first_step_ms_));
                }
            });
        }
        if (!hear_logs_.empty())
        {
            ecu.on_step([this](vehicle_sil::SimTime) { flush_hear_logs(/*final_flush=*/false); });
        }
        if (dump_coop_env_)
        {
            const char* const v = std::getenv("VEHICLE_SIL_COOPERATIVE_STOP_STDIN");
            vehicle_sil::test::write_text_atomic(name_ + ".coop-env",
                                                 v == nullptr ? std::string("unset\n") : std::string(v) + "\n");
        }
        if (mark_at_ >= 0 && !mark_file_.empty())
        {
            ecu.on_step([this](vehicle_sil::SimTime now) {
                const long long ms =
                    std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count();
                if (ms == mark_at_)
                {
                    vehicle_sil::test::write_text_atomic(mark_file_, std::to_string(ms) + "\n");
                }
            });
        }
        if (gate_at_ >= 0 && !gate_entered_file_.empty() && !gate_release_file_.empty())
        {
            ecu.on_step([this](vehicle_sil::SimTime now) {
                const long long ms =
                    std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count();
                if (ms == gate_at_)
                {
                    vehicle_sil::test::write_text_atomic(gate_entered_file_, std::to_string(ms) + "\n");
                    static_cast<void>(wait_for_file(gate_release_file_));
                }
            });
        }
        if (step_variables_)
        {
            ecu.output("first_step_ms", &first_step_ms_);
            ecu.output("last_step_ms", &last_step_ms_);
            ecu.output("step_count", &step_count_);
            ecu.on_step([this](vehicle_sil::SimTime now) {
                const std::int64_t ms =
                    std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count();
                vehicle_sil_test_ecu_step_entry(ms, u_, step_count_);
                if (first_step_ms_ < 0)
                {
                    first_step_ms_ = ms;
                }
                last_step_ms_ = ms;
                ++step_count_;
            });
        }
        if (for_run && exit_before_start_)
        {
            std::_Exit(*exit_before_start_);
        }
        if (for_run && (!exit_before_start_file_.empty() || !exit_on_file_.empty() ||
                        !drop_control_on_file_.empty() || !clean_stop_on_file_.empty() ||
                        drop_first_sample_ || wrong_wire_version_))
        {
            // Peer destroys step callbacks after Peer::stop() and before runtime_ and agent_,
            // whereas emplaced objects (TestEcu) are destroyed last. Anchoring watcher teardown
            // here joins all watcher threads and releases custom/own transports while
            // ParticipantRuntime and EcuAgent are still alive.
            ecu.on_step([shutdown = std::make_shared<WatcherShutdown>(watchers_)](vehicle_sil::SimTime) {});
        }
        if (for_run && !exit_before_start_file_.empty())
        {
            watchers_->pre_start_exit_watcher = std::thread(
                [file = exit_before_start_file_, code = exit_before_start_file_code_, watchers = watchers_] {
                    if (wait_for_file(file, &watchers->stop_watchers))
                    {
                        std::_Exit(code);
                    }
                });
        }
        if (for_run && !drop_control_on_file_.empty() && peer_ != nullptr)
        {
            if (vehicle_sil::control::Agent* agent = peer_->find_agent();
                agent != nullptr && agent->transports() == 0)
            {
                vehicle_sil::control_silkit::AgentTransportOptions transport_opts;
                transport_opts.step = peer_->runtime().virtual_time_step();
                watchers_->own_control.emplace(*agent, peer_->runtime(), transport_opts);
            }
        }
        if (for_run && (drop_first_sample_ || wrong_wire_version_) && peer_ != nullptr)
        {
            if (vehicle_sil::control::Agent* agent = peer_->find_agent();
                agent != nullptr && agent->transports() == 0)
            {
                watchers_->custom_wire.emplace(
                    *agent, peer_->runtime(),
                    CustomWireTransport::Options{.drop_first_sample = drop_first_sample_,
                                                 .wrong_wire_version = wrong_wire_version_});
            }
        }
        if (for_run && exit_on_stop_ && peer_ != nullptr)
        {
            peer_->runtime().set_stop_observer([code = *exit_on_stop_] { std::_Exit(code); });
        }
        if (for_run && stall_in_comm_ready_ && peer_ != nullptr)
        {
            // Keep this participant in CommunicationInitialized even after the controller releases
            // ReadyToRun so post-hold start_timeout_ms can be tested cross-platform.
            peer_->runtime().set_communication_ready_handler_async([] {});
        }
        if (parallel_vars_ && log_writes_)
        {
            ecu.on_step([this](vehicle_sil::SimTime now) { flush_write_log(now); });
        }
        // Not in the constructor: --describe constructs the ECU too, and must start nothing.
        ecu.at(vehicle_sil::SimTime{}, [this](vehicle_sil::SimTime) {
            ran_ = true;
            if (hang_)
            {
                g_stop_code = stop_code_;
            }
            gain_at_0_ = gain_;
            if (pid_)
            {
#ifdef _WIN32
                const std::string pid_text = std::to_string(GetCurrentProcessId());
#else
                const std::string pid_text = std::to_string(::getpid());
#endif
                vehicle_sil::test::write_text_atomic(name_ + ".pid", pid_text);
            }
            if (!grandchild_.empty())
            {
                vehicle_sil::test::spawn_sleeper(grandchild_, name_ + "-grandchild.pid");
                // Before the run goes on: as fast as possible, the simulation (and with it this
                // process) may end before a slow start of the new process got to write its file.
                if (!vehicle_sil::test::pid_written(name_ + "-grandchild.pid", std::chrono::seconds(30)))
                {
                    std::fprintf(stderr, "test ECU: the process it started did not write %s-grandchild.pid within %lld ms\n",
                                 name_.c_str(),
                                 static_cast<long long>(vehicle_sil::test::scaled_timeout(std::chrono::seconds(30)).count()));
                }
            }
#ifndef _WIN32
            if (!detached_stdout_holder_.empty())
            {
                const std::string holder_pid_file = name_ + "-stdout-holder.pid";
                const pid_t child = ::fork();
                if (child == 0)
                {
                    static_cast<void>(::setsid());
                    if (detached_stdout_holder_pipes_only_)
                    {
                        static_cast<void>(::close(0));
                        long max_fd = ::sysconf(_SC_OPEN_MAX);
                        if (max_fd < 0 || max_fd > 65536)
                        {
                            max_fd = 4096;
                        }
                        for (int fd = 3; fd < static_cast<int>(max_fd); ++fd)
                        {
                            static_cast<void>(::close(fd));
                        }
                    }
                    ::execl(detached_stdout_holder_.c_str(), detached_stdout_holder_.c_str(),
                            "--pid-file", holder_pid_file.c_str(), "--sleep-ms", "600000",
                            static_cast<char*>(nullptr));
                    ::_exit(127);
                }
                if (child > 0 && !vehicle_sil::test::pid_written(holder_pid_file, std::chrono::seconds(30)))
                {
                    std::fprintf(stderr, "test ECU: detached stdout holder did not write %s\n", holder_pid_file.c_str());
                }
            }
#endif
            if (exit_after_ >= 0)
            {
                std::thread([after = exit_after_, code = exit_after_code_] {
                    std::this_thread::sleep_for(std::chrono::milliseconds(after));
                    std::_Exit(code);
                }).detach();
            }
            if (!exit_on_file_.empty())
            {
                watchers_->exit_watcher =
                    std::thread([file = exit_on_file_, code = exit_on_file_code_, watchers = watchers_] {
                        if (wait_for_file(file, &watchers->stop_watchers))
                        {
                            std::_Exit(code);
                        }
                    });
            }
            if (!drop_control_on_file_.empty() && watchers_->own_control.has_value())
            {
                watchers_->control_drop_watcher = std::thread(
                    [file = drop_control_on_file_, done_file = drop_control_done_file_, watchers = watchers_] {
                        if (wait_for_file(file, &watchers->stop_watchers))
                        {
                            {
                                const std::lock_guard lock(watchers->own_control_mu);
                                watchers->own_control.reset();
                            }
                            if (!done_file.empty())
                            {
                                write_path_atomic(vehicle_sil::process::path_from_utf8(done_file), "dropped\n");
                            }
                        }
                    });
            }
            if (!clean_stop_on_file_.empty() && peer_ != nullptr)
            {
                vehicle_sil::ParticipantRuntime* const runtime = &peer_->runtime();
                watchers_->clean_stop_watcher = std::thread(
                    [file = clean_stop_on_file_, exit_zero = clean_stop_exit_zero_, runtime, watchers = watchers_] {
                        if (wait_for_file(file, &watchers->stop_watchers))
                        {
                            if (exit_zero)
                            {
                                g_clean_stop_exit_zero.store(true, std::memory_order_release);
                            }
                            runtime->request_stop("test clean stop");
                        }
                    });
            }
        });
        ecu.every(10ms, [this](vehicle_sil::SimTime now) {
            ++ticks_;
            for (vehicle_sil::can::RawChannel* channel : talk_)
            {
                vehicle_sil::can::Frame frame;
                frame.id = 0x18FF0001;
                frame.length = 1;
                frame.data[0] = static_cast<std::uint8_t>(ticks_);
                static_cast<void>(channel->send(frame));
            }
            for (TalkIdSpec& spec : talk_ids_)
            {
                vehicle_sil::can::Frame frame;
                frame.id = spec.id;
                frame.format = spec.format;
                frame.length = spec.length;
                const std::uint64_t seq = ++spec.seq;
                const std::size_t n = std::min<std::size_t>(spec.length, vehicle_sil::can::kMaxPayload);
                for (std::size_t i = 0; i < n; ++i)
                {
                    frame.data[i] = static_cast<std::uint8_t>((seq >> (8u * i)) & 0xFFu);
                }
                static_cast<void>(spec.channel->send(frame));
            }
            for (vehicle_sil::j1939::Node* node : nodes_)
            {
                const std::array<std::uint8_t, 1> data{static_cast<std::uint8_t>(ticks_)};
                static_cast<void>(node->send(vehicle_sil::j1939::Pgn{0xFF20}, data));
            }
            const long long ms = std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count();
            if (level_ != last_level_)
            {
                last_level_ = level_;
                level_changed_at_ = ms;
            }
            pulse_ = ms == 200;
            if (slow_ > 0)
            {
                std::this_thread::sleep_for(std::chrono::milliseconds(slow_));
            }
            if (ms == slow_at_)
            {
                std::this_thread::sleep_for(std::chrono::milliseconds(slow_at_for_));
            }
            for (int i = 0; i < chatter_; ++i)
            {
                std::printf("chatter %lld.%d %s\n", ms, i, std::string(80, 'x').c_str());
            }
            if (chatter_ > 0)
            {
                std::fflush(stdout);
            }
            if (ms == exit_at_)
            {
                std::_Exit(exit_code_);
            }
            if (ms == clean_stop_at_ && peer_ != nullptr)
            {
                peer_->request_stop("test voluntary clean stop at " + std::to_string(ms) + " ms");
            }
            while (ms == hang_at_)
            {
                std::this_thread::sleep_for(1s);
            }
            if (ms == throw_at_)
            {
                throw std::runtime_error("the test ECU fails at " + std::to_string(ms) + " ms, as its behaviour says");
            }
        });
    }
    TestEcu(const TestEcu&) = delete;
    TestEcu& operator=(const TestEcu&) = delete;

    ~TestEcu()
    {
        watchers_->shutdown();
        try
        {
            flush_hear_logs(/*final_flush=*/true);
        }
        catch (...)
        {
        }
        if (ran_ && linger_ > 0)
        {
            std::this_thread::sleep_for(std::chrono::milliseconds(linger_));
        }
        if (!hang_ || !ran_)
        {
            return; // also --describe constructs and destroys it
        }
#ifdef _WIN32
        const std::string pid_text = std::to_string(GetCurrentProcessId());
#else
        const std::string pid_text = std::to_string(::getpid());
#endif
        vehicle_sil::test::write_text_atomic(name_ + ".hanging", pid_text);
        while (true)
        {
            std::this_thread::sleep_for(1s);
        }
    }

private:
    /// One step of the availability ECU: the configuration is decided in the third step.
    void nvm_step(vehicle_sil::Ecu& ecu)
    {
        for (std::size_t i = 0; i < nvm_in_.size(); ++i)
        {
            nvm_out_[i] = nvm_in_[i] * 2;
        }
        if (++nvm_steps_ != 3)
        {
            return;
        }
        nvm_decided_ = true;
        for (std::size_t i = 0; nvm_report_ && i < nvm_in_.size(); ++i)
        {
            const auto state = ((nvm_profile_ >> i) & 1) != 0 ? vehicle_sil::control::Availability::Active
                                                             : vehicle_sil::control::Availability::Inactive;
            ecu.set_availability("io.in" + std::to_string(i), state);
            ecu.set_availability("io.out" + std::to_string(i), state);
        }
    }

    template <class T>
    void register_parallel_input(vehicle_sil::Ecu& ecu, std::string var, T& slot)
    {
        ecu.agent().input(
            var, [&slot] { return slot; },
            [this, &slot, var](T value) {
                if constexpr (std::is_same_v<T, double>)
                {
                    if (var == "Y" && value == 80.0 && reject_y_80_)
                    {
                        throw std::runtime_error("injected Y=80 setter failure");
                    }
                }
                if constexpr (std::is_same_v<T, bool>)
                {
                    if (var == "switch" && value && reject_switch_true_)
                    {
                        throw std::runtime_error("injected switch setter failure");
                    }
                }
                slot = value;
                if (log_writes_)
                {
                    std::ostringstream oss;
                    if constexpr (std::is_same_v<T, bool>)
                    {
                        oss << var << ',' << (value ? "1" : "0");
                    }
                    else
                    {
                        oss << var << ',' << std::setprecision(15) << value;
                    }
                    pending_writes_.push_back(oss.str());
                }
            });
    }

    void flush_write_log(vehicle_sil::SimTime now)
    {
        if (pending_writes_.empty())
        {
            return;
        }
        if (!write_log_.is_open())
        {
            write_log_.open(name_ + ".writes.csv", std::ios::app);
        }
        const auto ns = vehicle_sil::to_ns(now);
        for (const std::string& row : pending_writes_)
        {
            write_log_ << ns << ',' << row << '\n';
        }
        write_log_.flush();
        pending_writes_.clear();
    }

    struct WatcherResources
    {
        std::atomic<bool> stop_watchers{false};
        std::thread pre_start_exit_watcher;
        std::thread exit_watcher;
        std::thread control_drop_watcher;
        std::thread clean_stop_watcher;
        std::mutex own_control_mu;
        std::optional<vehicle_sil::control_silkit::AgentTransport> own_control;
        std::optional<CustomWireTransport> custom_wire;

        void shutdown() noexcept
        {
            stop_watchers.store(true, std::memory_order_release);
            if (pre_start_exit_watcher.joinable())
            {
                pre_start_exit_watcher.join();
            }
            if (exit_watcher.joinable())
            {
                exit_watcher.join();
            }
            if (control_drop_watcher.joinable())
            {
                control_drop_watcher.join();
            }
            if (clean_stop_watcher.joinable())
            {
                clean_stop_watcher.join();
            }
            const std::lock_guard lock(own_control_mu);
            own_control.reset();
            custom_wire.reset();
        }

        ~WatcherResources()
        {
            shutdown();
        }
    };

    struct WatcherShutdown
    {
        std::shared_ptr<WatcherResources> resources;

        ~WatcherShutdown()
        {
            if (resources)
            {
                resources->shutdown();
            }
        }
    };

    std::string name_;
    vehicle_sil::Peer* peer_ = nullptr;
    bool pid_ = false;
    bool dump_coop_env_ = false;
    bool step_variables_ = false;
    std::int64_t first_step_ms_ = -1;
    std::int64_t last_step_ms_ = -1;
    std::int64_t step_count_ = 0;
    std::optional<int> exit_before_start_;
    std::optional<int> exit_on_stop_;
    std::string exit_on_file_;
    int exit_on_file_code_ = 0;
    std::string exit_before_start_file_;
    int exit_before_start_file_code_ = 0;
    bool stall_in_comm_ready_ = false;
    std::string u_setter_marker_;
    std::string drop_control_on_file_;
    std::string drop_control_done_file_;
    bool drop_first_sample_ = false;
    bool wrong_wire_version_ = false;
    std::string clean_stop_on_file_;
    bool clean_stop_exit_zero_ = false;
    std::shared_ptr<WatcherResources> watchers_ = std::make_shared<WatcherResources>();
    std::string grandchild_;
    std::string detached_stdout_holder_;
    bool detached_stdout_holder_pipes_only_ = false;
    long long exit_at_ = -1;
    int exit_code_ = 0;
    long long clean_stop_at_ = -1;
    long long mark_at_ = -1;
    std::string mark_file_;
    long long gate_at_ = -1;
    std::string gate_entered_file_;
    std::string gate_release_file_;
    long long throw_at_ = -1;
    long long hang_at_ = -1;
    long long slow_ = 0;
    long long slow_at_ = -1;
    long long slow_at_for_ = 0;
    long long slow_first_step_ms_ = 0;
    bool first_step_slowed_ = false;
    long long exit_after_ = -1;
    int exit_after_code_ = 0;
    bool hang_ = false;
    int chatter_ = 0;
    long long linger_ = 0;
    bool ran_ = false;
    int stop_code_ = -1;
    std::int64_t level_ = 0;
    std::int64_t gain_ = 0;
    std::int64_t gain_at_0_ = -1;
    std::int64_t ticks_ = 0;
    std::int64_t last_level_ = 0;
    std::int64_t level_changed_at_ = -1;
    std::int64_t mode_ = 0;
    std::int64_t big_ = 0;
    std::int64_t neg_ = 0;
    std::int64_t gear_ = 1;
    std::int64_t u_ = 0;
    std::int64_t cap_ = 0;
    std::int64_t u_writes_ = 0;
    bool pulse_ = false;
    long long glitch_at_ = -1;
    bool healthy_ = true;
    std::int64_t requests_ = 0;
    bool nvm_report_ = false;
    std::int64_t nvm_profile_ = 1;
    std::array<std::int64_t, 2> nvm_in_{};
    std::array<std::int64_t, 2> nvm_out_{};
    bool nvm_decided_ = false;
    int nvm_steps_ = 0;
    bool pulse_report_ = false;
    double pulse_x_ = 0.8;
    std::string aux_mode_{};
    double aux_lever_ = 0.0;
    double aux_valve_ = 0.0;
    struct TalkIdSpec
    {
        std::string network;
        std::uint32_t id = 0;
        vehicle_sil::can::IdFormat format = vehicle_sil::can::IdFormat::Standard;
        std::uint8_t length = 8;
        vehicle_sil::can::RawChannel* channel = nullptr;
        std::uint64_t seq = 0;
    };

    struct HearLogSpec
    {
        std::string network;
        std::string file;
        bool include_wall_ns = false;
        std::string content{};
        bool dirty = false;
    };

    void flush_hear_logs(bool final_flush) noexcept
    {
        for (const std::unique_ptr<HearLogSpec>& spec : hear_logs_)
        {
            if (!spec->dirty)
            {
                continue;
            }
            std::filesystem::path path;
            try
            {
                path = vehicle_sil::process::path_from_utf8(spec->file);
                if (const std::filesystem::path parent = path.parent_path(); !parent.empty())
                {
                    std::error_code ec;
                    std::filesystem::create_directories(parent, ec);
                }
            }
            catch (...)
            {
                continue;
            }
            if (!final_flush)
            {
                // Never sleep or throw inside on_step(): if a transient file-replace error occurs
                // (e.g. Windows sharing violation while the test driver reads), keep dirty = true
                // so the next step retries immediately without losing any recorded lines.
                if (try_write_path_atomic(path, spec->content))
                {
                    spec->dirty = false;
                }
                continue;
            }
            // After stepping ends (~TestEcu), perform bounded retries on transient replace failure.
            for (int attempt = 0; attempt < 20; ++attempt)
            {
                if (try_write_path_atomic(path, spec->content))
                {
                    spec->dirty = false;
                    break;
                }
                if (attempt + 1 < 20)
                {
                    std::this_thread::sleep_for(5ms);
                }
            }
        }
    }

    vehicle_sil::can::RawChannel* can_channel(vehicle_sil::Ecu& ecu, const std::string& network)
    {
        auto [it, inserted] = can_channels_.emplace(network, nullptr);
        if (inserted)
        {
            vehicle_sil::can::RawChannelOptions opts;
            if (const auto bit = can_bitrates_.find(network); bit != can_bitrates_.end())
            {
                opts.port_bitrate = bit->second;
            }
            it->second = &ecu.can(network, opts);
        }
        return it->second;
    }

    DiagnosticExchange diagnostic_;
    std::map<std::string, vehicle_sil::can::RawChannel*> can_channels_{};
    std::map<std::string, std::uint32_t> can_bitrates_{};
    std::vector<vehicle_sil::can::RawChannel*> talk_{};
    std::vector<TalkIdSpec> talk_ids_{};
    std::vector<std::unique_ptr<HearLogSpec>> hear_logs_{};
    std::vector<vehicle_sil::j1939::Node*> nodes_{};
    bool heard_ = false;
    std::int64_t heard_frames_ = 0;
    bool parallel_vars_ = false;
    bool log_writes_ = false;
    bool reject_y_80_ = false;
    bool reject_switch_true_ = false;
    double px_ = 0.0;
    double py_ = 0.0;
    double pcal_ = 0.0;
    bool pswitch_ = false;
    bool pcomplete_ = false;
    std::ofstream write_log_;
    std::vector<std::string> pending_writes_;
};

} // namespace

int main(int argc, char** argv)
{
    (void)g_test_binary_stamp[0];
    if (argc == 4 && std::string(argv[1]) == "--autonomous")
    {
        vehicle_sil::ParticipantRuntimeOptions options;
        options.participant_name = argv[2];
        options.registry_uri = argv[3];
        options.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        vehicle_sil::ParticipantRuntime runtime(options);
        runtime.start(vehicle_sil::test::scaled_timeout(std::chrono::seconds(30)));
        vehicle_sil::test::write_text_atomic(std::string(argv[2]) + ".running", "running\n");
        std::this_thread::sleep_for(std::chrono::minutes(5));
        return 0;
    }
    long long step = 10;
    if (std::ifstream in("test-ecu-step-ms"); in)
    {
        in >> step;
    }
    std::vector<char*> args(argv, argv + argc);
    static char no_control[] = "--no-control";
    bool describe = false;
    std::string name = "TestEcu";
    std::string initial_inputs_arg;
    for (int i = 1; i < argc; ++i)
    {
        describe = describe || std::string(argv[i]) == "--describe";
        if (std::string(argv[i]) == "--name" && i + 1 < argc)
        {
            name = argv[i + 1];
        }
        else if (std::string(argv[i]) == "--initial-inputs" && i + 1 < argc)
        {
            initial_inputs_arg = argv[i + 1];
        }
        else if (std::string_view(argv[i]).rfind("--initial-inputs=", 0) == 0)
        {
            initial_inputs_arg = std::string(std::string_view(argv[i]).substr(17));
        }
    }
    if (std::ifstream inv_cfg("test-ecu-record-invocations"); inv_cfg)
    {
        std::string inv_dir_text;
        std::getline(inv_cfg, inv_dir_text);
        if (!inv_dir_text.empty() && inv_dir_text.back() == '\r')
        {
            inv_dir_text.pop_back();
        }
        if (!inv_dir_text.empty())
        {
            static std::atomic<std::uint64_t> inv_seq{0};
#ifdef _WIN32
            const long self_pid = static_cast<long>(GetCurrentProcessId());
#else
            const long self_pid = static_cast<long>(::getpid());
#endif
            const auto stamp_ns =
                std::chrono::duration_cast<std::chrono::nanoseconds>(
                    std::chrono::steady_clock::now().time_since_epoch())
                    .count();
            const std::uint64_t seq = inv_seq.fetch_add(1, std::memory_order_relaxed) + 1;
            std::error_code ec;
            const std::filesystem::path cwd_now = std::filesystem::canonical(std::filesystem::current_path(), ec);
            const std::filesystem::path shown_cwd = ec ? std::filesystem::current_path() : cwd_now;
            const std::vector<std::string> utf8_args = utf8_command_line_args(argc, argv);
            std::string utf8_initial_inputs = initial_inputs_arg;
            for (std::size_t i = 1; i < utf8_args.size(); ++i)
            {
                if (utf8_args[i] == "--initial-inputs" && i + 1 < utf8_args.size())
                {
                    utf8_initial_inputs = utf8_args[i + 1];
                }
                else if (std::string_view(utf8_args[i]).rfind("--initial-inputs=", 0) == 0)
                {
                    utf8_initial_inputs = std::string(std::string_view(utf8_args[i]).substr(17));
                }
            }
            std::ostringstream rec;
            rec << "pid=" << self_pid << "\n"
                << "mode=" << (describe ? "describe" : "spawn") << "\n"
                << "name=" << name << "\n"
                << "cwd=" << vehicle_sil::process::shown_path(shown_cwd) << "\n"
                << "initial_inputs=" << utf8_initial_inputs << "\n"
                << "argv0=" << (!utf8_args.empty() ? utf8_args[0] : "") << "\n";
            for (std::size_t i = 1; i < utf8_args.size(); ++i)
            {
                rec << "arg=" << utf8_args[i] << "\n";
            }
            const std::filesystem::path inv_dir = vehicle_sil::process::path_from_utf8(inv_dir_text);
            std::filesystem::create_directories(inv_dir, ec);
            const std::filesystem::path rec_file =
                inv_dir / (std::to_string(self_pid) + "_" + std::to_string(stamp_ns) + "_" + std::to_string(seq) + ".rec");
            write_path_atomic(rec_file, rec.str());
        }
    }
    std::string wait_before_connect;
    if (std::ifstream behaviour(name + ".behaviour"); behaviour)
    {
        for (std::string word; behaviour >> word;)
        {
            if (word == "step-ms")
            {
                behaviour >> step;
            }
            else if (word == "wait-file-before-connect")
            {
                behaviour >> wait_before_connect;
            }
        }
    }
    if (!describe && !wait_before_connect.empty())
    {
        static_cast<void>(wait_for_file(wait_before_connect));
    }
    if (std::ifstream old("test-ecu-old"); old)
    {
        for (std::string word; old >> word;)
        {
            if (word != name)
            {
                continue;
            }
            if (describe)
            {
                std::printf("{\"vehicle_sil_ecu\": 1, \"vehicle_sil\": \"0.1.0\", \"name\": \"%s\", \"step_ns\": 10000000, "
                            "\"networks\": [{\"name\": \"OLD_CAN\", \"kind\": \"can\", \"use\": \"raw\", \"nodes\": []}], "
                            "\"variables\": [], \"control\": null}\n",
                            name.c_str());
                return 0;
            }
            vehicle_sil::test::write_text_atomic(name + ".started", "started\n");
            std::fprintf(stderr, "error: unknown argument \"--map-network\"\n");
            return 4;
        }
    }
    if (std::ifstream("test-ecu-no-variables") && describe)
    {
        std::printf("{\"vehicle_sil_ecu\": 1, \"vehicle_sil\": \"0.1.0\", \"name\": \"%s\", \"step_ns\": %lld, "
                    "\"networks\": [], \"variables\": [], \"control\": {\"transport\": \"silkit\", \"wire_version\": 2}, "
                    "\"features\": [\"map-network\"]}\n",
                    name.c_str(), step * 1'000'000);
        return 0;
    }
    if (std::ifstream custom_ctrl("test-ecu-describe-control"); custom_ctrl && describe)
    {
        std::string transport;
        int wire_ver = 0;
        if (custom_ctrl >> transport >> wire_ver)
        {
            const std::string control_json =
                transport == "none"
                    ? "null"
                    : ("{\"transport\": \"" + transport + "\", \"wire_version\": " + std::to_string(wire_ver) + "}");
            const std::string ver_str(vehicle_sil::version());
            std::printf("{\"vehicle_sil_ecu\": 1, \"vehicle_sil\": \"%s\", \"name\": \"%s\", \"step_ns\": %lld, "
                        "\"networks\": [], \"variables\": [], \"control\": %s, "
                        "\"features\": [\"map-network\", \"j1939-node\", \"sample-every-step\", "
                        "\"describe-availability\", \"autonomous-batch-start\"]}\n",
                        ver_str.c_str(), name.c_str(), step * 1'000'000, control_json.c_str());
            return 0;
        }
    }
    if (std::ifstream("test-ecu-no-control") && !describe)
    {
        args.push_back(no_control);
    }
    if (std::ifstream("test-ecu-own-sample-period"))
    {
        std::erase_if(args, [](const char* arg) { return std::string(arg) == "--sample-every-step"; });
    }
#ifdef _WIN32
    SetConsoleCtrlHandler(on_stop, TRUE);
#else
    std::signal(SIGTERM, on_stop);
#endif
    const int rc = vehicle_sil::ecu_main<TestEcu>(static_cast<int>(args.size()), args.data(),
                                                  {.name = "TestEcu", .step = std::chrono::milliseconds(step)}, !describe);
    return (!describe && g_clean_stop_exit_zero.load(std::memory_order_acquire)) ? 0 : rc;
}
