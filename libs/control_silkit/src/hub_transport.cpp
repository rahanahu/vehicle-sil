// SPDX-License-Identifier: MIT
#include "vehicle_sil/control_silkit/hub_transport.hpp"

#include "topics.hpp"

#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/trace/trace.hpp"

#include <silkit/services/pubsub/all.hpp>

#include <algorithm>
#include <condition_variable>
#include <deque>
#include <map>
#include <mutex>
#include <stdexcept>
#include <utility>

namespace vehicle_sil::control_silkit {
namespace {

namespace pubsub = SilKit::Services::PubSub;
namespace orch = SilKit::Services::Orchestration;
namespace wire = control::wire;

std::string hex(std::uint64_t v)
{
    static constexpr char kDigits[] = "0123456789abcdef";
    std::string out(16, '0');
    for (int i = 15; i >= 0; --i, v >>= 4)
    {
        out[static_cast<std::size_t>(i)] = kDigits[v & 0xF];
    }
    return out;
}

std::span<const std::uint8_t> span_of(const pubsub::DataMessageEvent& event)
{
    return {event.data.data(), event.data.size()};
}

} // namespace

/// Shared with the handlers the participant keeps (they cannot be removed from it) and with the
/// links the hub holds: after the transport has gone they find it closed.
struct HubTransport::State
{
    /// The publishers of the commands, shared with the links (the hub may hold a link a little
    /// longer than the transport lives): serialises their send() with the end of the transport.
    struct Sender
    {
        std::mutex mutex;
        /// One per group of agents (detail::command_group()): an agent's probes, commands and the
        /// answer to its last word go out on its group's publisher only, so they reach the agents
        /// of that group and keep their order. The participant's; not used once `closed`.
        std::vector<pubsub::IDataPublisher*> groups;
        /// Without a group: reaches every agent. Only for the answer to the last word of a session
        /// that never said hello (its participant, and so its group, is not known).
        pubsub::IDataPublisher* every = nullptr;
        ParticipantRuntime* runtime = nullptr; ///< not used once `closed`
        bool closed = false;
        wire::Bytes bytes;
    };

    /// One agent's connection: the hub's link to it, and what the receive handlers keep for it.
    struct Link : control::AgentLink
    {
        std::shared_ptr<Sender> sender;
        pubsub::IDataPublisher* commands = nullptr; ///< its group's publisher (fixed)
        std::uint64_t session = 0;
        control::ConnectionId connection = 0;
        LinkInfo info;
        bool open = true;   ///< guarded by Sender::mutex
        bool ready = false; ///< guarded by Sender::mutex: the agent answered a probe
        std::vector<control::ValueType> types; ///< of its variables, in order (fixed)
        // The receive handlers only (one thread): a sample that arrives in parts.
        control::Snapshot partial;
        bool assembling = false;
        // The same for the availability of its variables, which arrives in parts too.
        std::vector<control::Availability> partial_states;
        SimTime partial_states_time{};
        std::uint64_t partial_states_version = 0;
        bool assembling_states = false;
        std::uint32_t unanswered = 0; ///< step messages since the hello without an answer to the probe

        bool send(const control::Command& command) override;
        void close() override;
        /// Asks the agent whether it receives this side's commands, unless it has said so.
        /// @returns false if it is ready (no probe was sent).
        bool probe();
    };

    control::Hub* hub = nullptr;
    ParticipantRuntime* runtime = nullptr;
    bool synchronised = false; ///< the runtime takes part in the time synchronisation
    std::size_t max_links = 256;
    std::shared_ptr<Sender> sender = std::make_shared<Sender>();

    // Held by a receive handler while it runs, so that the destructor waits for it, and by
    // stats() for a consistent snapshot of all counters. Before `mutex` in the lock order; the
    // hub is called with it held (and never calls back into a handler).
    mutable std::mutex handler_mutex;
    bool closed = false; ///< guarded by handler_mutex and mutex (written with both)

