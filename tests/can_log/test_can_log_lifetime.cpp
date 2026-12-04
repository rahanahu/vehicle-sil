// SPDX-License-Identifier: MIT
//
// Standalone unit and concurrency tests for vehicle_sil::can_log (linked without scenario,
// config, control, SIL Kit, gRPC, or rapidyaml): CanLogFileReader OS open-handle lifetime across
// atomic same-name replacement, unlink, in-place overwrite, truncation, close(), move semantics,
// public file-identity inspection, and concurrent positional reads.
#include "test_harness.hpp"
#include "vehicle_sil/can_log/can_log.hpp"

#include <array>
#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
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
#include <fcntl.h>
#include <sys/stat.h>
#endif

namespace fs = std::filesystem;
using namespace vehicle_sil;
using namespace vehicle_sil::can_log;

namespace {

constexpr SimTime from_ns(std::int64_t ns) noexcept
{
    return SimTime{SimDuration{ns}};
}

fs::path unique_temp_dir(const char* tag)
{
    static std::atomic<std::uint64_t> counter{0};
    std::random_device rd;
    const std::uint64_t r = (static_cast<std::uint64_t>(rd()) << 32) ^ static_cast<std::uint64_t>(rd());
    const fs::path dir = fs::temp_directory_path() /
                         ("vsil_can_log_core_" + std::string(tag) + "_" + std::to_string(counter.fetch_add(1)) + "_" +
                          std::to_string(r));
    fs::create_directories(dir);
    return dir;
}

struct TempDirGuard
{
    fs::path dir;
    ~TempDirGuard()
    {
        std::error_code ec;
        fs::remove_all(dir, ec);
    }
};

void write_multi_chunk_canlog(const fs::path& path, const std::vector<std::string>& networks, std::uint32_t base_id,
                              std::size_t frame_count, std::uint8_t fill_byte)
{
    CanRingOptions opts;
    opts.max_bytes = 4 * 1024 * 1024;
    opts.chunk_target_bytes = 512; // small chunks so ~20 frames span multiple chunks on disk
    CanRingLog ring(networks, opts);
    std::array<std::uint8_t, 8> payload{};
    payload.fill(fill_byte);
    for (std::size_t i = 0; i < frame_count; ++i)
    {
        payload[0] = static_cast<std::uint8_t>(i & 0xFFu);
        const std::uint16_t net_idx = static_cast<std::uint16_t>(i % networks.size());
        ring.append(from_ns(static_cast<std::int64_t>((i + 1) * 1'000'000LL)), net_idx, base_id, true, false, false, 8,
                    payload);
    }
    ring.close();
    CHECK(ring.write_file(path).empty());
}

// Replaces `target` with `staged` while `target` may have an open `CanLogFileReader` handle.
// On Windows, MinGW's `std::filesystem::rename` calls legacy `MoveFileExW(..., MOVEFILE_REPLACE_EXISTING)`,
// which NTFS rejects with `ERROR_ACCESS_DENIED` whenever `target` has an open handle, even with
// `FILE_SHARE_DELETE`. Use Win10+ `FileRenameInfoEx` with `POSIX_SEMANTICS` (matching Python 3.12+
// `os.replace`), with a `MoveFileExW` move-aside fallback (also gated on `FILE_SHARE_DELETE`).
void replace_file_while_open(const fs::path& staged, const fs::path& target)
{
#ifdef _WIN32
    struct RenameInfoExLayout
    {
        DWORD Flags;
        HANDLE RootDirectory;
        DWORD FileNameLength;
        WCHAR FileName[1];
    };
    const std::wstring dst = target.native();
    const HANDLE h = ::CreateFileW(staged.c_str(), DELETE | SYNCHRONIZE,
                                   FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                                   FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h != INVALID_HANDLE_VALUE && h != nullptr)
    {
        const std::size_t bytes = offsetof(RenameInfoExLayout, FileName) + (dst.size() + 1) * sizeof(WCHAR);
        std::vector<std::uint8_t> buf(bytes, 0);
        auto* info = reinterpret_cast<RenameInfoExLayout*>(buf.data());
        info->Flags = 0x00000001u | 0x00000002u; // REPLACE_IF_EXISTS | POSIX_SEMANTICS
        info->RootDirectory = nullptr;
        info->FileNameLength = static_cast<DWORD>(dst.size() * sizeof(WCHAR));
        std::memcpy(info->FileName, dst.c_str(), (dst.size() + 1) * sizeof(WCHAR));
        const BOOL ok = ::SetFileInformationByHandle(
            h, static_cast<FILE_INFO_BY_HANDLE_CLASS>(22), buf.data(), static_cast<DWORD>(buf.size()));
        ::CloseHandle(h);
        if (ok)
        {
            return;
        }
    }
    static std::atomic<std::uint64_t> trash_seq{0};
    fs::path trash = target;
    trash += ".displaced." + std::to_string(trash_seq.fetch_add(1));
    CHECK(::MoveFileExW(target.c_str(), trash.c_str(), MOVEFILE_REPLACE_EXISTING) != 0);
    CHECK(::MoveFileExW(staged.c_str(), target.c_str(), MOVEFILE_REPLACE_EXISTING) != 0);
    static_cast<void>(::DeleteFileW(trash.c_str()));
#else
    fs::rename(staged, target);
#endif
}

void unlink_file_while_open(const fs::path& target)
{
#ifdef _WIN32
    struct DispositionInfoExLayout
    {
        DWORD Flags;
    };
    const HANDLE h = ::CreateFileW(target.c_str(), DELETE,
                                   FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                                   FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h != INVALID_HANDLE_VALUE && h != nullptr)
    {
        DispositionInfoExLayout info{0x00000001u | 0x00000002u}; // DELETE | POSIX_SEMANTICS
        const BOOL ok = ::SetFileInformationByHandle(
            h, static_cast<FILE_INFO_BY_HANDLE_CLASS>(21), &info, sizeof(info));
        ::CloseHandle(h);
        if (ok)
        {
            return;
        }
    }
    CHECK(::DeleteFileW(target.c_str()) != 0);
#else
    CHECK(fs::remove(target));
#endif
}

} // namespace

