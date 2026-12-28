// SPDX-License-Identifier: MIT
//
// The launch_run scenarios about run --scenario --timeline: the timeline file of a run:
//
//   timeline         run --scenario --timeline: the file of a run that passes (the same file from a
//                    second run and at a speed; the run's own output is what it is without --timeline,
//                    but for the file's name), of a run that fails, a file that cannot be opened
//                    (nothing starts, exit code 3), runs that stop_at_ms and --timeout-ms end and one
//                    that does not start, a file that cannot be written (Linux: /dev/full), the
//                    command line
//   timeline_record  --record, optional record-only ECU invariance, --record-after-fail-ms, manual
//                    run --record + --timeline, and --after-scenario pause handover
//   timeline_events  virtual-timestamped structured ECU events (--record-events)
//   timeline_can     virtual-timestamped CAN frame recording (--record-can)
#include "launch_run_support.hpp"

#include <array>
#include <bit>
#include <string_view>

namespace {

std::string read_raw_bytes(const fs::path& path)
{
    std::ifstream in(path, std::ios::binary);
    require(in.is_open(), "cannot open file in binary mode: " + path.string());
    return std::string((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
}

std::string sha256_hex_raw(std::string_view data)
{
    constexpr std::array<std::uint32_t, 64> kK{
        0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
        0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
        0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
        0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
        0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
        0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
        0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
        0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
    };
    const auto compress = [&](std::array<std::uint32_t, 8>& st, const std::uint8_t* block) {
        std::array<std::uint32_t, 64> w{};
        for (std::size_t t = 0; t < 16; ++t)
        {
            w[t] = (static_cast<std::uint32_t>(block[t * 4]) << 24) |
                   (static_cast<std::uint32_t>(block[t * 4 + 1]) << 16) |
                   (static_cast<std::uint32_t>(block[t * 4 + 2]) << 8) |
                   static_cast<std::uint32_t>(block[t * 4 + 3]);
        }
        for (std::size_t t = 16; t < 64; ++t)
        {
            const std::uint32_t s0 = std::rotr(w[t - 15], 7) ^ std::rotr(w[t - 15], 18) ^ (w[t - 15] >> 3);
            const std::uint32_t s1 = std::rotr(w[t - 2], 17) ^ std::rotr(w[t - 2], 19) ^ (w[t - 2] >> 10);
            w[t] = w[t - 16] + s0 + w[t - 7] + s1;
        }
        std::uint32_t a = st[0], b = st[1], c = st[2], d = st[3], e = st[4], f = st[5], g = st[6], h = st[7];
        for (std::size_t t = 0; t < 64; ++t)
        {
            const std::uint32_t S1 = std::rotr(e, 6) ^ std::rotr(e, 11) ^ std::rotr(e, 25);
            const std::uint32_t ch = (e & f) ^ ((~e) & g);
            const std::uint32_t t1 = h + S1 + ch + kK[t] + w[t];
            const std::uint32_t S0 = std::rotr(a, 2) ^ std::rotr(a, 13) ^ std::rotr(a, 22);
            const std::uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
            const std::uint32_t t2 = S0 + maj;
            h = g;
            g = f;
            f = e;
            e = d + t1;
            d = c;
            c = b;
            b = a;
            a = t1 + t2;
        }
        st[0] += a;
        st[1] += b;
        st[2] += c;
        st[3] += d;
        st[4] += e;
        st[5] += f;
        st[6] += g;
        st[7] += h;
    };
    std::array<std::uint32_t, 8> st{0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
                                    0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u};
    std::size_t offset = 0;
    while (data.size() - offset >= 64)
    {
        std::array<std::uint8_t, 64> blk{};
        for (std::size_t i = 0; i < 64; ++i)
        {
            blk[i] = static_cast<std::uint8_t>(data[offset + i]);
        }
        compress(st, blk.data());
        offset += 64;
    }
    std::array<std::uint8_t, 64> tail{};
    const std::size_t rem = data.size() - offset;
    for (std::size_t i = 0; i < rem; ++i)
    {
        tail[i] = static_cast<std::uint8_t>(data[offset + i]);
    }
    tail[rem] = 0x80u;
    if (rem >= 56)
    {
        compress(st, tail.data());
        tail.fill(0);
    }
    const std::uint64_t bits = static_cast<std::uint64_t>(data.size()) * 8u;
    for (std::size_t i = 0; i < 8; ++i)
    {
        tail[56 + i] = static_cast<std::uint8_t>((bits >> ((7 - i) * 8)) & 0xffu);
    }
    compress(st, tail.data());
    static constexpr char kHex[] = "0123456789abcdef";
    std::string out;
    out.reserve(64);
    for (const std::uint32_t word : st)
    {
        for (int shift = 28; shift >= 0; shift -= 4)
        {
            out.push_back(kHex[(word >> shift) & 0xfu]);
        }
    }
    return out;
}

bool is_valid_utf8(std::string_view s)
{
    std::size_t i = 0;
    while (i < s.size())
    {
        const auto c = static_cast<unsigned char>(s[i]);
        if (c <= 0x7fu)
        {
            ++i;
        }
        else if ((c & 0xe0u) == 0xc0u)
        {
            if (i + 1 >= s.size() || (static_cast<unsigned char>(s[i + 1]) & 0xc0u) != 0x80u || c < 0xc2u)
            {
                return false;
            }
            i += 2;
        }
        else if ((c & 0xf0u) == 0xe0u)
        {
            if (i + 2 >= s.size())
            {
                return false;
            }
            const auto b1 = static_cast<unsigned char>(s[i + 1]);
            const auto b2 = static_cast<unsigned char>(s[i + 2]);
            if ((b1 & 0xc0u) != 0x80u || (b2 & 0xc0u) != 0x80u)
            {
                return false;
            }
            if ((c == 0xe0u && b1 < 0xa0u) || (c == 0xedu && b1 >= 0xa0u))
            {
                return false;
            }
            i += 3;
        }
        else if ((c & 0xf8u) == 0xf0u)
        {
            if (i + 3 >= s.size() || c > 0xf4u)
            {
                return false;
            }
            const auto b1 = static_cast<unsigned char>(s[i + 1]);
            const auto b2 = static_cast<unsigned char>(s[i + 2]);
            const auto b3 = static_cast<unsigned char>(s[i + 3]);
            if ((b1 & 0xc0u) != 0x80u || (b2 & 0xc0u) != 0x80u || (b3 & 0xc0u) != 0x80u)
            {
                return false;
            }
            if ((c == 0xf0u && b1 < 0x90u) || (c == 0xf4u && b1 >= 0x90u))
            {
                return false;
            }
            i += 4;
        }
        else
        {
            return false;
        }
    }
    return true;
}

std::string json_escape_string(std::string_view s)
{
    std::string out;
    out.reserve(s.size());
    for (const char ch : s)
    {
        if (ch == '\\' || ch == '"')
        {
            out.push_back('\\');
        }
        out.push_back(ch);
    }
    return out;
}

std::string require_timeline_content_matches_file(const std::string& json_out, const std::string& tl_name,
                                                  const fs::path& tl_path, bool compact, const std::string& label)
{
    const std::string raw = read_raw_bytes(tl_path);
    require(!raw.empty() && raw.back() == '\n' && raw.find('\r') == std::string::npos && is_valid_utf8(raw),
            label + ": raw timeline file must be non-empty LF-terminated UTF-8: " + tl_path.string());
    const std::string digest = sha256_hex_raw(raw);
    const std::string escaped = json_escape_string(tl_name);
    const std::string expected =
        compact
            ? "\"timeline\":\"" + escaped + "\",\"timeline_content\":{\"bytes\":" + std::to_string(raw.size()) +
                  ",\"sha256\":\"" + digest + "\"}"
            : "  \"timeline\": \"" + escaped + "\",\n  \"timeline_content\": {\n    \"bytes\": " +
                  std::to_string(raw.size()) + ",\n    \"sha256\": \"" + digest + "\"\n  }";
    require(contains(json_out, expected),
            label + ": expected timeline_content " + expected + " in:\n" + json_out);
    return digest;
}

std::string strip_timeline_content_pretty(std::string text)
{
    const std::string key = ",\n  \"timeline_content\": {\n";
    const auto pos = text.find(key);
    if (pos != std::string::npos)
    {
        const auto end = text.find("\n  }", pos + key.size());
        if (end != std::string::npos)
        {
            text.erase(pos, (end + 4) - pos);
        }
    }
    return text;
}

} // namespace

/// vehicle_sil_launch test: every scenario of a directory with every variant, one run after the
/// other; a scenario that is not for a variant is skipped, a failed run does not end the test,
/// and the table and the JSON have every run.
void timeline(const Options& o)
{
    const std::string passing = "vehicle_sil_scenario: 2\n"
                                "name: square wave\n"
                                "steps:\n"
                                "  - set: { Body.level: 20, Door.mode: off }\n"
                                "  - at_ms: 100\n"
                                "    wave: { Body.level: { square: { low: 20, high: 30, period_ms: 40 }, for_ms: 100 } }\n"
                                "    expect: { Body.level: { ge: 20, le: 30 } }\n"
                                "  - expect: { Body.level_changed_at_ms: 200, Door.mode_now: off }\n";
    const fs::path dir = scenario_ecus(o, "", passing);
    const std::vector<std::string> plain{"run", "sim.yaml", "--scenario", "s.yaml"};
    const auto with = [&plain](std::vector<std::string> more) {
        std::vector<std::string> args = plain;
        args.insert(args.end(), more.begin(), more.end());
        return args;
    };
    // The file is written, and said on standard error; the directory is made if it is not there.
    const Captured first = launch(o, with({"--timeline", "out/first.json"}), dir);
    expect_code(first, 0, "run --timeline");
    require(contains(lf(first.standard_error), "\n[vehicle_sil_launch] timeline: out/first.json\n"),
            "the line that says where the timeline is:\n" + lf(first.standard_error));
    const std::string file = read_text(dir / "out" / "first.json");
    require(!contains(file, "\r"), "the timeline has LF line ends on every system");
    require(contains(file, "{\n  \"vehicle_sil_timeline\": 4,\n") && !contains(file, "\"stage\"") &&
                contains(file, "  \"file\": \"sim.yaml\",\n") &&
                contains(file, "  \"variant\": null,\n  \"params\": [],\n  \"time_step_ms\": 10,\n") &&
                contains(file, "    \"file\": \"s.yaml\",\n    \"name\": \"square wave\",\n    \"status\": \"passed\",\n"),
            "the head of the timeline:\n" + file);
    // What the scenario wrote (the wave: one point a line, the end value last) and saw.
    require(contains(file, "      \"variable\": \"Body.level\",\n      \"source\": \"written\",\n      \"encoding\": \"all\",\n"
                           "      \"columns\": [\"at_ms\", \"value\"],\n      \"samples\": null,\n      \"first_ms\": null,\n      \"last_ms\": null,\n      \"not_applied_from\": null,\n      \"points\": [\n        [0, 20],\n        [100, 30],\n        [110, 30],\n        [120, 20],\n"),
            "the written values:\n" + file);
    require(contains(file, "      \"variable\": \"Body.level\",\n      \"source\": \"sampled\",\n      \"encoding\": \"changes\",\n"),
            "the sampled values:\n" + file);
    require(contains(file, "        \"mode\": \"during\",\n        \"from_ms\": 100,\n        \"to_ms\": 200,\n"),
            "the watch beside the wave:\n" + file);
    // The lines of the inputs: the wave has its values itself, so no base.
    require(contains(file, "      \"variable\": \"Body.level\",\n      \"kind\": \"wave\",\n      \"line\": 5,\n      \"step\": 2,\n"
                           "      \"from_ms\": 100,\n      \"to_ms\": 200,\n      \"base\": null,\n      \"base_source\": null,\n"
                           "      \"shape\": {\n        \"type\": \"square\",\n        \"low\": 20,\n        \"high\": 30,\n"
                           "        \"period_ms\": 40,\n        \"for_ms\": 100\n      },\n") &&
                contains(file, "      \"lines\": [0, 1],\n") && contains(file, "      \"lines\": [2],\n"),
            "the lines of the inputs:\n" + file);
    // The run's own output is the one without --timeline.
    const Captured without = launch(o, plain, dir);
    expect_code(without, 0, "run without --timeline");
    expect_text(first.standard_output, without.standard_output, "standard output with --timeline");
    require(!contains(lf(without.standard_error), "[vehicle_sil_launch] timeline:"), "no word of a timeline without --timeline:\n" + lf(without.standard_error));
    const Captured json = launch(o, with({"--json", "--timeline", "second.json"}), dir);
    expect_code(json, 0, "run --json --timeline");
    const std::string second_sha =
        require_timeline_content_matches_file(lf(json.standard_output), "second.json", dir / "second.json", false,
                                              "run --json --timeline second.json");
    require(!contains(scenario_json(lf(json.standard_output)), "\"timeline\"") &&
                !contains(scenario_json(lf(json.standard_output)), "\"inputs\"") &&
                !contains(scenario_json(lf(json.standard_output)), "\"lines\""),
            "the result names the timeline at top level and omits scenario.timeline/inputs/lines:\n" + lf(json.standard_output));
    const Captured jsonWithout = launch(o, with({"--json"}), dir);
    require(contains(lf(jsonWithout.standard_output), "\n  },\n  \"timeline\": null\n}\n") &&
                !contains(lf(jsonWithout.standard_output), "\"timeline_content\"") &&
                !contains(scenario_json(lf(jsonWithout.standard_output)), "\"timeline\""),
            "top-level timeline of the result is null without --timeline:\n" + lf(jsonWithout.standard_output));
    // The same run gives the same file: nothing of the wall clock is in it, also at a speed.
    expect_text(read_text(dir / "second.json"), file, "the timeline of a second run");
    const Captured third = launch(o, with({"--json", "--speed", "4", "--timeline", "third.json"}), dir);
    expect_code(third, 0, "run --speed 4 --timeline");
    const std::string third_sha =
        require_timeline_content_matches_file(lf(third.standard_output), "third.json", dir / "third.json", false,
                                              "run --json --speed 4 --timeline third.json");
    require(third_sha == second_sha, "identical runs to distinct paths must emit identical timeline_content sha256");
    expect_text(read_text(dir / "third.json"), file, "the timeline at a speed");
    // A run that falls behind real time (an ECU that takes 20 ms for a step, at four times real
    // time) says so in its result, and gives the same file: nothing of the pace is in it.
    write_file(dir / "Body.behaviour", "scenario-variables slow-ms 20\n");
    const Captured late = launch(o, with({"--speed", "4", "--timeline", "late.json"}), dir);
    expect_code(late, 0, "a run that falls behind, with --timeline");
    require(contains(lf(late.standard_output), "[behind-real-time]"), "the run fell behind real time:\n" + lf(late.standard_output));
    expect_text(read_text(dir / "late.json"), file, "the timeline of a run that fell behind real time");
    write_file(dir / "Body.behaviour", "scenario-variables\n");
    // With serve --once the line is a log event, and the result names the file and timeline_content.
    const Captured events = launch(o, {"serve", "--once", "sim.yaml", "--scenario", "s.yaml", "--timeline", "fourth.json"}, dir);
    expect_code(events, 0, "serve --once --timeline");
    require(contains(lf(events.standard_output), "\"line\":\"timeline: fourth.json\""),
            "the events name the timeline:\n" + lf(events.standard_output));
    const std::string fourth_sha =
        require_timeline_content_matches_file(lf(events.standard_output), "fourth.json", dir / "fourth.json", true,
                                              "serve --once --timeline fourth.json");
    require(fourth_sha == second_sha, "serve --once timeline_content sha256 matches run --json");
    expect_text(read_text(dir / "fourth.json"), file, "the timeline with serve --once");

    // Resident `serve`: passing run emits matching timeline_content; subsequent check_failed run
    // targeting the same path preserves the existing file and omits timeline_content.
    {
        Live srv(Live::Raw{}, o, dir, {"serve", "sim.yaml"});
        static_cast<void>(srv.wait_for({"\"event\":\"hello\""}));
        srv.write("{\"command\":\"run\",\"id\":1,\"intent\":{\"scenario\":\"s.yaml\"},\"timeline\":\"serve_res.json\"}\n");
        const std::string res1 = srv.wait_for({"\"event\":\"result\"", "\"timeline\":\"serve_res.json\""});
        const std::string srv_sha =
            require_timeline_content_matches_file(res1, "serve_res.json", dir / "serve_res.json", true,
                                                  "resident serve run 1");
        require(srv_sha == second_sha, "resident serve timeline_content matches run --json");

        const std::string saved_serve_raw = read_raw_bytes(dir / "serve_res.json");
        srv.write("{\"command\":\"run\",\"id\":2,\"intent\":{\"scenario\":\"missing_serve_s.yaml\"},\"timeline\":\"serve_res.json\"}\n");
        const std::string res2 = srv.wait_for({"\"event\":\"result\"", "\"result\":\"check_failed\""});
        require(contains(res2, "\"timeline\":null") && !contains(res2, "\"timeline_content\""),
                "resident serve check_failed must omit timeline_content:\n" + res2);
        require(read_raw_bytes(dir / "serve_res.json") == saved_serve_raw,
                "resident serve check_failed must preserve existing timeline file");
        srv.process().close_input();
        const auto [status, lines] = srv.finish_unchecked();
        require(status && !status->signal && status->code == 0,
                "resident serve exited cleanly: " + code_text(status) + "\n" + out_of(lines));
    }

    // A file that cannot be opened: said before anything starts, as a set-up error.
    const Captured closed = launch(o, with({"--timeline", "s.yaml/in-a-file.json"}), dir);
    expect_code(closed, 3, "--timeline in a directory that is a file");
    require(contains(lf(closed.standard_output),
                     "cannot set up the simulation: cannot write the timeline s.yaml/in-a-file.json: check that --timeline names a "
                     "file in a directory you can write to (the file is opened before anything starts, so that a run is not "
                     "lost for it) [setup]"),
            "the set-up error:\n" + lf(closed.standard_output));
    require(!contains(lf(closed.standard_error), "registry at"), "nothing was started:\n" + lf(closed.standard_error));
    const Captured closedJson = launch(o, with({"--json", "--timeline", "s.yaml/in-a-file.json"}), dir);
    expect_code(closedJson, 3, "--json --timeline in a directory that is a file");
    require(contains(lf(closedJson.standard_output), "\"timeline\": null") &&
                !contains(lf(closedJson.standard_output), "\"timeline_content\""),
            "setup failure JSON omits timeline_content:\n" + lf(closedJson.standard_output));

    // A scenario that fails: the file is written all the same, with what failed as numbers, and
    // run --json emits matching timeline_content.
    write_file(dir / "s.yaml", "vehicle_sil_scenario: 2\n"
                               "steps:\n"
                               "  - set: { Body.level: 20 }\n"
                               "  - at_ms: 50\n"
                               "    expect: { Body.level: 21 }\n"
                               "  - after_ms: 30\n"
                               "    set: { Body.level: 0 }\n");
    const Captured failing = launch(o, with({"--timeline", "failed.json"}), dir);
    expect_code(failing, 1, "a failing scenario with --timeline");
    const Captured failingJson = launch(o, with({"--json", "--timeline", "failed_json.json"}), dir);
    expect_code(failingJson, 1, "a failing scenario with --json --timeline");
    static_cast<void>(require_timeline_content_matches_file(
        lf(failingJson.standard_output), "failed_json.json", dir / "failed_json.json", false,
        "failing scenario --json --timeline"));
    const std::string failed = read_text(dir / "failed.json");
    require(contains(failed, "    \"status\": \"failed\",\n") && contains(failed, "  \"recorded_to_ms\": 50,\n"),
            "the failed scenario's timeline ends at the failure:\n" + failed);
    require(contains(failed, "      \"failure\": {\n        \"at_ms\": 50,\n        \"code\": \"scenario-failed\",\n"
                             "        \"conditions\": [\n          {\n            \"condition\": 0,\n"
                             "            \"variable\": \"Body.level\",\n"
                             "            \"expected\": [\n              {\n                \"op\": \"eq\",\n"
                             "                \"value\": 21,\n                \"tolerance\": null\n              }\n            ],\n"
                             "            \"actual\": 20,\n"
                             "            \"sample_ms\": 50\n          }\n        ],\n        \"writes\": [],\n        \"write\": null\n      }"),
            "what failed, as numbers:\n" + failed);
    require(contains(failed, "      \"code\": \"scenario-failed\",\n      \"file\": \"s.yaml\",\n      \"line\": 4,\n"),
            "the scenario's finding is in the file:\n" + failed);

    {
        // A set of several variables whose second setter throws (the test ECU's level 13): the
        // real agent has applied the write before it, and the file says so. Its mark is on the
        // write that was rejected, not on the one that was applied, and the samples of the same
        // file agree (mode_now has the mode that was written).
        const fs::path partly = scenario_ecus(o, "",
                                              "vehicle_sil_scenario: 2\nsteps:\n"
                                              "  - set: { Body.level: 5 }\n"
                                              "  - at_ms: 20\n"
                                              "    set: { Body.mode: auto, Body.level: 13, Door.level: 4 }\n"
                                              "  - at_ms: 60\n"
                                              "    expect: { Body.mode_now: auto }\n");
        const Captured rejected = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--timeline", "partly.json"}, partly);
        expect_code(rejected, 1, "a set whose second setter throws, with --timeline");
        const std::string text = read_text(partly / "partly.json");
        const auto write = [](const char* variable, const char* value, int point, const char* applied,
                              const char* reason_expr) {
            return std::string("          {\n            \"variable\": \"") + variable + "\",\n            \"at_ms\": 20,\n            \"value\": " +
                   value + ",\n            \"point\": " + std::to_string(point) + ",\n            \"applied\": " + applied +
                   ",\n            \"reason\": " + reason_expr + "\n          }";
        };
        require(contains(text, "the ECU rejected it (level: a setter threw: 13 is not a level); the ECU had already applied the write "
                               "before it in that command (Body.mode = auto (2)), and it stays applied\","),
                "the message says which write was applied:\n" + text);
        require(contains(text, "        \"writes\": [\n" + write("Body.mode", "2", 0, "true", "null") + ",\n" +
                                   write("Body.level", "13", 1, "false", "\"level: a setter threw: 13 is not a level\"") + ",\n" +
                                   write("Door.level", "4", 0, "true", "null") + "\n        ],\n        \"write\": 1\n      }"),
                "the writes of the failed set, each with whether it was applied:\n" + text);
        const auto series = [&text](const std::string& variable, const std::string& source) {
            const auto from = text.find("      \"variable\": \"" + variable + "\",\n      \"source\": \"" + source + "\",\n");
            const auto to = text.find("\n    }", from);
            require(from != std::string::npos && to != std::string::npos, "no " + source + " series of " + variable + ":\n" + text);
            return text.substr(from, to - from);
        };
        require(contains(series("Body.mode", "written"), "      \"not_applied_from\": null,\n") && contains(series("Body.mode", "written"), "        [20, 2]\n"),
                "the write that was applied has no mark:\n" + text);
        require(contains(series("Body.level", "written"), "      \"not_applied_from\": 1,\n") &&
                    contains(series("Body.level", "written"), "        [0, 5],\n        [20, 13]\n"),
                "the write that was rejected is marked:\n" + text);
        require(contains(series("Body.mode_now", "sampled"), "        [0, 0],\n        [20, 2]\n"),
                "the samples have the mode that was applied:\n" + text);
    }

    // The head of a timeline: its "scenario" object and top-level "recorded_to_ms".
    const auto head_of = [&dir](const std::string& name) {
        const std::string text = read_text(dir / name);
        const auto from = text.find("  \"scenario\": {");
        const auto to = text.find("  \"variables\":", from);
        require(from != std::string::npos && to != std::string::npos, name + " has no scenario:\n" + text);
        return text.substr(from, to - from);
    };
    const std::string steps = "vehicle_sil_scenario: 2\nsteps:\n";
    {
        const fs::path stopped = scenario_ecus(o, "# run-option --stop-at-ms 100\n",
                                               steps + "  - at_ms: 50\n    set: { Body.level: 5 }\n"
                                                       "  - wait_until: { Body.level: 6 }\n    timeout_ms: 1000\n");
        expect_code(launch(o, with({"--timeline", "stopped.json"}), stopped), 5, "stop_at_ms with --timeline");
        require(contains(head_of("stopped.json"), "\"status\": \"incomplete\"") &&
                    contains(head_of("stopped.json"), "\"over_at_ms\": 100,"),
                "the timeline's stop boundary:\n" + head_of("stopped.json"));
        require(!contains(read_text(dir / "stopped.json"), "scenario-out-of-time") &&
                    contains(read_text(dir / "stopped.json"), "      \"points\": [\n        [50, 5]\n      ]\n"),
                "the write before the stop:\n" + read_text(dir / "stopped.json"));
    }
    {
        // An ECU hangs and --timeout-ms ends the run: incomplete, recorded to a sample it saw.
        const fs::path hung = scenario_ecus(o, "# run-option --participant-stop-timeout-ms 500\n",
                                            steps + "  - set: { Body.level: 0 }\n"
                                                    "  - ramp: { Body.level: { to: 100, over_ms: 2000 } }\n"
                                                    "    expect: { Body.level: { ge: 0 } }\n",
                                            "hang-at-ms 50");
        expect_code(launch(o, with({"--timeline", "hung.json", "--timeout-ms", "1500"}), hung), 1, "--timeout-ms with --timeline");
        const std::string head = head_of("hung.json");
        require(contains(head, "    \"status\": \"incomplete\",\n    \"over_at_ms\": null,\n    \"end_ms\": null\n  },\n  \"recorded_to_ms\": ") &&
                    !contains(head, "\"recorded_to_ms\": null") && contains(read_text(dir / "hung.json"), "        [0, 0],\n"),
                "the timeline of a run that --timeout-ms ended:\n" + read_text(dir / "hung.json"));
    }
    {
        // A participant ends before the start: the scenario did not run, and the file says so.
        const fs::path unstarted = scenario_dir(o, "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                                                   "  - name: Body\n    command: [" + ecu(o) + "]\n"
                                                   "  - name: Door\n    command: [" + ecu(o) + "]\n"
                                                   "  - name: Ghost\n    command: [" + yaml_quote(shown_path(o.launch)) + ", version]\n"
                                                   "    describe: false\n",
                                                {{"Body", "scenario-variables"}, {"Door", "scenario-variables"}});
        write_file(unstarted / "s.yaml", steps + "  - set: { Body.level: 5 }\n");
        expect_code(launch(o, with({"--timeline", "unstarted.json"}), unstarted), 1, "a run that does not start, with --timeline");
        const std::string whole = read_text(dir / "unstarted.json");
        expect_text(head_of("unstarted.json"),
                    "  \"scenario\": {\n    \"file\": \"s.yaml\",\n    \"name\": null,\n    \"status\": \"not_run\",\n"
                    "    \"over_at_ms\": null,\n    \"end_ms\": null\n  },\n  \"recorded_to_ms\": null,\n",
                    "the timeline of a run that did not start");
        require(contains(whole, "  \"series\": [],\n") && contains(whole, "      \"status\": \"not_run\",\n"),
                "no series, and the step not run:\n" + whole);
    }
#ifdef __linux__
    {
        // The file can be opened and not written (a full disk): an error of its own after the
        // run, and the scenario's result stands.
        const fs::path full = scenario_ecus(o, "", steps + "  - set: { Body.level: 5 }\n");
        const Captured run = launch(o, with({"--timeline", "/dev/full"}), full);
        expect_code(run, 1, "--timeline /dev/full");
        const std::string out = lf(run.standard_output);
        require(contains(out, "scenario s.yaml: passed, 1 of 1 steps passed\n") &&
                    contains(out, "error: sim.yaml: the timeline /dev/full could not be written: writing ") &&
                    contains(out, " bytes to it failed (is the disk full?); what is in the file is not complete: do not use it. The "
                                  "scenario's result is not changed by this. Make room on the disk, or name another file with "
                                  "--timeline, and run again [timeline-write]\n") &&
                    contains(out, "\nfailed: 1 error, 0 warnings, 0 notes\n"),
                "the timeline that could not be written:\n" + out);
        require(!contains(lf(run.standard_error), "] timeline: "), "no line that says the timeline is there:\n" + lf(run.standard_error));

        const Captured runJson = launch(o, with({"--json", "--timeline", "/dev/full"}), full);
        expect_code(runJson, 1, "--json --timeline /dev/full");
        const std::string jout = lf(runJson.standard_output);
        require(contains(jout, "\"code\": \"timeline-write\"") &&
                    contains(jout, "\"timeline\": \"/dev/full\"") &&
                    !contains(jout, "\"timeline_content\""),
                "/dev/full timeline-write JSON must omit timeline_content:\n" + jout);
    }
#endif

    // The command line.
    const Captured alone = launch(o, {"run", "sim.yaml", "--timeline", "x.json"}, dir);
    expect_code(alone, 4, "--timeline without --scenario, --record, --record-events or --record-can");
    require(contains(lf(alone.standard_error),
                     "error: --timeline needs --scenario, --record, --record-events or --record-can: give --scenario <file>, at least "
                     "one --record <participant>.<variable>, --record-events or --record-can, or leave --timeline out\n"),
            "--timeline without --scenario, --record, --record-events or --record-can:\n" + lf(alone.standard_error));
    const Captured checked = launch(o, {"check", "sim.yaml", "--scenario", "s.yaml", "--timeline", "x.json"}, dir);
    expect_code(checked, 4, "check --timeline");
    require(contains(lf(checked.standard_error), "error: unknown option --timeline\n"),
            "check --timeline:\n" + lf(checked.standard_error));
    require(!fs::exists(dir / "x.json"), "a wrong command line writes no file");
}

void timeline_record(const Options& o)
{
    // Extra signal recording (--record / request "record" / serve inline intent.record):
    // 1. Run a Body-only scenario with --record on Door.mode_now (not in scenario), Door.ecu.connected,
    //    and Body.level (written-only in scenario) -> timeline records all of them with recorded: true.
    // 2. Run the same scenario with and without --record under --strict -> identical verdict, steps,
    //    timestamps, and writes (verdict invariance).
    // 3. check/run with --record Body.nonexistent fails pre-run before starting any ECU.
    {
        const std::string bodyOnly = "vehicle_sil_scenario: 2\n"
                                     "name: body only\n"
                                     "steps:\n"
                                     "  - set: { Body.level: 20 }\n"
                                     "  - at_ms: 50\n"
                                     "    expect: { Body.level_changed_at_ms: 0 }\n";
        const fs::path recDir = scenario_ecus(o, "", bodyOnly);

        const Captured baseJson = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--strict", "--json", "--timeline", "base.json"}, recDir);
        expect_code(baseJson, 0, "baseline --strict run");
        const std::string baseTimeline = read_text(recDir / "base.json");
        require(!contains(baseTimeline, "\"recorded\""), "baseline timeline omits recorded:\n" + baseTimeline);

        const Captured recJson =
            launch(o,
                   {"run", "sim.yaml", "--scenario", "s.yaml", "--strict", "--json", "--timeline", "extra.json",
                    "--record", "Door.mode_now", "--record", "Door.ecu.connected", "--record", "Body.level"},
                   recDir);
        expect_code(recJson, 0, "extra --record --strict run");

        static_cast<void>(require_timeline_content_matches_file(
            lf(baseJson.standard_output), "base.json", recDir / "base.json", false, "baseline --record run"));
        static_cast<void>(require_timeline_content_matches_file(
            lf(recJson.standard_output), "extra.json", recDir / "extra.json", false, "extra --record run"));

        // Verdict invariance: comparing run --json output (stripping wall_ms/actual_speed/registry_uri, timeline filename and timeline_content).
        auto normalizeRunJson = [](std::string text, const std::string& tlName) {
            text = without_timing(lf(std::move(text)));
            text = strip_timeline_content_pretty(std::move(text));
            const std::string from = "\"timeline\": \"" + tlName + "\"";
            const auto pos = text.find(from);
            if (pos != std::string::npos)
            {
                text.replace(pos, from.size(), "\"timeline\": \"<tl>\"");
            }
            return text;
        };
        expect_text(normalizeRunJson(recJson.standard_output, "extra.json"),
                    normalizeRunJson(baseJson.standard_output, "base.json"),
                    "run --json invariant with and without --record under --strict");

        const std::string extraTimeline = read_text(recDir / "extra.json");
        require(contains(extraTimeline, "\"name\": \"Door.mode_now\"") &&
                    contains(extraTimeline, "\"name\": \"Door.ecu.connected\"") &&
                    contains(extraTimeline, "\"written\": false,\n      \"watched\": false,\n      \"recorded\": true") &&
                    contains(extraTimeline, "\"written\": true,\n      \"watched\": false,\n      \"recorded\": true") &&
                    contains(extraTimeline, "\"variable\": \"Door.mode_now\",\n      \"source\": \"sampled\"") &&
                    contains(extraTimeline, "\"variable\": \"Door.ecu.connected\",\n      \"source\": \"sampled\"") &&
                    contains(extraTimeline, "\"variable\": \"Body.level\",\n      \"source\": \"sampled\""),
                "extra recorded signals and series in timeline:\n" + extraTimeline);

        // Request file "record" and serve --once inline intent.record produce the exact same timeline!
        write_file(recDir / "req.json",
                   "{\n"
                   "  \"vehicle_sil_run_request\": 1,\n"
                   "  \"scenario\": \"s.yaml\",\n"
                   "  \"strict\": true,\n"
                   "  \"record\": [\"Door.mode_now\", \"Door.ecu.connected\", \"Body.level\"]\n"
                   "}\n");
        const Captured reqRun = launch(o, {"run", "sim.yaml", "--request", "req.json", "--timeline", "from_req.json"}, recDir);
        expect_code(reqRun, 0, "run --request with record");
        expect_text(read_text(recDir / "from_req.json"), extraTimeline, "timeline from request file record");

        const Captured serveRun = launch(
            o,
            {"serve", "--once", "sim.yaml", "--scenario", "s.yaml", "--strict", "--timeline", "from_serve.json",
             "--record", "Door.mode_now", "--record", "Door.ecu.connected", "--record", "Body.level"},
            recDir);
        expect_code(serveRun, 0, "serve --once with inline intent.record");
        expect_text(read_text(recDir / "from_serve.json"), extraTimeline, "timeline from serve --once inline intent.record");

        // Pre-run validation: check and run fail before starting any ECU on unknown variable.
        const Captured badCheck = launch(o, {"check", "sim.yaml", "--record", "Body.nonexistent"}, recDir);
        expect_code(badCheck, 1, "check --record Body.nonexistent");
        require(contains(lf(badCheck.standard_output), "[record-unknown-variable]"),
                "check reports record-unknown-variable:\n" + lf(badCheck.standard_output));

        const Captured badRun =
            launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--timeline", "bad.json", "--record", "Body.nonexistent"}, recDir);
        expect_code(badRun, 1, "run --record Body.nonexistent");
        require(contains(lf(badRun.standard_output), "[record-unknown-variable]") &&
                    !contains(lf(badRun.standard_error), "registry at"),
                "run fails pre-run before starting any ECU:\n" + lf(badRun.standard_output) + "\n" + lf(badRun.standard_error));
    }

    // Absent or delayed optional (required: false) record-only ECU must NOT wait in expected_agents(),
    // emit control-link-no-hello, or alter scenario pass/fail or exit code (even under --strict).
    {
        const std::string cfg =
            "vehicle_sil_simulation: 3\n"
            "networks: []\n"
            "participants:\n"
            "  - name: Body\n"
            "    command: [" + ecu(o) + "]\n"
            "  - name: OptBridge\n"
            "    role: bridge\n"
            "    required: false\n"
            "    manual: true\n"
            "    command: [" + ecu(o) + "]\n";
        const fs::path optDir =
            scenario_dir(o, cfg, {{"Body", "scenario-variables"}, {"OptBridge", "scenario-variables"}});
        write_file(optDir / "s.yaml",
                   "vehicle_sil_scenario: 2\n"
                   "name: body only with optional bridge\n"
                   "steps:\n"
                   "  - set: { Body.level: 20 }\n"
                   "  - at_ms: 50\n"
                   "    expect: { Body.level_changed_at_ms: 0 }\n");

        const Captured baseRun =
            launch(o,
                   {"run", "sim.yaml", "--scenario", "s.yaml", "--time-policy", "free", "--speed", "max",
                    "--strict", "--json", "--timeline", "base.json"},
                   optDir);
        expect_code(baseRun, 0, "optional record-only ECU: baseline --strict run");

        const Captured recRun =
            launch(o,
                   {"run", "sim.yaml", "--scenario", "s.yaml", "--time-policy", "free", "--speed", "max",
                    "--strict", "--json", "--timeline", "opt.json", "--record", "OptBridge.mode_now"},
                   optDir);
        expect_code(recRun, 0, "optional record-only ECU: --record keeps --strict exit 0");
        require(!contains(recRun.standard_output, "control-link-no-hello"),
                "optional record-only ECU must not emit control-link-no-hello:\n" + recRun.standard_output);
        static_cast<void>(require_timeline_content_matches_file(
            lf(baseRun.standard_output), "base.json", optDir / "base.json", false, "optional baseline run"));
        static_cast<void>(require_timeline_content_matches_file(
            lf(recRun.standard_output), "opt.json", optDir / "opt.json", false, "optional --record run"));
        auto normalizeOptJson = [](std::string text, const std::string& tlName) {
            text = without_timing(lf(std::move(text)));
            text = strip_timeline_content_pretty(std::move(text));
            const std::string from = "\"timeline\": \"" + tlName + "\"";
            const auto pos = text.find(from);
            if (pos != std::string::npos)
            {
                text.replace(pos, from.size(), "\"timeline\": \"<tl>\"");
            }
            return text;
        };
        expect_text(normalizeOptJson(recRun.standard_output, "opt.json"),
                    normalizeOptJson(baseRun.standard_output, "base.json"),
                    "optional record-only ECU run --json identical with and without --record under --strict");
        const std::string optTl = read_text(optDir / "opt.json");
        require(contains(optTl, "\"name\": \"OptBridge.mode_now\"") && contains(optTl, "\"recorded\": true"),
                "optional record-only ECU timeline declares recorded variable:\n" + optTl);
    }

    // Post-failure tail recording (--record-after-fail-ms / request "record_after_fail_ms" / serve intent):
    // 1. Representative failing scenario on real examples/ecu_main (Engine + Dashboard):
    //    set Engine.engine.throttle = 50; wait_until Engine.engine.speed >= 1700 (timeout_ms: 200);
    //    after_ms: 10 set Engine.engine.throttle = 0 (must NOT run!).
    //    With --record Dashboard.dashboard.engine_speed --record-after-fail-ms 300:
    //    - exit code 1, failed step at_ms == 200, recorded_to_ms == 500
    //    - step 3 not_run, zero writes after failure
    //    - both Engine.engine.speed and Dashboard.dashboard.engine_speed climb past 1700 rpm (to 1800) during tail!
    // 2. Without --record-after-fail-ms: recorded_to_ms == 200 (unchanged).
    // 3. serve --once inline intent produces the exact same timeline.
    // 4. User Stop during a long tail (--speed 1 + stdin stop) stops promptly and preserves Failed verdict!
    // 5. CLI usage errors on invalid values, missing scenario, and unsupported subcommands.
    {
        const fs::path exDir = example_copy(o);
        write_file(exDir / "fail_slow.yaml",
                   "vehicle_sil_scenario: 2\n"
                   "name: slow engine climb\n"
                   "steps:\n"
                   "  - set: { Engine.engine.throttle: 50 }\n"
                   "  - wait_until: { Engine.engine.speed: { ge: 1700 } }\n"
                   "    timeout_ms: 200\n"
                   "  - after_ms: 10\n"
                   "    set: { Engine.engine.throttle: 0 }\n");

        const Captured noTail = launch(
            o,
            {"run", "simulation.yaml", "--scenario", "fail_slow.yaml",
             "--record", "Dashboard.dashboard.engine_speed", "--timeline", "no_tail.json"},
            exDir);
        expect_code(noTail, 1, "failing scenario without --record-after-fail-ms");
        const std::string noTailText = read_text(exDir / "no_tail.json");
        require(contains(noTailText, "    \"status\": \"failed\",\n") &&
                    contains(noTailText, "  \"recorded_to_ms\": 200,\n") &&
                    contains(noTailText, "        \"at_ms\": 200,\n        \"code\": \"scenario-timeout\","),
                "baseline failing timeline without tail:\n" + noTailText);

        const Captured withTail = launch(
            o,
            {"run", "simulation.yaml", "--scenario", "fail_slow.yaml",
             "--record", "Dashboard.dashboard.engine_speed",
             "--record-after-fail-ms", "300", "--timeline", "with_tail.json"},
            exDir);
        expect_code(withTail, 1, "failing scenario with --record-after-fail-ms 300");
        const std::string tailText = read_text(exDir / "with_tail.json");
        require(contains(tailText, "    \"status\": \"failed\",\n") &&
                    contains(tailText, "  \"recorded_to_ms\": 500,\n") &&
                    contains(tailText, "        \"at_ms\": 200,\n        \"code\": \"scenario-timeout\",") &&
                    contains(tailText, "      \"index\": 3,\n      \"line\": 7,\n      \"kind\": \"set\",\n"
                                       "      \"text\": \"set Engine.engine.throttle = 0\",\n      \"status\": \"not_run\","),
                "failing timeline with 300ms tail:\n" + tailText);

        const auto series_of = [](const std::string& text, const std::string& variable, const std::string& source) {
            const auto from = text.find("      \"variable\": \"" + variable + "\",\n      \"source\": \"" + source + "\",\n");
            const auto to = text.find("\n    }", from);
            require(from != std::string::npos && to != std::string::npos, "missing " + source + " series for " + variable + ":\n" + text);
            return text.substr(from, to - from);
        };
        // Zero writes after failure: Engine.engine.throttle has only [0, 50].
        const std::string throttleWritten = series_of(tailText, "Engine.engine.throttle", "written");
        require(contains(throttleWritten, "      \"points\": [\n        [0, 50]\n      ]"),
                "zero writes after failure:\n" + throttleWritten);
        // Engine.engine.speed continues recording up to 500ms and climbs past 1700 rpm to 1800 rpm.
        const std::string engineSpeed = series_of(tailText, "Engine.engine.speed", "sampled");
        require(contains(engineSpeed, "\"last_ms\": 500,") &&
                    contains(engineSpeed, ", 1750]") && contains(engineSpeed, ", 1800]"),
                "Engine.engine.speed post-failure samples up to 500ms climbing past 1700 rpm:\n" + engineSpeed);
        // Dashboard.dashboard.engine_speed (extra recorded signal) continues recording up to 500ms and climbs past 1700 rpm!
        const std::string dashSpeed = series_of(tailText, "Dashboard.dashboard.engine_speed", "sampled");
        require(contains(dashSpeed, "\"last_ms\": 500,") && contains(dashSpeed, ", 1800]"),
                "Dashboard.dashboard.engine_speed post-failure samples up to 500ms climbing past 1700 rpm:\n" + dashSpeed);

        // serve --once inline intent produces the exact same timeline.
        const Captured serveTail = launch(
            o,
            {"serve", "--once", "simulation.yaml", "--scenario", "fail_slow.yaml",
             "--record", "Dashboard.dashboard.engine_speed",
             "--record-after-fail-ms", "300", "--timeline", "serve_tail.json"},
            exDir);
        expect_code(serveTail, 1, "serve --once with record_after_fail_ms 300");
        expect_text(read_text(exDir / "serve_tail.json"), tailText, "serve --once timeline with record_after_fail_ms");

        // User Stop during a long tail (--speed 1 + stdin stop right after failure):
        // stops promptly without waiting out the 10-second tail and preserves Failed verdict!
        {
            std::mutex mu;
            std::condition_variable cv;
            bool sawFailure = false;
            std::string errLog;
            std::string outLog;
            vehicle_sil::process::ProcessOptions procOpts;
            procOpts.working_directory = exDir;
            procOpts.input = true;
            procOpts.on_line = [&](vehicle_sil::process::Stream stream, std::string_view line) {
                const std::lock_guard lock(mu);
                if (stream == vehicle_sil::process::Stream::Error)
                {
                    errLog += std::string(line) + "\n";
                    if (line.find("FAILED at 200 ms") != std::string_view::npos)
                    {
                        sawFailure = true;
                        cv.notify_all();
                    }
                }
                else
                {
                    outLog += std::string(line) + "\n";
                }
            };
            const auto started = std::chrono::steady_clock::now();
            vehicle_sil::process::Process proc(
                o.launch,
                {"run", "simulation.yaml", "--scenario", "fail_slow.yaml",
                 "--speed", "1", "--stdin-commands",
                 "--record-after-fail-ms", "10000", "--timeline", "stop_during_tail.json"},
                std::move(procOpts));
            {
                std::unique_lock lock(mu);
                require(cv.wait_for(lock, scaled_timeout(20s), [&] { return sawFailure; }),
                        "did not observe scenario FAILED line before sending stop:\n" + errLog);
            }
            require(proc.write_input("{\"command\":\"stop\"}\n"), "failed to send stdin stop during tail");
            const auto status = proc.wait_for(scaled_timeout(20s));
            const auto elapsed = std::chrono::steady_clock::now() - started;
            if (!status)
            {
                proc.kill_tree();
            }
            proc.finish_output(10s);
            require(status.has_value() && status->code == std::optional<int>(1),
                    "stop during tail must exit with code 1 (Failed):\n" + outLog + "\n" + errLog);
            require(elapsed < scaled_timeout(8s),
                    "stop during 10s tail must finish promptly instead of waiting out the full tail");
            const std::string stopTailText = read_text(exDir / "stop_during_tail.json");
            require(contains(stopTailText, "    \"status\": \"failed\",\n") &&
                        contains(stopTailText, "        \"at_ms\": 200,\n        \"code\": \"scenario-timeout\","),
                    "stop during tail preserves Failed verdict and failed step:\n" + stopTailText);
            const auto recPos = stopTailText.find("  \"recorded_to_ms\": ");
            require(recPos != std::string::npos, "missing recorded_to_ms:\n" + stopTailText);
            const double recTo = std::stod(stopTailText.substr(recPos + 20));
            require(recTo >= 200.0 && recTo < 10000.0,
                    "recorded_to_ms after early stop during tail should be in [200, 10000), got " + std::to_string(recTo));
        }

        // Regression (phys_leak): on default simulation.yaml (time_step_ms=5, Engine step_ms=10),
        // Step 2 (expect at 100ms) fails at over_at_ms=105ms; Step 3 (after_ms: 5, at=105ms,
        // applied_step=110ms > 105ms) must NOT be submitted at tick(100) or applied during the tail!
        {
            write_file(exDir / "phys_leak.yaml",
                       "vehicle_sil_scenario: 2\n"
                       "name: phys_leak\n"
                       "steps:\n"
                       "  - at_ms: 0\n"
                       "    set: { Engine.engine.throttle: 0 }\n"
                       "  - at_ms: 100\n"
                       "    expect: { Engine.engine.speed: { ge: 9999 } }\n"
                       "  - after_ms: 5\n"
                       "    set: { Engine.engine.throttle: 100 }\n");
            const Captured leakRun = launch(
                o,
                {"run", "simulation.yaml", "--scenario", "phys_leak.yaml",
                 "--record", "Engine.engine.throttle",
                 "--record", "Dashboard.dashboard.engine_speed",
                 "--record-after-fail-ms", "400", "--speed", "max",
                 "--timeline", "phys_leak.json"},
                exDir);
            expect_code(leakRun, 1, "phys_leak regression run");
            const std::string leakText = read_text(exDir / "phys_leak.json");
            require(contains(leakText, "    \"status\": \"failed\",\n") &&
                        contains(leakText, "    \"over_at_ms\": 105,\n") &&
                        contains(leakText, "  \"recorded_to_ms\": 500,\n") &&
                        contains(leakText, "\"text\": \"set Engine.engine.throttle = 100\",\n      \"status\": \"not_run\","),
                    "phys_leak timeline status and step 3 not_run:\n" + leakText);
            const std::string thrWritten = series_of(leakText, "Engine.engine.throttle", "written");
            require(contains(thrWritten, "      \"points\": [\n        [0, 0]\n      ]") &&
                        !contains(thrWritten, "[105, 100]"),
                    "phys_leak written throttle must not contain [105, 100]:\n" + thrWritten);
            const std::string thrSampled = series_of(leakText, "Engine.engine.throttle", "sampled");
            require(contains(thrSampled, "      \"points\": [\n        [0, 0]\n      ]") &&
                        !contains(thrSampled, ", 100]"),
                    "phys_leak sampled throttle must stay 0 through tail:\n" + thrSampled);
            const std::string engSpeed = series_of(leakText, "Engine.engine.speed", "sampled");
            require(contains(engSpeed, "\"last_ms\": 500,") &&
                        contains(engSpeed, ", 800]") && !contains(engSpeed, ", 850]"),
                    "phys_leak Engine.engine.speed must remain at idle 800 rpm:\n" + engSpeed);
        }

        // CLI usage errors for --record-after-fail-ms:
        for (const std::vector<std::string>& badArgs : std::vector<std::vector<std::string>>{
                 {"run", "simulation.yaml", "--scenario", "fail_slow.yaml", "--record-after-fail-ms", "0"},
                 {"run", "simulation.yaml", "--scenario", "fail_slow.yaml", "--record-after-fail-ms", "-5"},
                 {"run", "simulation.yaml", "--scenario", "fail_slow.yaml", "--record-after-fail-ms", "600001"},
                 {"run", "simulation.yaml", "--scenario", "fail_slow.yaml", "--record-after-fail-ms", "abc"},
                 {"run", "simulation.yaml", "--record-after-fail-ms", "300"},
                 {"check", "simulation.yaml", "--record-after-fail-ms", "300"},
                 {"test", "simulation.yaml", "--record-after-fail-ms", "300", "fail_slow.yaml"},
                 {"serve", "simulation.yaml", "--record-after-fail-ms", "300"},
                 {"connections", "simulation.yaml", "--record-after-fail-ms", "300"}})
        {
            const Captured bad = launch(o, badArgs, exDir);
            expect_code(bad, 4, "invalid --record-after-fail-ms usage");
        }

        // Manual run timeline recording (--record + --timeline without --scenario):
        // 1. --stop-at-ms 200 --record Engine.engine.speed --record Dashboard.dashboard.engine_speed --timeline manual.json
        //    (with --json): exit 0, valid manual JSON (scenario: null, recorded_to_ms: 200, steps: [], lines: [],
        //    both signals recorded with written: false, watched: false, recorded: true), top-level "timeline" in run --json.
        // 2. --stdin-commands (--speed 1 --record Engine.engine.speed --timeline manual_stop.json + stdin stop):
        //    exit 0, valid manual timeline with samples up to stop.
        // 3. --timeline with neither --record nor --scenario: exit 4 (usage error) and no file written.
        // 4. serve --once manual run with record + timeline parity.
        {
            const Captured manualRun = launch(
                o,
                {"run", "simulation.yaml", "--stop-at-ms", "200", "--json",
                 "--record", "Engine.engine.speed", "--record", "Dashboard.dashboard.engine_speed",
                 "--timeline", "manual.json"},
                exDir);
            expect_code(manualRun, 0, "manual run --stop-at-ms 200 --record --timeline --json");
            require(contains(lf(manualRun.standard_error), "\n[vehicle_sil_launch] timeline: manual.json\n"),
                    "manual run stderr timeline line:\n" + lf(manualRun.standard_error));
            static_cast<void>(require_timeline_content_matches_file(
                lf(manualRun.standard_output), "manual.json", exDir / "manual.json", false, "manual run --json"));
            require(!contains(lf(manualRun.standard_output), "\n  \"scenario\":"),
                    "manual run --json has top-level timeline and no scenario:\n" + lf(manualRun.standard_output));

            const auto checkManualTimeline = [&](const std::string& tl, const std::string& label) {
                require(contains(tl, "{\n  \"vehicle_sil_timeline\": 4,\n") &&
                            !contains(tl, "\"stage\"") &&
                            contains(tl, "  \"params\": [],\n") &&
                            contains(tl, "  \"scenario\": null,\n  \"recorded_to_ms\": 200,\n") &&
                            contains(tl, "  \"steps\": [],\n") &&
                            contains(tl, "  \"lines\": [],\n") &&
                            contains(tl, "\"name\": \"Engine.engine.speed\"") &&
                            contains(tl, "\"name\": \"Dashboard.dashboard.engine_speed\"") &&
                            contains(tl, "\"written\": false,\n      \"watched\": false,\n      \"recorded\": true"),
                        label + " structure and variables:\n" + tl);
                // Steps strictly < stop_at_ms (200 ms) are guaranteed; the step at t == 200 ms depends
                // on shutdown scheduling (docs/simulation-run.md).
                const std::string eng = series_of(tl, "Engine.engine.speed", "sampled");
                const std::string dash = series_of(tl, "Dashboard.dashboard.engine_speed", "sampled");
                const bool engOk = (contains(eng, "\"samples\": 20,") &&
                                    contains(eng, "\"first_ms\": 0,\n      \"last_ms\": 190,")) ||
                                   (contains(eng, "\"samples\": 21,") &&
                                    contains(eng, "\"first_ms\": 0,\n      \"last_ms\": 200,"));
                const bool dashOk = (contains(dash, "\"samples\": 40,") &&
                                     contains(dash, "\"first_ms\": 0,\n      \"last_ms\": 195,")) ||
                                    (contains(dash, "\"samples\": 41,") &&
                                     contains(dash, "\"first_ms\": 0,\n      \"last_ms\": 200,"));
                require(engOk && contains(eng, "\"points\": [\n        [0, 50],") &&
                            contains(eng, "[190, 1000]") && dashOk &&
                            contains(dash, "\"points\": [\n        [0, 0],\n        [5, 50],\n        [105, 550]\n      ]"),
                        label + " captured samples for both recorded signals:\n" + tl);
            };
            const std::string manualTl = read_text(exDir / "manual.json");
            checkManualTimeline(manualTl, "manual timeline");

            // Without --timeline, explicit CLI --record fails with exit 4 (usage error).
            const Captured manualNoTlCli = launch(
                o,
                {"run", "simulation.yaml", "--stop-at-ms", "100", "--json", "--record", "Engine.engine.speed"},
                exDir);
            expect_code(manualNoTlCli, 4, "manual run --record without --timeline is usage error");
            require(contains(lf(manualNoTlCli.standard_output), "\"result\": \"usage\"") &&
                        contains(lf(manualNoTlCli.standard_output), "requires --timeline <file>"),
                    "manual run --record without --timeline JSON:\n" + lf(manualNoTlCli.standard_output));

            // Without --timeline, recording settings from --request pass (even with --strict) and emit
            // Note request-record-unused, with top-level "timeline": null; standalone check emits no such note.
            write_file(exDir / "req_rec_only.json",
                       "{\"vehicle_sil_run_request\": 1, \"record\": [\"Engine.engine.speed\"], "
                       "\"record_events\": true, \"record_can\": true}\n");
            const Captured manualNoTlReq = launch(
                o,
                {"run", "simulation.yaml", "--stop-at-ms", "100", "--strict", "--json", "--request", "req_rec_only.json"},
                exDir);
            expect_code(manualNoTlReq, 0, "manual run --request with record without --timeline passes with Note");
            const std::string noTlReqOut = lf(manualNoTlReq.standard_output);
            require(contains(noTlReqOut, "\n  \"timeline\": null\n}\n") &&
                        !contains(noTlReqOut, "\"timeline_content\"") &&
                        contains(noTlReqOut, "\"severity\": \"note\"") &&
                        contains(noTlReqOut, "\"code\": \"request-record-unused\"") &&
                        contains(noTlReqOut, "record, record_events, record_can in req_rec_only.json"),
                    "run --request without --timeline emits request-record-unused:\n" + noTlReqOut);

            const Captured checkRecNoTl = launch(
                o, {"check", "simulation.yaml", "--json", "--request", "req_rec_only.json"}, exDir);
            expect_code(checkRecNoTl, 0, "check --request with record emits no request-record-unused");
            require(!contains(lf(checkRecNoTl.standard_output), "request-record-unused"),
                    "check --request must not emit request-record-unused:\n" + lf(checkRecNoTl.standard_output));

            // CLI --record-events=false --record-can=false disables request recording flags cleanly.
            write_file(exDir / "req_flags_only.json",
                       "{\"vehicle_sil_run_request\": 1, \"strict\": true, \"start_paused\": true, "
                       "\"record_events\": true, \"record_can\": true}\n");
            const Captured flagsOverridden = launch(
                o,
                {"run", "simulation.yaml", "--stop-at-ms", "100", "--json", "--request", "req_flags_only.json",
                 "--strict=false", "--start-paused=false", "--record-events=false", "--record-can=false"},
                exDir);
            expect_code(flagsOverridden, 0, "CLI =false overrides request strict/start_paused/record_events/record_can");
            const std::string flagsOut = lf(flagsOverridden.standard_output);
            require(contains(flagsOut, "\"result\": \"passed\"") &&
                        contains(flagsOut, "\"strict\": false") &&
                        !contains(flagsOut, "request-record-unused"),
                    "CLI =false override JSON:\n" + flagsOut);

            // --after-scenario pause handover on scenario pass -> paused -> resume -> stop via stdin-commands,
            // plus CLI --after-scenario stop overriding request "after_scenario": "pause".
            write_file(exDir / "handover_cli.yaml",
                       "vehicle_sil_scenario: 2\n"
                       "name: cli handover\n"
                       "end_ms: 500\n"
                       "steps:\n"
                       "  - at_ms: 0\n"
                       "    set: { Engine.engine.throttle: 45 }\n"
                       "  - at_ms: 30\n"
                       "    expect: { Engine.engine.throttle: 45 }\n");
            {
                std::mutex mu;
                std::condition_variable cv;
                bool saw500 = false;
                bool saw1000 = false;
                std::string errLog;
                std::string outLog;
                vehicle_sil::process::ProcessOptions procOpts;
                procOpts.working_directory = exDir;
                procOpts.input = true;
                procOpts.on_line = [&](vehicle_sil::process::Stream stream, std::string_view line) {
                    const std::lock_guard lock(mu);
                    if (stream == vehicle_sil::process::Stream::Error)
                    {
                        errLog += std::string(line) + "\n";
                        if (line.find("[Dashboard] t=500 ms") != std::string_view::npos)
                        {
                            saw500 = true;
                            cv.notify_all();
                        }
                        if (line.find("[Dashboard] t=1000 ms") != std::string_view::npos)
                        {
                            saw1000 = true;
                            cv.notify_all();
                        }
                    }
                    else
                    {
                        outLog += std::string(line) + "\n";
                    }
                };
                vehicle_sil::process::Process proc(
                    o.launch,
                    {"run", "simulation.yaml", "--scenario", "handover_cli.yaml", "--after-scenario", "pause",
                     "--stdin-commands", "--json"},
                    std::move(procOpts));
                {
                    std::unique_lock lock(mu);
                    require(cv.wait_for(lock, scaled_timeout(60s), [&] { return saw500; }),
                            "after-scenario pause handover did not reach t=500 ms:\n" + errLog);
                    // Wait briefly to confirm the simulation stays paused at t=500 ms rather than advancing or exiting.
                    require(!cv.wait_for(lock, 200ms, [&] { return saw1000; }),
                            "after-scenario pause advanced to t=1000 ms before resume:\n" + errLog);
                }
                require(!proc.poll().has_value(), "after-scenario pause should remain running while paused");
                // Dashboard prints t=500 ms concurrently with handover_from_scenario(); retry resume until t=1000 ms.
                const auto resumeDeadline = std::chrono::steady_clock::now() + scaled_timeout(60s);
                for (;;)
                {
                    {
                        std::unique_lock lock(mu);
                        if (saw1000)
                        {
                            break;
                        }
                        require(std::chrono::steady_clock::now() < resumeDeadline,
                                "after-scenario pause resume did not reach t=1000 ms:\n" + outLog + errLog);
                    }
                    if (proc.poll().has_value())
                    {
                        proc.finish_output(scaled_timeout(10s));
                        const std::lock_guard lock(mu);
                        require(false, "after-scenario pause exited before reaching t=1000 ms:\n" + outLog + errLog);
                    }
                    require(proc.write_input("{\"command\":\"resume\"}\n"), "write resume after handover");
                    std::unique_lock lock(mu);
                    if (cv.wait_for(lock, 100ms, [&] { return saw1000; }))
                    {
                        break;
                    }
                }
                require(proc.write_input("{\"command\":\"stop\"}\n"), "write stop after resume");
                proc.close_input();
                const auto st = proc.wait_for(scaled_timeout(60s));
                proc.finish_output(scaled_timeout(10s));
                require(st && st->code == 0,
                        "after-scenario pause handover exit " + code_text(st) + "\n" + outLog + errLog);
                const std::string handoverJson = lf(outLog);
                require(contains(handoverJson, "\"result\": \"stopped\"") &&
                            contains(handoverJson, "\"end\": \"stopped\"") &&
                            contains(handoverJson, "\"ok\": true") &&
                            contains(handoverJson, "\"status\": \"passed\"") &&
                            contains(handoverJson, "\"over_at_ms\": 500"),
                        "after-scenario pause handover JSON:\n" + handoverJson);
            }
            write_file(exDir / "req_handover.json",
                       "{\"vehicle_sil_run_request\": 1, \"scenario\": \"handover_cli.yaml\", \"after_scenario\": \"pause\"}\n");
            const Captured afterOverride = launch(
                o, {"run", "simulation.yaml", "--request", "req_handover.json", "--after-scenario", "stop", "--json"}, exDir);
            expect_code(afterOverride, 0, "CLI --after-scenario stop overrides request pause");
            const std::string afterOut = lf(afterOverride.standard_output);
            require(contains(afterOut, "\"result\": \"passed\"") &&
                        contains(afterOut, "\"end\": \"completed\"") &&
                        contains(afterOut, "\"over_at_ms\": 500"),
                    "CLI --after-scenario stop override JSON:\n" + afterOut);

            // serve --once manual run with record + timeline parity.
            const Captured manualServe = launch(
                o,
                {"serve", "--once", "simulation.yaml", "--stop-at-ms", "200",
                 "--record", "Engine.engine.speed", "--record", "Dashboard.dashboard.engine_speed",
                 "--timeline", "manual_serve.json"},
                exDir);
            expect_code(manualServe, 0, "serve --once manual run with record + timeline");
            require(contains(lf(manualServe.standard_output), "\"line\":\"timeline: manual_serve.json\""),
                    "serve --once events name manual timeline:\n" + lf(manualServe.standard_output));
            static_cast<void>(require_timeline_content_matches_file(
                lf(manualServe.standard_output), "manual_serve.json", exDir / "manual_serve.json", true,
                "serve --once manual timeline"));
            checkManualTimeline(read_text(exDir / "manual_serve.json"), "serve --once manual timeline");

            // Manual run with --stdin-commands: --speed 1 + stdin stop after Dashboard reaches t=500 ms.
            {
                std::mutex mu;
                std::condition_variable cv;
                bool sawProgress = false;
                std::string errLog;
                std::string outLog;
                vehicle_sil::process::ProcessOptions procOpts;
                procOpts.working_directory = exDir;
                procOpts.input = true;
                procOpts.on_line = [&](vehicle_sil::process::Stream stream, std::string_view line) {
                    const std::lock_guard lock(mu);
                    if (stream == vehicle_sil::process::Stream::Error)
                    {
                        errLog += std::string(line) + "\n";
                        if (line.find("[Dashboard] t=500 ms") != std::string_view::npos)
                        {
                            sawProgress = true;
                            cv.notify_all();
                        }
                    }
                    else
                    {
                        outLog += std::string(line) + "\n";
                    }
                };
                vehicle_sil::process::Process proc(
                    o.launch,
                    {"run", "simulation.yaml", "--speed", "1", "--stdin-commands",
                     "--record", "Engine.engine.speed", "--timeline", "manual_stop.json"},
                    std::move(procOpts));
                {
                    std::unique_lock lock(mu);
                    require(cv.wait_for(lock, scaled_timeout(20s), [&] { return sawProgress; }),
                            "did not observe Dashboard t=500 ms before stdin stop:\n" + errLog);
                }
                require(proc.write_input("{\"command\":\"stop\"}\n"), "failed to send stdin stop");
                const auto status = proc.wait_for(scaled_timeout(20s));
                if (!status)
                {
                    proc.kill_tree();
                }
                proc.finish_output(10s);
                require(status.has_value() && status->code == std::optional<int>(0),
                        "manual run with stdin stop must exit 0:\n" + outLog + "\n" + errLog);
                require(contains(lf(errLog), "[vehicle_sil_launch] timeline: manual_stop.json\n"),
                        "manual stop run printed timeline path:\n" + errLog);
                const std::string stopTl = read_text(exDir / "manual_stop.json");
                require(contains(stopTl, "  \"scenario\": null,\n  \"recorded_to_ms\": ") &&
                            !contains(stopTl, "  \"recorded_to_ms\": null,\n") &&
                            contains(stopTl, "  \"steps\": [],\n") &&
                            contains(stopTl, "  \"lines\": [],\n") &&
                            contains(stopTl, "\"variable\": \"Engine.engine.speed\",\n      \"source\": \"sampled\"") &&
                            !contains(stopTl, "\"samples\": 0,"),
                        "manual stdin stop timeline recorded samples up to stop:\n" + stopTl);
            }

            // Manual run with --timeline and neither --record nor --scenario nor --record-events: exit 4, no file written.
            const Captured missingRec = launch(o, {"run", "simulation.yaml", "--timeline", "manual_none.json"}, exDir);
            expect_code(missingRec, 4, "--timeline without --record, --record-events or --scenario");
            require(!fs::exists(exDir / "manual_none.json"), "usage error must not create manual_none.json");
        }
    }
}

void timeline_events(const Options& o)
{
    const fs::path exDir = example_copy(o);
    // Virtual-timestamped structured ECU events (--record-events / request "record_events" / serve inline intent):
    // 1. engine_disconnect.yaml (native J1939 address claims + ecu.connected bus disconnect/reconnect events):
    //    - baseline without --record-events omits "events" and "events_per_participant" completely.
    //    - with --record-events: records real virtual-timestamped events from Engine & Dashboard (at 300ms disconnect,
    //      reconnect, J1939 address claim), deterministic across repeated runs & speeds, and identical via --request and serve --once.
    //    - raw child stdout/stderr lines (e.g. "t=100 ms") NEVER appear in "events".
    // 2. Failing scenario with --record-after-fail-ms + --record-events captures ECU events occurring DURING FailingTail!
    // 3. Manual run with --record-events (without --record!) produces valid manual timeline with recorded events.
    // 4. --record-events refused on test, serve, connections (exit 4).
    {
            fs::create_directories(exDir / "scenarios");
            write_file(exDir / "scenarios" / "engine_disconnect.yaml",
                       lf(read_text(o.example_dir / "scenarios" / "engine_disconnect.yaml")));
            const Captured baseDisc = launch(
                o,
                {"run", "simulation.yaml", "--scenario", "scenarios/engine_disconnect.yaml",
                 "--timeline", "disc_base.json"},
                exDir);
            expect_code(baseDisc, 0, "engine_disconnect baseline without --record-events");
            const std::string baseDiscText = read_text(exDir / "disc_base.json");
            require(contains(baseDiscText, "\"recording\": {\n    \"events\": false\n  }") &&
                        !contains(baseDiscText, "  \"events\": [") &&
                        !contains(baseDiscText, "\"events_per_participant\"") &&
                        !contains(baseDiscText, "\"events_total\"") &&
                        !contains(baseDiscText, "\"events_dropped\""),
                    "baseline timeline without --record-events marks recording.events=false and omits events/limits.events_*:\n" +
                        baseDiscText);

            const Captured evDisc1 = launch(
                o,
                {"run", "simulation.yaml", "--scenario", "scenarios/engine_disconnect.yaml",
                 "--record-events", "--timeline", "disc_ev1.json"},
                exDir);
            expect_code(evDisc1, 0, "engine_disconnect with --record-events");
            const std::string evDiscText = read_text(exDir / "disc_ev1.json");
            const auto evStart = evDiscText.find("  \"events\": [");
            const auto evEnd = evDiscText.find("  \"findings\": [", evStart);
            require(evStart != std::string::npos && evEnd != std::string::npos, "missing events section:\n" + evDiscText);
            const std::string evSection = evDiscText.substr(evStart, evEnd - evStart);
            require(contains(evDiscText, "  \"events\": [\n") &&
                        contains(evSection, "\"participant\": \"Engine\"") &&
                        contains(evSection, "\"at_ms\": 0,") &&
                        contains(evSection, "Runner: ECU start confirmed") &&
                        !contains(evSection, "ECU stop confirmed") &&
                        contains(evSection, "claiming at address 0") &&
                        contains(evSection, "\"at_ms\": 250,") &&
                        contains(evSection, "claimed at address 0") &&
                        contains(evSection, "\"at_ms\": 300,") &&
                        contains(evSection, "ecu.connected") &&
                        contains(evDiscText, "    \"events_per_participant\": 2000,\n    \"events_total\": 5000,\n    \"events_dropped\": []\n"),
                    "engine_disconnect --record-events timeline:\n" + evDiscText);
            // Raw stdout/stderr lines from Dashboard/Engine must NEVER leak into virtual-time events[].
            require(!contains(evSection, "t=500 ms") && !contains(evSection, "rpm"),
                    "raw stdout/stderr must not appear in virtual-time events:\n" + evSection);

            // Deterministic across runs and speeds.
            const Captured evDisc2 = launch(
                o,
                {"run", "simulation.yaml", "--scenario", "scenarios/engine_disconnect.yaml",
                 "--record-events", "--speed", "4", "--timeline", "disc_ev2.json"},
                exDir);
            expect_code(evDisc2, 0, "engine_disconnect --record-events --speed 4");
            expect_text(read_text(exDir / "disc_ev2.json"), evDiscText,
                        "timeline with --record-events is deterministic across speeds");

            // Request file "record_events": true and serve --once inline intent match byte for byte.
            write_file(exDir / "req_events.json",
                       "{\n"
                       "  \"vehicle_sil_run_request\": 1,\n"
                       "  \"scenario\": \"scenarios/engine_disconnect.yaml\",\n"
                       "  \"record_events\": true\n"
                       "}\n");
            const Captured evReq = launch(
                o, {"run", "simulation.yaml", "--request", "req_events.json", "--timeline", "disc_req.json"}, exDir);
            expect_code(evReq, 0, "run --request with record_events");
            expect_text(read_text(exDir / "disc_req.json"), evDiscText, "request file record_events timeline parity");

            const Captured evServe = launch(
                o,
                {"serve", "--once", "simulation.yaml", "--scenario", "scenarios/engine_disconnect.yaml",
                 "--record-events", "--timeline", "disc_serve.json"},
                exDir);
            expect_code(evServe, 0, "serve --once with record_events");
            expect_text(read_text(exDir / "disc_serve.json"), evDiscText, "serve --once record_events timeline parity");

            // Failing scenario + --record-after-fail-ms + --record-events:
            // Fails at t=100ms (before J1939 address claim completes at 250ms). With --record-after-fail-ms 300,
            // recorded_to_ms extends to 400ms and captures the J1939 address-claimed events emitted at 250ms during FailingTail!
            write_file(exDir / "fail_before_claim.yaml",
                       "vehicle_sil_scenario: 2\n"
                       "name: fail before j1939 claim\n"
                       "steps:\n"
                       "  - at_ms: 100\n"
                       "    expect: { Engine.engine.speed: { ge: 9999 } }\n");
            const Captured failNoTail = launch(
                o,
                {"run", "simulation.yaml", "--scenario", "fail_before_claim.yaml",
                 "--record-events", "--timeline", "fail_ev_notail.json"},
                exDir);
            expect_code(failNoTail, 1, "failing scenario --record-events without tail");
            const std::string failNoTailText = read_text(exDir / "fail_ev_notail.json");
            require(contains(failNoTailText, "  \"recorded_to_ms\": 100,\n") &&
                        !contains(failNoTailText, "\"at_ms\": 250,"),
                    "without tail, 250ms claim events are truncated past 100ms:\n" + failNoTailText);

            const Captured failWithTail = launch(
                o,
                {"run", "simulation.yaml", "--scenario", "fail_before_claim.yaml",
                 "--record-events", "--record-after-fail-ms", "300", "--timeline", "fail_ev_tail.json"},
                exDir);
            expect_code(failWithTail, 1, "failing scenario --record-events with 300ms tail");
            const std::string failWithTailText = read_text(exDir / "fail_ev_tail.json");
            require(contains(failWithTailText, "    \"status\": \"failed\",\n") &&
                        contains(failWithTailText, "  \"recorded_to_ms\": 400,\n") &&
                        contains(failWithTailText, "  \"events\": [\n") &&
                        contains(failWithTailText, "\"at_ms\": 250,"),
                    "FailingTail captures virtual-time ECU events emitted after failure (at 250ms <= 400ms):\n" +
                        failWithTailText);

            // end_ms determinism at the `< p` controller boundary:
            // Engine claims its J1939 address at t == 250 ms. With end_ms: 250, the scenario finishes
            // at controller tick p = 250 ms, where only ECU steps strictly before p (`t < 250 ms`) are
            // guaranteed to have completed. The t == 250 ms event must NEVER leak into events[],
            // regardless of arrival timing or --speed.
            write_file(exDir / "end_at_claim.yaml",
                       "vehicle_sil_scenario: 2\n"
                       "name: end at j1939 claim boundary\n"
                       "end_ms: 250\n"
                       "steps:\n"
                       "  - set: { Engine.engine.throttle: 20 }\n");
            const Captured endFast1 = launch(
                o,
                {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                 "--speed", "max", "--record-events", "--timeline", "end_claim_max1.json"},
                exDir);
            expect_code(endFast1, 0, "end_ms: 250 --record-events --speed max (1)");
            const std::string endFast1Text = read_text(exDir / "end_claim_max1.json");
            require(contains(endFast1Text, "    \"status\": \"passed\",\n") &&
                        contains(endFast1Text, "  \"recorded_to_ms\": 250,\n") &&
                        contains(endFast1Text, "\"at_ms\": 0,") &&
                        contains(endFast1Text, "claiming at address 0") &&
                        !contains(endFast1Text, "\"at_ms\": 250,") &&
                        !contains(endFast1Text, "claimed at address 0"),
                    "end_ms: 250 must observe only events with t < 250ms (no t == 250ms race):\n" + endFast1Text);
            const Captured endSlow = launch(
                o,
                {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                 "--speed", "4", "--record-events", "--timeline", "end_claim_s4.json"},
                exDir);
            expect_code(endSlow, 0, "end_ms: 250 --record-events --speed 4");
            expect_text(read_text(exDir / "end_claim_s4.json"), endFast1Text,
                        "end_ms: 250 --record-events is deterministic across speeds");

            // Manual run with --record-events alone (no --scenario, no --record!):
            const Captured manualEv = launch(
                o,
                {"run", "simulation.yaml", "--stop-at-ms", "300", "--json",
                 "--record-events", "--timeline", "manual_ev.json"},
                exDir);
            expect_code(manualEv, 0, "manual run --record-events --timeline --stop-at-ms 300");
            static_cast<void>(require_timeline_content_matches_file(
                lf(manualEv.standard_output), "manual_ev.json", exDir / "manual_ev.json", false,
                "manual --record-events run --json"));
            const std::string manualEvText = read_text(exDir / "manual_ev.json");
            require(contains(manualEvText, "  \"scenario\": null,\n  \"recorded_to_ms\": 300,\n") &&
                        contains(manualEvText, "  \"variables\": [],\n") &&
                        contains(manualEvText, "  \"series\": [],\n") &&
                        contains(manualEvText, "  \"events\": [\n") &&
                        contains(manualEvText, "\"participant\": \"Engine\"") &&
                        contains(manualEvText, "\"at_ms\": 0,") &&
                        contains(manualEvText, "claiming at address 0") &&
                        contains(manualEvText, "\"at_ms\": 250,") &&
                        contains(manualEvText, "claimed at address 0") &&
                        contains(manualEvText, "    \"events_per_participant\": 2000,\n    \"events_total\": 5000,\n    \"events_dropped\": []\n"),
                    "manual --record-events timeline:\n" + manualEvText);

            // --record-events refused on test, serve, connections (exit 4).
            // Use run_captured directly so launch() does not rewrite `serve` per-run flags into an inline NDJSON intent.
            vehicle_sil::process::CaptureOptions rawOpts;
            rawOpts.timeout = scaled_timeout(30s);
            rawOpts.working_directory = exDir;
            for (const std::vector<std::string>& badArgs : std::vector<std::vector<std::string>>{
                     {"test", "simulation.yaml", "--record-events", "scenarios/engine_disconnect.yaml"},
                     {"serve", "simulation.yaml", "--record-events"},
                     {"connections", "simulation.yaml", "--record-events"}})
            {
                const Captured bad = vehicle_sil::process::run_captured(o.launch, badArgs, rawOpts);
                expect_code(bad, 4, "refuse --record-events on unsupported subcommand");
            }
        }
}

void timeline_can(const Options& o)
{
    const fs::path exDir = example_copy(o);
    fs::create_directories(exDir / "scenarios");
    write_file(exDir / "scenarios" / "engine_disconnect.yaml",
               lf(read_text(o.example_dir / "scenarios" / "engine_disconnect.yaml")));
    write_file(exDir / "fail_before_claim.yaml",
               "vehicle_sil_scenario: 2\n"
               "name: fail before j1939 claim\n"
               "steps:\n"
               "  - at_ms: 100\n"
               "    expect: { Engine.engine.speed: { ge: 9999 } }\n");
    write_file(exDir / "end_at_claim.yaml",
               "vehicle_sil_scenario: 2\n"
               "name: end at j1939 claim boundary\n"
               "end_ms: 250\n"
               "steps:\n"
               "  - set: { Engine.engine.throttle: 20 }\n");

    // Virtual-timestamped CAN frame recording (--record-can / request "record_can" / serve inline intent):
    // 1. Direct SIL Kit CAN on examples/ecu_main (engine_disconnect.yaml):
    //    - baseline without --record-can omits "can_frames" and "can_frames_per_network" completely.
    //    - with --record-can: records real J1939 CAN frames on J1939_CAN (extended: true, dlc: 8, uppercase hex),
    //      deterministic across --speed max vs --speed 1, and identical via --request and serve --once.
    // 2. end_ms < p boundary determinism (end_ms: 250 across --speed max vs --speed 1: zero frames >= 250ms).
    // 3. FailingTail + --record-can captures post-failure CAN frames emitted after t=100ms up to 400ms.
    // 4. Manual --record-can alone (zero --scenario, zero --record, zero --record-events) with --stop-at-ms
    //    and with --stdin-commands stop produces scenario: null, non-empty can_frames[], and non-null recorded_to_ms.
    // 5. Absent optional required: false ECU invariance under --strict with --record-can.
    // 6. --record-can refused on test, serve, connections, and duplicate --record-can refused (exit 4).
    {
            const Captured baseDisc = launch(
                o,
                {"run", "simulation.yaml", "--scenario", "scenarios/engine_disconnect.yaml",
                 "--timeline", "disc_base.json"},
                exDir);
            expect_code(baseDisc, 0, "engine_disconnect baseline without --record-can");
            const std::string baseDiscText = read_text(exDir / "disc_base.json");
            require(!contains(baseDiscText, "\"can_frames\"") && !contains(baseDiscText, "\"can_frames_per_network\"") &&
                        !contains(baseDiscText, "\"can_frames_total\"") && !contains(baseDiscText, "\"can_dropped\""),
                    "baseline timeline without --record-can omits can_* keys:\n" + baseDiscText);

            const Captured canMax = launch(
                o,
                {"run", "simulation.yaml", "--scenario", "scenarios/engine_disconnect.yaml",
                 "--speed", "max", "--record-can", "--timeline", "disc_can_max.json"},
                exDir);
            expect_code(canMax, 0, "engine_disconnect --record-can --speed max");
            const std::string canMaxText = read_text(exDir / "disc_can_max.json");
            const auto canStart = canMaxText.find("  \"can_frames\": [");
            const auto canEnd = canMaxText.find("  \"findings\": [", canStart);
            require(canStart != std::string::npos && canEnd != std::string::npos, "missing can_frames section:\n" + canMaxText);
            const std::string canSection = canMaxText.substr(canStart, canEnd - canStart);
            require(contains(canSection, "\"network\": \"J1939_CAN\",") &&
                        contains(canSection, "\"extended\": true,") &&
                        contains(canSection, "\"dlc\": 8,") &&
                        contains(canSection, "\"data\": \"") &&
                        contains(canMaxText, "    \"can_frames_per_network\": 10000,\n"
                                             "    \"can_frames_total\": 20000,\n"
                                             "    \"can_dropped\": []\n"),
                    "engine_disconnect --record-can timeline:\n" + canMaxText);

            // Deterministic across --speed max vs --speed 1 (short end_ms scenario so --speed 1 completes in ~0.25s!).
            const Captured canEndMax = launch(
                o,
                {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                 "--speed", "max", "--record-can", "--timeline", "end_can_max.json"},
                exDir);
            expect_code(canEndMax, 0, "end_ms: 250 --record-can --speed max");
            const std::string canEndMaxText = read_text(exDir / "end_can_max.json");
            require(contains(canEndMaxText, "    \"status\": \"passed\",\n") &&
                        contains(canEndMaxText, "  \"recorded_to_ms\": 250,\n") &&
                        contains(canEndMaxText, "\"network\": \"J1939_CAN\",") &&
                        !contains(canEndMaxText, "\"at_ms\": 250,"),
                    "end_ms: 250 --record-can observes only frames with t < 250ms:\n" + canEndMaxText);

            const Captured canEndReal = launch(
                o,
                {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                 "--speed", "1", "--record-can", "--timeline", "end_can_s1.json"},
                exDir);
            expect_code(canEndReal, 0, "end_ms: 250 --record-can --speed 1");
            expect_text(read_text(exDir / "end_can_s1.json"), canEndMaxText,
                        "end_ms: 250 --record-can is deterministic across --speed max vs --speed 1");

            // Request file "record_can": true and serve --once inline intent match byte for byte.
            write_file(exDir / "req_can.json",
                       "{\n"
                       "  \"vehicle_sil_run_request\": 1,\n"
                       "  \"scenario\": \"end_at_claim.yaml\",\n"
                       "  \"record_can\": true\n"
                       "}\n");
            const Captured canReq = launch(
                o, {"run", "simulation.yaml", "--request", "req_can.json", "--timeline", "end_can_req.json"}, exDir);
            expect_code(canReq, 0, "run --request with record_can");
            expect_text(read_text(exDir / "end_can_req.json"), canEndMaxText, "request file record_can timeline parity");

            const Captured canServe = launch(
                o,
                {"serve", "--once", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                 "--record-can", "--timeline", "end_can_serve.json"},
                exDir);
            expect_code(canServe, 0, "serve --once with record_can");
            expect_text(read_text(exDir / "end_can_serve.json"), canEndMaxText, "serve --once record_can timeline parity");

            // FailingTail + --record-can captures post-failure CAN frames (Engine sends J1939 PGN 0xFF10,
            // CAN ID 0x18FF1000 = 419368960, every 100 ms; with a 300 ms tail after the 100 ms failure,
            // frames at 200, 300 and 400 ms are captured).
            const Captured failCanNoTail = launch(
                o,
                {"run", "simulation.yaml", "--scenario", "fail_before_claim.yaml",
                 "--record-can", "--timeline", "fail_can_notail.json"},
                exDir);
            expect_code(failCanNoTail, 1, "failing scenario --record-can without tail");
            const std::string failCanNoTailText = read_text(exDir / "fail_can_notail.json");
            require(contains(failCanNoTailText, "  \"recorded_to_ms\": 100,\n") &&
                        contains(failCanNoTailText, "\"id\": 419368960,") &&
                        !contains(failCanNoTailText, "\"at_ms\": 200,") &&
                        !contains(failCanNoTailText, "\"at_ms\": 300,") &&
                        !contains(failCanNoTailText, "\"at_ms\": 400,"),
                    "without tail, post-100ms CAN frames are not present:\n" + failCanNoTailText);

            const Captured failCanTail = launch(
                o,
                {"run", "simulation.yaml", "--scenario", "fail_before_claim.yaml",
                 "--record-can", "--record-after-fail-ms", "300", "--timeline", "fail_can_tail.json"},
                exDir);
            expect_code(failCanTail, 1, "failing scenario --record-can with 300ms tail");
            const std::string failCanTailText = read_text(exDir / "fail_can_tail.json");
            require(contains(failCanTailText, "    \"status\": \"failed\",\n") &&
                        contains(failCanTailText, "  \"recorded_to_ms\": 400,\n") &&
                        contains(failCanTailText, "\"network\": \"J1939_CAN\",") &&
                        contains(failCanTailText, "\"id\": 419368960,") &&
                        contains(failCanTailText, "\"at_ms\": 200,") &&
                        contains(failCanTailText, "\"at_ms\": 300,") &&
                        contains(failCanTailText, "\"at_ms\": 400,"),
                    "FailingTail captures post-failure J1939 CAN frames up to 400ms:\n" + failCanTailText);

            // Manual run with --record-can alone (zero --scenario, zero --record, zero --record-events):
            const Captured manualCan = launch(
                o,
                {"run", "simulation.yaml", "--stop-at-ms", "350", "--json",
                 "--record-can", "--timeline", "manual_can.json"},
                exDir);
            expect_code(manualCan, 0, "manual run --record-can --timeline --stop-at-ms 350");
            static_cast<void>(require_timeline_content_matches_file(
                lf(manualCan.standard_output), "manual_can.json", exDir / "manual_can.json", false,
                "manual --record-can run --json"));
            const std::string manualCanText = read_text(exDir / "manual_can.json");
            require(contains(manualCanText, "  \"scenario\": null,\n  \"recorded_to_ms\": 350,\n") &&
                        contains(manualCanText, "  \"variables\": [],\n") &&
                        contains(manualCanText, "  \"series\": [],\n") &&
                        contains(manualCanText, "  \"can_frames\": [\n") &&
                        contains(manualCanText, "\"network\": \"J1939_CAN\",") &&
                        contains(manualCanText, "\"id\": 419368960,") &&
                        contains(manualCanText, "    \"can_frames_per_network\": 10000,\n"
                                                "    \"can_frames_total\": 20000,\n"
                                                "    \"can_dropped\": []\n"),
                    "manual --record-can timeline:\n" + manualCanText);

            // Manual run with --record-can alone + --stdin-commands stop (no --stop-at-ms):
            // verifies RunRecorder advances last_seen_ from CAN frames so recorded_to_ms is non-null.
            {
                std::mutex mu;
                std::condition_variable cv;
                bool sawProgress = false;
                std::string errLog;
                std::string outLog;
                vehicle_sil::process::ProcessOptions procOpts;
                procOpts.working_directory = exDir;
                procOpts.input = true;
                procOpts.on_line = [&](vehicle_sil::process::Stream stream, std::string_view line) {
                    const std::lock_guard lock(mu);
                    if (stream == vehicle_sil::process::Stream::Error)
                    {
                        errLog += std::string(line) + "\n";
                        if (line.find("[Dashboard] t=500 ms") != std::string_view::npos)
                        {
                            sawProgress = true;
                            cv.notify_all();
                        }
                    }
                    else
                    {
                        outLog += std::string(line) + "\n";
                    }
                };
                vehicle_sil::process::Process proc(
                    o.launch,
                    {"run", "simulation.yaml", "--speed", "1", "--stdin-commands",
                     "--record-can", "--timeline", "manual_can_stop.json"},
                    std::move(procOpts));
                {
                    std::unique_lock lock(mu);
                    require(cv.wait_for(lock, scaled_timeout(20s), [&] { return sawProgress; }),
                            "did not observe Dashboard t=500 ms before stdin stop (CAN-only):\n" + errLog);
                }
                require(proc.write_input("{\"command\":\"stop\"}\n"), "failed to send stdin stop (CAN-only)");
                const auto status = proc.wait_for(scaled_timeout(20s));
                if (!status)
                {
                    proc.kill_tree();
                }
                proc.finish_output(10s);
                require(status.has_value() && status->code == std::optional<int>(0),
                        "manual CAN-only stdin stop must exit 0:\n" + outLog + "\n" + errLog);
                const std::string stopCanTl = read_text(exDir / "manual_can_stop.json");
                require(contains(stopCanTl, "  \"scenario\": null,\n  \"recorded_to_ms\": ") &&
                            !contains(stopCanTl, "  \"recorded_to_ms\": null,\n") &&
                            contains(stopCanTl, "  \"variables\": [],\n") &&
                            contains(stopCanTl, "  \"series\": [],\n") &&
                            contains(stopCanTl, "  \"can_frames\": [\n") &&
                            contains(stopCanTl, "\"network\": \"J1939_CAN\","),
                        "manual CAN-only stdin stop timeline has non-null recorded_to_ms and CAN frames:\n" + stopCanTl);
            }

            // Absent optional (required: false) ECU invariance under --strict with --record-can:
            // RunControl::expected_agents() stays untouched, so an absent optional participant does not
            // break --strict or emit control-link-no-hello.
            {
                std::string optSim = lf(read_text(exDir / "simulation.yaml"));
                optSim += "  - name: OptionalEcu\n"
                          "    command: [\"" +
                          vehicle_sil::process::utf8_from_path(o.helper) +
                          "\", \"--exit\", \"0\"]\n"
                          "    describe: false\n"
                          "    required: false\n";
                write_file(exDir / "sim_optional_can.yaml", optSim);
                const Captured optRun = launch(
                    o,
                    {"run", "sim_optional_can.yaml", "--strict", "--stop-at-ms", "300",
                     "--record-can", "--timeline", "opt_can.json"},
                    exDir);
                expect_code(optRun, 0, "optional absent participant with --strict --record-can");
                require(!contains(optRun.standard_output, "control-link-no-hello"),
                        "optional participant must not emit control-link-no-hello:\n" + optRun.standard_output);
                const std::string optTl = read_text(exDir / "opt_can.json");
                require(contains(optTl, "\"network\": \"J1939_CAN\","), "optional run recorded CAN frames:\n" + optTl);
            }

            // Binary .canlog sidecar verification + --can-max-bytes (CLI and request file):
            // 1. Sibling .canlog files exist for recorded runs (including failing tail and stdin stop),
            //    carry valid VSLCAN01 header and VSLEND01 clean-close footer, and match timeline.json "can_log".
            // 2. Baseline without --record-can writes no .canlog sidecar and no "can_log" metadata.
            {
                const auto read_le32 = [](const std::string& bytes, std::size_t off) -> std::uint32_t {
                    return static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[off])) |
                           (static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[off + 1])) << 8u) |
                           (static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[off + 2])) << 16u) |
                           (static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[off + 3])) << 24u);
                };
                const auto read_le64 = [&](const std::string& bytes, std::size_t off) -> std::uint64_t {
                    return static_cast<std::uint64_t>(read_le32(bytes, off)) |
                           (static_cast<std::uint64_t>(read_le32(bytes, off + 4)) << 32u);
                };
                const auto check_canlog = [&](const fs::path& canlogPath, std::uint64_t expectedMaxBytes,
                                              const std::string& timelineText, const std::string& label) {
                    require(fs::exists(canlogPath), label + ": sibling .canlog missing: " + canlogPath.string());
                    std::ifstream in(canlogPath, std::ios::binary);
                    const std::string raw((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
                    require(raw.size() >= 128, label + ": .canlog too small: " + std::to_string(raw.size()));
                    require(raw.compare(0, 8, "VSLCAN01") == 0, label + ": bad .canlog header magic");
                    const std::uint64_t hdrMaxBytes = read_le64(raw, 16);
                    require(hdrMaxBytes == expectedMaxBytes,
                            label + ": header max_bytes=" + std::to_string(hdrMaxBytes) +
                                " != " + std::to_string(expectedMaxBytes));
                    const std::size_t foff = raw.size() - 64;
                    require(raw.compare(foff + 56, 8, "VSLEND01") == 0, label + ": bad .canlog footer magic");
                    const std::uint32_t footerFlags = read_le32(raw, foff + 20);
                    const std::uint64_t totalRecorded = read_le64(raw, foff + 24);
                    const std::uint64_t retained = read_le64(raw, foff + 32);
                    const std::uint64_t oldestSeq = read_le64(raw, foff + 40);
                    const std::uint64_t latestSeq = read_le64(raw, foff + 48);
                    require(totalRecorded > 0 && retained == totalRecorded && oldestSeq == 1 &&
                                latestSeq == totalRecorded && (footerFlags & 1u) != 0,
                            label + ": unexpected footer counts/flags (total=" + std::to_string(totalRecorded) +
                                ", retained=" + std::to_string(retained) + ", oldest=" + std::to_string(oldestSeq) +
                                ", latest=" + std::to_string(latestSeq) + ", flags=" + std::to_string(footerFlags) + ")");
                    require(contains(timelineText, "  \"can_log\": {\n"
                                                   "    \"format\": 1,\n"
                                                   "    \"max_bytes\": " + std::to_string(expectedMaxBytes) + ",\n"
                                                   "    \"total_frames\": " + std::to_string(totalRecorded) + ",\n"
                                                   "    \"retained_frames\": " + std::to_string(retained) + ",\n"),
                            label + ": timeline.json can_log block mismatch:\n" + timelineText);
                    require(contains(timelineText, "    \"bytes\": " + std::to_string(raw.size()) + ",\n"
                                                   "    \"sha256\": \""),
                            label + ": timeline.json can_log missing exact bytes/sha256:\n" + timelineText);
                };

                require(!fs::exists(exDir / "disc_base.canlog"), "baseline without --record-can must not write .canlog");
                require(!contains(baseDiscText, "\"can_log\""), "baseline timeline must omit can_log");
                check_canlog(exDir / "disc_can_max.canlog", 67108864u, canMaxText, "disc_can_max");
                check_canlog(exDir / "end_can_max.canlog", 67108864u, canEndMaxText, "end_can_max");
                check_canlog(exDir / "fail_can_tail.canlog", 67108864u, failCanTailText, "fail_can_tail");
                check_canlog(exDir / "manual_can.canlog", 67108864u, manualCanText, "manual_can");
                require(fs::exists(exDir / "manual_can_stop.canlog"), "manual_can_stop must flush sibling .canlog");

                const Captured budgetCli = launch(
                    o,
                    {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                     "--record-can", "--can-max-bytes", "65536", "--timeline", "budget_cli.json"},
                    exDir);
                expect_code(budgetCli, 0, "run --record-can --can-max-bytes 65536");
                check_canlog(exDir / "budget_cli.canlog", 65536u, read_text(exDir / "budget_cli.json"), "budget_cli");

                write_file(exDir / "req_can_budget.json",
                           "{\n"
                           "  \"vehicle_sil_run_request\": 1,\n"
                           "  \"scenario\": \"end_at_claim.yaml\",\n"
                           "  \"record_can\": true,\n"
                           "  \"can_max_bytes\": 65536\n"
                           "}\n");
                const Captured budgetReq = launch(
                    o,
                    {"run", "simulation.yaml", "--request", "req_can_budget.json", "--timeline", "budget_req.json"},
                    exDir);
                expect_code(budgetReq, 0, "run --request with record_can + can_max_bytes");
                expect_text(read_text(exDir / "budget_req.json"), read_text(exDir / "budget_cli.json"),
                            "request file can_max_bytes timeline parity with CLI");
                check_canlog(exDir / "budget_req.canlog", 65536u, read_text(exDir / "budget_req.json"), "budget_req");

                // C7 regression: under small --can-max-bytes 65536 eviction on a scenario run,
                // post-scenario shutdown frames must not enter CanRingLog after the scenario ends;
                // timeline.json can_frames[], limits.can_dropped, can_log, and sibling .canlog must agree exactly.
                const fs::path evictDir = o.work_dir / "timeline_can_evict";
                fs::remove_all(evictDir);
                fs::create_directories(evictDir);
                {
                    write_file(evictDir / "Burst.behaviour",
                               "scenario-variables talk CAN0 talk CAN1 talk CAN2 talk CAN3\n");
                    write_file(evictDir / "sim_evict.yaml",
                               "vehicle_sil_simulation: 3\n"
                               "networks:\n"
                               "  - name: CAN0\n"
                               "    kind: can\n"
                               "  - name: CAN1\n"
                               "    kind: can\n"
                               "  - name: CAN2\n"
                               "    kind: can\n"
                               "  - name: CAN3\n"
                               "    kind: can\n"
                               "participants:\n"
                               "  - name: Burst\n"
                               "    command: [\"" +
                                   vehicle_sil::process::utf8_from_path(o.test_ecu) + "\"]\n");
                    write_file(evictDir / "evict.yaml",
                               "vehicle_sil_scenario: 2\n"
                               "name: can ring eviction parity\n"
                               "end_ms: 12000\n"
                               "steps:\n"
                               "  - set: { Burst.level: 10 }\n");

                    const Captured evRun = launch(
                        o,
                        {"run", "sim_evict.yaml", "--scenario", "evict.yaml", "--speed", "max",
                         "--record-can", "--can-max-bytes", "65536", "--timeline", "evict.json"},
                        evictDir);
                    expect_code(evRun, 0, "scenario run with --can-max-bytes 65536 eviction");
                    const std::string evText = read_text(evictDir / "evict.json");
                    const fs::path evCanlog = evictDir / "evict.canlog";
                    require(fs::exists(evCanlog), "evict.canlog must exist");
                    std::ifstream in(evCanlog, std::ios::binary);
                    const std::string raw((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
                    require(raw.size() >= 128 && raw.compare(0, 8, "VSLCAN01") == 0, "evict.canlog valid header");
                    const std::size_t foff = raw.size() - 64;
                    require(raw.compare(foff + 56, 8, "VSLEND01") == 0, "evict.canlog valid footer");
                    const std::uint64_t totalRecorded = read_le64(raw, foff + 24);
                    const std::uint64_t retained = read_le64(raw, foff + 32);
                    const std::uint64_t dropped = totalRecorded >= retained ? (totalRecorded - retained) : 0;
                    require(totalRecorded == 4800u && dropped > 0 && retained > 0 && retained < totalRecorded,
                            "evict.canlog expected 4800 total frames with ring eviction (total=" +
                                std::to_string(totalRecorded) + ", retained=" + std::to_string(retained) + ")");
                    // Count objects inside timeline.json "can_frames": [...]
                    const auto cfStart = evText.find("  \"can_frames\": [");
                    const auto cfEnd = evText.find("  \"findings\": [", cfStart);
                    require(cfStart != std::string::npos && cfEnd != std::string::npos, "missing can_frames in evict.json");
                    const std::string cfSection = evText.substr(cfStart, cfEnd - cfStart);
                    std::uint64_t jsonFrameCount = 0;
                    for (std::size_t pos = 0; (pos = cfSection.find("\"network\": \"CAN", pos)) != std::string::npos;
                         pos += 15)
                    {
                        ++jsonFrameCount;
                    }
                    require(jsonFrameCount == retained,
                            "C7 parity: timeline.json can_frames count (" + std::to_string(jsonFrameCount) +
                                ") must equal .canlog retained_frames (" + std::to_string(retained) + ")");
                    // Sum per-network "dropped": <n> entries inside "can_dropped": [...]
                    const auto cdStart = evText.find("    \"can_dropped\": [");
                    const auto cdEnd = evText.find("  \"can_log\": {", cdStart);
                    require(cdStart != std::string::npos && cdEnd != std::string::npos, "missing can_dropped in evict.json");
                    const std::string cdSection = evText.substr(cdStart, cdEnd - cdStart);
                    std::uint64_t jsonDroppedSum = 0;
                    for (std::size_t pos = 0; (pos = cdSection.find("\"dropped\": ", pos)) != std::string::npos;)
                    {
                        pos += 11;
                        jsonDroppedSum += std::stoull(cdSection.substr(pos));
                    }
                    require(jsonDroppedSum == dropped,
                            "C7 parity: sum(limits.can_dropped) (" + std::to_string(jsonDroppedSum) +
                                ") must equal ring dropped_frames (" + std::to_string(dropped) + ")");
                    require(contains(evText, "  \"can_log\": {\n"
                                             "    \"format\": 1,\n"
                                             "    \"max_bytes\": 65536,\n"
                                             "    \"total_frames\": " + std::to_string(totalRecorded) + ",\n"
                                             "    \"retained_frames\": " + std::to_string(retained) + ",\n"
                                             "    \"dropped_frames\": " + std::to_string(dropped) + ",\n"),
                            "C7 parity: timeline.json can_log must match .canlog footer:\n" + evText);

                    // C8 repeatability: a second identical run must produce byte-for-byte identical
                    // timeline.json and .canlog even right under 64 KiB ring eviction.
                    const Captured evRun2 = launch(
                        o,
                        {"run", "sim_evict.yaml", "--scenario", "evict.yaml", "--speed", "max",
                         "--record-can", "--can-max-bytes", "65536", "--timeline", "evict2.json"},
                        evictDir);
                    expect_code(evRun2, 0, "second scenario run with --can-max-bytes 65536 eviction");
                    expect_text(read_text(evictDir / "evict2.json"), evText,
                                "C8 determinism: repeated evicted scenario timeline.json matches byte-for-byte");
                    std::ifstream in2(evictDir / "evict2.canlog", std::ios::binary);
                    const std::string raw2((std::istreambuf_iterator<char>(in2)), std::istreambuf_iterator<char>());
                    require(raw2 == raw, "C8 determinism: repeated evicted scenario .canlog matches byte-for-byte");

                    // C9 ownership reuse: Run A (CAN) -> Run B (no CAN) -> Run C (CAN) to the SAME
                    // --timeline path. Run B must NOT delete or modify Run A's .canlog and must omit
                    // can_log; Run C must atomically replace both with fresh bytes/sha256 and zero
                    // leftover staging files.
                    const fs::path reuseTl = evictDir / "reuse.timeline.json";
                    const fs::path reuseCanlog = evictDir / "reuse.timeline.canlog";
                    const Captured runA = launch(
                        o,
                        {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                         "--record-can", "--timeline", vehicle_sil::process::utf8_from_path(reuseTl)},
                        exDir);
                    expect_code(runA, 0, "C9 Run A (--record-can)");
                    const std::string runAText = read_text(reuseTl);
                    require(contains(runAText, "  \"can_log\": {"), "Run A must emit can_log");
                    require(fs::exists(reuseCanlog), "Run A must write sibling .canlog");
                    std::ifstream inA(reuseCanlog, std::ios::binary);
                    const std::string rawA((std::istreambuf_iterator<char>(inA)), std::istreambuf_iterator<char>());
                    inA.close();
                    require(contains(runAText, "    \"bytes\": " + std::to_string(rawA.size()) + ",\n"),
                            "Run A can_log.bytes matches .canlog size");

                    const Captured runB = launch(
                        o,
                        {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                         "--timeline", vehicle_sil::process::utf8_from_path(reuseTl)},
                        exDir);
                    expect_code(runB, 0, "C9 Run B (without --record-can)");
                    const std::string runBText = read_text(reuseTl);
                    require(!contains(runBText, "\"can_log\""), "Run B without --record-can must omit can_log");
                    require(!contains(runBText, "\"can_frames\""), "Run B without --record-can must omit can_frames");
                    require(fs::exists(reuseCanlog), "Run B must NOT delete pre-existing sibling .canlog");
                    std::ifstream inBAfter(reuseCanlog, std::ios::binary);
                    const std::string rawBAfter((std::istreambuf_iterator<char>(inBAfter)),
                                                std::istreambuf_iterator<char>());
                    inBAfter.close();
                    require(rawBAfter == rawA, "Run B must leave pre-existing sibling .canlog untouched");

                    const Captured runC = launch(
                        o,
                        {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                         "--record-can", "--can-max-bytes", "65536",
                         "--timeline", vehicle_sil::process::utf8_from_path(reuseTl)},
                        exDir);
                    expect_code(runC, 0, "C9 Run C (--record-can --can-max-bytes 65536)");
                    const std::string runCText = read_text(reuseTl);
                    require(contains(runCText, "  \"can_log\": {\n"
                                               "    \"format\": 1,\n"
                                               "    \"max_bytes\": 65536,\n"),
                            "Run C must emit fresh can_log metadata");
                    std::ifstream inC(reuseCanlog, std::ios::binary);
                    const std::string rawC((std::istreambuf_iterator<char>(inC)), std::istreambuf_iterator<char>());
                    inC.close();
                    require(rawC != rawA, "Run C must atomically replace sibling .canlog");
                    require(contains(runCText, "    \"bytes\": " + std::to_string(rawC.size()) + ",\n"),
                            "Run C can_log.bytes matches Run C .canlog size");

                    // C9b: Failed/aborted overwrite (both check failure and post-open_timeline [setup]
                    // failure with exit code 3) must preserve pre-existing timeline.json + .canlog intact,
                    // report "timeline": null in JSON, emit no orphan .canlog on a fresh path, and leave
                    // zero staging temp files behind.
                    const Captured aborted = launch(
                        o,
                        {"run", "simulation.yaml", "--scenario", "does_not_exist.yaml",
                         "--record-can", "--json",
                         "--timeline", vehicle_sil::process::utf8_from_path(reuseTl)},
                        exDir);
                    require(aborted.exit_code != 0, "C9b bad scenario must fail");
                    require(contains(aborted.standard_output, "\"timeline\": null") &&
                                !contains(aborted.standard_output, "\"timeline_content\""),
                            "C9b check_failed JSON must report timeline: null and omit timeline_content:\n" +
                                aborted.standard_output);
                    require(read_text(reuseTl) == runCText, "C9b failed run must preserve existing timeline.json");
                    {
                        std::ifstream inAfterAbort(reuseCanlog, std::ios::binary);
                        const std::string rawAfterAbort((std::istreambuf_iterator<char>(inAfterAbort)),
                                                        std::istreambuf_iterator<char>());
                        require(rawAfterAbort == rawC, "C9b failed run must preserve existing .canlog");
                    }

                    const Captured setupFail = launch(
                        o,
                        {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                         "--external-registry", "silkit://127.0.0.1:1",
                         "--record-can", "--json",
                         "--timeline", vehicle_sil::process::utf8_from_path(reuseTl)},
                        exDir);
                    expect_code(setupFail, 3, "C9b post-open_timeline [setup] failure");
                    require(contains(setupFail.standard_output, "\"timeline\": null") &&
                                !contains(setupFail.standard_output, "\"timeline_content\""),
                            "C9b [setup] failure JSON must report timeline: null and omit timeline_content");
                    require(read_text(reuseTl) == runCText,
                            "C9b [setup] failure must preserve pre-existing timeline.json");
                    {
                        std::ifstream inAfterSetup(reuseCanlog, std::ios::binary);
                        const std::string rawAfterSetup((std::istreambuf_iterator<char>(inAfterSetup)),
                                                        std::istreambuf_iterator<char>());
                        require(rawAfterSetup == rawC,
                                "C9b [setup] failure must preserve pre-existing .canlog");
                    }

                    const fs::path freshSetupTl = evictDir / "setup_fail_fresh.timeline.json";
                    const fs::path freshSetupCanlog = evictDir / "setup_fail_fresh.timeline.canlog";
                    const Captured setupFailFresh = launch(
                        o,
                        {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                         "--external-registry", "silkit://127.0.0.1:1",
                         "--record-can", "--json",
                         "--timeline", vehicle_sil::process::utf8_from_path(freshSetupTl)},
                        exDir);
                    expect_code(setupFailFresh, 3, "C9b fresh-path [setup] failure");
                    require(contains(setupFailFresh.standard_output, "\"timeline\": null") &&
                                !contains(setupFailFresh.standard_output, "\"timeline_content\""),
                            "C9b fresh-path [setup] failure JSON must report timeline: null and omit timeline_content");
                    require(!fs::exists(freshSetupTl),
                            "C9b fresh-path [setup] failure must not create timeline.json");
                    require(!fs::exists(freshSetupCanlog),
                            "C9b fresh-path [setup] failure must not create orphan .canlog");

#ifndef _WIN32
                    // Symlink timeline.json -> /dev/full: write_timeline() fails before committing staged
                    // .canlog, so any pre-existing sibling .canlog is preserved untouched.
                    if (fs::exists("/dev/full"))
                    {
                        const fs::path fullLink = evictDir / "full_sym.timeline.json";
                        const fs::path fullCanlog = evictDir / "full_sym.timeline.canlog";
                        fs::create_symlink("/dev/full", fullLink);
                        {
                            std::ofstream seed(fullCanlog, std::ios::binary | std::ios::trunc);
                            seed.write(rawC.data(), static_cast<std::streamsize>(rawC.size()));
                        }
                        const Captured fullRun = launch(
                            o,
                            {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                             "--record-can", "--json",
                             "--timeline", vehicle_sil::process::utf8_from_path(fullLink)},
                            exDir);
                        require(contains(fullRun.standard_output, "\"code\": \"timeline-write\"") &&
                                    !contains(fullRun.standard_output, "\"timeline_content\""),
                                "C9b /dev/full symlink run must report timeline-write and omit timeline_content:\n" +
                                    fullRun.standard_output);
                        std::ifstream inFull(fullCanlog, std::ios::binary);
                        const std::string rawAfterFull((std::istreambuf_iterator<char>(inFull)),
                                                       std::istreambuf_iterator<char>());
                        require(rawAfterFull == rawC,
                                "C9b /dev/full write_timeline failure must not clobber pre-existing .canlog");
                        fs::remove(fullLink);
                    }

                    // Non-regular timeline targets (/dev/null, symlink -> /dev/null): bytes are written
                    // directly without atomic regular-file replacement, so timeline_content MUST be omitted
                    // across run --json, serve --once, and --record-can symlink runs.
                    if (fs::exists("/dev/null"))
                    {
                        const Captured nullRun = launch(
                            o,
                            {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                             "--json", "--timeline", "/dev/null"},
                            exDir);
                        expect_code(nullRun, 0, "C9b /dev/null run --json");
                        require(contains(nullRun.standard_output, "\"timeline\": \"/dev/null\"") &&
                                    !contains(nullRun.standard_output, "\"timeline_content\""),
                                "C9b /dev/null run --json must report timeline '/dev/null' and omit timeline_content:\n" +
                                    nullRun.standard_output);

                        const Captured nullServe = launch(
                            o,
                            {"serve", "--once", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                             "--timeline", "/dev/null"},
                            exDir);
                        expect_code(nullServe, 0, "C9b /dev/null serve --once");
                        require(contains(nullServe.standard_output, "\"timeline\":\"/dev/null\"") &&
                                    !contains(nullServe.standard_output, "\"timeline_content\""),
                                "C9b /dev/null serve --once must report timeline '/dev/null' and omit timeline_content:\n" +
                                    nullServe.standard_output);

                        const fs::path nullLink = evictDir / "null_sym.timeline.json";
                        const fs::path nullCanlog = evictDir / "null_sym.timeline.canlog";
                        std::error_code ignoredNull;
                        fs::remove(nullLink, ignoredNull);
                        fs::remove(nullCanlog, ignoredNull);
                        fs::create_symlink("/dev/null", nullLink);
                        const Captured nullSymRun = launch(
                            o,
                            {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                             "--record-can", "--json",
                             "--timeline", vehicle_sil::process::utf8_from_path(nullLink)},
                            exDir);
                        expect_code(nullSymRun, 0, "C9b /dev/null symlink --record-can --json");
                        require(!contains(nullSymRun.standard_output, "\"timeline_content\""),
                                "C9b /dev/null symlink --record-can --json must omit timeline_content:\n" +
                                    nullSymRun.standard_output);
                        fs::remove(nullLink, ignoredNull);
                        fs::remove(nullCanlog, ignoredNull);
                    }
#endif

                    // C9b-can: Deterministic CAN sidecar staging failure after open_timeline():
                    // start paused so open_timeline() succeeds, obstruct .canlog path with a directory,
                    // then resume. CanRingLog::stage_file() fails (exercising can_write.error != "" while
                    // tl_error == "") -> [timeline-write] is reported and timeline_content MUST be omitted
                    // from the result event.
                    {
                        const fs::path canFailTl = evictDir / "can_commit_fail.timeline.json";
                        const fs::path canFailCanlog = evictDir / "can_commit_fail.timeline.canlog";
                        std::error_code ignored;
                        fs::remove_all(canFailCanlog, ignored);
                        fs::remove(canFailTl, ignored);
                        Live paused(
                            o, exDir,
                            {"serve", "--once", "simulation.yaml", "--start-paused", "--stop-at-ms", "50",
                             "--record-can", "--timeline", vehicle_sil::process::utf8_from_path(canFailTl)});
                        static_cast<void>(paused.wait_standing(0));
                        fs::create_directory(canFailCanlog);
                        paused.write("{\"command\":\"resume\"}\n");
                        const auto [status, lines] = paused.finish();
                        fs::remove_all(canFailCanlog, ignored);
                        require(status && !status->signal && status->code == 1,
                                "C9b-can commit failure must exit 1: " + code_text(status) + "\n" + out_of(lines));
                        const std::vector<std::string> resLines = events_with(lines, {"\"event\":\"result\""});
                        require(resLines.size() == 1, "C9b-can must emit exactly one result event");
                        require(contains(resLines.front(), "\"code\":\"timeline-write\"") &&
                                    !contains(resLines.front(), "\"timeline_content\""),
                                "C9b-can commit failure must report timeline-write and omit timeline_content:\n" +
                                    resLines.front());
                    }

                    // C9c: Determinism across distinct output paths: identical runs to two different paths
                    // produce byte-for-byte identical timeline.json (including can_log.bytes & sha256) and .canlog,
                    // and identical timeline_content in run --json.
                    const fs::path detDir1 = evictDir / "det1";
                    const fs::path detDir2 = evictDir / "det2";
                    fs::create_directories(detDir1);
                    fs::create_directories(detDir2);
                    const fs::path detTl1 = detDir1 / "alpha.timeline.json";
                    const fs::path detTl2 = detDir2 / "beta.timeline.json";
                    const Captured det1 = launch(
                        o,
                        {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                         "--record-can", "--json", "--timeline", vehicle_sil::process::utf8_from_path(detTl1)},
                        exDir);
                    expect_code(det1, 0, "C9c determinism run 1");
                    const std::string detSha1 = require_timeline_content_matches_file(
                        lf(det1.standard_output), vehicle_sil::process::utf8_from_path(detTl1), detTl1, false,
                        "C9c det1 timeline_content");
                    const Captured det2 = launch(
                        o,
                        {"run", "simulation.yaml", "--scenario", "end_at_claim.yaml",
                         "--record-can", "--json", "--timeline", vehicle_sil::process::utf8_from_path(detTl2)},
                        exDir);
                    expect_code(det2, 0, "C9c determinism run 2");
                    const std::string detSha2 = require_timeline_content_matches_file(
                        lf(det2.standard_output), vehicle_sil::process::utf8_from_path(detTl2), detTl2, false,
                        "C9c det2 timeline_content");
                    require(detSha1 == detSha2, "C9c timeline_content sha256 must match across distinct output paths");
                    require(read_text(detTl1) == read_text(detTl2),
                            "C9c timeline.json must be byte-for-byte identical across output paths");
                    std::ifstream inDet1(detDir1 / "alpha.timeline.canlog", std::ios::binary);
                    std::ifstream inDet2(detDir2 / "beta.timeline.canlog", std::ios::binary);
                    const std::string rawDet1((std::istreambuf_iterator<char>(inDet1)),
                                              std::istreambuf_iterator<char>());
                    const std::string rawDet2((std::istreambuf_iterator<char>(inDet2)),
                                              std::istreambuf_iterator<char>());
                    require(rawDet1 == rawDet2 && !rawDet1.empty(),
                            "C9c .canlog must be byte-for-byte identical across output paths");

                    for (const auto& entry : fs::recursive_directory_iterator(evictDir))
                    {
                        const std::string name = entry.path().filename().string();
                        require(name.find(".writing-") == std::string::npos &&
                                    name.find(".canlog-probe-") == std::string::npos,
                                "no leftover staging files in evictDir: " + name);
                    }
                }
            }

            // --record-can / --can-max-bytes refused on unsupported subcommands or invalid combinations (exit 4).
            vehicle_sil::process::CaptureOptions rawOpts;
            rawOpts.timeout = scaled_timeout(30s);
            rawOpts.working_directory = exDir;
            for (const std::vector<std::string>& badArgs : std::vector<std::vector<std::string>>{
                     {"test", "simulation.yaml", "--record-can", "scenarios/engine_disconnect.yaml"},
                     {"test", "simulation.yaml", "--can-max-bytes", "65536", "scenarios/engine_disconnect.yaml"},
                     {"serve", "simulation.yaml", "--record-can"},
                     {"connections", "simulation.yaml", "--record-can"},
                     {"run", "simulation.yaml", "--record-can", "--record-can"},
                     {"run", "simulation.yaml", "--can-max-bytes", "65536", "--timeline", "bad.json"},
                     {"run", "simulation.yaml", "--request", "req_can.json", "--can-max-bytes", "65536"},
                     {"run", "simulation.yaml", "--record-can", "--can-max-bytes", "1024", "--timeline", "bad.json"}})
            {
                const Captured bad = vehicle_sil::process::run_captured(o.launch, badArgs, rawOpts);
                expect_code(bad, 4, "refuse --record-can / --can-max-bytes on unsupported subcommand or invalid usage");
            }
        }
}
