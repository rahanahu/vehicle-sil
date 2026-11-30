// SPDX-License-Identifier: MIT
#include "vehicle_sil/control/agent.hpp"

#include "diagnostics.hpp"
#include "vehicle_sil/trace/trace.hpp"

#include <algorithm>
#include <array>
#include <charconv>
#include <cmath>
#include <exception>
#include <set>
#include <stdexcept>
#include <system_error>
#include <utility>

namespace vehicle_sil::control {
namespace {

constexpr double kTwoPow63 = 9223372036854775808.0;

std::string describe(const Value& value)
{
    if (std::holds_alternative<bool>(value))
    {
        return std::get<bool>(value) ? "true" : "false";
    }
    if (std::holds_alternative<std::int64_t>(value))
    {
        return std::to_string(std::get<std::int64_t>(value));
    }
    return std::to_string(std::get<double>(value));
}

double as_double(const Value& value)
{
    return std::holds_alternative<std::int64_t>(value) ? static_cast<double>(std::get<std::int64_t>(value))
                                                       : std::get<double>(value);
}

/// The smallest integer >= `bound`, saturated to int64.
std::int64_t integer_at_least(double bound)
{
    const double c = std::ceil(bound);
    if (c <= -kTwoPow63)
    {
        return std::numeric_limits<std::int64_t>::lowest();
    }
    return c >= kTwoPow63 ? std::numeric_limits<std::int64_t>::max() : static_cast<std::int64_t>(c);
}

/// The largest integer <= `bound`, saturated to int64.
std::int64_t integer_at_most(double bound)
{
    const double f = std::floor(bound);
    if (f >= kTwoPow63)
    {
        return std::numeric_limits<std::int64_t>::max();
    }
    return f <= -kTwoPow63 ? std::numeric_limits<std::int64_t>::lowest() : static_cast<std::int64_t>(f);
}

std::string number_text(double value)
{
    if (value == 0.0)
    {
        value = 0.0;
    }
    std::array<char, 32> text{};
    const auto result = std::to_chars(text.data(), text.data() + text.size(), value);
    return result.ec == std::errc{} ? std::string(text.data(), result.ptr) : std::string("?");
}

std::string format_range(const VariableInfo& info, bool as_integer)
{
    const auto bound = [&](double value, bool is_min) {
        if (as_integer)
        {
            return std::to_string(is_min ? integer_at_least(value) : integer_at_most(value));
        }
        return number_text(value);
    };
    const std::string suffix = info.unit.empty() ? std::string{} : " " + info.unit;
    if (info.min && info.max)
    {
        return bound(*info.min, true) + " to " + bound(*info.max, false) + suffix;
    }
    if (info.min)
    {
        return ">= " + bound(*info.min, true) + suffix;
    }
    if (info.max)
    {
        return "<= " + bound(*info.max, false) + suffix;
    }
    return {};
}

std::string format_enum_items(const std::vector<EnumItem>& items)
{
    constexpr std::size_t kMaxShown = 16;
    const std::size_t shown = std::min(items.size(), kMaxShown);
    std::string out;
    for (std::size_t i = 0; i < shown; ++i)
    {
        if (i > 0)
        {
            out += ", ";
        }
        out += items[i].name + " (" + std::to_string(items[i].value) + ")";
    }
    if (items.size() > kMaxShown)
    {
        out += ", ... (" + std::to_string(items.size() - kMaxShown) + " more)";
    }
    return out;
}

} // namespace

Agent::Agent(AgentOptions options) :
  options_(options),
  commands_(options.max_pending == 0 ? 1 : options.max_pending),
  results_(options.max_pending == 0 ? 1 : options.max_pending),
  events_(options.max_events == 0 ? 1 : options.max_events)
{
    check_options(options_);
    waiting_.reserve(options_.max_pending);
    due_.reserve(options_.max_pending);
}

void Agent::check_options(const AgentOptions& options)
{
    if (options.max_pending == 0 || options.max_events == 0)
    {
        throw std::invalid_argument("vehicle_sil::control::AgentOptions: max_pending and max_events must be > 0 (got "
                                    + std::to_string(options.max_pending) + " and " + std::to_string(options.max_events) + ")");
    }
    if (options.sample_period < SimDuration::zero())
    {
        throw std::invalid_argument("vehicle_sil::control::AgentOptions: sample_period must be >= 0 (0: every step)");
    }
}

void Agent::require_registering(const std::string& what) const
{
    if (sealed_.load(std::memory_order_acquire) || completed_.load(std::memory_order_acquire))
    {
        throw std::logic_error("vehicle_sil::control::Agent: " + what
                               + " after the schema was complete (by the start of the run, the first submit() or a "
                                 "transport such as control_silkit::AgentTransport): declare every variable before that");
    }
}

void Agent::complete_schema()
{
    if (completed_.load(std::memory_order_acquire))
    {
        return;
    }
    const std::lock_guard lock(schema_mutex_);
    if (completed_.load(std::memory_order_relaxed))
    {
        return;
    }
    if (complete_)
    {
        complete_(); // may throw: the schema stays open
    }
    close_schema();
}

void Agent::close_schema()
{
    // Once, when the schema is fixed: before the first step if a transport completed it, else in
    // the first step (the only allocation a step makes for the availability). The store below
    // publishes the vector to the threads that look at completed_ first.
    availability_.resize(infos_.size());
    for (std::size_t i = 0; i < infos_.size(); ++i)
    {
        availability_[i] = infos_[i].availability.value_or(Availability::Active);
    }
    completed_.store(true, std::memory_order_release);
}

void Agent::add(VariableInfo info, Variable variable)
{
    require_registering("variable '" + info.name + "' declared");
    const auto bad = [&](const std::string& why) {
        return std::invalid_argument("vehicle_sil::control::Agent: variable '" + info.name + "' " + why);
    };
    if (info.name.empty())
    {
        throw std::invalid_argument("vehicle_sil::control::Agent: a variable needs a name (an empty name was given)");
    }
    if (index_.count(info.name) != 0)
    {
        throw bad("is declared twice: give each variable of the agent its own name");
    }
    if (info.availability && static_cast<std::uint8_t>(*info.availability) > static_cast<std::uint8_t>(Availability::Inactive))
    {
        throw bad("has an availability that is none of Unknown, Active and Inactive");
    }
    if ((info.min && std::isnan(*info.min)) || (info.max && std::isnan(*info.max)))
    {
        throw bad("has a NaN limit");
    }
    if (info.min && info.max && *info.min > *info.max)
    {
        throw bad("has min > max");
    }
    if ((info.type == ValueType::Integer || info.type == ValueType::Enum)
        && ((info.min && *info.min > static_cast<double>(variable.int_max))
            || (info.max && *info.max < static_cast<double>(variable.int_min))))
    {
        throw bad("has limits outside its type");
    }
    if (info.type == ValueType::Enum)
    {
        if (info.items.empty())
        {
            throw bad("needs items");
        }
        std::set<std::string> names;
        std::set<std::int64_t> values;
        for (const auto& item : info.items)
        {
            if (item.value < variable.int_min || item.value > variable.int_max)
            {
                throw bad("has an item that does not fit its type: " + item.name);
            }
            if (!names.insert(item.name).second || !values.insert(item.value).second)
            {
                throw bad("has a duplicate item: " + item.name);
            }
        }
    }
    index_.emplace(info.name, infos_.size());
    infos_.push_back(std::move(info));
    variables_.push_back(std::move(variable));
}

void Agent::bind_driver(std::function<void()> wakeup, std::function<void()> complete)
{
    require_registering("bind_driver()");
    if (std::exchange(bound_, true))
    {
        throw std::logic_error("vehicle_sil::control::Agent: already bound to a driver of its steps (one driver per agent)");
    }
    complete_ = std::move(complete);
    const std::lock_guard lock(wakeup_mutex_);
    wakeup_ = std::move(wakeup);
}

void Agent::clear_wakeup()
{
    const std::lock_guard lock(wakeup_mutex_);
    wakeup_ = nullptr;
}

std::optional<std::string> Agent::check(const Write& write, std::pair<std::size_t, Value>& out, bool& parameter) const
{
    const auto it = index_.find(write.name);
    if (it == index_.end())
    {
        return detail::unknown_variable_reason({}, write.name, infos_);
    }
    const auto& info = infos_[it->second];
    const auto& variable = variables_[it->second];
    const auto fail = [&](const std::string& why) { return std::optional<std::string>(write.name + ": " + why); };
    if (info.causality == Causality::Output)
    {
        return fail("an output is not writable");
    }
    parameter = parameter || info.causality == Causality::Parameter;

    Value value = write.value;
    switch (info.type)
    {
    case ValueType::Bool:
        if (!std::holds_alternative<bool>(value))
        {
            return fail("needs a bool");
        }
        break;
    case ValueType::Integer:
    case ValueType::Enum:
    {
        if (std::holds_alternative<bool>(value))
        {
            return fail("needs an integer");
        }
        if (std::holds_alternative<double>(value))
        {
            const double d = std::get<double>(value);
            // Exactly representable integers only (2^63 itself is out of range).
            if (!std::isfinite(d) || d != std::trunc(d) || d < -kTwoPow63 || d >= kTwoPow63)
            {
                return fail("needs an integer, got " + describe(value));
            }
            value = static_cast<std::int64_t>(d);
        }
        const auto v = std::get<std::int64_t>(value);
        if (v < variable.int_min || v > variable.int_max)
        {
            return fail(describe(value) + " does not fit its type");
        }
        // Compared as integers: a double comparison loses precision above 2^53.
        if ((info.min && v < integer_at_least(*info.min)) || (info.max && v > integer_at_most(*info.max)))
        {
            return fail(describe(value) + " is out of range (allowed: " + format_range(info, true) + ")");
        }
        if (info.type == ValueType::Enum
            && std::none_of(info.items.begin(), info.items.end(), [v](const EnumItem& item) { return item.value == v; }))
        {
            return fail(describe(value) + " is not one of its values (allowed: " + format_enum_items(info.items) + ")");
        }
        break;
    }
    case ValueType::Real:
    {
        if (std::holds_alternative<bool>(value))
        {
            return fail("needs a number");
        }
        const double d = as_double(value);
        if (!std::isfinite(d) || std::fabs(d) > variable.real_max)
        {
            return fail(describe(value) + " is not a finite number of its type");
        }
        if ((info.min && d < *info.min) || (info.max && d > *info.max))
        {
            return fail(describe(value) + " is out of range (allowed: " + format_range(info, false) + ")");
        }
        value = d;
        break;
    }
    }
    out = {it->second, std::move(value)};
    return std::nullopt;
}

SubmitResult Agent::submit(Command command)
{
    const std::lock_guard transport(transport_mutex_);
    complete_schema(); // the schema the command is checked against is final from here
    sealed_.store(true, std::memory_order_release);
    stats_.submitted.fetch_add(1, std::memory_order_relaxed);
    const auto invalid = [&](std::string reason) {
        stats_.invalid.fetch_add(1, std::memory_order_relaxed);
        return SubmitResult{SubmitStatus::Invalid, std::move(reason)};
    };
    if (command.writes.empty())
    {
        return invalid("no writes");
    }
    Pending pending;
    pending.seq = command.seq;
    pending.at = command.at;
    pending.late = command.late;
    pending.writes.resize(command.writes.size());
    for (std::size_t i = 0; i < command.writes.size(); ++i)
    {
        if (auto error = check(command.writes[i], pending.writes[i], pending.writes_parameter))
        {
            SubmitResult refused = invalid(std::move(*error));
            refused.failed_write = static_cast<std::uint32_t>(i);
            return refused;
        }
    }
    if (pending.writes_parameter && stepped_.load(std::memory_order_acquire))
    {
        return invalid("a parameter is writable only before the first step");
    }
    {
        // finish() drains the queue under the same lock: a command is either queued before it
        // (and cancelled by it) or refused after it.
        const std::lock_guard lock(finish_mutex_);
        if (finished_)
        {
            return invalid("the simulation has ended");
        }
        if (in_flight_.fetch_add(1, std::memory_order_acq_rel) >= options_.max_pending || !commands_.try_push(pending))
        {
            in_flight_.fetch_sub(1, std::memory_order_acq_rel);
            stats_.busy.fetch_add(1, std::memory_order_relaxed);
            return SubmitResult{SubmitStatus::Busy, "too many commands in flight"};
        }
    }
    const std::lock_guard lock(wakeup_mutex_);
    if (wakeup_)
    {
        wakeup_();
    }
    return SubmitResult{};
}

std::size_t Agent::drain_results(std::vector<CommandResult>& out)
{
    const std::lock_guard transport(transport_mutex_);
    std::size_t n = 0;
    while (auto result = results_.try_pop())
    {
        out.push_back(std::move(*result));
        ++n;
    }
    in_flight_.fetch_sub(n, std::memory_order_acq_rel);
    return n;
}

std::size_t Agent::drain_events(std::vector<Event>& out)
{
    const std::lock_guard transport(transport_mutex_);
    std::size_t n = 0;
    while (auto event = events_.try_pop())
    {
        out.push_back(std::move(*event));
        ++n;
    }
    return n;
}

Snapshot Agent::latest() const
{
    const std::lock_guard transport(transport_mutex_);
    if (middle_.load(std::memory_order_acquire) & kFresh)
    {
        front_ = middle_.exchange(front_, std::memory_order_acq_rel) & ~kFresh;
    }
    return buffers_[front_];
}

AgentStats Agent::stats() const
{
    AgentStats s;
    s.submitted = stats_.submitted.load(std::memory_order_relaxed);
    s.busy = stats_.busy.load(std::memory_order_relaxed);
    s.invalid = stats_.invalid.load(std::memory_order_relaxed);
    s.applied = stats_.applied.load(std::memory_order_relaxed);
    s.late = stats_.late.load(std::memory_order_relaxed);
    s.rejected = stats_.rejected.load(std::memory_order_relaxed);
    s.cancelled = stats_.cancelled.load(std::memory_order_relaxed);
    s.events_dropped = stats_.events_dropped.load(std::memory_order_relaxed);
    return s;
}

void Agent::push_result(CommandResult result)
{
    // Cannot fail: every result belongs to one of at most max_pending commands in flight, and the
    // ring holds max_pending.
    static_cast<void>(results_.try_push(result));
}

void Agent::on_step_begin(SimTime now)
{
    // The profiling trace (docs/internals/trace.md): the commands applied in this step.
    trace::Span traceBegin("agent.step_begin", to_ns(now));
    if (!completed_.load(std::memory_order_acquire))
    {
        // A driver with a completion function completes the schema before its first step;
        // without one, the first step closes the registration.
        if (complete_)
        {
            throw std::logic_error("vehicle_sil::control::Agent::on_step_begin(): the schema is not complete; the driver "
                                   "that gave bind_driver() a completion function must call complete_schema() before "
                                   "its first step");
        }
        // Nothing to run, so the lock is free but for a first submit() that completes at this
        // moment (once, in the first step).
        complete_schema();
    }
    sealed_.store(true, std::memory_order_release);
    if (last_step_ && now <= *last_step_)
    {
        throw std::logic_error("Agent::on_step_begin(): time must increase");
    }
    due_.clear();
    while (auto popped = commands_.try_pop())
    {
        auto& command = *popped;
        if (!command.at || *command.at <= now)
        {
            // Late: a step at or after its time ran before the command arrived.
            const bool late = command.at && last_step_ && *last_step_ >= *command.at;
            if (late && command.late == LatePolicy::Reject)
            {
                stats_.late.fetch_add(1, std::memory_order_relaxed);
                trace::instant("agent.late", to_ns(now), command.seq);
                push_result({command.seq, CommandStatus::Late, std::nullopt, true, "its time had passed", 0U});
                continue;
            }
            const auto key = command.at.value_or(now); // a command without a time sorts as the current step
            due_.push_back({key, late, std::move(command)});
        }
        else
        {
            waiting_.push_back(std::move(command));
        }
    }
    // Waiting commands were not due at any earlier step, so they are never late.
    for (auto it = waiting_.begin(); it != waiting_.end();)
    {
        if (*it->at <= now)
        {
            const auto at = *it->at;
            due_.push_back({at, false, std::move(*it)});
            it = waiting_.erase(it);
        }
        else
        {
            ++it;
        }
    }
    // Insertion sort: stable, allocates nothing, and the lists are short.
    for (std::size_t i = 1; i < due_.size(); ++i)
    {
        for (std::size_t j = i; j > 0; --j)
        {
            auto& a = due_[j - 1];
            auto& b = due_[j];
            const bool before = b.at != a.at ? b.at < a.at : b.command.seq < a.command.seq;
            if (!before)
            {
                break;
            }
            std::swap(a, b);
        }
    }
    // Advance last_step_ before invoking variable setters so Agent::log() called inside a setter
    // (e.g. ecu.connected bus disconnect/reconnect) stamps the step in which the write takes effect.
    // Parameter-write rejection still checks stepped_ (true only from the second step onward).
    last_step_ = now;
    traceBegin.set_arg(due_.size());
    for (auto& due : due_)
    {
        trace::instant("agent.apply", to_ns(now), due.command.seq);
        apply(due.command, now, due.late);
    }
    due_.clear();
    stepped_.store(true, std::memory_order_release);
}

void Agent::apply(Pending& command, SimTime now, bool late)
{
    if (command.writes_parameter && stepped_.load(std::memory_order_relaxed))
    {
        stats_.rejected.fetch_add(1, std::memory_order_relaxed);
        push_result({command.seq, CommandStatus::Rejected, std::nullopt, late, "a parameter is writable only before the first step", 0U});
        return;
    }
    // The setters are called one after the other, and one that throws ends the command there:
    // the writes before it stay applied (a setter cannot be undone), it and the ones after it
    // are not. CommandResult::applied_writes says how many took effect; the reason also begins
    // with the variable's name, as a refusal of submit() does.
    std::size_t at = 0;
    const auto rejected = [&](const std::string& why) {
        stats_.rejected.fetch_add(1, std::memory_order_relaxed);
        push_result({command.seq, CommandStatus::Rejected, std::nullopt, late, infos_[command.writes[at].first].name + ": " + why,
                     static_cast<std::uint32_t>(at)});
    };
    try
    {
        for (; at < command.writes.size(); ++at)
        {
            variables_[command.writes[at].first].set(command.writes[at].second);
        }
    }
    catch (const std::exception& e)
    {
        rejected(std::string("a setter threw: ") + e.what());
        return;
    }
    catch (...)
    {
        rejected("a setter threw");
        return;
    }
    stats_.applied.fetch_add(1, std::memory_order_relaxed);
    push_result({command.seq, CommandStatus::Applied, now, late, {}, static_cast<std::uint32_t>(command.writes.size())});
}

void Agent::on_step_end(SimTime now)
{
    trace::Span traceEnd("agent.step_end", to_ns(now));
    const Snapshot* sampled = nullptr;
    if (!next_sample_ || now >= *next_sample_)
    {
        sampled = &sample(now);
        if (options_.sample_period > SimDuration::zero())
        {
            // The next multiple of the period after `now`, as Peer::every() counts.
            const auto periods = now.time_since_epoch() / options_.sample_period + 1;
            next_sample_ = SimTime{} + options_.sample_period * periods;
        }
    }
    traceEnd.set_arg(sampled != nullptr ? 1 : 0);
    if (step_sink_)
    {
        step_sink_(now, sampled);
    }
}

std::vector<std::optional<Value>> Agent::read_values() const
{
    std::vector<std::optional<Value>> out;
    out.reserve(variables_.size());
    for (const Variable& variable : variables_)
    {
        try
        {
            out.emplace_back(variable.get());
        }
        catch (...)
        {
            out.emplace_back(std::nullopt);
        }
    }
    return out;
}

const Snapshot& Agent::sample(SimTime now)
{
    auto& buffer = buffers_[back_];
    buffer.values.resize(variables_.size()); // allocates once per buffer, in its first sample
    for (std::size_t i = 0; i < variables_.size(); ++i)
    {
        buffer.values[i] = variables_[i].get();
    }
    buffer.time = now;
    buffer.sequence = ++sample_sequence_;
    back_ = middle_.exchange(back_ | kFresh, std::memory_order_acq_rel) & ~kFresh;
    // Handed over, and from now on only read (by latest() too) until this thread gets it back as
    // its back buffer, which is at its next sample at the earliest.
    return buffer;
}

void Agent::set_step_sink(StepSink sink)
{
    if (!sink)
    {
        throw std::invalid_argument("vehicle_sil::control::Agent::set_step_sink(): the function is empty");
    }
    if (step_sink_)
    {
        throw std::logic_error("vehicle_sil::control::Agent::set_step_sink(): the agent has a step sink already (one "
                               "transport sends from its steps); attach one such transport per agent");
    }
    const std::lock_guard lock(finish_mutex_);
    if (stepped_.load(std::memory_order_acquire) || finished_)
    {
        throw std::logic_error("vehicle_sil::control::Agent::set_step_sink(): the steps have begun; set the step sink "
                               "(attach the transport) before the first step");
    }
    step_sink_ = std::move(sink);
}

void Agent::log(EventLevel level, std::string text)
{
    Event event{last_step_.value_or(SimTime{}), level, std::move(text)};
    if (!events_.try_push(event))
    {
        stats_.events_dropped.fetch_add(1, std::memory_order_relaxed);
    }
}

void Agent::set_availability(std::string_view name, Availability state)
{
    const auto bad = [&](const std::string& why) {
        return std::invalid_argument("vehicle_sil::control::Agent::set_availability(): " + why);
    };
    if (!completed_.load(std::memory_order_acquire))
    {
        throw std::logic_error("vehicle_sil::control::Agent::set_availability(): the schema is not complete yet, so '"
                               + std::string(name) + "' has no state to change: give the state it starts with in its "
                                 "declaration (VariableOptions::availability), and call set_availability() from a step");
    }
    const auto it = index_.find(name);
    if (it == index_.end())
    {
        throw bad("the agent has no variable '" + std::string(name) + "': use the name it was declared with");
    }
    if (!infos_[it->second].availability)
    {
        throw bad("variable '" + std::string(name) + "' does not report its availability: declare it with "
                  "VariableOptions::availability (the state it starts with, e.g. Availability::Unknown)");
    }
    if (static_cast<std::uint8_t>(state) > static_cast<std::uint8_t>(Availability::Inactive))
    {
        throw bad("the state given for '" + std::string(name) + "' is none of Unknown, Active and Inactive");
    }
    if (availability_[it->second] != state)
    {
        availability_[it->second] = state;
        ++availability_version_;
    }
}

void Agent::finish()
{
    const auto cancel = [&](Pending& command) {
        stats_.cancelled.fetch_add(1, std::memory_order_relaxed);
        push_result({command.seq, CommandStatus::Cancelled, std::nullopt, false, "the simulation ended", 0U});
    };
    const std::lock_guard lock(finish_mutex_);
    finished_ = true;
    while (auto popped = commands_.try_pop())
    {
        cancel(*popped);
    }
    for (auto& command : waiting_)
    {
        cancel(command);
    }
    waiting_.clear();
}

} // namespace vehicle_sil::control
