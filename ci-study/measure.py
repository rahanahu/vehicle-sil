# Isolated Windows crossover. The same binaries and four CTest slots are used in all three passes.
import collections, json, os, pathlib, shutil, subprocess, sys, time, xml.etree.ElementTree as ET
from pathlib import Path
preset='windows-mingw-release'
build=Path('build')/preset
out=Path('build/trace-measure').resolve()
out.mkdir(parents=True,exist_ok=True)
def run(args,log,env=None):
    print('BEGIN',log,flush=True)
    with (out/log).open('wb') as f:
        t=time.perf_counter()
        rc=subprocess.call(args,stdout=f,stderr=subprocess.STDOUT,env=env)
        elapsed=time.perf_counter()-t
    print('END',log,rc,round(elapsed,3),flush=True)
    if rc:
        print((out/log).read_text(errors='replace')[-2400:],flush=True)
    return rc,elapsed
times={}
for step,args in [('configure',['--preset',preset,'-DVEHICLE_SIL_WARNINGS_AS_ERRORS=ON','-DVEHICLE_SIL_BATCH_UNIT_TESTS=ON']),('build',['--build','--preset',preset,'-j','4'])]:
    rc,t=run(['cmake']+args,step+'.log')
    times[step]=t
    if rc: sys.exit(rc)
cmd=['ctest','--preset',preset,'-j','4']
tests=json.loads(subprocess.check_output(cmd+['--show-only=json-v1'],text=True))['tests']
drivers=('vehicle_sil_launch_control_test','vehicle_sil_launch_late_join_test','vehicle_sil_launch_detailed_can_test','vehicle_sil_launch_can_assertions_test','vehicle_sil_launch_run_launcher')
selection={x['name']:x['command'] for x in tests if x.get('command') and Path(x['command'][0]).stem in drivers}
(out/'selection.json').write_text(json.dumps(list(selection)))
print('Target drivers',len(selection),collections.Counter(Path(x[0]).stem for x in selection.values()),flush=True)
def inspect(d):
    stats=collections.Counter(files=0,bytes=0,dropped=0,empty=0,failures=0)
    for f in d.glob('trace-*.json'):
        doc=json.loads(f.read_text(encoding='utf-8'))
        ev=doc['traceEvents']
        stats.update(files=1,bytes=f.stat().st_size,dropped=doc['otherData']['dropped'],
                     failures=int(any(e['name']=='test.failed' for e in ev)),
                     empty=int(not any(e['ph']!='M' and e['name'] not in ['test.begin','test.passed','test.skipped','test.failed'] for e in ev)))
    return dict(stats)
def environ(mode,d):
    return dict(os.environ,VS_STUDY_MODE=mode,VS_STUDY_DIR=str(d))
assert len(selection)>120
rows=[]
bad=False
for i,mode in enumerate(sys.argv[1:]):
    d=out/mode
    # Reset only the elapsed-time scheduling history between runs.
    (build/'Testing/Temporary/CTestCostData.txt').unlink(missing_ok=True)
    xml=out/(mode+'.xml')
    rc,t=run(cmd+['--output-junit',str(xml)],mode+'.log',environ(mode,d))
    if not xml.exists(): sys.exit(1)
    cases=ET.parse(xml).findall('.//testcase')
    picked=[x for x in cases if x.get('name') in selection]
    failed=[x.get('name') for x in cases if x.find('failure') is not None or x.get('status')=='fail']
    row=dict(order=i,mode=mode,ctest_s=t,rc=rc,cases=len(cases),targets=len(picked),target_sum_s=sum(float(x.get('time')) for x in picked),
             skipped=sum(x.find('skipped') is not None for x in cases),failed=failed,**times,**inspect(d))
    print('MEASURE',json.dumps(row),flush=True)
    rows.append(row)
    (out/'metrics.json').write_text(json.dumps(rows,indent=2))
    if rc or len(selection)!=len(picked) or (mode=='all' and row['files']!=len(selection)) or (mode=='fail' and row['files']!=row['failures']) or (mode=='off' and row['files']): bad=True
    if mode=='all' and d.exists():
        # Keep any failures as raw evidence.
        for f in d.glob('*.json'):
            if '"test.failed"' not in f.read_text(): f.unlink()
# Deterministic failure after an otherwise successful handshake. Never part of the timed tests.
name='launch_control.a_write_in_the_start_window_reaches_each_process_before_its_first_step'
for seed in (False,True):
    d=out/('proof-failure' if seed else 'proof-pass')
    env=environ('fail',d)
    if seed: env['VS_STUDY_SEED_FAILURE']='1'
    rc,t=run(selection[name],d.name+'.log',env)
    meta=inspect(d)
    print('PROOF',json.dumps([seed,rc,meta]),flush=True)
    if rc!=(86 if seed else 0) or meta['files']!=int(seed) or meta['failures']!=int(seed) or meta['empty']: bad=True
sys.exit(int(bad))