TEST_CASE(open_handle_survives_atomic_same_name_replacement_and_unlink)
{
    const TempDirGuard guard{unique_temp_dir("atomic_replace")};
    const fs::path target = guard.dir / "capture.canlog";
    const fs::path staged = guard.dir / "capture.canlog.tmp";

    write_multi_chunk_canlog(target, {"CAN_A", "CAN_B"}, 0x18FF1101u, 150, 0xA1u);

    CanLogFileReader reader;
    CHECK(!reader.is_open());
    CHECK(!reader.open_file_identity().has_value());
    CHECK(!reader.live_handle_identity().has_value());
    CHECK(!reader.current_path_identity().has_value());
    CHECK(reader.has_changed_on_disk());

    CHECK(reader.open(target).empty());
    CHECK(reader.is_open());
    CHECK(reader.path() == target);

    const std::optional<CanFileIdentity> id_v1 = reader.open_file_identity();
    CHECK(id_v1.has_value());
    CHECK(id_v1->size > kCanLogFileHeaderBytes);
    CHECK(reader.live_handle_identity() == id_v1);
    CHECK(reader.current_path_identity() == id_v1);
    CHECK(current_path_identity(target) == id_v1);
    CHECK(!reader.has_changed_on_disk());

    // Build a structurally incompatible V2 file (different networks, IDs, frame count, and chunk offsets)
    // and atomically replace `target` while `reader` still holds V1 open!
    write_multi_chunk_canlog(staged, {"BUS_X"}, 0x18FF2202u, 40, 0xB2u);
    replace_file_while_open(staged, target);

    // Path on disk changed to V2, while `reader`'s open OS handle still points to V1.
    CHECK(reader.has_changed_on_disk());
    CHECK(reader.live_handle_identity() == id_v1);
    const std::optional<CanFileIdentity> id_v2_on_disk = reader.current_path_identity();
    CHECK(id_v2_on_disk.has_value());
    CHECK(*id_v2_on_disk != *id_v1);

    // Every query on `reader` reads chunk payloads from V1's already-open OS handle (never reopening `target`).
    CanQueryRequest qreq;
    qreq.limit = 500;
    const CanQueryResult q1 = reader.query(qreq);
    CHECK(q1.retention.available);
    CHECK_EQ(q1.items.size(), std::size_t{150});
    CHECK_EQ(q1.items.front().id, 0x18FF1101u);
    CHECK_EQ(q1.items.back().data[1], std::uint8_t{0xA1u});

    CanBucketsRequest breq;
    breq.bucket_count = 10;
    breq.exact = true;
    const CanBucketsResult b1 = reader.buckets(breq);
    std::uint64_t bucket_sum = 0;
    for (const CanBucket& b : b1.buckets)
    {
        bucket_sum += b.count;
    }
    CHECK_EQ(bucket_sum, std::uint64_t{150});

    const CanStatsResult s1 = reader.stats();
    CHECK_EQ(s1.scanned_frames, std::uint64_t{150});
    CHECK_EQ(s1.by_id.size(), std::size_t{2}); // CAN_A and CAN_B

    const CanDiffResult d_self = diff_can_logs(reader, reader);
    CHECK(d_self.identical);

    // Opening a new reader at `target` sees V2 (`0x18FF2202u`, 40 frames).
    CanLogFileReader reader_v2;
    CHECK(reader_v2.open(target).empty());
    CHECK(!reader_v2.has_changed_on_disk());
    CHECK(reader_v2.open_file_identity() == id_v2_on_disk);
    const CanQueryResult q2 = reader_v2.query(qreq);
    CHECK_EQ(q2.items.size(), std::size_t{40});
    CHECK_EQ(q2.items.front().id, 0x18FF2202u);

    // Diffing V1 (pinned handle) against V2 (new handle) works cleanly even though both had the same path!
    const CanDiffResult d_v1_v2 = diff_can_logs(reader, reader_v2);
    CHECK(!d_v1_v2.identical);
    CHECK_EQ(d_v1_v2.total_before, std::uint64_t{150});
    CHECK_EQ(d_v1_v2.total_after, std::uint64_t{40});

    // Idiomatic self-aliasing reload `reloader.open(reloader.path())` after atomic replacement must
    // preserve `path()` across internal `close()` and switch cleanly to V2!
    CanLogFileReader reloader;
    const fs::path reload_target = guard.dir / "reload_self_alias.canlog";
    const fs::path reload_staged = guard.dir / "reload_self_alias.canlog.tmp";
    write_multi_chunk_canlog(reload_target, {"CAN_A"}, 0x100u, 20, 0x11u);
    write_multi_chunk_canlog(reload_staged, {"CAN_B"}, 0x200u, 35, 0x22u);
    CHECK(reloader.open(reload_target).empty());
    replace_file_while_open(reload_staged, reload_target);
    CHECK(reloader.has_changed_on_disk());
    CHECK(reloader.open(reloader.path()).empty());
    CHECK(reloader.is_open());
    CHECK(reloader.path() == reload_target);
    CHECK(!reloader.has_changed_on_disk());
    const CanQueryResult q_reloaded = reloader.query(qreq);
    CHECK_EQ(q_reloaded.items.size(), std::size_t{35});
    CHECK_EQ(q_reloaded.items.front().id, 0x200u);

    // Unlinking an actively open file (`reload_target` while `reloader` holds it open) succeeds via
    // `FILE_SHARE_DELETE` and `reloader` continues serving its 35 frames until closed!
    unlink_file_while_open(reload_target);
    CHECK(!reloader.current_path_identity().has_value());
    CHECK(reloader.has_changed_on_disk());
    CHECK_EQ(reloader.query(qreq).items.size(), std::size_t{35});
    reloader.close();

    // Unlinking `target` while V1's handle is open: `reader` remains readable until closed!
    reader_v2.close();
    unlink_file_while_open(target);
    CHECK(!reader.current_path_identity().has_value());
    CHECK(reader.has_changed_on_disk());
    const CanQueryResult q1_after_unlink = reader.query(qreq);
    CHECK_EQ(q1_after_unlink.items.size(), std::size_t{150});
    CHECK_EQ(q1_after_unlink.items.front().id, 0x18FF1101u);
}

