import '@vehicle-sil/gui-client/elements';
import '@vehicle-sil/gui-client/timeline';

export function checkVanillaNegative(): void {
  const val = document.createElement('vsil-value');
  // @ts-expect-error noUnit requires boolean
  val.noUnit = 'yes';

  const slider = document.createElement('vsil-slider');
  slider.addEventListener('vsil-write-queued', (e) => {
    // @ts-expect-error seq is number, not string
    const bad: string = e.detail.seq;
    void bad;
  });
  slider.addEventListener('vsil-write-result', (e) => {
    if (e.detail.ok) {
      // @ts-expect-error applied_at_ms is number | null, not string
      const bad: string = e.detail.applied_at_ms;
      void bad;
    } else {
      // @ts-expect-error error.code is string, not number
      const bad: number = e.detail.error.code;
      void bad;
    }
  });

  const write = document.createElement('vsil-write');
  // @ts-expect-error value rejects objects
  write.value = { bad: true };
  write.addEventListener('vsil-write-queued', (e) => {
    // @ts-expect-error session is string, not number
    const bad: number = e.detail.run_id;
    void bad;
  });
  write.addEventListener('vsil-write-result', (e) => {
    // @ts-expect-error applied_at_ms does not exist before narrowing ok === true
    const bad: number | null = e.detail.applied_at_ms;
    void bad;
  });

  const num = document.createElement('vsil-number');
  // @ts-expect-error periodMs rejects boolean
  num.periodMs = true;
  // @ts-expect-error min rejects boolean
  num.min = false;

  const sw = document.createElement('vsil-switch');
  sw.addEventListener('vsil-write-queued', (e) => {
    // @ts-expect-error seq is number, not string
    const bad: string = e.detail.seq;
    void bad;
  });

  const sel = document.createElement('vsil-select');
  sel.addEventListener('vsil-write-result', (e) => {
    // @ts-expect-error applied_at_ms does not exist before narrowing ok === true
    const bad: number | null = e.detail.applied_at_ms;
    void bad;
  });

  const busGates = document.createElement('vsil-bus-gates');
  // @ts-expect-error periodMs rejects boolean
  busGates.periodMs = true;
  busGates.addEventListener('vsil-write-queued', (e) => {
    // @ts-expect-error seq is number, not string
    const bad: string = e.detail.seq;
    void bad;
  });
  busGates.addEventListener('vsil-write-result', (e) => {
    // @ts-expect-error applied_at_ms does not exist before narrowing ok === true
    const bad: number | null = e.detail.applied_at_ms;
    void bad;
  });

  const time = document.createElement('vsil-time-controls');
  // @ts-expect-error stepMs rejects boolean
  time.stepMs = false;

  const tl = document.createElement('vehicle-sil-timeline');
  // @ts-expect-error compact requires boolean
  tl.compact = 'yes';
  // @ts-expect-error lang requires string
  tl.lang = 123;
  // @ts-expect-error theme rejects unknown literal
  tl.theme = 'solarized';
  // @ts-expect-error variables requires string[] | null
  tl.variables = [42];
  tl.addEventListener('cursorchange', (e) => {
    // @ts-expect-error cursor is number | null, not string
    const bad: string = e.detail.cursor;
    void bad;
  });
}
