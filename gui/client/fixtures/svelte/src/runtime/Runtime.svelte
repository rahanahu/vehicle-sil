<script lang="ts">
  import type { Front, Intent } from '@vehicle-sil/gui-client';
  import type { WriteOutcome, WriteQueuedInfo } from '@vehicle-sil/gui-client/elements';
  import type { VehicleSilTimelineLoadDetail } from '@vehicle-sil/gui-client/timeline';
  import {
    SAMPLE_TIMELINE,
    createSmokeFront,
    initSmokeState,
    recordQueued,
    recordResult,
  } from './runtime-helpers';

  const smoke = initSmokeState();
  const front = createSmokeFront(smoke);
const owner = document.createElement('vsil-session');
owner.client = front;
document.body.append(owner);
  let noUnit = $state(true);
  let rcClient = $state<Front | undefined>(front);
  let rcIntent = $state<Intent | undefined>({ speed: 'max' });
  const variables = ['Body.level'];

  function clearClient() {
    rcClient = undefined;
    rcIntent = undefined;
  }

  function onQueuedFor(source: string) {
    return (e: CustomEvent<WriteQueuedInfo>) => recordQueued(smoke, source, e.detail);
  }

  function onResultFor(source: string) {
    return (e: CustomEvent<WriteOutcome>) => recordResult(smoke, source, e.detail);
  }

  function onLoad(e: CustomEvent<VehicleSilTimelineLoadDetail>) {
    smoke.loads.push({ status: e.detail.status, end: e.detail.end, file: e.detail.file });
  }

  function onCursor(e: CustomEvent<{ cursor: number | null }>) {
    smoke.cursors.push(e.detail.cursor);
  }
</script>

<div>
  <vsil-write
    id="w-false"
    client={front}
    variable="E.e.flag"
    value={false}
    label="Cut"
    onvsil-write-queued={onQueuedFor('w-false')}
    onvsil-write-result={onResultFor('w-false')}
  ></vsil-write>
  <vsil-write
    id="w-zero"
    client={front}
    variable="E.e.throttle"
    value={0}
    onvsil-write-queued={onQueuedFor('w-zero')}
    onvsil-write-result={onResultFor('w-zero')}
  ></vsil-write>
  <vsil-write
    id="w-fail"
    client={front}
    variable="E.e.fault"
    value={true}
    label="Fault"
    onvsil-write-queued={onQueuedFor('w-fail')}
    onvsil-write-result={onResultFor('w-fail')}
  ></vsil-write>
  <vsil-slider
    id="sl"
    client={front}
    variable="E.e.throttle"
    onvsil-write-queued={onQueuedFor('sl')}
    onvsil-write-result={onResultFor('sl')}
  ></vsil-slider>
  <vsil-switch
    id="sw"
    client={front}
    variable="E.e.enabled"
    on="ON"
    off="OFF"
    onvsil-write-queued={onQueuedFor('sw')}
    onvsil-write-result={onResultFor('sw')}
  ></vsil-switch>
  <vsil-select
    id="sel"
    client={front}
    variable="E.e.mode"
    onvsil-write-queued={onQueuedFor('sel')}
    onvsil-write-result={onResultFor('sel')}
  ></vsil-select>
  <vsil-number
    id="num"
    client={front}
    variable="E.e.rpm"
    min={0}
    max={8000}
    step={50}
    label="Apply"
    onvsil-write-queued={onQueuedFor('num')}
    onvsil-write-result={onResultFor('num')}
  ></vsil-number>
  <vsil-value id="val" client={front} variable="E.e.speed" {noUnit}></vsil-value>
  <button id="toggle-unit" type="button" onclick={() => (noUnit = !noUnit)}>Toggle unit</button>
  <vsil-run-controls id="rc" draft={owner.draft} client={rcClient} intent={rcIntent}></vsil-run-controls>
  <button id="clear-client" type="button" onclick={clearClient}>Clear client</button>
  <vsil-time-controls id="tc" speedPreference={owner.speedPreference} client={front} stepMs={25} speeds="1 5 max"></vsil-time-controls>
  <vsil-bus-gates
    id="bg"
    client={front}
    peer="E"
    network="CAN1"
    onvsil-write-queued={onQueuedFor('bg')}
    onvsil-write-result={onResultFor('bg')}
  ></vsil-bus-gates>
  <vsil-meter id="mtr" client={front} variable="E.e.speed" min={0} max={200}></vsil-meter>
  <vsil-config-select id="cfg" draft={owner.draft} client={front}></vsil-config-select>
  <vsil-momentary id="mom" client={front} variable="E.e.horn" label="Horn"></vsil-momentary>
  <vehicle-sil-timeline
    id="tl"
    style="display: block; width: 700px"
    compact={true}
    {variables}
    data={SAMPLE_TIMELINE}
    onload={onLoad}
    oncursorchange={onCursor}
  ></vehicle-sil-timeline>
</div>