    // The directory. Never held while the hub or SIL Kit is called.
    mutable std::mutex mutex;
    std::condition_variable changed;
    std::map<std::uint64_t, std::shared_ptr<Link>> sessions;
    std::map<std::string, LinkInfo, std::less<>> names;    ///< by participant: the latest hello
    std::map<std::string, std::uint64_t, std::less<>> current; ///< by participant: its connected session
    /// The sessions that ended last (at most kEndedKept, oldest first in ended_order): their hello,
    /// seen again, makes no new link; their last word is answered on their group's publisher.
    static constexpr std::size_t kEndedKept = 1024;
    std::map<std::uint64_t, pubsub::IDataPublisher*> ended;
    std::deque<std::uint64_t> ended_order;

    /// With `mutex` held.
    void remember_ended(const Link& link)
    {
        if (ended.emplace(link.session, link.commands).second)
        {
            ended_order.push_back(link.session);
            if (ended_order.size() > kEndedKept)
            {
                ended.erase(ended_order.front());
                ended_order.pop_front();
            }
        }
    }

    // The receive handlers only.
    wire::Hello hello;
    wire::StepMessage step;
    wire::SubmittedMessage submitted;

    // Guarded by handler_mutex.
    std::uint64_t n_hellos = 0, n_messages = 0, n_bytes = 0, n_undecodable = 0, n_unknown = 0, n_late = 0, n_calls = 0,
                  n_refused = 0, n_last_words = 0;
    std::int64_t handler_ns = 0, max_handler_ns = 0;

    /// Times a receive handler and holds handler_mutex for it.
    struct Handling
    {
        State& s;
        std::unique_lock<std::mutex> lock;
        bool active = false;
        std::chrono::steady_clock::time_point begin{};
        explicit Handling(State& state, std::size_t bytes) : s(state), lock(state.handler_mutex), active(!state.closed)
        {
            if (active)
            {
                begin = std::chrono::steady_clock::now();
                s.n_bytes += bytes;
            }
        }
        ~Handling()
        {
            if (!active)
            {
                return;
            }
            const auto elapsed =
                std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now() - begin).count();
            const std::int64_t ns = elapsed > 0 ? static_cast<std::int64_t>(elapsed) : 0;
            ++s.n_calls;
            s.handler_ns += ns;
            if (ns > s.max_handler_ns)
            {
                s.max_handler_ns = ns;
            }
        }
    };

    /// A message of a session that is not connected: counted, unless the session has ended (what
    /// an agent still sends after its connection was ended for its participant's failure, such
    /// as its last word, is expected).
    /// @returns the publisher of its group if the session has ended, else null.
    pubsub::IDataPublisher* count_unknown(std::uint64_t session)
    {
        const std::lock_guard lock(mutex);
        const auto it = ended.find(session);
        if (it == ended.end())
        {
            ++n_unknown;
            return nullptr;
        }
        return it->second;
    }

    [[nodiscard]] std::shared_ptr<Link> find(std::uint64_t session) const
    {
        const std::lock_guard lock(mutex);
        const auto it = sessions.find(session);
        return it == sessions.end() ? nullptr : it->second;
    }

    /// Discards an unfinished multi-part availability list on `link` and counts it as unknown.
    /// Caller holds `handler_mutex` (or is `~HubTransport()` after `closed = true`).
    void discard_partial_availability(Link& link)
    {
        if (link.assembling_states)
        {
            ++n_unknown;
            link.assembling_states = false;
            link.partial_states.clear();
        }
    }

    /// Ends the link: no more sends, out of the directory, and the hub settles what is open.
    /// Not with `mutex` held.
    void end(const std::shared_ptr<Link>& link, const std::string& reason, bool clean = true)
    {
        link->close();
        {
            const std::lock_guard lock(mutex);
            remember_ended(*link);
            if (sessions.erase(link->session) == 0)
            {
                return; // ended already (by the other of: the last word, the lifecycle, the destructor)
            }
            if (const auto it = current.find(link->info.participant); it != current.end() && it->second == link->session)
            {
                current.erase(it);
                names[link->info.participant].state = LinkState::Ended;
                names[link->info.participant].late_messages = link->info.late_messages;
            }
        }
        trace::checkpoint(clean ? "hub.ended" : "hub.lost", link->session);
        discard_partial_availability(*link);
        changed.notify_all();
        hub->agent_ended(link->connection, reason, clean);
    }