TEST_CASE(in_place_overwrite_and_truncation_detected_and_fail_cleanly)
{
    const TempDirGuard guard{unique_temp_dir("inplace_mutate")};

    // 1. In-place overwrite on the SAME inode: live_handle_identity / has_changed_on_disk detect it,
    //    stale reader rejects mismatched chunk CRC cleanly, and fresh open reads the new data.
    {
        const fs::path path = guard.dir / "inplace_overwrite.canlog";
        write_multi_chunk_canlog(path, {"CAN0"}, 0x18FEF100u, 80, 0x11u);

        CanLogFileReader reader;
        CHECK(reader.open(path).empty());
        const auto id_before = reader.open_file_identity();
        CHECK(id_before.has_value());
        CHECK(!reader.has_changed_on_disk());

        // Overwrite in place (`std::ios::trunc` keeps the existing inode on POSIX & Windows) with larger V2.
        write_multi_chunk_canlog(path, {"CAN0"}, 0x18FEF200u, 110, 0x22u);

        CHECK(reader.has_changed_on_disk());
        const auto live_after = reader.live_handle_identity();
        CHECK(live_after.has_value());
        CHECK_EQ(live_after->ino, id_before->ino);
        CHECK(*live_after != *id_before);

        bool query_threw = false;
        try
        {
            static_cast<void>(reader.query(CanQueryRequest{}));
        }
        catch (const std::runtime_error&)
        {
            query_threw = true;
        }
        CHECK(query_threw);

        // Reopening the same reader instance reloads the overwritten file cleanly.
        CHECK(reader.open(path).empty());
        CHECK(!reader.has_changed_on_disk());
        const CanQueryResult q_reopened = reader.query(CanQueryRequest{});
        CHECK_EQ(q_reopened.items.size(), std::size_t{110});
        CHECK_EQ(q_reopened.items.front().id, 0x18FEF200u);
    }

    // 2. In-place truncation (`resize_file` smaller than chunk offsets): throws std::runtime_error cleanly.
    {
        const fs::path path = guard.dir / "inplace_truncate.canlog";
        write_multi_chunk_canlog(path, {"CAN0"}, 0x18FEF300u, 90, 0x33u);

        CanLogFileReader reader;
        CHECK(reader.open(path).empty());
        CHECK(!reader.has_changed_on_disk());

        fs::resize_file(path, 24);
        CHECK(reader.has_changed_on_disk());
        CHECK(reader.live_handle_identity().has_value());
        CHECK_EQ(reader.live_handle_identity()->size, std::uint64_t{24});

        bool query_threw = false;
        try
        {
            static_cast<void>(reader.query(CanQueryRequest{}));
        }
        catch (const std::runtime_error&)
        {
            query_threw = true;
        }
        CHECK(query_threw);

        bool buckets_threw = false;
        try
        {
            CanBucketsRequest breq;
            breq.exact = true;
            static_cast<void>(reader.buckets(breq));
        }
        catch (const std::runtime_error&)
        {
            buckets_threw = true;
        }
        CHECK(buckets_threw);

        bool stats_threw = false;
        try
        {
            static_cast<void>(reader.stats());
        }
        catch (const std::runtime_error&)
        {
            stats_threw = true;
        }
        CHECK(stats_threw);
    }
}

