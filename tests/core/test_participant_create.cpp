// SPDX-License-Identifier: MIT
//
// The retries of create_participant() with a made-up SIL Kit call (detail::create_participant_retrying),
// and a check that SIL Kit's sources still contain the texts the retries go by.
#include "participant_create.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/core/participant_runtime.hpp"

#include <chrono>
#include <cstddef>
#include <fstream>
#include <functional>
#include <iterator>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using vehicle_sil::unit::throws;
using vehicle_sil::unit::throws_if;
using vehicle_sil::unit::throws_with;

const std::string kTimeout = std::string(detail::kJoinTimeoutText) + ": Gone (unreachable) is waiting for reply";
const std::string kNameInUse = "A participant with the same name 'Engine' " + std::string(detail::kNameInUseText) + " default";

/// Plays SIL Kit's CreateParticipant(): each call throws the next message of `failures` as a
/// SilKit::ProtocolError; after the last one, it succeeds (with no participant, which the retries
/// only pass on).
struct FakeSilKit
{
    explicit FakeSilKit(std::vector<std::string> failures_first) : failures(std::move(failures_first)) {}

    std::vector<std::string> failures;
    std::vector<std::chrono::milliseconds> call_times;
    std::chrono::milliseconds notice_time{};
    std::chrono::steady_clock::time_point now{};
    std::size_t calls = 0;
    std::vector<std::string> notices;

    std::unique_ptr<SilKit::IParticipant> create(std::chrono::milliseconds name_in_use_wait = 0ms,
                                                 const std::function<std::string()>& cancel = {})
    {
        return detail::create_participant_retrying(
            [this]() -> std::unique_ptr<SilKit::IParticipant> {
                const auto i = calls++;
                if (i < call_times.size())
                {
                    now += call_times[i];
                }
                if (i < failures.size())
                {
                    throw SilKit::ProtocolError(failures[i]);
                }
                return nullptr;
            },
            "Engine", name_in_use_wait,
            [this](std::string_view text) {
                notices.emplace_back(text);
                now += notice_time;
            },
            {.now = [this] { return now; }, .sleep_for = [this](auto delay) { now += delay; }}, cancel);
    }
};

bool contains(const std::string& text, std::string_view part)
{
    return text.find(part) != std::string::npos;
}

} // namespace

TEST_CASE(create_participant_creates_once_more_after_a_join_timeout)
{
    FakeSilKit silkit({kTimeout});
    CHECK(silkit.create() == nullptr);
    CHECK_EQ(silkit.calls, 2u);
    CHECK_EQ(silkit.notices.size(), 1u);
    CHECK(contains(silkit.notices.at(0), "\"Engine\" timed out joining the simulation and is created once more"));
    CHECK(contains(silkit.notices.at(0), kTimeout));
}

TEST_CASE(create_participant_gives_up_after_a_second_join_timeout)
{
    FakeSilKit silkit({kTimeout, kTimeout, kTimeout});
    CHECK(throws_if<SilKit::ProtocolError>([&] { static_cast<void>(silkit.create()); },
                                           [](const SilKit::ProtocolError& e) {
                                               const std::string what = e.what();
                                               return contains(what, kTimeout) &&
                                                      contains(what, "timed out a second time after it was created once more");
                                           }));
    CHECK_EQ(silkit.calls, 2u);
    CHECK_EQ(silkit.notices.size(), 1u);
}

TEST_CASE(create_participant_does_not_retry_other_failures)
{
    FakeSilKit silkit({"Timeout while connecting to the registry"});
    CHECK(throws_with<SilKit::ProtocolError>([&] { static_cast<void>(silkit.create(5s)); },
                                             "Timeout while connecting to the registry"));
    CHECK_EQ(silkit.calls, 1u);
    CHECK(silkit.notices.empty());
}

TEST_CASE(create_participant_zero_name_wait_still_allows_one_join_retry)
{
    FakeSilKit silkit({kTimeout, kNameInUse});
    silkit.call_times = {10s};
    CHECK(throws<NameInUseError>([&] { static_cast<void>(silkit.create(0ms)); }));
    CHECK_EQ(silkit.calls, 2u);
}

