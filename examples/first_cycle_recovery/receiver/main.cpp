// SPDX-License-Identifier: MIT
//
// Minimal CAN receiver ECU for the first-cycle-after-recovery example (10 ms period).
// Normal/fixed mode updates `receiver.oil_temp` on the same 10 ms cycle that transitions
// availability from inactive to active; buggy mode (`receiver.buggy_first_cycle: true`)
// sets availability to active one cycle before updating the cached temperature.
#include "vehicle_sil/simulation/ecu_main.hpp"

#include <chrono>

using namespace std::chrono_literals;
namespace can = vehicle_sil::can;
using vehicle_sil::control::Availability;

namespace {

class Receiver
{
public:
    explicit Receiver(vehicle_sil::Ecu& ecu)
    {
        auto& raw = ecu.can("CAN0");
        ecu.input("receiver.buggy_first_cycle", &buggy_first_cycle_,
                  {.description = "publish stale cached oil_temp on the first active cycle after recovery",
                   .parameter = true});
        ecu.output("receiver.oil_temp", &oil_temp_,
                   {.unit = "degC",
                    .min = -40,
                    .max = 200,
                    .description = "received oil temperature",
                    .availability = Availability::Unknown});

        raw.on_frame([this](const can::TimedFrame& f) {
            if (f.frame.format == can::IdFormat::Standard && f.frame.id == 0x100 && f.frame.length >= 1)
            {
                last_rx_ = f.time;
                latest_rx_temp_ = static_cast<int>(f.frame.data[0]) - 40;
                has_rx_since_step_ = true;
                seen_any_ = true;
            }
        });

        ecu.every(10ms, [this, &ecu](vehicle_sil::SimTime now) {
            if (has_deferred_temp_)
            {
                oil_temp_ = deferred_temp_;
                has_deferred_temp_ = false;
            }

            if (has_rx_since_step_)
            {
                has_rx_since_step_ = false;
                if (!active_ && was_inactive_ && buggy_first_cycle_)
                {
                    // Intentional first-cycle bug: report Active while still holding stale oil_temp_,
                    // and apply the newly decoded value one 10 ms cycle later.
                    deferred_temp_ = latest_rx_temp_;
                    has_deferred_temp_ = true;
                }
                else
                {
                    oil_temp_ = latest_rx_temp_;
                }
                active_ = true;
                was_inactive_ = false;
                ecu.set_availability("receiver.oil_temp", Availability::Active);
                return;
            }

            if (seen_any_ && active_ && now - last_rx_ > 100ms)
            {
                active_ = false;
                was_inactive_ = true;
                ecu.set_availability("receiver.oil_temp", Availability::Inactive);
            }
        });
    }

private:
    bool buggy_first_cycle_ = false;
    int oil_temp_ = 0;
    int latest_rx_temp_ = 0;
    int deferred_temp_ = 0;
    bool has_deferred_temp_ = false;
    bool has_rx_since_step_ = false;
    bool seen_any_ = false;
    bool active_ = false;
    bool was_inactive_ = false;
    vehicle_sil::SimTime last_rx_{};
};

} // namespace

int main(int argc, char** argv)
{
    return vehicle_sil::ecu_main<Receiver>(argc, argv, {.name = "Receiver", .step = 10ms});
}