TEST_CASE(close_move_semantics_and_invalid_open_reset_state_cleanly)
{
    const TempDirGuard guard{unique_temp_dir("close_and_move")};
    const fs::path path = guard.dir / "valid.canlog";
    write_multi_chunk_canlog(path, {"CAN0"}, 0x123u, 30, 0x55u);

    // Non-regular directory path must be rejected by both current_path_identity and open().
    CHECK(!current_path_identity(guard.dir).has_value());
    CanLogFileReader reader;
    CHECK(!reader.open(guard.dir).empty());
    CHECK(!reader.is_open());

#ifndef _WIN32
    // Named FIFO with no writer must fail immediately without blocking on open().
    const fs::path fifo_path = guard.dir / "unwritten.fifo";
    if (::mkfifo(fifo_path.c_str(), 0600) == 0)
    {
        CHECK(!current_path_identity(fifo_path).has_value());
        CHECK(!reader.open(fifo_path).empty());
        CHECK(!reader.is_open());
    }
#endif

#ifndef _WIN32
    const auto snapshot_open_fds = [] {
        std::vector<int> fds;
        for (int fd = 0; fd < 512; ++fd)
        {
            if (::fcntl(fd, F_GETFD) != -1)
            {
                fds.push_back(fd);
            }
        }
        return fds;
    };
    const auto find_new_fd = [](const std::vector<int>& before, const std::vector<int>& after) -> int {
        for (int fd : after)
        {
            bool seen = false;
            for (int old_fd : before)
            {
                if (old_fd == fd)
                {
                    seen = true;
                    break;
                }
            }
            if (!seen)
            {
                return fd;
            }
        }
        return -1;
    };
    const std::vector<int> fds_baseline = snapshot_open_fds();
#endif

    CHECK(reader.open(path).empty());
    CHECK(reader.is_open());

#ifndef _WIN32
    const std::vector<int> fds_after_open = snapshot_open_fds();
    CHECK_EQ(fds_after_open.size(), fds_baseline.size() + 1);
    const int reader_fd = find_new_fd(fds_baseline, fds_after_open);
    CHECK(reader_fd >= 0);
    // Opened descriptor must carry FD_CLOEXEC and have O_NONBLOCK cleared.
    const int fd_flags = ::fcntl(reader_fd, F_GETFD);
    CHECK(fd_flags != -1);
    CHECK((fd_flags & FD_CLOEXEC) != 0);
    const int status_flags = ::fcntl(reader_fd, F_GETFL);
    CHECK(status_flags != -1);
    CHECK((status_flags & O_NONBLOCK) == 0);
#endif

    // Move construction transfers the open OS handle cleanly; moved-from becomes closed.
    CanLogFileReader moved(std::move(reader));
    CHECK(!reader.is_open());
    CHECK(!reader.summary().retention.available);
    CHECK(moved.is_open());
    CHECK_EQ(moved.query(CanQueryRequest{}).items.size(), std::size_t{30});

    // Move assignment closes any previously open target handle and transfers ownership without leaking FDs.
    CanLogFileReader assigned;
    CHECK(assigned.open(path).empty());
#ifndef _WIN32
    const std::vector<int> fds_with_both = snapshot_open_fds();
    CHECK_EQ(fds_with_both.size(), fds_baseline.size() + 2);
    const int assigned_old_fd = find_new_fd(fds_after_open, fds_with_both);
    CHECK(assigned_old_fd >= 0);
    CHECK((::fcntl(assigned_old_fd, F_GETFD) & FD_CLOEXEC) != 0);
#endif
    assigned = std::move(moved);
    CHECK(!moved.is_open());
    CHECK(assigned.is_open());
    CHECK_EQ(assigned.query(CanQueryRequest{}).items.size(), std::size_t{30});
#ifndef _WIN32
    // `assigned`'s prior descriptor must have been closed immediately by move-assignment.
    CHECK_EQ(::fcntl(assigned_old_fd, F_GETFD), -1);
    CHECK_EQ(snapshot_open_fds().size(), fds_baseline.size() + 1);
#endif

    // Explicit close() is idempotent and all post-close operations fail cleanly without UB.
    assigned.close();
    assigned.close();
#ifndef _WIN32
    CHECK_EQ(::fcntl(reader_fd, F_GETFD), -1);
    CHECK(snapshot_open_fds() == fds_baseline);
#endif
    CHECK(!assigned.is_open());
    CHECK(!assigned.open_file_identity().has_value());
    CHECK(!assigned.live_handle_identity().has_value());
    CHECK(!assigned.current_path_identity().has_value());
    CHECK(assigned.has_changed_on_disk());
    CHECK(!assigned.summary().retention.available);

    const CanQueryResult q_closed = assigned.query(CanQueryRequest{});
    CHECK(!q_closed.retention.available);
    CHECK(q_closed.items.empty());

    const CanBucketsResult b_closed = assigned.buckets(CanBucketsRequest{});
    CHECK(!b_closed.retention.available);
    CHECK(b_closed.buckets.empty());

    const CanStatsResult s_closed = assigned.stats();
    CHECK(!s_closed.retention.available);
    CHECK(!s_closed.complete);

    CanLogFileReader other;
    CHECK(other.open(path).empty());
    bool diff_threw = false;
    try
    {
        static_cast<void>(diff_can_logs(assigned, other));
    }
    catch (const std::runtime_error&)
    {
        diff_threw = true;
    }
    CHECK(diff_threw);

    // Failed reopen on an already-open reader closes the previous handle and resets state.
    CHECK(!other.open(guard.dir / "does_not_exist.canlog").empty());
    CHECK(!other.is_open());
    CHECK(!other.open_file_identity().has_value());
    CHECK(!other.summary().retention.available);
}

