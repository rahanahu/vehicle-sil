<script setup lang="ts">
import type { Front, FrontStatus, Intent } from '@vehicle-sil/gui-client';
import '@vehicle-sil/gui-client/elements';
import type { WriteOutcome, WriteQueuedInfo } from '@vehicle-sil/gui-client/elements';
import { buildModel, readTimeline, valueAt } from '@vehicle-sil/gui-client/timeline';
import type {
  TimelineDocument,
  VehicleSilTimelineErrorDetail,
  VehicleSilTimelineLoadDetail,
} from '@vehicle-sil/gui-client/timeline';
import '@vehicle-sil/gui-client/vue';
import type { VueEventProps } from '@vehicle-sil/gui-client/vue';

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

// Verifies hyphenated custom events map to both on<Capitalize<K>> and on<Capitalize<CamelCase<K>>>.
type HyphenEvents = VueEventProps<{ 'vsil-write-result': CustomEvent<WriteOutcome> }>;
const hyphenCheck: HyphenEvents = {
  onVsilWriteResult: (e) => {
    const ok: boolean = e.detail.ok;
    void ok;
  },
  'onVsil-write-result': (e) => {
    const ok: boolean = e.detail.ok;
    void ok;
  },
};
void hyphenCheck;
</script>

<template>
  <div>
    <vsil-session
      :client="front"
      url="http://127.0.0.1:8080/"
      token="tok"
      :watch-period-ms="50"
      :watchPeriodMs="50"
      @vsil-status="onSessionStatus"
    >
      <vsil-config-select value="simulation.yaml" @vsil-config-change="onConfigChange" />
      <vsil-status :client="front" />

      <vsil-run-controls
        :intent="intent"
        :startPaused="true"
        record-can
        label-start="Run"
        labelStop="Halt"
        labelForceStop="Kill"
        file="bench.yaml"
      />
      <vsil-time-controls speeds="0.5 1 max" :step-ms="25" />
      <vsil-time-controls :stepMs="50" />
      <vsil-value
        :client="front"
        variable="Dash.d.speed"
        :period-ms="20"
        on="HI"
        off="lo"
        no-unit
      />
      <vsil-value :client="front" variable="Dash.d.speed" :periodMs="50" :noUnit="true" />
      <vsil-value :client="front" variable="Dash.d.speed" :noUnit="false" />
      <vsil-meter
        :client="front"
        variable="Dash.d.speed"
        :period-ms="20"
        :min="0"
        :max="4000"
        :low="500"
        :high="3500"
        :optimum="2000"
        :noUnit="false"
        quiet="stale-peer"
      />
      <vsil-slider
        :client="front"
        variable="Engine.e.throttle"
        :period-ms="20"
        :step="5"
        :min="0"
        :max="100"
        commit-on="input"
        commitOn="change"
        @vsil-write-queued="onWriteQueued"
        @vsil-write-result="onWriteResult"
      />
      <vsil-number
        :client="front"
        variable="Engine.e.rpm"
        :period-ms="20"
        :step="50"
        :min="0"
        :max="8000"
        label="Apply"
        @vsil-write-queued="onWriteQueued"
        @vsil-write-result="onWriteResult"
      />
      <vsil-select
        :client="front"
        variable="Engine.e.mode"
        :period-ms="50"
        @vsil-write-queued="onWriteQueued"
        @vsil-write-result="onWriteResult"
      />
      <vsil-switch
        :client="front"
        variable="Engine.e.enabled"
        :period-ms="20"
        on="ON"
        off="OFF"
        quiet="read-only"
        @vsil-write-queued="onWriteQueued"
        @vsil-write-result="onWriteResult"
      />
      <vsil-momentary
        :client="front"
        variable="Engine.e.horn"
        :on="1"
        :off="0"
        :allowWhilePaused="true"
        label="Horn"
        quiet="paused"
      />
      <vsil-write
        :client="front"
        variable="Engine.e.flag"
        :periodMs="50"
        :value="false"
        label="Cut"
        quiet="already"
        @vsil-write-queued="onWriteQueued"
        @vsil-write-result="onWriteResult"
      />
      <vsil-write :client="front" variable="Engine.e.throttle" :value="0" />
      <vsil-write :client="front" variable="Engine.e.mode" value="eco" />
      <vsil-scenario-select file="bench.yaml" />
      <vsil-variant-select file="bench.yaml" />
      <vsil-case-select file="bench.yaml" />
      <vsil-scenario-result :client="front" />
      <vsil-timeline :client="front" />
      <vsil-connect network="CAN1" file="bench.yaml" />
    </vsil-session>
    <vsil-outside :client="front" />
    <vsil-bus-gates
      :client="front"
      peer="Engine"
      network="CAN1"
      :period-ms="50"
      @vsil-write-queued="onWriteQueued"
      @vsil-write-result="onWriteResult"
    />
    <vehicle-sil-timeline
      :compact="true"
      lang="ja"
      :variables="vars"
      theme="dark"
      :data="doc"
      @load="onLoad"
      @error="onError"
      @cursorchange="onCursor"
      @stepselect="onStep"
      @viewchange="onView"
    />
    <vehicle-sil-timeline variables="Body.*" compact="" hide="help tables" />
  </div>
</template>
