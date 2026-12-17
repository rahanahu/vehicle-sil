<script setup lang="ts">
import { ref } from 'vue';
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
const noUnit = ref(true);
const rcClient = ref<Front | undefined>(front);
const rcIntent = ref<Intent | undefined>({ speed: 'max' });
const variables = ['Body.level'];

function clearClient() {
  rcClient.value = undefined;
  rcIntent.value = undefined;
}

function onQueued(source: string, e: CustomEvent<WriteQueuedInfo>) {
  recordQueued(smoke, source, e.detail);
}

function onResult(source: string, e: CustomEvent<WriteOutcome>) {
  recordResult(smoke, source, e.detail);
}

function onLoad(e: CustomEvent<VehicleSilTimelineLoadDetail>) {
  smoke.loads.push({ status: e.detail.status, end: e.detail.end, file: e.detail.file });
}

function onCursor(e: CustomEvent<{ cursor: number | null }>) {
  smoke.cursors.push(e.detail.cursor);
}
</script>

<template>
  <div>
    <vsil-write
      id="w-false"
      :client="front"
      variable="E.e.flag"
      :value="false"
      label="Cut"
      @vsil-write-queued="(e) => onQueued('w-false', e)"
      @vsil-write-result="(e) => onResult('w-false', e)"
    />
    <vsil-write
      id="w-zero"
      :client="front"
      variable="E.e.throttle"
      :value="0"
      @vsil-write-queued="(e) => onQueued('w-zero', e)"
      @vsil-write-result="(e) => onResult('w-zero', e)"
    />
    <vsil-write
      id="w-fail"
      :client="front"
      variable="E.e.fault"
      :value="true"
      label="Fault"
      @vsil-write-queued="(e) => onQueued('w-fail', e)"
      @vsil-write-result="(e) => onResult('w-fail', e)"
    />
    <vsil-slider
      id="sl"
      :client="front"
      variable="E.e.throttle"
      @vsil-write-queued="(e) => onQueued('sl', e)"
      @vsil-write-result="(e) => onResult('sl', e)"
    />
    <vsil-switch
      id="sw"
      :client="front"
      variable="E.e.enabled"
      on="ON"
      off="OFF"
      @vsil-write-queued="(e) => onQueued('sw', e)"
      @vsil-write-result="(e) => onResult('sw', e)"
    />
    <vsil-select
      id="sel"
      :client="front"
      variable="E.e.mode"
      @vsil-write-queued="(e) => onQueued('sel', e)"
      @vsil-write-result="(e) => onResult('sel', e)"
    />
    <vsil-number
      id="num"
      :client="front"
      variable="E.e.rpm"
      :min="0"
      :max="8000"
      :step="50"
      label="Apply"
      @vsil-write-queued="(e) => onQueued('num', e)"
      @vsil-write-result="(e) => onResult('num', e)"
    />
    <vsil-value id="val" :client="front" variable="E.e.speed" :noUnit="noUnit" />
    <vsil-value id="val-kebab" :client="front" variable="E.e.speed" :no-unit="noUnit" />
    <button id="toggle-unit" type="button" @click="noUnit = !noUnit">Toggle unit</button>
    <vsil-run-controls id="rc" :draft="owner.draft" :client="rcClient" :intent="rcIntent" />
    <button id="clear-client" type="button" @click="clearClient">Clear client</button>
    <vsil-time-controls
      id="tc"
      :speedPreference="owner.speedPreference"
      :client="front"
      :stepMs="25"
      speeds="1 5 max"
    />
    <vsil-bus-gates
      id="bg"
      :client="front"
      peer="E"
      network="CAN1"
      @vsil-write-queued="(e) => onQueued('bg', e)"
      @vsil-write-result="(e) => onResult('bg', e)"
    />
    <vsil-meter id="mtr" :client="front" variable="E.e.speed" :min="0" :max="200" />
    <vsil-config-select id="cfg" :draft="owner.draft" :client="front" />
    <vsil-momentary id="mom" :client="front" variable="E.e.horn" label="Horn" />
    <vehicle-sil-timeline
      id="tl"
      style="display: block; width: 700px"
      :compact="true"
      :variables="variables"
      :data="SAMPLE_TIMELINE"
      @load="onLoad"
      @cursorchange="onCursor"
    />
  </div>
</template>
