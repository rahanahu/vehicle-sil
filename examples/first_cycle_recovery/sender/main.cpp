// SPDX-License-Identifier: MIT
//
// Minimal CAN sender ECU for the first-cycle-after-recovery example (10 ms period).
#include "vehicle_sil/simulation/ecu_main.hpp"

#include <chrono>
#include <cstdint>

using namespace std::chrono_literals;
namespace can = vehicle_sil::can;

namespace {

class Sender
{
public:
    explicit Sender(vehicle_sil::Ecu& ecu) : raw_(ecu.can("CAN0"))
    {
        ecu.input("sender.oil_temp", &oil_temp_,
                  {.unit = "degC", .min = -40, .max = 200, .description = "oil temperature sent on CAN0"});
        ecu.every(10ms, [this](vehicle_sil::SimTime) {
            const auto encoded = static_cast<std::uint8_t>(oil_temp_ + 40);
            static_cast<void>(raw_.send(can::Frame::standard(0x100, {encoded})));
        });
    }

private:
    can::RawChannel& raw_;
    int oil_temp_ = 90;
};

} // namespace

int main(int argc, char** argv)
{
    return vehicle_sil::ecu_main<Sender>(argc, argv, {.name = "Sender", .step = 10ms});
}