    /// Tells the agent `session` that its last word has arrived: its transport waits for this
    /// before its participant is destroyed (which would drop a last word not yet written to the
    /// socket). After the connection was ended, so that the agent finds everything settled (the
    /// order does not rely on when SIL Kit writes what is published from one of its handlers).
    /// Also for a session that has ended already or was never connected: nothing waits here for
    /// that agent, and it need not wait either. An agent that does not know the answer ignores
    /// it. On a receive handler (handler_mutex held), as a probe. On the publisher of the
    /// session's group (`to`: its link's, or the one it had when it ended); without one (a
    /// session that never said hello), on the publisher that reaches every agent.
    void answer_last_word(std::uint64_t session, pubsub::IDataPublisher* to)
    {
        const std::lock_guard lock(sender->mutex);
        if (sender->closed)
        {
            return;
        }
        wire::encode_session(wire::Kind::LastWordReceived, session, sender->bytes);
        // Counted first: whoever receives the answer may look at the count at once (this does
        // not rely on when SIL Kit writes what is published from one of its handlers).
        ++n_last_words;
        (to != nullptr ? to : sender->every)->Publish(detail::span_of(sender->bytes));
    }

    void on_hello(const pubsub::DataMessageEvent& event)
    {
        const Handling handling(*this, event.data.size());
        if (closed || hub->is_run_ending())
        {
            return;
        }
        if (const wire::Error error = wire::decode_hello(span_of(event), hello))
        {
            ++n_undecodable;
            if (error.code == wire::ErrorCode::VersionMismatch && !hello.participant.empty())
            {
                {
                    const std::lock_guard lock(mutex);
                    if (names.find(hello.participant) == names.end() && names.size() >= max_links)
                    {
                        ++n_refused;
                        return;
                    }
                    // A connected agent of this name stays what it is: this hello is another's.
                    if (current.find(hello.participant) == current.end())
                    {
                        std::uint64_t mismatches = 0;
                        if (const auto existing = names.find(hello.participant); existing != names.end())
                        {
                            mismatches = existing->second.version_mismatches;
                        }
                        LinkInfo info;
                        info.participant = hello.participant;
                        info.state = LinkState::VersionMismatch;
                        info.version = error.version;
                        info.version_mismatches = mismatches + 1;
                        names[hello.participant] = std::move(info);
                    }
                }
                changed.notify_all();
            }
            return;
        }
        {
            const std::lock_guard lock(mutex);
            if (const auto known = sessions.find(hello.session); known != sessions.end())
            {
                if (known->second->info.participant != hello.participant)
                {
                    // Another participant with the session number of a connected one: it cannot
                    // be told apart from it, so it is not taken.
                    ++n_refused;
                }
                return; // else: the same hello again
            }
            if (ended.count(hello.session) != 0)
            {
                return; // the hello of a session that has ended, again
            }
            // A bound on what a run remembers: participants beyond it are not taken.
            if (names.find(hello.participant) == names.end() && names.size() >= max_links)
            {
                ++n_refused;
                return;
            }
        }
        auto link = std::make_shared<Link>();
        link->sender = sender;
        link->commands = sender->groups[detail::command_group(hello.participant)];
        link->session = hello.session;
        link->info.participant = hello.participant;
        link->info.state = LinkState::Connected;
        link->info.version = wire::kVersion;
        link->info.virtual_time = hello.virtual_time;
        link->info.step = hello.step;
        link->info.sample_period = hello.sample_period;
        link->info.variables = hello.schema.size();
        link->types.reserve(hello.schema.size());
        for (const auto& variable : hello.schema)
        {
            link->types.push_back(variable.type);
        }
        control::PeerHello peer;
        peer.participant = hello.participant;
        peer.incarnation = hex(hello.session);
        peer.schema = std::move(hello.schema);
        peer.max_pending = hello.max_pending;
        peer.virtual_time = hello.virtual_time;
        peer.step = hello.step;
        peer.sample_period = hello.sample_period;
        std::shared_ptr<Link> replaced;
        try
        {
            // The hub closes the link of an earlier session of this participant (Link::close()).
            link->info.incarnation = peer.incarnation;
            link->connection = hub->agent_connected(std::move(peer), link);
            link->info.connection_id = link->connection;
            link->info.has_map_problems = hub->connection_has_map_problems(link->connection);
        }
        catch (const std::exception&)
        {
            ++n_undecodable;
            return;
        }
        {
            const std::lock_guard lock(mutex);
            if (const auto it = current.find(link->info.participant); it != current.end())
            {
                if (const auto old = sessions.find(it->second); old != sessions.end())
                {
                    replaced = old->second;
                    remember_ended(*old->second);
                    sessions.erase(old);
                }
            }
            if (const auto existing = names.find(link->info.participant); existing != names.end())
            {
                link->info.version_mismatches = existing->second.version_mismatches;
            }
            sessions[link->session] = link;
            current[link->info.participant] = link->session;
            names[link->info.participant] = link->info;
        }
        if (replaced)
        {
            trace::checkpoint("hub.replaced", replaced->session);
            discard_partial_availability(*replaced);
            // The same name again (the process was started anew): the hub has settled the old
            // incarnation's commands; its connection is only taken off the hub's books.
            hub->agent_disconnected(replaced->connection);
        }
        trace::checkpoint("hub.hello_accepted", hello.session);
        ++n_hellos;
        changed.notify_all();
        // The participant's lifecycle state is not looked at here: what is known of it may be the
        // state of an earlier process of the same name (one that failed and was started anew).
        // Whether the agent receives this side's commands: it may not yet (the subscriptions of
        // the two directions are made one by one); asked again with what it sends.
        link->probe();
    }