TEST_CASE(create_participant_retries_a_transient_name_refusal_after_a_slow_join_timeout)
{
    FakeSilKit silkit({kTimeout, kNameInUse});
    silkit.call_times = {10s};
    CHECK(silkit.create(5s) == nullptr);
    CHECK_EQ(silkit.calls, 3u);
    CHECK_EQ(silkit.notices.size(), 1u);
}

TEST_CASE(create_participant_name_wait_expires_after_a_slow_join_timeout)
{
    FakeSilKit silkit({kTimeout, kNameInUse, kNameInUse, kNameInUse});
    silkit.call_times = {10s};
    // The two retry delays consume the whole budget.
    CHECK(throws<NameInUseError>([&] { static_cast<void>(silkit.create(100ms)); }));
    CHECK_EQ(silkit.calls, 3u);
}

TEST_CASE(create_participant_join_timeout_preserves_only_the_remaining_name_wait)
{
    FakeSilKit silkit({kNameInUse, kTimeout, kNameInUse, kNameInUse, kNameInUse});
    silkit.call_times = {100ms, 10s};
    // The first refusal and delay use 150 ms. The next two delays use the remaining 100 ms.
    CHECK(throws<NameInUseError>([&] { static_cast<void>(silkit.create(250ms)); }));
    CHECK_EQ(silkit.calls, 4u);
}

TEST_CASE(create_participant_uses_the_actual_join_duration_and_the_remainder_of_five_seconds)
{
    FakeSilKit silkit({kNameInUse, kTimeout, kNameInUse, kNameInUse});
    // 2950 ms and the first delay spend 3 s. Exclude the 7 s join, then spend exactly the
    // remaining 2 s on two delays and a slow refusal. A fresh budget would allow a fifth call.
    silkit.call_times = {2950ms, 7s, 1900ms};
    CHECK(throws_with<NameInUseError>([&] { static_cast<void>(silkit.create(5s)); }, "name retry budget 5000 ms"));
    CHECK_EQ(silkit.calls, 4u);
    CHECK(silkit.now.time_since_epoch() == 12s);
}

TEST_CASE(create_participant_checks_for_cancellation_before_the_join_retry)
{
    FakeSilKit silkit({kTimeout});
    const auto cancel = [&] { return silkit.notices.empty() ? "" : "stop during join"; };
    CHECK(throws_with<std::runtime_error>([&] { static_cast<void>(silkit.create(2s, cancel)); }, "stop during join"));
    CHECK_EQ(silkit.calls, 1u);
    CHECK_EQ(silkit.notices.size(), 1u);
}

TEST_CASE(create_participant_notice_counts_towards_the_name_wait)
{
    FakeSilKit silkit({kTimeout, kNameInUse});
    silkit.call_times = {10s};
    silkit.notice_time = 50ms;
    CHECK(throws<NameInUseError>([&] { static_cast<void>(silkit.create(100ms)); }));
    CHECK_EQ(silkit.calls, 2u);
}

TEST_CASE(create_participant_retries_a_join_timeout_once_in_all)
{
    // Waiting for the name between two join timeouts does not allow a second join retry.
    FakeSilKit silkit({kTimeout, kNameInUse, kTimeout});
    CHECK(throws_with<SilKit::ProtocolError>([&] { static_cast<void>(silkit.create(5s)); }, "a second time"));
    CHECK_EQ(silkit.calls, 3u);
    CHECK_EQ(silkit.notices.size(), 1u);
}

TEST_CASE(silkit_still_writes_the_texts_create_participant_matches)
{
    // SIL Kit has no error kinds; create_participant() goes by these texts. If this fails after an
    // update of SIL Kit, find the new texts and change them in participant_create.hpp.
    const std::string silkit = VEHICLE_SIL_SILKIT_SOURCE_DIR;
    if (!std::ifstream(silkit + "/CMakeLists.txt"))
    {
        throw unit::Skipped("SIL Kit's sources are not on this computer (" + silkit + ")");
    }
    const auto source_contains = [&](const std::string& file, std::string_view text) {
        std::ifstream in(silkit + "/SilKit/source/core/vasio/" + file);
        const std::string content{std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>()};
        return !content.empty() && contains(content, text);
    };
    CHECK(source_contains("VAsioConnection.cpp", detail::kJoinTimeoutText));
    CHECK(source_contains("VAsioRegistry.cpp", detail::kNameInUseText));
}
