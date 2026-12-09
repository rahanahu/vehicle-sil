import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildTimelineEsm } from '../build.mjs';
import { COMPACT_NUMBER_HEIGHT, LANE_NUMBER_HEIGHT } from '../src/types.ts';
import {
  REPO_ROOT,
  TIMELINE_DIR,
  makeDynamicTimeline,
  makeSeries,
  withMockDom,
} from './support.mjs';

const fromWeb = createRequire(path.join(REPO_ROOT, 'gui', 'web', 'package.json'));

/**
 * Wraps a mock element instance so `setAttribute` and `removeAttribute` invoke
 * `attributeChangedCallback` synchronously for observed attributes, matching browser CE semantics.
 */
function wireObservedAttributes(el, observed) {
  const observedSet = new Set(observed);
  const calls = [];
  const origSet = el.setAttribute.bind(el);
  const origRemove = el.removeAttribute.bind(el);
  const origCallback = el.attributeChangedCallback.bind(el);

  el.attributeChangedCallback = (name, before, after) => {
    calls.push([name, before, after]);
    assert.ok(calls.length < 50, `attributeChangedCallback loop detected on ${name}`);
    return origCallback(name, before, after);
  };

  el.setAttribute = (name, value) => {
    const before = el.getAttribute(name);
    const next = String(value);
    origSet(name, next);
    if (observedSet.has(name)) {
      el.attributeChangedCallback(name, before, next);
    }
  };

  el.removeAttribute = (name) => {
    const had = el.hasAttribute(name);
    const before = el.getAttribute(name);
    origRemove(name);
    if (had && observedSet.has(name)) {
      el.attributeChangedCallback(name, before, null);
    }
  };

  return calls;
}

function makeSampleTimeline() {
  return makeDynamicTimeline({
    variables: [
      {
        name: 'Engine.speed',
        participant: 'Engine',
        type: 'real',
        causality: 'output',
        unit: 'rpm',
        min: 0,
        max: 6000,
        items: [],
        ecu_step_ms: 10,
        written: false,
        watched: true,
      },
    ],
    steps: [
      {
        index: 1,
        line: 3,
        kind: 'expect',
        name: 'speed limit',
        text: 'expect Engine.speed le 2500',
        status: 'failed',
        start_ms: 0,
        at_ms: 80,
        end_ms: 100,
        code: 'scenario-failed',
        message: 'speed exceeded 2500',
        watch: {
          mode: 'during',
          from_ms: 0,
          to_ms: 100,
          conditions: [
            { variable: 'Engine.speed', compare: [{ op: 'le', value: 2500, tolerance: null }] },
          ],
        },
        failed: {
          at_ms: 80,
          code: 'scenario-failed',
          conditions: [{ condition: 0, value: 3100, sample_ms: 80 }],
          writes: [],
          write: null,
        },
      },
    ],
    scenario: {
      file: 'scenarios/overspeed.yaml',
      name: 'overspeed check',
      status: 'failed',
      over_at_ms: 80,
      end_ms: null,
    },
    recorded_to_ms: 100,
    series: [
      makeSeries(
        'Engine.speed',
        'sampled',
        [
          [0, 800],
          [50, 2000],
          [80, 3100],
        ],
        { last_ms: 100 },
      ),
    ],
    events: [
      { at_ms: 10, participant: 'Engine', level: 'info', text: 'idle stabilized' },
      { at_ms: 80, participant: 'Engine', level: 'error', text: 'overspeed fault latched' },
      { at_ms: 90, participant: 'Brake', level: 'warning', text: 'torque intervention' },
    ],
    can_frames: [
      {
        at_ms: 20,
        network: 'can0',
        id: 0x18fef100,
        extended: true,
        dlc: 8,
        data: '1122334455667788',
      },
      {
        at_ms: 60,
        network: 'can1',
        id: 0x18ea0b21,
        extended: true,
        dlc: 3,
        data: '00ee00',
      },
      {
        at_ms: 95,
        network: 'can0',
        id: 0x123,
        extended: false,
        dlc: 4,
        data: 'deadbeef',
      },
    ],
  });
}

