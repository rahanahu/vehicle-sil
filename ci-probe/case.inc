TEST_CASE(early_probe_during_hello)
{
    const bool fixed = std::string(std::getenv("EXPECT_DEFER")) == "1";
    for (int trial = 0; trial < 13; ++trial)
    {
        const bool fail = trial == 12;
        const int count = trial == 10 ? 3 : trial == 11 ? 0 : 1;
        study::early = study::sent = study::foreign = study::late = 0;
        const InProcessRegistry registry;
        RawHub hub(registry.uri);
        TestEcu a("A", registry.uri, {.transport = false, .virtual_time = false});
        AgentTransportOptions opts;
        opts.last_word_wait = 0ms;
        opts.step = SimDuration::zero();
        std::uint64_t id = 0;
        auto probe = [&](std::uint64_t target) { hub.send(static_cast<std::uint8_t>(wire::Kind::Probe), target); };
        struct Injected {};
        study::before_open = [&](std::uint64_t session) {
            id = session;
            CHECK(eventually([&] { const std::lock_guard lock(hub.mutex); return hub.sessions["A"] == session; }, 10s));
            CHECK(eventually([&] { if (study::foreign.load()) { return true; } probe(session ^ 1ULL); return false; }, 10s));
            for (int n = 0; n < count; ++n) { probe(session); }
            CHECK(eventually([&] { return study::early.load() == count; }, 10s));
            CHECK(study::sent.load() == 0);
            if (fail) { throw Injected{}; }
        };
        std::unique_ptr<AgentTransport> transport;
        try { transport = std::make_unique<AgentTransport>(a.peer->agent(), a.peer->runtime(), opts); }
        catch (const Injected&) { CHECK(fail); }
        study::before_open = {};
        CHECK(static_cast<bool>(transport) == !fail);
        auto ready = [&] { const std::lock_guard lock(hub.mutex); return hub.ready.count(id) != 0; };
        const bool expected = fixed && count > 0 && !fail;
        if (expected) { CHECK(eventually(ready, 10s)); }
        CHECK(ready() == expected);
        CHECK(study::sent.load() == static_cast<int>(expected));
        CHECK(study::late.load() == 0);
        std::printf("CHECK_REAL fixed=%d trial=%d early=%d foreign=%d injected=%d no_retry_ready=%d sent=%d\n",
                    static_cast<int>(fixed), trial, count, study::foreign.load(), static_cast<int>(fail),
                    static_cast<int>(ready()), study::sent.load());
        if (!fail)
        {
            probe(id);
            CHECK(eventually([&] { return ready() && study::sent.load() == static_cast<int>(expected) + 1; }, 10s));
            transport.reset();
        }
        probe(id);
        CHECK(eventually([&] { return study::early.load() == count + 1; }, 10s));
        CHECK(study::sent.load() == static_cast<int>(expected) + static_cast<int>(!fail));
        std::printf("CHECK_REAL trial=%d closed_or_failed_no_response=1\n", trial);
    }
}