    void on_step(const pubsub::DataMessageEvent& event)
    {
        // The profiling trace (docs/internals/trace.md): an agent's step message (results, events,
        // the sample) on SIL Kit's thread.
        trace::Span traceStep("hub.receive_step", -1, event.data.size());
        const Handling handling(*this, event.data.size());
        if (closed)
        {
            return;
        }
        if (wire::decode_step(span_of(event), step))
        {
            ++n_undecodable;
            return;
        }
        traceStep.set_vt(to_ns(step.time));
        const auto link = find(step.session);
        if (!link)
        {
            pubsub::IDataPublisher* const group = count_unknown(step.session);
            if (step.final)
            {
                answer_last_word(step.session, group);
            }
            return;
        }
        ++n_messages;
        // Until it has answered: with the first message, then with every eighth.
        if (!link->info.ready && link->unanswered++ % 8 == 0)
        {
            link->probe();
        }
        // The promise of the time synchronisation, checked on every message: once this
        // participant's step at N has begun, nothing of a step before N arrives any more. The
        // handlers and the steps of this participant run on one thread, so now() is exact here.
        if (synchronised && link->info.virtual_time && !step.final && step.time < runtime->now())
        {
            ++n_late;
            const std::lock_guard lock(mutex);
            ++link->info.late_messages;
            names[link->info.participant].late_messages = link->info.late_messages;
        }
        if (link->assembling_states && step.time != link->partial_states_time)
        {
            discard_partial_availability(*link);
        }
        // Apply availability before values so a single-message step commits its availability
        // before its sample marks the step settled (split steps send availability messages first).
        if (step.has_availability)
        {
            take_availability(*link, step.time, step.availability);
        }
        if (step.has_values)
        {
            take_values(*link, step.values);
        }
        for (const auto& result : step.results)
        {
            hub->agent_result(link->connection, result);
        }
        if (!step.events.empty())
        {
            hub->agent_events(link->connection, step.events);
        }
        if (step.final)
        {
            end(link, "the participant's control agent has ended");
            answer_last_word(step.session, link->commands);
        }
    }

    /// A part of a sample: the parts of one sample come one after the other, the first first.
    void take_values(Link& link, wire::ValuesPart& part)
    {
        bool fits = part.total == link.info.variables;
        // Each value of the type its variable has (the count was checked against the total).
        for (std::size_t i = 0; fits && i < part.values.size(); ++i)
        {
            const control::ValueType type = link.types[part.first + i];
            const std::size_t index = part.values[i].index();
            fits = type == control::ValueType::Bool ? index == 0 : type == control::ValueType::Real ? index == 2 : index == 1;
        }
        if (!fits)
        {
            ++n_unknown;
            link.assembling = false;
            return;
        }
        if (part.first == 0)
        {
            link.partial.time = part.time;
            link.partial.sequence = part.sequence;
            link.partial.values.clear();
            link.partial.values.reserve(part.total);
            link.assembling = true;
        }
        else if (!link.assembling || part.sequence != link.partial.sequence || part.first != link.partial.values.size())
        {
            ++n_unknown;
            link.assembling = false;
            return;
        }
        link.partial.values.insert(link.partial.values.end(), part.values.begin(), part.values.end());
        if (link.partial.values.size() == part.total)
        {
            link.assembling = false;
            hub->agent_values(link.connection, std::move(link.partial));
            link.partial = {};
        }
    }