test('TL-1: compact="false" removes attribute, prevents inversion, toggles cleanly, and redraws lane height', async () => {
  await withMockDom(async ({ Element }) => {
    assert.ok(Element.observedAttributes.includes('compact'));
    assert.ok(Element.observedAttributes.includes('lang'));

    const el = new Element();
    const calls = wireObservedAttributes(el, Element.observedAttributes);
    el.data = makeSampleTimeline();
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));

    const firstLaneHeight = () => {
      const svg = el._shadow
        .querySelectorAll('svg')
        .find((node) => node.getAttribute('aria-label')?.startsWith('Engine.speed:'));
      return svg ? Number(svg.getAttribute('height')) : null;
    };

    // Fresh element: compact is false and attribute is absent.
    assert.equal(el.compact, false);
    assert.equal(el.hasAttribute('compact'), false);
    const normalHeight = firstLaneHeight();
    assert.equal(normalHeight, LANE_NUMBER_HEIGHT);

    // Setting compact="false" on a fresh element removes the attribute without looping.
    calls.length = 0;
    el.setAttribute('compact', 'false');
    assert.equal(el.hasAttribute('compact'), false);
    assert.equal(el.compact, false);
    assert.deepEqual(calls, [
      ['compact', null, 'false'],
      ['compact', 'false', null],
    ]);

    // Case-insensitive compact="FALSE" also removes the attribute and keeps compact false.
    calls.length = 0;
    el.setAttribute('compact', 'FALSE');
    assert.equal(el.hasAttribute('compact'), false);
    assert.equal(el.compact, false);
    assert.deepEqual(calls, [
      ['compact', null, 'FALSE'],
      ['compact', 'FALSE', null],
    ]);

    // Setting compact="" enables compact mode and shrinks the rendered lane height.
    calls.length = 0;
    el.setAttribute('compact', '');
    assert.equal(el.hasAttribute('compact'), true);
    assert.equal(el.compact, true);
    await new Promise((r) => Promise.resolve().then(r));
    const compactHeight = firstLaneHeight();
    assert.equal(compactHeight, COMPACT_NUMBER_HEIGHT);

    // Toggling from compact="" to compact="false" removes the attribute and restores normal lane height.
    calls.length = 0;
    el.setAttribute('compact', 'false');
    assert.equal(el.hasAttribute('compact'), false);
    assert.equal(el.compact, false);
    assert.deepEqual(calls, [
      ['compact', '', 'false'],
      ['compact', 'false', null],
    ]);
    await new Promise((r) => Promise.resolve().then(r));
    assert.equal(firstLaneHeight(), normalHeight);

    // JS property setter/getter stay synchronized with attribute presence.
    el.compact = true;
    assert.equal(el.compact, true);
    assert.equal(el.hasAttribute('compact'), true);
    await new Promise((r) => Promise.resolve().then(r));
    assert.equal(firstLaneHeight(), compactHeight);

    el.compact = false;
    assert.equal(el.compact, false);
    assert.equal(el.hasAttribute('compact'), false);
    await new Promise((r) => Promise.resolve().then(r));
    assert.equal(firstLaneHeight(), normalHeight);

    // Even if raw attribute is still "false"/"FALSE" (e.g., before upgrade callback), getter returns false.
    const unupgraded = new Element();
    unupgraded.attrs.compact = 'false';
    assert.equal(unupgraded.compact, false);
    unupgraded.attrs.compact = 'FALSE';
    assert.equal(unupgraded.compact, false);
    unupgraded.attrs.compact = '';
    assert.equal(unupgraded.compact, true);
  });
});