TEST_CASE(concurrent_positional_reads_on_shared_open_handle_tsan)
{
    const TempDirGuard guard{unique_temp_dir("concurrent_pread")};
    const fs::path path = guard.dir / "shared.canlog";
    const fs::path replacement = guard.dir / "replacement.canlog";
    write_multi_chunk_canlog(path, {"CAN_A", "CAN_B"}, 0x18FF5000u, 300, 0x77u);
    write_multi_chunk_canlog(replacement, {"OTHER"}, 0x18FF9999u, 10, 0x99u);

    CanLogFileReader reader;
    CHECK(reader.open(path).empty());

    // Atomically replace path on disk before launching concurrent readers so any accidental path
    // reopen would immediately return the wrong frames (`0x18FF9999u`, 10 items).
    replace_file_while_open(replacement, path);
    CHECK(reader.has_changed_on_disk());

    std::atomic<bool> failed{false};
    std::vector<std::thread> workers;
    workers.reserve(4);
    for (int t = 0; t < 4; ++t)
    {
        workers.emplace_back([&reader, &failed, t] {
            for (int iter = 0; iter < 25; ++iter)
            {
                CanQueryRequest qreq;
                qreq.direction = (iter % 2 == 0) ? CanScanDirection::Forward : CanScanDirection::Backward;
                qreq.limit = 500;
                const CanQueryResult qr = reader.query(qreq);
                if (qr.items.size() != 300 || qr.items.front().id != 0x18FF5000u || qr.items.back().seq != 300)
                {
                    failed.store(true, std::memory_order_relaxed);
                    return;
                }
                if ((iter + t) % 3 == 0)
                {
                    CanBucketsRequest breq;
                    breq.bucket_count = 12;
                    breq.exact = true;
                    const CanBucketsResult br = reader.buckets(breq);
                    std::uint64_t total = 0;
                    for (const CanBucket& b : br.buckets)
                    {
                        total += b.count;
                    }
                    if (total != 300)
                    {
                        failed.store(true, std::memory_order_relaxed);
                        return;
                    }
                }
                if ((iter + t) % 5 == 0)
                {
                    const CanStatsResult sr = reader.stats();
                    if (sr.scanned_frames != 300)
                    {
                        failed.store(true, std::memory_order_relaxed);
                        return;
                    }
                    const CanDiffResult dr = diff_can_logs(reader, reader);
                    if (!dr.identical || !reader.has_changed_on_disk())
                    {
                        failed.store(true, std::memory_order_relaxed);
                        return;
                    }
                }
            }
        });
    }
    for (std::thread& w : workers)
    {
        w.join();
    }
    CHECK(!failed.load());
}