    /// A part of the availability of the agent's variables: the parts of one list come one after
    /// the other, the first first, and share a step time and version (as the parts of a sample
    /// share their sequence). The hub ignores a list older than the one it has.
    void take_availability(Link& link, SimTime step_time, wire::AvailabilityPart& part)
    {
        if (part.total != link.info.variables)
        {
            ++n_unknown;
            link.assembling_states = false;
            link.partial_states.clear();
            return;
        }
        if (part.first == 0)
        {
            if (link.assembling_states)
            {
                ++n_unknown;
            }
            link.partial_states_time = step_time;
            link.partial_states_version = part.version;
            link.partial_states.clear();
            link.partial_states.reserve(part.total);
            link.assembling_states = true;
        }
        else if (!link.assembling_states || step_time != link.partial_states_time ||
                 part.version != link.partial_states_version || part.first != link.partial_states.size())
        {
            ++n_unknown;
            link.assembling_states = false;
            link.partial_states.clear();
            return;
        }
        link.partial_states.insert(link.partial_states.end(), part.states.begin(), part.states.end());
        if (link.partial_states.size() == part.total)
        {
            link.assembling_states = false;
            hub->agent_availability(link.connection, link.partial_states_time, link.partial_states_version,
                                    std::move(link.partial_states));
            link.partial_states = {};
        }
    }

    void on_submitted(const pubsub::DataMessageEvent& event)
    {
        trace::Span traceAnswer("hub.receive_answer");
        const Handling handling(*this, event.data.size());
        if (closed)
        {
            return;
        }
        if (const auto ready = wire::addressed(span_of(event)); ready && ready->kind == wire::Kind::Ready)
        {
            trace::checkpoint("hub.ready_rx", ready->session);
            if (const auto link = find(ready->session))
            {
                bool is_current = false;
                {
                    const std::lock_guard lock(mutex);
                    if (const auto it = current.find(link->info.participant);
                        it != current.end() && it->second == link->session)
                    {
                        is_current = true;
                    }
                }
                if (is_current)
                {
                    {
                        const std::lock_guard lock(sender->mutex);
                        link->ready = true;
                    }
                    {
                        const std::lock_guard lock(mutex);
                        if (const auto it = current.find(link->info.participant);
                            it != current.end() && it->second == link->session)
                        {
                            link->info.ready = true;
                            trace::checkpoint("hub.ready_set", ready->session);
                            names[link->info.participant].ready = true;
                        }
                    }
                    changed.notify_all();
                }
            }
            else
            {
                count_unknown(ready->session);
            }
            return;
        }
        if (wire::decode_submitted(span_of(event), submitted))
        {
            ++n_undecodable;
            return;
        }
        const auto link = find(submitted.session);
        if (!link)
        {
            count_unknown(submitted.session);
            return;
        }
        ++n_messages;
        traceAnswer.set_arg(submitted.seq);
        trace::flow_in("answer", trace::answer_flow(submitted.seq, submitted.session));
        hub->agent_submitted(link->connection, submitted.seq, submitted.result);
    }

    /// The runtime's peer status observer (the SIL Kit thread, or a thread that re-reads the
    /// statuses).
    void on_status(const std::string& participant, const PeerStatus& status)
    {
        if (status.state != orch::ParticipantState::Error)
        {
            if (has_finished(status))
            {
                changed.notify_all(); // wait_for_hellos() stops waiting for it
            }
            return;
        }
        // As a receive handler: the destructor waits for it, and it does not run beside one.
        const std::lock_guard handling(handler_mutex);
        if (closed)
        {
            return;
        }
        std::shared_ptr<Link> link;
        {
            const std::lock_guard lock(mutex);
            if (const auto it = current.find(participant); it != current.end())
            {
                if (const auto s = sessions.find(it->second); s != sessions.end())
                {
                    link = s->second;
                }
            }
        }
        if (link)
        {
            end(link, "the participant failed or its connection was lost (lifecycle state Error)", /*clean=*/false);
        }
        changed.notify_all();
    }
};

