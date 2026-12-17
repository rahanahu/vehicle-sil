import { CUSTOM_ELEMENTS_SCHEMA, Component, ElementRef, signal, viewChild } from '@angular/core';
import type { Front, Intent } from '@vehicle-sil/gui-client';
import '@vehicle-sil/gui-client/elements';
import type {
  SliderCommitMode,
  VsilBusGatesElement,
  VsilConfigSelectElement,
  VsilMeterElement,
  VsilMomentaryElement,
  VsilNumberElement,
  VsilSelectElement,
  VsilSessionElement,
  VsilSliderElement,
  VsilSwitchElement,
  VsilWriteElement,
  WriteOutcome,
  WriteQueuedInfo,
} from '@vehicle-sil/gui-client/elements';
import { buildModel, readTimeline, valueAt } from '@vehicle-sil/gui-client/timeline';
import type {
  TimelineDocument,
  VehicleSilTimelineElement,
  VehicleSilTimelineErrorDetail,
  VehicleSilTimelineLoadDetail,
} from '@vehicle-sil/gui-client/timeline';

@Component({
  selector: 'vsil-angular-consumer',
  standalone: true,
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <vsil-session
      [client]="front"
      #sessionRef
      url="http://127.0.0.1:8080/"
      token="tok"
      [watchPeriodMs]="50"
    >
      <vsil-config-select #configRef value="simulation.yaml"></vsil-config-select>
      <vsil-status [client]="front"></vsil-status>

      <vsil-run-controls
        [intent]="intent"
        label-start="Run"
        [labelStop]="'Stop'"
        file="bench.yaml"
      ></vsil-run-controls>
      <vsil-time-controls [stepMs]="25" speeds="0.5 1 max"></vsil-time-controls>
      <vsil-value
        [client]="front"
        [variable]="varName()"
        [periodMs]="20"
        [noUnit]="noUnit()"
        on="ON"
        off="off"
      ></vsil-value>
      <vsil-meter
        #meterRef
        [client]="front"
        variable="Dash.d.speed"
        [periodMs]="20"
        [min]="0"
        [max]="4000"
        [low]="500"
        [high]="3500"
        [optimum]="2000"
        [noUnit]="false"
        quiet="stale-peer"
      ></vsil-meter>
      <vsil-slider
        #sliderRef
        [client]="front"
        variable="Engine.e.throttle"
        period-ms="20"
        [step]="5"
        [min]="0"
        [max]="100"
        commit-on="input"
        (vsil-write-queued)="onWriteQueued($event)"
        (vsil-write-result)="onWriteResult($event)"
      ></vsil-slider>
      <vsil-number
        #numberRef
        [client]="front"
        variable="Engine.e.rpm"
        period-ms="20"
        [step]="50"
        [min]="0"
        [max]="8000"
        label="Apply"
        (vsil-write-queued)="onWriteQueued($event)"
        (vsil-write-result)="onWriteResult($event)"
      ></vsil-number>
      <vsil-select
        #selectRef
        [client]="front"
        variable="Engine.e.mode"
        period-ms="50"
        (vsil-write-queued)="onWriteQueued($event)"
        (vsil-write-result)="onWriteResult($event)"
      ></vsil-select>
      <vsil-switch
        #switchRef
        [client]="front"
        variable="Engine.e.enabled"
        period-ms="20"
        on="ON"
        off="OFF"
        (vsil-write-queued)="onWriteQueued($event)"
        (vsil-write-result)="onWriteResult($event)"
      ></vsil-switch>
      <vsil-momentary
        #momentaryRef
        [client]="front"
        variable="Engine.e.horn"
        on="1"
        off="0"
        [allowWhilePaused]="true"
        label="Horn"
        quiet="paused"
      ></vsil-momentary>
      <vsil-write
        #writeRef
        [client]="front"
        variable="Engine.e.flag"
        [value]="false"
        label="Cut"
        quiet="already"
        (vsil-write-queued)="onWriteQueued($event)"
        (vsil-write-result)="onWriteResult($event)"
      ></vsil-write>
      <vsil-write [client]="front" variable="Engine.e.throttle" [value]="0"></vsil-write>
      <vsil-connect network="CAN1" [file]="'bench.yaml'"></vsil-connect>
    </vsil-session>
    <vsil-outside [client]="front"></vsil-outside>
    <vsil-bus-gates
      #busGatesRef
      [client]="front"
      peer="Engine"
      network="CAN1"
      [periodMs]="50"
      (vsil-write-queued)="onWriteQueued($event)"
      (vsil-write-result)="onWriteResult($event)"
    ></vsil-bus-gates>
    <vsil-scenario-select file="bench.yaml"></vsil-scenario-select>
    <vsil-variant-select file="bench.yaml"></vsil-variant-select>
    <vsil-case-select file="bench.yaml"></vsil-case-select>
    <vsil-scenario-result [client]="front"></vsil-scenario-result>
    <vsil-timeline [client]="front"></vsil-timeline>
    <vehicle-sil-timeline
      #tlRef
      [compact]="true"
      lang="ja"
      [variables]="vars()"
      [data]="doc"
      theme="dark"
      (load)="onLoad($event)"
      (error)="onError($event)"
      (cursorchange)="onCursor($event)"
    ></vehicle-sil-timeline>
  `,
})
export class AngularConsumerComponent {
  front: Front | null = null;
  intent: Intent = { speed: 'max' };
  readonly doc: TimelineDocument = {
    vehicle_sil_timeline: 2,
    recorded_to_ms: 100,
    scenario: null,
    variables: [],
    steps: [],
    series: [],
  };
  readonly varName = signal('Dash.d.speed');
  readonly noUnit = signal(true);
  readonly vars = signal<string[]>(['Body.*']);
  readonly sessionRef = viewChild<ElementRef<VsilSessionElement>>('sessionRef');
  readonly configRef = viewChild<ElementRef<VsilConfigSelectElement>>('configRef');
  readonly meterRef = viewChild<ElementRef<VsilMeterElement>>('meterRef');
  readonly sliderRef = viewChild<ElementRef<VsilSliderElement>>('sliderRef');
  readonly numberRef = viewChild<ElementRef<VsilNumberElement>>('numberRef');
  readonly selectRef = viewChild<ElementRef<VsilSelectElement>>('selectRef');
  readonly switchRef = viewChild<ElementRef<VsilSwitchElement>>('switchRef');
  readonly momentaryRef = viewChild<ElementRef<VsilMomentaryElement>>('momentaryRef');
  readonly writeRef = viewChild<ElementRef<VsilWriteElement>>('writeRef');
  readonly busGatesRef = viewChild<ElementRef<VsilBusGatesElement>>('busGatesRef');
  readonly tlRef = viewChild<ElementRef<VehicleSilTimelineElement>>('tlRef');

  onWriteQueued(event: Event): void {
    const detail = (event as CustomEvent<WriteQueuedInfo>).detail;
    const seq: number = detail.seq;
    void seq;
  }

  onWriteResult(event: Event): void {
    const detail = (event as CustomEvent<WriteOutcome>).detail;
    if (detail.ok) {
      const at: number | null = detail.applied_at_ms;
      void at;
    } else {
      const code: string = detail.error.code;
      const phase: 'not-applied' | 'unknown' = detail.phase;
      void [code, phase];
    }
  }

  onLoad(event: Event): void {
    const detail = (event as CustomEvent<VehicleSilTimelineLoadDetail>).detail;
    void detail.status;
  }

  onError(event: Event): void {
    const detail = (event as CustomEvent<VehicleSilTimelineErrorDetail>).detail;
    void detail.message;
  }

  onCursor(event: Event): void {
    const detail = (event as CustomEvent<{ cursor: number | null }>).detail;
    void detail.cursor;
  }

  syncElements(): void {
    const read = readTimeline(this.doc);
    if (read.timeline) {
      const model = buildModel(read.timeline);
      void valueAt(model.vars[0]?.sampled, 50, model.recordedTo);
    }
    const session = this.sessionRef()?.nativeElement;
    if (session) {
      session.url = 'http://127.0.0.1:8080/';
      session.watchPeriodMs = 50;
      session.addEventListener('vsil-status', (e) => {
        const run: string = e.detail.run;
        void run;
      });
      const f: Front | null = session.front;
      void f;
    }
    const cfg = this.configRef()?.nativeElement;
    if (cfg) {
      cfg.value = 'simulation.yaml';
      cfg.addEventListener('vsil-config-change', (e) => {
        const file: string | null = e.detail.file;
        void file;
      });
    }
    const meter = this.meterRef()?.nativeElement;
    if (meter) {
      meter.min = 0;
      meter.max = 4000;
      meter.noUnit = false;
      meter.quiet = 'stale-peer';
    }
    const mom = this.momentaryRef()?.nativeElement;
    if (mom) {
      mom.on = 1;
      mom.off = 0;
      mom.allowWhilePaused = true;
      mom.quiet = 'paused';
    }
    const slider = this.sliderRef()?.nativeElement;
    if (slider) {
      slider.step = 5;
      slider.min = 0;
      slider.max = 100;
      slider.periodMs = 20;
      const cm: SliderCommitMode = 'input';
      slider.commitOn = cm;
      slider.addEventListener('vsil-write-queued', (e) => {
        const seq: number = e.detail.seq;
        // @ts-expect-error seq is number, not string
        const bad: string = e.detail.seq;
        void [seq, bad];
      });
      slider.addEventListener('vsil-write-result', (e) => {
        if (e.detail.ok) {
          const at: number | null = e.detail.applied_at_ms;
          void at;
        } else {
          // @ts-expect-error error.code is string, not number
          const bad: number = e.detail.error.code;
          void bad;
        }
      });
    }
    const num = this.numberRef()?.nativeElement;
    if (num) {
      num.step = 50;
      num.min = 0;
      num.max = 8000;
      num.periodMs = 20;
      num.label = 'Apply';
      // @ts-expect-error periodMs rejects boolean
      num.periodMs = true;
    }
    const sel = this.selectRef()?.nativeElement;
    if (sel) {
      sel.periodMs = 50;
      sel.addEventListener('vsil-write-result', (e) => {
        // @ts-expect-error applied_at_ms requires narrowing ok === true
        const bad: number | null = e.detail.applied_at_ms;
        void bad;
      });
    }
    const sw = this.switchRef()?.nativeElement;
    if (sw) {
      sw.on = 'ON';
      sw.off = 'OFF';
      sw.periodMs = 20;
      sw.addEventListener('vsil-write-queued', (e) => {
        // @ts-expect-error seq is number, not string
        const bad: string = e.detail.seq;
        void bad;
      });
    }
    const write = this.writeRef()?.nativeElement;
    if (write) {
      write.value = false;
      write.value = 0;
      write.quiet = 'already';
      write.addEventListener('vsil-write-queued', (e) => {
        const runId: string = e.detail.run_id;
        void runId;
      });
      write.addEventListener('vsil-write-result', (e) => {
        // @ts-expect-error applied_at_ms requires narrowing ok === true
        const bad: number | null = e.detail.applied_at_ms;
        void bad;
      });
    }
    const busGates = this.busGatesRef()?.nativeElement;
    if (busGates) {
      busGates.peer = 'Engine';
      busGates.network = 'CAN1';
      busGates.periodMs = 50;
      // @ts-expect-error periodMs rejects boolean
      busGates.periodMs = true;
      busGates.addEventListener('vsil-write-queued', (e) => {
        const seq: number = e.detail.seq;
        // @ts-expect-error seq is number, not string
        const bad: string = e.detail.seq;
        void [seq, bad];
      });
      busGates.addEventListener('vsil-write-result', (e) => {
        // @ts-expect-error applied_at_ms requires narrowing ok === true
        const bad: number | null = e.detail.applied_at_ms;
        void bad;
      });
    }
    const tl = this.tlRef()?.nativeElement;
    if (tl) {
      tl.variables = ['Body.*'];
      tl.compact = true;
      tl.lang = 'ja';
      tl.data = this.doc;
      // @ts-expect-error theme rejects unknown literal
      tl.theme = 'invalid-theme';
      // @ts-expect-error lang requires string
      tl.lang = 123;
    }
  }
}
