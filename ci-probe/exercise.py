from pathlib import Path
import sys, subprocess, os
def run(*args):
    subprocess.run(args,check=True)
preset=sys.argv[1]
p=Path('libs/control_silkit/src/agent_transport.cpp')
t=Path('tests/control_silkit/test_transport.cpp')
orig=p.read_text()
run('git','submodule','status')
run('git','apply','ci-probe/candidate.patch')
fixed=p.read_text()
p.with_name('probe_study.hpp').write_text("""
#pragma once
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <functional>
namespace study {
inline std::atomic<int> early{0}, foreign{0}, sent{0}, late{0}, inject{0};
inline std::function<void(std::uint64_t)> before_open;
}
""")
inc='#include "probe_study.hpp"\n'
t.write_text(inc+t.read_text()+'\n'+Path('ci-probe/case.inc').read_text())
for i,source in enumerate([orig,fixed]):
    print('CHECK_REAL variant',i)
    closed=['command_closed','!admission.is_open()'][i]
    for anchor,extra in [
        ('const auto to = wire::addressed(bytes);',"""
        if (to && to->kind == wire::Kind::Probe)
        {
            if (to->session != session) { ++study::foreign; }
            else if ("""+closed+""") { ++study::early; }
            else { ++study::late; }
        }
"""),
        ('trace::checkpoint("agent.ready_tx", session);','\n        ++study::sent;'),
        ('state->hello->Publish(detail::span_of(hello_bytes));','\n    if (study::before_open) { study::before_open(state->session); }')]:
        assert source.count(anchor)==1,anchor
        source=source.replace(anchor,anchor+extra)
    if i:
        publish='submitted->Publish(detail::span_of(submitted_bytes));'
        source=source.replace(publish, """if (study::inject == 1) { study::inject = 0; throw std::runtime_error("before Ready"); }
            submitted->Publish(detail::span_of(submitted_bytes));
            if (study::inject == 2) { study::inject = 0; throw std::runtime_error("after Ready"); }""",1)
    p.write_text(inc+source)
    if not i: run('cmake','--preset',preset,'-DVEHICLE_SIL_WARNINGS_AS_ERRORS=ON','-DVEHICLE_SIL_BATCH_UNIT_TESTS=OFF')
    run('cmake','--build','--preset',preset,'--target','vehicle_sil_control_silkit_tests','-j','4')
    os.environ['EXPECT_DEFER']=str(i)
    run('ctest','--preset',preset,'-V','--no-tests=error','-R','^control_silkit.early_probe_during_hello$')