bool HubTransport::State::Link::send(const control::Command& command)
{
    const std::lock_guard lock(sender->mutex);
    // Not to an agent that has not said that it receives commands (the command might reach
    // nobody, and nothing would ever settle it), nor to a participant that is leaving or has left
    // (if its agent's last word does not arrive, nothing would settle the command before this
    // transport is destroyed).
    if (!open || sender->closed || !ready || has_finished(sender->runtime->peer_status(info.participant)))
    {
        return false;
    }
    const trace::Span traceSend("hub.send", command.at ? to_ns(*command.at) : -1, command.seq);
    if (!wire::encode_command(wire::CommandMessage{session, command}, sender->bytes))
    {
        return false; // too large for one message: not sent
    }
    trace::flow_out("command", trace::command_flow(command.seq, session));
    commands->Publish(detail::span_of(sender->bytes));
    return true;
}

void HubTransport::State::Link::close()
{
    const std::lock_guard lock(sender->mutex);
    open = false;
}

bool HubTransport::State::Link::probe()
{
    const std::lock_guard lock(sender->mutex);
    if (ready || !open || sender->closed)
    {
        return false;
    }
    // On the publisher its commands take: an answer says that they arrive, and in this order.
    wire::encode_session(wire::Kind::Probe, session, sender->bytes);
    trace::checkpoint("hub.probe_tx", session);
    commands->Publish(detail::span_of(sender->bytes));
    return true;
}

HubTransport::HubTransport(control::Hub& hub, ParticipantRuntime& runtime, HubTransportOptions options)
{
    if (options.max_links == 0)
    {
        throw std::invalid_argument("vehicle_sil::control_silkit::HubTransport: max_links must be > 0");
    }
    if (runtime.started())
    {
        throw std::logic_error("vehicle_sil::control_silkit::HubTransport: the participant \"" + runtime.name() +
                               "\" has started; make the transport before it starts (SIL Kit connects the publishers "
                               "and subscribers made before the start)");
    }
    auto state = std::make_shared<State>();
    state->hub = &hub;
    state->runtime = &runtime;
    state->synchronised = runtime.uses_virtual_time();
    state->max_links = options.max_links;
    state->sender->runtime = &runtime;
    runtime.set_peer_status_observer(
        [state](const std::string& participant, const PeerStatus& status) { state->on_status(participant, status); });
    auto& participant = runtime.participant();
    // All before the start, on this thread: SIL Kit cannot make a publisher on its own thread (the
    // receive handlers'), where the creation would wait for itself.
    state->sender->groups.reserve(detail::kCommandGroups);
    for (std::size_t group = 0; group < detail::kCommandGroups; ++group)
    {
        // A service name of its own for each (they must differ within the participant).
        state->sender->groups.push_back(participant.CreateDataPublisher(
            std::string(detail::kCommandTopic) + "." + std::to_string(group), detail::command_spec(group), 0));
    }
    state->sender->every = participant.CreateDataPublisher(detail::kCommandTopic, detail::spec(detail::kCommandTopic), 0);
    participant.CreateDataSubscriber(detail::kHelloTopic, detail::spec(detail::kHelloTopic),
                                     [state](pubsub::IDataSubscriber*, const pubsub::DataMessageEvent& event) {
                                         state->on_hello(event);
                                     });
    participant.CreateDataSubscriber(detail::kStepTopic, detail::spec(detail::kStepTopic),
                                     [state](pubsub::IDataSubscriber*, const pubsub::DataMessageEvent& event) {
                                         state->on_step(event);
                                     });
    participant.CreateDataSubscriber(detail::kSubmittedTopic, detail::spec(detail::kSubmittedTopic),
                                     [state](pubsub::IDataSubscriber*, const pubsub::DataMessageEvent& event) {
                                         state->on_submitted(event);
                                     });
    state_ = std::move(state);
}