test('TL-2: built ESM bundle imports in DOM-less Node and exports working analysis APIs plus globalThis', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsil-timeline-esm-'));
  try {
    const mjsPath = path.join(tmpDir, 'vehicle-sil-timeline.mjs');
    const samplePath = path.join(tmpDir, 'sample.timeline.json');
    await buildTimelineEsm(mjsPath);
    fs.writeFileSync(samplePath, JSON.stringify(makeSampleTimeline()));

    const script = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import {
        TIMELINE_MESSAGES,
        buildModel,
        decodeJ1939Id,
        diffTimelines,
        earliestDivergenceMs,
        filterCanFrames,
        filterEcuEvents,
        isFaultActiveAt,
        isWallClockVariable,
        modelMetadata,
        readFaults,
        readTimeline,
        valueAt,
        WALL_CLOCK_VARIABLES,
      } from ${JSON.stringify(pathToFileURL(mjsPath).href)};

      assert.equal(typeof document, 'undefined');
      assert.equal(typeof customElements, 'undefined');

      // globalThis compatibility stays intact.
      assert.equal(globalThis.VehicleSilTimeline?.readTimeline, readTimeline);
      assert.equal(globalThis.VehicleSilTimeline?.readFaults, readFaults);
      assert.equal(globalThis.VehicleSilTimeline?.buildModel, buildModel);
      assert.equal(globalThis.VehicleSilTimeline?.isFaultActiveAt, isFaultActiveAt);
      assert.equal(globalThis.VehicleSilTimeline?.diffTimelines, diffTimelines);
      assert.equal(globalThis.VehicleSilTimeline?.earliestDivergenceMs, earliestDivergenceMs);
      assert.equal(globalThis.VehicleSilTimeline?.isWallClockVariable, isWallClockVariable);
      assert.equal(globalThis.VehicleSilTimeline?.WALL_CLOCK_VARIABLES, WALL_CLOCK_VARIABLES);
      assert.equal(globalThis.VehicleSilTimelineMessages, TIMELINE_MESSAGES);
      assert.equal(typeof TIMELINE_MESSAGES.en['page.title'], 'string');
      assert.equal(typeof TIMELINE_MESSAGES.ja['page.title'], 'string');

      // Invalid input returns localized error.
      const bad = readTimeline('{', 'broken.json');
      assert.equal(bad.timeline, undefined);
      assert.match(bad.error, /broken\\.json/);

      // Full headless pipeline: readTimeline -> buildModel -> modelMetadata -> valueAt.
      const rawText = fs.readFileSync(${JSON.stringify(samplePath)}, 'utf8');
      const parsed = readTimeline(rawText, 'sample.timeline.json');
      assert.equal(parsed.error, undefined);
      const model = buildModel(parsed.timeline);
      assert.equal(model.status, 'failed');
      assert.equal(model.failure?.at, 80);

      const meta = modelMetadata(model, 'sample.timeline.json');
      assert.equal(meta.file, 'sample.timeline.json');
      assert.equal(meta.scenario, 'overspeed check');
      assert.equal(meta.status, 'failed');
      assert.equal(meta.stepCount, 1);
      assert.equal(meta.eventCount, 3);
      assert.equal(meta.canFrameCount, 3);
      assert.equal(meta.failure?.at, 80);

      const speedVar = model.byName.get('Engine.speed');
      assert.ok(speedVar?.sampled);
      assert.deepEqual(valueAt(speedVar.sampled, 60, model.recordedTo), { value: 2000 });
      assert.deepEqual(valueAt(speedVar.sampled, 85, model.recordedTo), { value: 3100 });
      assert.equal(valueAt(speedVar.sampled, -1, model.recordedTo), null);
      assert.deepEqual(
        valueAt(speedVar.sampled, 60, model.recordedTo, { from: 55, before: 75, dropped: 2 }),
        { missing: true },
      );

      // J1939 decoding (PDU2 broadcast + PDU1 peer-to-peer + PDU1 global).
      const pdu2 = decodeJ1939Id(0x18fef100);
      assert.equal(pdu2.priority, 6);
      assert.equal(pdu2.pgn, 0xfef1);
      assert.equal(pdu2.pgnHex, '0xFEF1');
      assert.equal(pdu2.sa, 0x00);
      assert.equal(pdu2.da, null);
      assert.equal(pdu2.daHex, null);
      assert.equal(pdu2.daKind, 'none');
      assert.equal(pdu2.pdu1, false);

      const pdu1 = decodeJ1939Id(0x18ea0b21);
      assert.equal(pdu1.pgn, 0xea00);
      assert.equal(pdu1.da, 0x0b);
      assert.equal(pdu1.daHex, '0x0B');
      assert.equal(pdu1.daKind, 'specific');
      assert.equal(pdu1.sa, 0x21);
      assert.equal(pdu1.pdu1, true);

      const pdu1Global = decodeJ1939Id(0x18eeff00);
      assert.equal(pdu1Global.pgn, 0xee00);
      assert.equal(pdu1Global.da, 0xff);
      assert.equal(pdu1Global.daHex, '0xFF');
      assert.equal(pdu1Global.daKind, 'global');
      assert.equal(pdu1Global.pdu1, true);

      // CAN frame and ECU event filters (3-rule CAN ID prefix in raw mode, PGN/ID in j1939 mode).
      const filteredCan = filterCanFrames(model.canFrames, {
        network: 'can0',
        query: '18fef1',
        visibleOnly: true,
        view: [0, 50],
      });
      assert.equal(filteredCan.length, 1);
      assert.equal(filteredCan[0].id, 0x18fef100);
      assert.equal(
        filterCanFrames(model.canFrames, {
          network: 'can0',
          query: 'fef1',
          visibleOnly: true,
          view: [0, 50],
        }).length,
        0,
      );
      assert.equal(
        filterCanFrames(model.canFrames, {
          mode: 'j1939',
          network: 'can0',
          query: 'fef1',
          visibleOnly: true,
          view: [0, 50],
        }).length,
        1,
      );

      const filteredEvents = filterEcuEvents(model.events, {
        participant: 'Engine',
        level: 'error',
        query: 'overspeed',
        visibleOnly: true,
        view: [50, 90],
      });
      assert.equal(filteredEvents.length, 1);
      assert.equal(filteredEvents[0].atMs, 80);

      // Fault parser and active-interval predicate exports.
      const parsedFaults = readFaults([
        {
          index: 0,
          placement: 'can_bus_simulator',
          network: 'CAN1',
          participant: 'Brake',
          controller: 'CanCtrl0',
          direction: 'rx',
          requested_start_ms: 100,
          requested_end_ms: 200,
          effective_start_ms: 100,
          effective_end_ms: 200,
          end_reason: 'requested_end',
          drop_counts: { tx_canceled: 0, rx_suppressed: 3 },
          matched_controllers: 1,
        },
        {
          index: 1,
          placement: 'ecu_gate',
          network: 'CAN1',
          participant: 'Engine',
          direction: 'tx',
          requested_start_ms: 300,
          requested_end_ms: 300,
          effective_start_ms: 300,
          effective_end_ms: 300,
          end_reason: 'requested_end',
          drop_counts: { tx_canceled: 1, rx_suppressed: 0 },
          matched_controllers: 1,
        },
      ]);
      assert.equal(parsedFaults.length, 2);
      assert.equal(isFaultActiveAt(parsedFaults[0], 100), true);
      assert.equal(isFaultActiveAt(parsedFaults[0], 200), false);
      assert.equal(isFaultActiveAt(parsedFaults[1], 300), true);
      assert.equal(isFaultActiveAt(parsedFaults[1], 301), false);
    `;

    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: tmpDir,
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TL-1 & TL-2: vehicle-sil-timeline.d.ts type-checks standalone (nodenext & bundler) and matches src/index.ts', () => {
  const tsc = fromWeb.resolve('typescript/bin/tsc');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsil-timeline-dts-'));
  try {
    // Copy vehicle-sil-timeline.d.ts alone to prove zero relative imports.
    fs.copyFileSync(
      path.join(TIMELINE_DIR, 'vehicle-sil-timeline.d.ts'),
      path.join(tmpDir, 'vehicle-sil-timeline.d.ts'),
    );
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.writeFileSync(
      path.join(tmpDir, 'consumer.ts'),
      `
import {
  TIMELINE_MESSAGES,
  WALL_CLOCK_VARIABLES,
  buildModel,
  decodeJ1939Id,
  diffTimelines,
  earliestDivergenceMs,
  filterCanFrames,
  filterEcuEvents,
  isFaultActiveAt,
  isWallClockVariable,
  modelMetadata,
  readFaults,
  readTimeline,
  valueAt,
} from './vehicle-sil-timeline.js';
import type {
  CanFrameFilterOptions,
  EarliestDivergenceOptions,
  EcuEventFilterOptions,
  J1939Decoded,
  ReadTimelineResult,
  TimelineCanFrame,
  TimelineDiffOptions,
  TimelineDiffResult,
  TimelineDocument,
  TimelineDocumentCanEvidence,
  TimelineDocumentCanEvidenceSignal,
  TimelineEcuEvent,
  TimelineModel,
  TimelineScenarioFailureDiff,
  TimelineSeries,
  TimelineSeriesGap,
  TimelineStepCanEvidenceDiff,
  TimelineStepCanSignalDiff,
  TimelineStepConditionDiff,
  TimelineStepDiff,
  TimelineStepWriteDiff,
  TimelineValueAtResult,
  TimelineVariable,
  VehicleSilTimelineAttributes,
  VehicleSilTimelineCompareLoadDetail,
  VehicleSilTimelineElement,
  VehicleSilTimelineErrorDetail,
  VehicleSilTimelineFault,
  VehicleSilTimelineLoadDetail,
  VehicleSilTimelineMessages,
  VehicleSilTimelineOpenCanDetail,
  VehicleSilTimelinePart,
  VehicleSilTimelineProperties,
} from './vehicle-sil-timeline.js';

const parsed: ReadTimelineResult = readTimeline('{}', 'demo.timeline.json');
if (parsed.timeline) {
  const doc: TimelineDocument = parsed.timeline;
  const model: TimelineModel = buildModel(doc);
  const meta: VehicleSilTimelineLoadDetail = modelMetadata(model, 'demo.timeline.json');
  const firstVar: TimelineVariable | undefined = model.vars[0];
  const series: TimelineSeries | null | undefined = firstVar?.sampled;
  const gap: TimelineSeriesGap | undefined = firstVar?.gaps.sampled;
  const val: TimelineValueAtResult | null = valueAt(series, 10, model.recordedTo, gap);
  const j1939: J1939Decoded = decodeJ1939Id(0x18fef100);
  const daVal: number | null = j1939.da;
  const daHexVal: string | null = j1939.daHex;
  const daKindVal: 'specific' | 'global' | 'none' = j1939.daKind;
  const canOpts: CanFrameFilterOptions = {
    mode: 'j1939',
    network: 'can0',
    src: '0x00',
    destMode: 'specific',
    destAddr: '0x21',
    pgn: '0xFEF1',
    visibleOnly: true,
    view: model.domain,
  };
  const frames: TimelineCanFrame[] = filterCanFrames(model.canFrames, canOpts);
  void [daVal, daHexVal, daKindVal];
  const evOpts: EcuEventFilterOptions = { participant: 'Engine', level: 'error' };
  const events: TimelineEcuEvent[] = filterEcuEvents(model.events, evOpts);
  const msgs: VehicleSilTimelineMessages = TIMELINE_MESSAGES;

  const el: VehicleSilTimelineElement = document.createElement('vehicle-sil-timeline');
  el.data = doc;
  el.data = '{}';
  el.data = { vehicle_sil_timeline: 2 };
  el.data = null;
  el.compareSrc = '/api/timeline/before';
  el.compareSrc = null;
  el.compareSrc = undefined;
  const cmpSrcStr: string = el.compareSrc;
  el.compareFileName = 'before.timeline.json';
  el.compareFileName = null;
  el.compareFileName = undefined;
  const cmpFileStr: string = el.compareFileName;
  el.compareData = doc;
  el.compareData = null;
  el.divergenceAt = 42.5;
  el.divergenceAt = null;
  const loadedMain: TimelineDocument | null = el.loadedTimeline;
  const loadedCmp: TimelineDocument | null = el.loadedCompareTimeline;
  el.compact = false;
  el.messages = msgs;

  const attrsOk1: VehicleSilTimelineAttributes = {
    compact: true,
    lang: 'ja',
    'compare-src': '/api/timeline/b',
    'compare-file-name': 'b.json',
    'divergence-at': 25,
  };
  const attrsOk2: VehicleSilTimelineAttributes = { compact: '', lang: 'de-DE' };
  // @ts-expect-error compact HTML attribute does not accept boolean false
  const attrsBad: VehicleSilTimelineAttributes = { compact: false };
  const propsOk: VehicleSilTimelineProperties = {
    compact: false,
    lang: 'en',
    data: doc,
    compareData: doc,
    compareSrc: null,
    compareFileName: null,
    divergenceAt: 25,
  };
  const faultList: VehicleSilTimelineFault[] = readFaults(doc.faults);
  const faultActive: boolean = faultList.some((f) => isFaultActiveAt(f, 10));
  const metaFaults: VehicleSilTimelineFault[] | undefined = meta.faults;
  const faultPart: VehicleSilTimelinePart = 'faults';
  el.addEventListener('compareload', (ev) => {
    const detail: VehicleSilTimelineCompareLoadDetail = ev.detail;
    void detail.file;
  });
  el.addEventListener('compareerror', (ev) => {
    const detail: VehicleSilTimelineErrorDetail = ev.detail;
    void [detail.message, detail.status];
  });
  el.addEventListener('opencan', (ev) => {
    const detail: VehicleSilTimelineOpenCanDetail = ev.detail;
    void [detail.atMs, detail.fault.placement, detail.fault.dropCounts.txCanceled];
  });

  const diffOpts: TimelineDiffOptions = { atol: 1e-9, rtol: 0, excludeWallClock: true };
  const diffRes: TimelineDiffResult = diffTimelines(doc, doc, diffOpts);
  const divOpts: EarliestDivergenceOptions = { atol: 1e-9, rtol: 0 };
  const firstDiv: number | null = earliestDivergenceMs(diffRes, divOpts);
  const scFailDiff: TimelineScenarioFailureDiff | null = diffRes.scenarioFailureDiff;
  const firstStepDiff: TimelineStepDiff | undefined = diffRes.stepDiffs[0];
  const condDiff: TimelineStepConditionDiff | undefined = firstStepDiff?.conditionDiffs[0];
  const writeDiff: TimelineStepWriteDiff | undefined = firstStepDiff?.writeDiffs[0];
  const canEvDiff: TimelineStepCanEvidenceDiff | null | undefined = firstStepDiff?.canEvidenceDiff;
  const canSigDiff: TimelineStepCanSignalDiff | undefined = canEvDiff?.signalDiffs[0];
  const canEvDoc: TimelineDocumentCanEvidence | undefined = doc.steps[0]?.can_evidence;
  const canSigDoc: TimelineDocumentCanEvidenceSignal | undefined = canEvDoc?.signals[0];
  const wallVars: readonly ['peer.speed', 'peer.app_time_max_us'] = WALL_CLOCK_VARIABLES;
  const isWall: boolean = isWallClockVariable('Engine.peer.speed');

  void [meta, val, j1939, frames, events, attrsOk1, attrsOk2, attrsBad, propsOk, faultList, faultActive, metaFaults, faultPart, scFailDiff, condDiff, writeDiff, canSigDiff, canSigDoc, wallVars, isWall, cmpSrcStr, cmpFileStr, loadedMain, loadedCmp, firstDiv];
}
`,
    );

    const base = {
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      target: 'ES2022',
      lib: ['ES2022', 'DOM'],
      types: [],
    };
    for (const [mode, settings] of [
      ['nodenext', { module: 'nodenext', moduleResolution: 'nodenext' }],
      ['bundler', { module: 'preserve', moduleResolution: 'bundler' }],
    ]) {
      const cfg = path.join(tmpDir, `tsconfig.${mode}.json`);
      fs.writeFileSync(
        cfg,
        JSON.stringify({
          compilerOptions: { ...base, ...settings },
          files: ['consumer.ts'],
        }),
      );
      execFileSync(process.execPath, [tsc, '-p', cfg], {
        cwd: tmpDir,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    }

    // Verify src/index.ts runtime exports structurally match vehicle-sil-timeline.d.ts declarations.
    const indexPath = path.join(TIMELINE_DIR, 'src', 'index.ts');
    const dtsPath = path.join(TIMELINE_DIR, 'vehicle-sil-timeline.d.ts');
    const compatFile = path.join(tmpDir, 'compat.ts');
    fs.writeFileSync(
      compatFile,
      `
import type * as Impl from ${JSON.stringify(indexPath)};
import type * as Dts from ${JSON.stringify(dtsPath)};

declare const impl: typeof Impl;
const check: {
  TIMELINE_MESSAGES: typeof Dts.TIMELINE_MESSAGES;
  readTimeline: typeof Dts.readTimeline;
  readFaults: typeof Dts.readFaults;
  buildModel: typeof Dts.buildModel;
  modelMetadata: typeof Dts.modelMetadata;
  valueAt: typeof Dts.valueAt;
  isFaultActiveAt: typeof Dts.isFaultActiveAt;
  decodeJ1939Id: typeof Dts.decodeJ1939Id;
  filterCanFrames: typeof Dts.filterCanFrames;
  filterEcuEvents: typeof Dts.filterEcuEvents;
  WALL_CLOCK_VARIABLES: typeof Dts.WALL_CLOCK_VARIABLES;
  isWallClockVariable: typeof Dts.isWallClockVariable;
  diffTimelines: typeof Dts.diffTimelines;
  earliestDivergenceMs: typeof Dts.earliestDivergenceMs;
} = impl;
void check;
`,
    );
    const compatCfg = path.join(tmpDir, 'tsconfig.compat.json');
    fs.writeFileSync(
      compatCfg,
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          target: 'ES2022',
          module: 'preserve',
          moduleResolution: 'bundler',
          lib: ['ES2022', 'DOM', 'DOM.Iterable'],
          allowImportingTsExtensions: true,
          types: [],
        },
        files: [compatFile],
      }),
    );
    execFileSync(process.execPath, [tsc, '-p', compatCfg], {
      cwd: tmpDir,
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
