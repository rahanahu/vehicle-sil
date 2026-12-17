import type { Front } from '@vehicle-sil/gui-client';
import '@vehicle-sil/gui-client/elements';
import '@vehicle-sil/gui-client/react';
import { buildModel, readTimeline, valueAt } from '@vehicle-sil/gui-client/timeline';
import type { TimelineDocument } from '@vehicle-sil/gui-client/timeline';

const DOC: TimelineDocument = {
  vehicle_sil_timeline: 2,
  recorded_to_ms: 100,
  scenario: null,
  variables: [],
  steps: [],
  series: [],
};

export function PositiveReact19({ front }: { front: Front }) {
  const read = readTimeline(DOC);
  if (read.timeline) {
    const model = buildModel(read.timeline);
    void valueAt(model.vars[0]?.sampled, 50, model.recordedTo);
  }
  return (
    <div>
      <vsil-session
        client={front}
        url="http://127.0.0.1:8080/"
        token="tok"
        watch-period-ms={50}
        watchPeriodMs={50}
        onvsil-status={(e) => {
          const link: string = e.detail.link;
          void link;
        }}
      >
        <vsil-config-select
          value="simulation.yaml"
          onvsil-config-change={(e) => {
            const file: string | null = e.detail.file;
            void file;
          }}
        />
        <vsil-status client={front} />

        <vsil-run-controls
          intent={{ speed: 'max' }}
          start-paused
          recordCan={true}
          recordEvents={false}
          label-start="Run"
          labelStop="Halt"
          labelForceStop="Kill"
          file="bench.yaml"
        />
        <vsil-time-controls
          speeds="0.5 1 max"
          stepMs={25}
          step-ms="10"
          labelPause="P"
          labelResume="R"
          labelStep="S"
          labelRunUntil="U"
        />
        <vsil-value
          client={front}
          variable="Dash.d.speed"
          period-ms={20}
          periodMs={50}
          on="HI"
          off="lo"
          no-unit
          noUnit={true}
        />
        <vsil-meter
          client={front}
          variable="Dash.d.speed"
          period-ms={20}
          min={0}
          max={4000}
          low={500}
          high={3500}
          optimum={2000}
          no-unit
          noUnit={false}
          quiet="stale-peer"
        />
        <vsil-slider
          client={front}
          variable="Engine.e.throttle"
          period-ms={20}
          step={5}
          min={0}
          max={100}
          commit-on="input"
          commitOn="change"
          onvsil-write-queued={(e) => {
            const seq: number = e.detail.seq;
            void seq;
          }}
          onvsil-write-result={(e) => {
            if (e.detail.ok) {
              const at: number | null = e.detail.applied_at_ms;
              void at;
            } else {
              const code: string = e.detail.error.code;
              const phase: 'not-applied' | 'unknown' = e.detail.phase;
              void [code, phase];
            }
          }}
        />
        <vsil-number
          client={front}
          variable="Engine.e.rpm"
          period-ms={20}
          step={50}
          min={0}
          max={8000}
          label="Apply"
          onvsil-write-queued={(e) => {
            const seq: number = e.detail.seq;
            void seq;
          }}
          onvsil-write-result={(e) => {
            if (e.detail.ok) {
              const at: number | null = e.detail.applied_at_ms;
              void at;
            } else {
              const code: string = e.detail.error.code;
              void code;
            }
          }}
        />
        <vsil-select
          client={front}
          variable="Engine.e.mode"
          period-ms={50}
          onvsil-write-queued={(e) => {
            const seq: number = e.detail.seq;
            void seq;
          }}
          onvsil-write-result={(e) => {
            if (e.detail.ok) {
              const late: boolean = e.detail.late;
              void late;
            } else {
              const code: string = e.detail.error.code;
              void code;
            }
          }}
        />
        <vsil-switch
          client={front}
          variable="Engine.e.enabled"
          period-ms={20}
          on="ON"
          off="OFF"
          quiet="read-only"
          onvsil-write-queued={(e) => {
            const seq: number = e.detail.seq;
            void seq;
          }}
          onvsil-write-result={(e) => {
            if (e.detail.ok) {
              const at: number | null = e.detail.applied_at_ms;
              void at;
            } else {
              const code: string = e.detail.error.code;
              void code;
            }
          }}
        />
        <vsil-momentary
          client={front}
          variable="Engine.e.horn"
          on={1}
          off={0}
          allowWhilePaused={true}
          label="Horn"
          quiet="paused"
        />
        <vsil-write
          client={front}
          variable="Engine.e.flag"
          periodMs={50}
          value={false}
          label="Cut"
          quiet="already"
          onvsil-write-queued={(e) => {
            const runId: string = e.detail.run_id;
            void runId;
          }}
          onvsil-write-result={(e) => {
            if (e.detail.ok) {
              const late: boolean = e.detail.late;
              void late;
            } else {
              const outcome: 'refused' | 'unknown' = e.detail.error.outcome;
              void outcome;
            }
          }}
        />
        <vsil-write client={front} variable="Engine.e.throttle" value={0} />
        <vsil-write client={front} variable="Engine.e.mode" value="eco" />
        <vsil-scenario-select file="bench.yaml" />
        <vsil-variant-select file="bench.yaml" />
        <vsil-case-select file="bench.yaml" />
        <vsil-scenario-result client={front} />
        <vsil-timeline client={front} />
        <vsil-connect network="CAN1" file="bench.yaml" />
      </vsil-session>
      <vsil-outside client={front} />
      <vsil-bus-gates
        client={front}
        peer="Engine"
        network="CAN1"
        period-ms={50}
        onvsil-write-queued={(e) => {
          const seq: number = e.detail.seq;
          void seq;
        }}
        onvsil-write-result={(e) => {
          if (e.detail.ok) {
            const at: number | null = e.detail.applied_at_ms;
            void at;
          } else {
            const code: string = e.detail.error.code;
            void code;
          }
        }}
      />
      <vehicle-sil-timeline
        compact={true}
        lang="ja"
        variables={['Body.*']}
        theme="dark"
        data={DOC}
        onload={(e) => {
          const status: string = e.detail.status;
          void status;
        }}
        onerror={(e) => {
          const message: string = e.detail.message;
          void message;
        }}
        oncursorchange={(e) => {
          const cursor: number | null = e.detail.cursor;
          void cursor;
        }}
        onstepselect={(e) => {
          const step: number | null = e.detail.step;
          void step;
        }}
        onviewchange={(e) => {
          const from: number = e.detail.from;
          void from;
        }}
      />
      <vehicle-sil-timeline variables="Body.*" compact="" hide="help tables" />
    </div>
  );
}
