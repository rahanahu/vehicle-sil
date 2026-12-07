// SPDX-License-Identifier: MIT
//
// Test helper ECU for end-to-end CAN/J1939 scenario assertion tests (test_run_can_assertions.cpp).
// Declares two CAN buses (CAN_MAIN, CAN_AUX) and two control inputs (mode, trigger). When `trigger`
// transitions from 0 to non-zero, emits deterministic CAN/J1939 frame schedules selected by `mode`.
#include "vehicle_sil/simulation/ecu_main.hpp"

#include <array>
#include <chrono>
#include <cstdint>
#include <optional>
#include <span>

using namespace std::chrono_literals;

namespace {

constexpr std::uint32_t kPgnPropA = 0xEF00u;
constexpr std::uint32_t kPgnBam = 0xFF20u;
constexpr std::uint32_t kPgnTpCm = 0xEC00u;
constexpr std::uint32_t kPgnTpDt = 0xEB00u;

constexpr std::uint8_t kSaMain = 0x10u;
constexpr std::uint8_t kSaOther = 0x11u;
constexpr std::uint8_t kSaBadBam = 0x12u;
constexpr std::uint8_t kDaMain = 0x20u;
constexpr std::uint8_t kDaOther = 0x21u;
constexpr std::uint8_t kDaGlobal = 0xFFu;

enum Mode : std::int64_t
{
    kModeAcceptanceAB = 1,
    kModeOnlyWrongValue = 2,
    kModeNoSpeedResp = 3,
    kModeSameTimestampBurst = 4,
    kModeImmediateSameStep = 5,
    kModeRawCan = 6,
    kModeBam20ByteWithAborted = 7,
    kModeTpCrossStimulus = 8,
    kModeExactDeadline = 9,
    kModeDiffBusAndSa = 10,
    kModeRtsCtsAck = 11,
    kModeAbortedOnly = 12,
    kModeMultiEcuSenderA = 13,
    kModeMultiEcuSenderB = 14,
    kModeRtsCtsPostBurst = 15,
    kModePreOriginBam = 16,
    kModePreOriginLongBam31 = 17,
    kModePreOriginLongBam32 = 18,
    kModePreOriginLongBam60 = 19,
    kModePreOriginCtsHoldRts = 20,
    kModePreOriginFloodBam = 21,
    kModeRtsCtsDelayedAck200 = 22,
};

constexpr std::uint32_t make_j1939_id(std::uint8_t priority, std::uint32_t pgn, std::uint8_t sa,
                                      std::uint8_t da = 0) noexcept
{
    const std::uint32_t pf = (pgn >> 8) & 0xFFu;
    const std::uint32_t ps = pf < 240u ? da : (pgn & 0xFFu);
    const std::uint32_t dp = (pgn >> 16) & 0x3u;
    return (static_cast<std::uint32_t>(priority & 0x7u) << 26) | (dp << 24) | (pf << 16) | (ps << 8) | sa;
}

void send_frame(vehicle_sil::can::RawChannel* ch, std::uint32_t id, bool extended,
                std::span<const std::uint8_t> bytes)
{
    vehicle_sil::can::Frame f;
    f.id = id;
    f.format = extended ? vehicle_sil::can::IdFormat::Extended : vehicle_sil::can::IdFormat::Standard;
    f.length = static_cast<std::uint8_t>(bytes.size());
    for (std::size_t i = 0; i < bytes.size(); ++i)
    {
        f.data[i] = bytes[i];
    }
    static_cast<void>(ch->send(f));
}

void send_speed_resp(vehicle_sil::can::RawChannel* ch, std::uint8_t sa, std::uint8_t da, std::uint16_t rpm)
{
    const std::array<std::uint8_t, 8> data{
        0x01u,
        static_cast<std::uint8_t>(rpm & 0xFFu),
        static_cast<std::uint8_t>((rpm >> 8) & 0xFFu),
        0xFFu,
        0xFFu,
        0xFFu,
        0xFFu,
        0xFFu,
    };
    send_frame(ch, make_j1939_id(6, kPgnPropA, sa, da), true, data);
}

void send_temp_resp(vehicle_sil::can::RawChannel* ch, std::uint8_t sa, std::uint8_t da, std::int16_t temp_c)
{
    const auto raw = static_cast<std::uint8_t>(temp_c + 40);
    const std::array<std::uint8_t, 8> data{0x02u, raw, 0xFFu, 0xFFu, 0xFFu, 0xFFu, 0xFFu, 0xFFu};
    send_frame(ch, make_j1939_id(6, kPgnPropA, sa, da), true, data);
}

void send_tp_cm_bam(vehicle_sil::can::RawChannel* ch, std::uint8_t sa, std::uint32_t pgn, std::uint16_t len,
                    std::uint8_t packets)
{
    const std::array<std::uint8_t, 8> data{
        0x20u,
        static_cast<std::uint8_t>(len & 0xFFu),
        static_cast<std::uint8_t>((len >> 8) & 0xFFu),
        packets,
        0xFFu,
        static_cast<std::uint8_t>(pgn & 0xFFu),
        static_cast<std::uint8_t>((pgn >> 8) & 0xFFu),
        static_cast<std::uint8_t>((pgn >> 16) & 0xFFu),
    };
    send_frame(ch, make_j1939_id(7, kPgnTpCm, sa, kDaGlobal), true, data);
}

void send_tp_cm_rts(vehicle_sil::can::RawChannel* ch, std::uint8_t sa, std::uint8_t da, std::uint32_t pgn,
                    std::uint16_t len, std::uint8_t packets)
{
    const std::array<std::uint8_t, 8> data{
        0x10u,
        static_cast<std::uint8_t>(len & 0xFFu),
        static_cast<std::uint8_t>((len >> 8) & 0xFFu),
        packets,
        packets,
        static_cast<std::uint8_t>(pgn & 0xFFu),
        static_cast<std::uint8_t>((pgn >> 8) & 0xFFu),
        static_cast<std::uint8_t>((pgn >> 16) & 0xFFu),
    };
    send_frame(ch, make_j1939_id(7, kPgnTpCm, sa, da), true, data);
}

void send_tp_cm_cts(vehicle_sil::can::RawChannel* ch, std::uint8_t sa, std::uint8_t da, std::uint32_t pgn,
                    std::uint8_t packets, std::uint8_t next_seq)
{
    const std::array<std::uint8_t, 8> data{
        0x11u,
        packets,
        next_seq,
        0xFFu,
        0xFFu,
        static_cast<std::uint8_t>(pgn & 0xFFu),
        static_cast<std::uint8_t>((pgn >> 8) & 0xFFu),
        static_cast<std::uint8_t>((pgn >> 16) & 0xFFu),
    };
    send_frame(ch, make_j1939_id(7, kPgnTpCm, sa, da), true, data);
}

void send_tp_cm_eoma(vehicle_sil::can::RawChannel* ch, std::uint8_t sa, std::uint8_t da, std::uint32_t pgn,
                     std::uint16_t len, std::uint8_t packets)
{
    const std::array<std::uint8_t, 8> data{
        0x13u,
        static_cast<std::uint8_t>(len & 0xFFu),
        static_cast<std::uint8_t>((len >> 8) & 0xFFu),
        packets,
        0xFFu,
        static_cast<std::uint8_t>(pgn & 0xFFu),
        static_cast<std::uint8_t>((pgn >> 8) & 0xFFu),
        static_cast<std::uint8_t>((pgn >> 16) & 0xFFu),
    };
    send_frame(ch, make_j1939_id(7, kPgnTpCm, sa, da), true, data);
}

void send_tp_cm_abort(vehicle_sil::can::RawChannel* ch, std::uint8_t sa, std::uint8_t da, std::uint32_t pgn,
                      std::uint8_t reason)
{
    const std::array<std::uint8_t, 8> data{
        0xFFu,
        reason,
        0xFFu,
        0xFFu,
        0xFFu,
        static_cast<std::uint8_t>(pgn & 0xFFu),
        static_cast<std::uint8_t>((pgn >> 8) & 0xFFu),
        static_cast<std::uint8_t>((pgn >> 16) & 0xFFu),
    };
    send_frame(ch, make_j1939_id(7, kPgnTpCm, sa, da), true, data);
}

void send_tp_dt(vehicle_sil::can::RawChannel* ch, std::uint8_t sa, std::uint8_t da, std::uint8_t seq,
                std::array<std::uint8_t, 7> payload)
{
    const std::array<std::uint8_t, 8> data{
        seq, payload[0], payload[1], payload[2], payload[3], payload[4], payload[5], payload[6],
    };
    send_frame(ch, make_j1939_id(7, kPgnTpDt, sa, da), true, data);
}

/// Builds a 20-byte LongBamMsg payload with HighWord at byte offset 12..13 (bit 96, 16-bit LE, scale 0.5 kPa).
std::array<std::uint8_t, 20> make_long_bam_payload(std::uint16_t raw_high_word) noexcept
{
    std::array<std::uint8_t, 20> buf{};
    for (std::size_t i = 0; i < buf.size(); ++i)
    {
        buf[i] = static_cast<std::uint8_t>(0x10u + i);
    }
    buf[12] = static_cast<std::uint8_t>(raw_high_word & 0xFFu);
    buf[13] = static_cast<std::uint8_t>((raw_high_word >> 8) & 0xFFu);
    return buf;
}

void send_bam_packet_slice(vehicle_sil::can::RawChannel* ch, std::uint8_t sa, std::uint8_t da, std::uint8_t seq,
                           const std::array<std::uint8_t, 20>& full)
{
    std::array<std::uint8_t, 7> part{0xFFu, 0xFFu, 0xFFu, 0xFFu, 0xFFu, 0xFFu, 0xFFu};
    const std::size_t base = static_cast<std::size_t>(seq - 1u) * 7u;
    for (std::size_t i = 0; i < 7u && base + i < full.size(); ++i)
    {
        part[i] = full[base + i];
    }
    send_tp_dt(ch, sa, da, seq, part);
}

class CanAssertionsTestEcu
{
public:
    explicit CanAssertionsTestEcu(vehicle_sil::Ecu& ecu)
      : can_main_(&ecu.can("CAN_MAIN")), can_aux_(&ecu.can("CAN_AUX"))
    {
        const auto desc_name = ecu.describe().name;
        if (desc_name == "PreOriginBam")
        {
            mode_ = kModePreOriginBam;
        }
        else if (desc_name == "LongBam31")
        {
            mode_ = kModePreOriginLongBam31;
        }
        else if (desc_name == "LongBam32")
        {
            mode_ = kModePreOriginLongBam32;
        }
        else if (desc_name == "LongBam60")
        {
            mode_ = kModePreOriginLongBam60;
        }
        else if (desc_name == "CtsHoldRts")
        {
            mode_ = kModePreOriginCtsHoldRts;
        }
        else if (desc_name == "FloodBam")
        {
            mode_ = kModePreOriginFloodBam;
        }
        ecu.input("mode", &mode_);
        ecu.input("trigger", &trigger_);
        ecu.on_step([this](vehicle_sil::SimTime now) { step(now); });
    }

private:
    void step(vehicle_sil::SimTime now)
    {
        const std::int64_t now_ms =
            std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count();

        if (trigger_ != 0 && !trigger_at_ms_)
        {
            trigger_at_ms_ = now_ms;
        }

        // Pre-stimulus schedules (run before trigger_at_ms_ is set).
        if (mode_ == kModeAcceptanceAB || mode_ == kModeOnlyWrongValue || mode_ == kModeNoSpeedResp)
        {
            if (now_ms == 20)
            {
                // Pre-stimulus SpeedResp 3469 rpm (must be ignored by post-stimulus expect_can).
                send_speed_resp(can_main_, kSaMain, kDaMain, 3469);
            }
        }
        else if (mode_ == kModeTpCrossStimulus)
        {
            const auto payload = make_long_bam_payload(1800); // 900.0 kPa
            if (now_ms == 30)
            {
                send_tp_cm_bam(can_main_, kSaMain, kPgnBam, 20, 3);
            }
            else if (now_ms == 40)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaGlobal, 1, payload);
            }
        }
        else if (mode_ == kModePreOriginBam)
        {
            const auto payload = make_long_bam_payload(1800); // 900.0 kPa
            if (now_ms == 30)
            {
                send_tp_cm_bam(can_main_, kSaMain, kPgnBam, 20, 3);
            }
            else if (now_ms == 40)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaGlobal, 1, payload);
            }
            else if (now_ms == 60)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaGlobal, 2, payload);
            }
            else if (now_ms == 70)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaGlobal, 3, payload);
            }
        }
        else if (mode_ == kModePreOriginLongBam31 || mode_ == kModePreOriginLongBam32 ||
                 mode_ == kModePreOriginLongBam60)
        {
            const std::uint8_t total_pkts = (mode_ == kModePreOriginLongBam31)
                                                ? std::uint8_t{31}
                                                : ((mode_ == kModePreOriginLongBam32) ? std::uint8_t{32}
                                                                                      : std::uint8_t{60});
            const std::uint16_t total_bytes = static_cast<std::uint16_t>(total_pkts) * 7u;
            const auto head20 = make_long_bam_payload(1800); // 900.0 kPa in bytes 12..13
            if (now_ms == 50)
            {
                send_tp_cm_bam(can_main_, kSaMain, kPgnBam, total_bytes, total_pkts);
            }
            else if (now_ms >= 100 && (now_ms - 50) % 50 == 0)
            {
                const std::int64_t pkt_idx = (now_ms - 50) / 50;
                if (pkt_idx >= 1 && pkt_idx <= total_pkts)
                {
                    std::array<std::uint8_t, 7> part{};
                    const std::size_t base = static_cast<std::size_t>(pkt_idx - 1) * 7u;
                    for (std::size_t i = 0; i < 7u; ++i)
                    {
                        part[i] = (base + i < head20.size()) ? head20[base + i]
                                                             : static_cast<std::uint8_t>((base + i) & 0xFFu);
                    }
                    send_tp_dt(can_main_, kSaMain, kDaGlobal, static_cast<std::uint8_t>(pkt_idx), part);
                }
            }
        }
        else if (mode_ == kModePreOriginCtsHoldRts)
        {
            const auto payload = make_long_bam_payload(1800); // 900.0 kPa
            if (now_ms == 50)
            {
                send_tp_cm_rts(can_main_, kSaMain, kDaMain, kPgnBam, 20, 3);
            }
            else if (now_ms == 200 || now_ms == 600 || now_ms == 1000 || now_ms == 1400)
            {
                // Legal J1939-21 CTS(0) hold (< Th=500 ms, < T4=1050 ms).
                send_tp_cm_cts(can_main_, kDaMain, kSaMain, kPgnBam, 0, 0xFFu);
            }
            else if (now_ms == 1700)
            {
                send_tp_cm_cts(can_main_, kDaMain, kSaMain, kPgnBam, 3, 1);
            }
            else if (now_ms == 1740)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 1, payload);
            }
            else if (now_ms == 1770)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 2, payload);
            }
            else if (now_ms == 1800)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 3, payload);
            }
            else if (now_ms == 1850)
            {
                send_tp_cm_eoma(can_main_, kDaMain, kSaMain, kPgnBam, 20, 3);
            }
        }
        else if (mode_ == kModePreOriginFloodBam)
        {
            const auto payload = make_long_bam_payload(1800); // 900.0 kPa
            if (now_ms == 50)
            {
                send_tp_cm_bam(can_main_, kSaMain, kPgnBam, 20, 3);
            }
            else if (now_ms == 60)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaGlobal, 1, payload);
            }
            else if (now_ms >= 70 && now_ms <= 760)
            {
                // 70 steps * 60 TP frames/step = 4,200 (> 4,096) other-SA TP frames on CAN_MAIN (<= 64 send_capacity).
                constexpr std::uint8_t kNoiseSa = 0x30u;
                constexpr std::uint32_t kNoisePgn = 0xFF21u;
                for (int i = 0; i < 20; ++i)
                {
                    send_tp_cm_bam(can_main_, kNoiseSa, kNoisePgn, 9, 2);
                    send_tp_dt(can_main_, kNoiseSa, kDaGlobal, 1, {1, 2, 3, 4, 5, 6, 7});
                    send_tp_dt(can_main_, kNoiseSa, kDaGlobal, 2, {8, 9, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF});
                }
            }
            else if (now_ms == 770)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaGlobal, 2, payload);
            }
            else if (now_ms == 780)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaGlobal, 3, payload);
            }
        }

        if (!trigger_at_ms_)
        {
            return;
        }

        const std::int64_t elapsed = now_ms - *trigger_at_ms_;

        switch (mode_)
        {
        case kModeAcceptanceAB:
            if (elapsed == 10)
            {
                send_temp_resp(can_main_, kSaMain, kDaMain, 85);
            }
            else if (elapsed == 20)
            {
                send_speed_resp(can_main_, kSaMain, kDaMain, 1000);
            }
            else if (elapsed == 30)
            {
                send_speed_resp(can_main_, kSaMain, kDaMain, 3469);
            }
            break;

        case kModeOnlyWrongValue:
            if (elapsed == 10)
            {
                send_temp_resp(can_main_, kSaMain, kDaMain, 85);
            }
            else if (elapsed == 20)
            {
                send_speed_resp(can_main_, kSaMain, kDaMain, 1000);
            }
            break;

        case kModeNoSpeedResp:
            if (elapsed == 10)
            {
                send_temp_resp(can_main_, kSaMain, kDaMain, 85);
            }
            else if (elapsed == 20)
            {
                // Wrong SA on CAN_MAIN and right SA on CAN_AUX: neither matches CAN_MAIN SA 0x10 DA 0x20.
                send_speed_resp(can_main_, kSaOther, kDaMain, 3469);
                send_speed_resp(can_aux_, kSaMain, kDaMain, 3469);
            }
            break;

        case kModeSameTimestampBurst:
            if (elapsed == 20)
            {
                // Same virtual timestamp burst: 1000 rpm THEN 3469 rpm in the same ECU step.
                send_speed_resp(can_main_, kSaMain, kDaMain, 1000);
                send_speed_resp(can_main_, kSaMain, kDaMain, 3469);
            }
            break;

        case kModeImmediateSameStep:
            if (elapsed == 0)
            {
                send_speed_resp(can_main_, kSaMain, kDaMain, 3469);
            }
            break;

        case kModeRawCan:
            if (elapsed == 10)
            {
                // Send a 29-bit frame with the same numeric ID 0x123 alongside the 11-bit frame
                // to prove extended=false vs extended=true discrimination.
                const auto distractor_u16 = static_cast<std::uint16_t>(static_cast<std::int16_t>(999));
                const std::array<std::uint8_t, 8> ext_distractor{
                    static_cast<std::uint8_t>(distractor_u16 & 0xFFu),
                    static_cast<std::uint8_t>((distractor_u16 >> 8) & 0xFFu),
                    0, 0, 0, 0, 0, 0,
                };
                send_frame(can_main_, 0x123u, true, ext_distractor);

                const std::array<std::uint8_t, 8> std_data{42u, 0, 0, 0, 0, 0, 0, 0};
                send_frame(can_main_, 0x123u, false, std_data);
            }
            else if (elapsed == 40)
            {
                // Send an 11-bit distractor with the same numeric ID 0x123 alongside the 29-bit target.
                const std::array<std::uint8_t, 8> std_distractor{99u, 0, 0, 0, 0, 0, 0, 0};
                send_frame(can_main_, 0x123u, false, std_distractor);

                // -125 as signed 16-bit LE -> -12.5 with scale 0.1
                const auto raw_u16 = static_cast<std::uint16_t>(static_cast<std::int16_t>(-125));
                const std::array<std::uint8_t, 8> ext_data{
                    static_cast<std::uint8_t>(raw_u16 & 0xFFu),
                    static_cast<std::uint8_t>((raw_u16 >> 8) & 0xFFu),
                    0, 0, 0, 0, 0, 0,
                };
                send_frame(can_main_, 0x123u, true, ext_data);
            }
            break;

        case kModeBam20ByteWithAborted:
        {
            const auto aborted_payload = make_long_bam_payload(1000); // 500.0 kPa (must NEVER be observed!)
            const auto good_payload = make_long_bam_payload(2400);    // 1200.0 kPa
            if (elapsed == 10)
            {
                // Aborted RTS/CTS from SA 0x10 and incomplete BAM from SA 0x12.
                send_tp_cm_rts(can_main_, kSaMain, kDaMain, kPgnBam, 20, 3);
                send_tp_cm_cts(can_main_, kDaMain, kSaMain, kPgnBam, 3, 1);
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 1, aborted_payload);
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 2, aborted_payload);

                send_tp_cm_bam(can_main_, kSaBadBam, kPgnBam, 20, 3);
                send_bam_packet_slice(can_main_, kSaBadBam, kDaGlobal, 1, aborted_payload);
            }
            else if (elapsed == 20)
            {
                send_tp_cm_abort(can_main_, kSaMain, kDaMain, kPgnBam, 1);
            }
            else if (elapsed == 30)
            {
                send_tp_cm_bam(can_main_, kSaMain, kPgnBam, 20, 3);
            }
            else if (elapsed == 40)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaGlobal, 1, good_payload);
            }
            else if (elapsed == 50)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaGlobal, 2, good_payload);
            }
            else if (elapsed == 60)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaGlobal, 3, good_payload);
            }
            break;
        }

        case kModeTpCrossStimulus:
        {
            const auto payload = make_long_bam_payload(1800); // 900.0 kPa
            if (elapsed == 10)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaGlobal, 2, payload);
            }
            else if (elapsed == 20)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaGlobal, 3, payload);
            }
            break;
        }

        case kModeExactDeadline:
            if (elapsed == 50)
            {
                send_speed_resp(can_main_, kSaMain, kDaMain, 3469);
            }
            break;

        case kModeDiffBusAndSa:
            if (elapsed == 10)
            {
                send_speed_resp(can_aux_, kSaMain, kDaMain, 999);
            }
            else if (elapsed == 20)
            {
                send_speed_resp(can_main_, kSaOther, kDaMain, 888);
            }
            else if (elapsed == 30)
            {
                send_speed_resp(can_main_, kSaMain, kDaOther, 777);
            }
            else if (elapsed == 40)
            {
                send_speed_resp(can_main_, kSaMain, kDaMain, 3469);
            }
            break;

        case kModeRtsCtsAck:
        {
            const auto payload = make_long_bam_payload(3000); // 1500.0 kPa
            if (elapsed == 10)
            {
                send_tp_cm_rts(can_main_, kSaMain, kDaMain, kPgnBam, 20, 3);
            }
            else if (elapsed == 20)
            {
                send_tp_cm_cts(can_main_, kDaMain, kSaMain, kPgnBam, 3, 1);
            }
            else if (elapsed == 30)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 1, payload);
            }
            else if (elapsed == 40)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 2, payload);
            }
            else if (elapsed == 50)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 3, payload);
            }
            else if (elapsed == 60)
            {
                send_tp_cm_eoma(can_main_, kDaMain, kSaMain, kPgnBam, 20, 3);
            }
            break;
        }

        case kModeAbortedOnly:
        {
            const auto payload = make_long_bam_payload(2400); // 1200.0 kPa (aborted/incomplete!)
            if (elapsed == 10)
            {
                send_tp_cm_rts(can_main_, kSaMain, kDaMain, kPgnBam, 20, 3);
                send_tp_cm_cts(can_main_, kDaMain, kSaMain, kPgnBam, 3, 1);
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 1, payload);
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 2, payload);
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 3, payload);
            }
            else if (elapsed == 20)
            {
                // Aborted instead of EoMA: must NOT complete or emit a physical value!
                send_tp_cm_abort(can_main_, kDaMain, kSaMain, kPgnBam, 1);
            }
            else if (elapsed == 30)
            {
                // Incomplete BAM (missing packet 3).
                send_tp_cm_bam(can_main_, kSaMain, kPgnBam, 20, 3);
                send_bam_packet_slice(can_main_, kSaMain, kDaGlobal, 1, payload);
                send_bam_packet_slice(can_main_, kSaMain, kDaGlobal, 2, payload);
            }
            break;
        }

        case kModeMultiEcuSenderA:
            if (elapsed == 20)
            {
                // Lower CAN arbitration key (SA=0x10 -> 0x18EF2010), Speed=1000 rpm.
                send_speed_resp(can_main_, kSaMain, kDaMain, 1000);
            }
            break;

        case kModeMultiEcuSenderB:
            if (elapsed == 20)
            {
                // Higher CAN arbitration key (SA=0x11 -> 0x18EF2011), Speed=3469 rpm.
                send_speed_resp(can_main_, kSaOther, kDaMain, 3469);
            }
            break;

        case kModeRtsCtsPostBurst:
        {
            const auto payload = make_long_bam_payload(3000); // 1500.0 kPa
            if (elapsed == 10)
            {
                send_tp_cm_rts(can_main_, kSaMain, kDaMain, kPgnBam, 20, 3);
            }
            else if (elapsed == 20)
            {
                send_tp_cm_cts(can_main_, kDaMain, kSaMain, kPgnBam, 3, 1);
            }
            else if (elapsed == 30)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 1, payload);
            }
            else if (elapsed == 40)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 2, payload);
            }
            else if (elapsed == 50)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 3, payload);
            }
            else if (elapsed == 60)
            {
                send_tp_cm_eoma(can_main_, kDaMain, kSaMain, kPgnBam, 20, 3);
            }
            else if (elapsed == 70 || elapsed == 80 || elapsed == 90)
            {
                // Post-scenario burst in (60 ms, 100 ms) to catch (over_at, p) leaks into CanRingLog.
                for (int i = 0; i < 64; ++i)
                {
                    send_temp_resp(can_main_, kSaMain, kDaMain, 85);
                }
            }
            break;
        }

        case kModeRtsCtsDelayedAck200:
        {
            // Exact #12 F-4 schedule (triggered at t=0): RTS@10ms, CTS@20ms, DT#1..3@30,40,50ms, EOM_ACK@200ms.
            const auto payload = make_long_bam_payload(1800); // 900.0 kPa
            if (elapsed == 10)
            {
                send_tp_cm_rts(can_main_, kSaMain, kDaMain, kPgnBam, 20, 3);
            }
            else if (elapsed == 20)
            {
                send_tp_cm_cts(can_main_, kDaMain, kSaMain, kPgnBam, 3, 1);
            }
            else if (elapsed == 30)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 1, payload);
            }
            else if (elapsed == 40)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 2, payload);
            }
            else if (elapsed == 50)
            {
                send_bam_packet_slice(can_main_, kSaMain, kDaMain, 3, payload);
            }
            else if (elapsed == 200)
            {
                send_tp_cm_eoma(can_main_, kDaMain, kSaMain, kPgnBam, 20, 3);
            }
            break;
        }

        default:
            break;
        }
    }

    vehicle_sil::can::RawChannel* can_main_ = nullptr;
    vehicle_sil::can::RawChannel* can_aux_ = nullptr;
    std::int64_t mode_ = 0;
    std::int64_t trigger_ = 0;
    std::optional<std::int64_t> trigger_at_ms_{};
};

} // namespace

int main(int argc, char** argv)
{
    return vehicle_sil::ecu_main<CanAssertionsTestEcu>(
        argc, argv, {.name = "Tester", .step = 10ms});
}
