<script lang="ts">
  import type { Front, FrontStatus, Intent } from '@vehicle-sil/gui-client';
  import '@vehicle-sil/gui-client/elements';
  import type { WriteOutcome, WriteQueuedInfo } from '@vehicle-sil/gui-client/elements';
  import '@vehicle-sil/gui-client/svelte';
  import { buildModel, readTimeline, valueAt } from '@vehicle-sil/gui-client/timeline';
  import type {
    TimelineDocument,
    VehicleSilTimelineErrorDetail,
    VehicleSilTimelineLoadDetail,
  } from '@vehicle-sil/gui-client/timeline';

  const front: Front | null = null;
  const intent: Intent = { speed: 'max' };
  const vars = ['Body.*'];
  const doc: TimelineDocument = {
    vehicle_sil_timeline: 2,
    recorded_to_ms: 100,
    scenario: null,
    variables: [],
    steps: [],
    series: [],
  };
  const read = readTimeline(doc);
  if (read.timeline) {
    const model = buildModel(read.timeline);
    void valueAt(model.vars[0]?.sampled, 50, model.recordedTo);
  }

  function onSessionStatus(event: CustomEvent<FrontStatus>) {
    const link: string = event.detail.link;
    void link;
  }

  function onConfigChange(event: CustomEvent<{ readonly file: string | null }>) {
    const file: string | null = event.detail.file;
    void file;
  }

  function onWriteQueued(event: CustomEvent<WriteQueuedInfo>) {
    const seq: number = event.detail.seq;
    void seq;
  }

  function onWriteResult(event: CustomEvent<WriteOutcome>) {
    if (event.detail.ok) {
      const at: number | null = event.detail.applied_at_ms;
      void at;
    } else {
      const code: string = event.detail.error.code;
      const phase: 'not-applied' | 'unknown' = event.detail.phase;
      void [code, phase];
    }
  }

  function onLoad(event: CustomEvent<VehicleSilTimelineLoadDetail>) {
    const status: string = event.detail.status;
    void status;
  }

  function onError(event: CustomEvent<VehicleSilTimelineErrorDetail>) {
    const message: string = event.detail.message;
    void message;
  }

  function onCursor(event: CustomEvent<{ cursor: number | null }>) {
    const cursor: number | null = event.detail.cursor;
    void cursor;
  }

  function onStep(event: CustomEvent<{ step: number | null }>) {
    const step: number | null = event.detail.step;
    void step;
  }

  function onView(event: CustomEvent<{ from: number; to: number }>) {
    const from: number = event.detail.from;
    void from;
  }
</script>

<vsil-session client={front}
  url="http://127.0.0.1:8080/"
  token="tok"
  watch-period-ms={50}
  watchPeriodMs={50}
  onvsil-status={onSessionStatus}
>
  <vsil-config-select
    value="simulation.yaml"
    onvsil-config-change={onConfigChange}
  ></vsil-config-select>
  <vsil-status client={front}></vsil-status>

  <vsil-run-controls
    {intent}
    startPaused={true}
    record-can
    label-start="Run"
    labelStop="Halt"
    labelForceStop="Kill"
    file="bench.yaml"
  ></vsil-run-controls>
  <vsil-time-controls speeds="0.5 1 max" stepMs={25}></vsil-time-controls>
  <vsil-value
    client={front}
    variable="Dash.d.speed"
    period-ms={20}
    periodMs={50}
    on="HI"
    off="lo"
    no-unit
    noUnit={true}
  ></vsil-value>
  <vsil-meter
    client={front}
    variable="Dash.d.speed"
    period-ms={20}
    min={0}
    max={4000}
    low={500}
    high={3500}
    optimum={2000}
    noUnit={false}
    quiet="stale-peer"
  ></vsil-meter>
  <vsil-slider
    client={front}
    variable="Engine.e.throttle"
    period-ms={20}
    step={5}
    min={0}
    max={100}
    commit-on="input"
    commitOn="change"
    onvsil-write-queued={onWriteQueued}
    onvsil-write-result={onWriteResult}
  ></vsil-slider>
  <vsil-number
    client={front}
    variable="Engine.e.rpm"
    period-ms={20}
    step={50}
    min={0}
    max={8000}
    label="Apply"
    onvsil-write-queued={onWriteQueued}
    onvsil-write-result={onWriteResult}
  ></vsil-number>
  <vsil-select
    client={front}
    variable="Engine.e.mode"
    period-ms={50}
    onvsil-write-queued={onWriteQueued}
    onvsil-write-result={onWriteResult}
  ></vsil-select>
  <vsil-switch
    client={front}
    variable="Engine.e.enabled"
    period-ms={20}
    on="ON"
    off="OFF"
    quiet="read-only"
    onvsil-write-queued={onWriteQueued}
    onvsil-write-result={onWriteResult}
  ></vsil-switch>
  <vsil-momentary
    client={front}
    variable="Engine.e.horn"
    on={1}
    off={0}
    allowWhilePaused={true}
    label="Horn"
    quiet="paused"
  ></vsil-momentary>
  <vsil-write
    client={front}
    variable="Engine.e.flag"
    periodMs={50}
    value={false}
    label="Cut"
    quiet="already"
    onvsil-write-queued={onWriteQueued}
    onvsil-write-result={onWriteResult}
  ></vsil-write>
  <vsil-write client={front} variable="Engine.e.throttle" value={0}></vsil-write>
  <vsil-write client={front} variable="Engine.e.mode" value="eco"></vsil-write>
  <vsil-scenario-select  file="bench.yaml"></vsil-scenario-select>
  <vsil-variant-select  file="bench.yaml"></vsil-variant-select>
  <vsil-case-select  file="bench.yaml"></vsil-case-select>
  <vsil-scenario-result client={front}></vsil-scenario-result>
  <vsil-timeline client={front}></vsil-timeline>
  <vsil-connect  network="CAN1" file="bench.yaml"></vsil-connect>
    </vsil-session>
<vsil-outside client={front}></vsil-outside>
<vsil-bus-gates
  client={front}
  peer="Engine"
  network="CAN1"
  period-ms={50}
  onvsil-write-queued={onWriteQueued}
  onvsil-write-result={onWriteResult}
></vsil-bus-gates>
<vehicle-sil-timeline
  compact={true}
  lang="ja"
  variables={vars}
  theme="dark"
  data={doc}
  onload={onLoad}
  onerror={onError}
  oncursorchange={onCursor}
  onstepselect={onStep}
  onviewchange={onView}
></vehicle-sil-timeline>
<vehicle-sil-timeline variables="Body.*" compact="" hide="help tables"></vehicle-sil-timeline>