HubTransport::~HubTransport()
{
    std::vector<std::shared_ptr<State::Link>> links;
    {
        // Waits for a handler that is running; later ones (and the observer) do nothing.
        const std::lock_guard handler(state_->handler_mutex);
        const std::lock_guard lock(state_->mutex);
        state_->closed = true;
        for (const auto& [session, link] : state_->sessions)
        {
            links.push_back(link);
        }
    }
    {
        // Waits for a send that is going out; none follows.
        const std::lock_guard lock(state_->sender->mutex);
        state_->sender->closed = true;
    }
    for (const auto& link : links)
    {
        state_->end(link, "the control transport was closed");
    }
}

HelloReport HubTransport::wait_for_hellos(const std::vector<std::string>& participants,
                                          std::chrono::steady_clock::time_point deadline, const std::function<bool()>& cancelled)
{
    auto& s = *state_;
    while (true)
    {
        HelloReport report;
        // The lifecycle states first, without the directory's lock (the observer takes that lock
        // under the runtime's).
        std::vector<bool> finished;
        finished.reserve(participants.size());
        for (const auto& name : participants)
        {
            finished.push_back(has_finished(s.runtime->peer_status(name)));
        }
        // Every agent that has not said that it receives commands is asked (again): here, in
        // the window before the start, the question reaches every required participant.
        std::vector<std::shared_ptr<State::Link>> links;
        {
            const std::lock_guard lock(s.mutex);
            for (const auto& [session, link] : s.sessions)
            {
                if (!link->info.ready)
                {
                    links.push_back(link);
                }
            }
        }
        for (const auto& link : links)
        {
            link->probe();
        }
        std::unique_lock lock(s.mutex);
        std::vector<control::StartCatalogRow> rows;
        rows.reserve(participants.size());
        for (std::size_t i = 0; i < participants.size(); ++i)
        {
            const std::string& name = participants[i];
            const auto name_it = s.names.find(name);
            const auto curr_it = s.current.find(name);
            std::shared_ptr<State::Link> active_link;
            if (curr_it != s.current.end())
            {
                if (const auto sess_it = s.sessions.find(curr_it->second); sess_it != s.sessions.end())
                {
                    active_link = sess_it->second;
                }
            }
            if (active_link != nullptr && active_link->info.state == LinkState::Connected && active_link->info.ready &&
                !finished[i])
            {
                report.connected.push_back(name);
                if (active_link->info.has_map_problems)
                {
                    rows.push_back(control::StartCatalogRow{name, 0, "catalog-invalid"});
                }
                else
                {
                    rows.push_back(control::StartCatalogRow{name, active_link->connection, {}});
                }
            }
            else if (active_link != nullptr && active_link->info.state == LinkState::Connected && !finished[i])
            {
                report.missing.push_back(name); // said hello, has not answered yet
                rows.push_back(control::StartCatalogRow{name, 0, "not-confirmed"});
            }
            else if (name_it != s.names.end() && name_it->second.state == LinkState::VersionMismatch)
            {
                report.mismatched.push_back(name);
                rows.push_back(control::StartCatalogRow{name, 0, "incompatible"});
            }
            else if (name_it != s.names.end() || finished[i])
            {
                report.ended.push_back(name);
                rows.push_back(control::StartCatalogRow{name, 0, "ended"});
            }
            else
            {
                report.missing.push_back(name);
                rows.push_back(control::StartCatalogRow{name, 0, "missing"});
            }
        }
        const bool is_done = report.missing.empty();
        if (!is_done)
        {
            report.cancelled = cancelled && cancelled();
        }
        const auto now = std::chrono::steady_clock::now();
        if (is_done || report.cancelled || now >= deadline)
        {
            if (report.cancelled)
            {
                for (auto& row : rows)
                {
                    if (row.connection == 0 && (row.reason == "missing" || row.reason == "not-confirmed"))
                    {
                        row.reason = "cancelled";
                    }
                }
            }
            report.catalog.rows = std::move(rows);
            report.links.reserve(s.names.size());
            for (const auto& [name, info] : s.names)
            {
                report.links.push_back(info);
            }
            return report;
        }
        s.changed.wait_until(lock, std::min(deadline, now + std::chrono::milliseconds(10)));
    }
}

