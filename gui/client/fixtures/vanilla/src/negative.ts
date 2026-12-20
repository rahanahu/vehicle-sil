import { connect, createFront } from '@vehicle-sil/gui-client';
import type { Front } from '@vehicle-sil/gui-client';
import { createFrontWithTransport, parseServerUrl } from '@vehicle-sil/gui-client/low';
import type {
  HttpTransport,
  SocketFactory,
  // @ts-expect-error UrlLike was removed from @vehicle-sil/gui-client/low
  UrlLike,
} from '@vehicle-sil/gui-client/low';
import '@vehicle-sil/gui-client/elements';
import '@vehicle-sil/gui-client/timeline';

export function checkVanillaRootNegative(
  front: Front,
  http: HttpTransport,
  socket: SocketFactory,
): void {
  // @ts-expect-error Front.low was removed in favor of getLowClient(front) in ./low
  const badLow = front.low;
  void badLow;
  // @ts-expect-error root connect() rejects http transport injection
  void connect({ baseUrl: 'http://127.0.0.1:8765/', http });
  // @ts-expect-error root connect() rejects socket transport injection
  void connect({ baseUrl: 'http://127.0.0.1:8765/', socket });
  // @ts-expect-error root createFront() rejects http transport injection
  void createFront({ baseUrl: 'http://127.0.0.1:8765/', http });
  // @ts-expect-error root createFront() rejects socket transport injection
  void createFront({ baseUrl: 'http://127.0.0.1:8765/', socket });
  const badUrlObj = new URL('http://127.0.0.1:8765/#token=abc');
  const badHrefObj = { href: 'http://127.0.0.1:8765/#token=abc' };
  // @ts-expect-error parseServerUrl accepts string only, not URL instances
  void parseServerUrl(badUrlObj);
  // @ts-expect-error parseServerUrl accepts string only, not { href } objects
  void parseServerUrl(badHrefObj);
  // @ts-expect-error connect rejects URL instances
  void connect(badUrlObj);
  // @ts-expect-error createFront rejects URL instances
  void createFront(badUrlObj);
  // @ts-expect-error createFrontWithTransport rejects URL instances
  void createFrontWithTransport(badUrlObj);
  // @ts-expect-error connect rejects { href } objects
  void connect(badHrefObj);
  // @ts-expect-error createFront rejects { href } objects
  void createFront(badHrefObj);
  // @ts-expect-error createFrontWithTransport rejects { href } objects
  void createFrontWithTransport(badHrefObj);
  type _RemovedUrlLike = UrlLike;
  void (0 as unknown as _RemovedUrlLike);
}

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