std::vector<LinkInfo> HubTransport::links() const
{
    const std::lock_guard lock(state_->mutex);
    std::vector<LinkInfo> out;
    out.reserve(state_->names.size());
    for (const auto& [name, info] : state_->names)
    {
        out.push_back(info);
    }
    return out;
}

std::optional<LinkInfo> HubTransport::link(std::string_view participant) const
{
    const std::lock_guard lock(state_->mutex);
    const auto it = state_->names.find(participant);
    if (it == state_->names.end())
    {
        return std::nullopt;
    }
    return it->second;
}

bool HubTransport::probe(std::string_view participant)
{
    std::shared_ptr<State::Link> active;
    {
        const std::lock_guard lock(state_->mutex);
        const auto curr_it = state_->current.find(participant);
        if (curr_it == state_->current.end())
        {
            return false;
        }
        const auto sess_it = state_->sessions.find(curr_it->second);
        if (sess_it == state_->sessions.end() || sess_it->second == nullptr || sess_it->second->info.ready)
        {
            return false;
        }
        active = sess_it->second;
    }
    return active->probe();
}

bool HubTransport::with_ready_link(
    std::string_view participant, control::ConnectionId expected_connection,
    const std::function<void(control::ConnectionId, std::string_view)>& fn) const
{
    auto& s = *state_;
    // Serializes against receive handlers (`on_hello`, `on_step` final-word `end()`,
    // `on_submitted`), lifecycle-Error `on_status` `end()`, and `~HubTransport()`. Note that
    // `~HubTransport()` sets `s.closed = true` while holding `s.handler_mutex` before running its
    // post-lock `end()` loop (and `RunnerImpl` owns `HubTransport` on the main thread past
    // `wait_for_start()`), so checking `s.closed` here under `s.handler_mutex` guarantees `fn`
    // never overlaps with transport teardown.
    const std::lock_guard handling(s.handler_mutex);
    if (s.closed)
    {
        return false;
    }
    std::shared_ptr<State::Link> active;
    control::ConnectionId connection = 0;
    std::uint64_t session = 0;
    {
        const std::lock_guard lock(s.mutex);
        const auto curr_it = s.current.find(participant);
        if (curr_it == s.current.end())
        {
            return false;
        }
        const auto sess_it = s.sessions.find(curr_it->second);
        if (sess_it == s.sessions.end() || sess_it->second == nullptr)
        {
            return false;
        }
        active = sess_it->second;
        const auto name_it = s.names.find(participant);
        if (name_it == s.names.end() || name_it->second.state != LinkState::Connected ||
            name_it->second.version != wire::kVersion || !name_it->second.ready ||
            name_it->second.connection_id == 0 || active->info.state != LinkState::Connected ||
            active->info.version != wire::kVersion || !active->info.ready || active->connection == 0 ||
            active->connection != name_it->second.connection_id ||
            (expected_connection != 0 && active->connection != expected_connection))
        {
            return false;
        }
        connection = active->connection;
        session = active->session;
    }
    if (s.sender != nullptr)
    {
        const std::lock_guard lock(s.sender->mutex);
        if (s.sender->closed || !active->open || !active->ready)
        {
            return false;
        }
    }
    if (fn)
    {
        const std::string incarnation = hex(session);
        fn(connection, incarnation);
    }
    return true;
}

HubTransportStats HubTransport::stats() const
{
    const auto& s = *state_;
    const std::lock_guard lock(s.handler_mutex);
    HubTransportStats out;
    out.hellos = s.n_hellos;
    out.messages = s.n_messages;
    out.bytes = s.n_bytes;
    out.undecodable = s.n_undecodable;
    out.unknown = s.n_unknown;
    out.late_messages = s.n_late;
    out.refused_hellos = s.n_refused;
    out.last_words = s.n_last_words;
    out.handler_calls = s.n_calls;
    out.handler_time = std::chrono::nanoseconds(s.handler_ns);
    out.max_handler_time = std::chrono::nanoseconds(s.max_handler_ns);
    return out;
}

} // namespace vehicle_sil::control_silkit
