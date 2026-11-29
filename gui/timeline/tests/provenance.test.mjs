import assert from 'node:assert/strict';
import test from 'node:test';
import { callStackFrames, lineFile, lineTitle, stepFile, stepTitle } from '../src/format.ts';
import { setLanguage } from '../src/i18n.ts';
import { findNodes, makeSeries, model, reference, withMockDom } from './support.mjs';

test('provenance helpers resolve scenario case, step file/name/call_stack, and line file in EN and JA', () => {
  const data = JSON.parse(JSON.stringify(reference('fails_beside')));
  data.scenario.case = '上限直前';
  data.steps[1].file = 'templates/init.yaml';
  data.steps[1].name = '通信確立';
  data.steps[1].call_stack = [
    {
      file: 'scenarios/load.yaml',
      line: 22,
      name: '初期化',
      params: { timeout_ms: 50, mode: 'auto' },
    },
  ];
  data.lines[1].file = 'templates/init.yaml';

  const m = model(data);
  assert.equal(m.caseName, '上限直前');
  assert.equal(m.failure.file, 'templates/init.yaml');
  assert.equal(m.failure.name, '通信確立');
  assert.equal(m.failure.callStack.length, 1);
  assert.equal(stepFile(m.steps[1], m.tl.scenario.file), 'templates/init.yaml');
  assert.equal(stepFile(m.steps[0], m.tl.scenario.file), m.tl.scenario.file);
  assert.equal(lineFile(m.lines[1], m.tl.scenario.file), 'templates/init.yaml');
  assert.equal(lineFile(m.lines[0], m.tl.scenario.file), m.tl.scenario.file);

  assert.match(
    stepTitle(m.steps[1], m.tl.scenario.file),
    new RegExp(`templates/init\\.yaml line ${m.steps[1].line}`),
  );
  assert.match(stepTitle(m.steps[0], m.tl.scenario.file), /^Step 1 \(set, line \d+\): /);
  assert.match(lineTitle(m.lines[1], m.tl.scenario.file), /templates\/init\.yaml line /);
  assert.doesNotMatch(lineTitle(m.lines[0], m.tl.scenario.file), /templates\/init\.yaml/);
  assert.deepEqual(callStackFrames(m.steps[1].call_stack, m.tl.scenario.file), [
    'line 22 of scenarios/load.yaml · 初期化 · timeout_ms = 50, mode = auto',
  ]);

  setLanguage('ja');
  try {
    assert.match(
      stepTitle(m.steps[1], m.tl.scenario.file),
      new RegExp(`templates/init\\.yaml ${m.steps[1].line} 行`),
    );
    assert.match(lineTitle(m.lines[1], m.tl.scenario.file), /templates\/init\.yaml .* 行/);
    assert.deepEqual(callStackFrames(m.steps[1].call_stack, m.tl.scenario.file), [
      'scenarios/load.yaml の 22 行 · 初期化 · timeout_ms = 50, mode = auto',
    ]);
  } finally {
    setLanguage('en');
  }
});

test('provenance helpers guard empty or absent case, file, name, and call_stack', () => {
  const data = JSON.parse(JSON.stringify(reference('fails_beside')));
  data.scenario.case = '';
  data.steps[0].file = '';
  data.steps[0].name = '';
  data.steps[0].call_stack = [];
  data.lines[0].file = '';

  const m = model(data);
  assert.equal(m.caseName, null);
  assert.equal(stepFile(m.steps[0], m.tl.scenario.file), m.tl.scenario.file);
  assert.equal(lineFile(m.lines[0], m.tl.scenario.file), m.tl.scenario.file);
  assert.deepEqual(callStackFrames(m.steps[0].call_stack, m.tl.scenario.file), []);
  assert.deepEqual(callStackFrames(undefined, m.tl.scenario.file), []);
});

test('callStackFrames formats nested multi-frame call stacks from outermost to immediate', () => {
  const stack = [
    {
      file: 'scenarios/load.yaml',
      line: 12,
      name: 'outer call',
      params: { target_ms: 500 },
    },
    {
      file: 'scenarios/templates/outer.yaml',
      line: 8,
      name: 'inner call',
      params: { mode: 'auto', flag: true },
    },
  ];
  assert.deepEqual(callStackFrames(stack, 'scenarios/load.yaml'), [
    'line 12 of scenarios/load.yaml · outer call · target_ms = 500',
    'line 8 of scenarios/templates/outer.yaml · inner call · mode = auto, flag = true',
  ]);
  setLanguage('ja');
  try {
    assert.deepEqual(callStackFrames(stack, 'scenarios/load.yaml'), [
      'scenarios/load.yaml の 12 行 · outer call · target_ms = 500',
      'scenarios/templates/outer.yaml の 8 行 · inner call · mode = auto, flag = true',
    ]);
  } finally {
    setLanguage('en');
  }
});

test('stepTitle, lineTitle, and callStackFrames handle line == null without "line null" or "line  of"', () => {
  const stepNoLine = {
    index: 1,
    file: 'templates/a.yaml',
    line: null,
    kind: 'set',
    status: 'failed',
  };
  const lineNoLine = { file: 'templates/a.yaml', line: null, step: 1, kind: 'set', text: 'x = 1' };
  const stackNoLine = [{ file: 'templates/a.yaml', line: null, name: 'Outer', params: { k: 1 } }];

  assert.equal(stepTitle(stepNoLine, 'main.yaml'), 'Step 1 (set, templates/a.yaml): failed');
  assert.equal(stepTitle({ ...stepNoLine, file: null }, 'main.yaml'), 'Step 1 (set): failed');
  assert.equal(lineTitle(lineNoLine, 'main.yaml'), 'x = 1 (step 1, templates/a.yaml)');
  assert.deepEqual(callStackFrames(stackNoLine, 'main.yaml'), ['templates/a.yaml · Outer · k = 1']);

  setLanguage('ja');
  try {
    assert.equal(stepTitle(stepNoLine, 'main.yaml'), '手順 1（set、templates/a.yaml）: 失敗');
    assert.equal(lineTitle(lineNoLine, 'main.yaml'), 'x = 1（手順 1、templates/a.yaml）');
    assert.deepEqual(callStackFrames(stackNoLine, 'main.yaml'), [
      'templates/a.yaml · Outer · k = 1',
    ]);
  } finally {
    setLanguage('en');
  }
});

test('DOM rendering handles non-string step.file, line == null, lines[].file, and escapes XSS payloads', async () => {
  await withMockDom(async ({ Element }) => {
    const el = new Element();
    const tl = JSON.parse(JSON.stringify(reference('fails_beside')));
    tl.scenario.case = '<script>window.__xss=1</script>';
    tl.steps[0].file = 123;
    tl.steps[0].line = null;
    tl.steps[0].name = '<script>window.__xss=2</script>Step1';
    tl.steps[0].status = 'failed';
    tl.steps[0].code = 'scenario-failed';
    tl.steps[0].call_stack = [
      {
        file: 'templates/<img src=x onerror="xss()">.yaml',
        line: null,
        name: 'Outer',
        params: { p: '<svg onload="xss()">' },
      },
    ];
    tl.steps[1].file = 'templates/sub.yaml';
    tl.steps[1].line = null;
    tl.steps[1].status = 'skipped';
    tl.lines[0].file = 'templates/sub.yaml';

    el.data = tl;
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));

    const shadow = el._shadow;
    const summaryText = shadow.getElementById('summary').textContent;
    assert.ok(summaryText.includes(tl.scenario.file), summaryText);
    assert.ok(!summaryText.includes('line null'), summaryText);
    assert.ok(!summaryText.includes('of 123'), summaryText);
    assert.ok(!summaryText.includes('line  of'), summaryText);
    assert.ok(summaryText.includes('<script>window.__xss=2</script>Step1'));

    const stepsTable = shadow.querySelectorAll('[data-testid=steps-table]')[0];
    const stepText = stepsTable.textContent;
    assert.ok(stepText.includes('templates/sub.yaml'));
    assert.ok(!stepText.includes('templates/sub.yaml:'));
    assert.ok(!stepText.includes(':null'));

    const titles = shadow.querySelectorAll('title').map((n) => n.textContent);
    assert.ok(titles.some((txt) => txt.includes('templates/sub.yaml')));
    assert.ok(!titles.some((txt) => txt.includes('line null')));
  });
});

test('element DOM escapes XSS in scenario.case facts, multiline step.name, and multi-frame call_stack with empty params', async () => {
  await withMockDom(async ({ Element }) => {
    const el = new Element();
    const tl = JSON.parse(JSON.stringify(reference('fails_beside')));
    tl.scenario.case = '<b>case&xss</b><script>alert(1)</script>';
    tl.steps[0].name = 'Line1\n<img src=x onerror="alert(2)">';
    tl.steps[0].file = 'templates/inner.yaml';
    tl.steps[0].line = 7;
    tl.steps[0].status = 'failed';
    tl.steps[0].code = 'scenario-failed';
    tl.steps[0].call_stack = [
      { file: 'scenarios/main.yaml', line: 4, name: 'Outer <script>x</script>', params: {} },
      { file: 'templates/mid.yaml', line: 9, name: null, params: { key: '<svg onload=1>' } },
    ];

    el.data = tl;
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));

    const shadow = el._shadow;
    // No raw <script> or <img> elements were ever constructed in the shadow DOM (and innerHTML throws).
    assert.equal(shadow.querySelectorAll('script').length, 0);
    assert.equal(shadow.querySelectorAll('img').length, 0);
    // #facts renders the escaped case text verbatim.
    const factsText = shadow.getElementById('facts').textContent;
    assert.ok(factsText.includes('<b>case&xss</b><script>alert(1)</script>'), factsText);
    // Step name and multi-frame call_stack (including empty params: {}) render as safe text.
    const stepsText = shadow.querySelectorAll('[data-testid=steps-table]')[0].textContent;
    assert.ok(stepsText.includes('Line1\n<img src=x onerror="alert(2)">'), stepsText);
    assert.ok(
      stepsText.includes('line 4 of scenarios/main.yaml · Outer <script>x</script>'),
      stepsText,
    );
    assert.ok(stepsText.includes('line 9 of templates/mid.yaml · key = <svg onload=1>'), stepsText);
    assert.ok(!stepsText.includes('()'), stepsText);
  });
});

test('nested template 2nd-condition failure renders distinct failed_line and paren-filename call_stack', async () => {
  await withMockDom(async ({ Element: MockElement }) => {
    const tl = {
      vehicle_sil_timeline: 1,
      vehicle_sil: '0.6.0',
      stage: 'run',
      file: 'simulation.yaml',
      variant: null,
      params: [],
      time_step_ms: 10,
      scenario: {
        file: 'scenarios/test (cold).yaml',
        name: 'cold check',
        status: 'failed',
        over_at_ms: 20,
        recorded_to_ms: 20,
        end_ms: null,
      },
      variables: [
        {
          name: 'Body.body.speed',
          participant: 'Body',
          type: 'integer',
          causality: 'output',
          unit: 'rpm',
          min: 0,
          max: 5000,
          values: null,
          written: false,
          watched: true,
          recorded: true,
        },
      ],
      steps: [
        {
          index: 2,
          file: 'scenarios/templates/inner.yaml',
          line: 5,
          failed_line: 9,
          kind: 'expect',
          name: 'check pair',
          text: 'expect Body.level eq 5; Body.body.speed ge 999',
          status: 'failed',
          start_ms: 20,
          at_ms: 20,
          end_ms: null,
          code: 'scenario-failed',
          message: 'Body.body.speed ge 999 (line 9), but it was 0 (its sample of 20 ms)',
          call_stack: [
            {
              file: 'scenarios/test (cold).yaml',
              line: 4,
              name: 'call outer',
              params: { target: 999 },
            },
            {
              file: 'scenarios/templates/outer (stage 1).yaml',
              line: 5,
              name: 'call inner',
              params: { min_speed: 999 },
            },
          ],
          lines: [],
          watch: {
            mode: 'at',
            from_ms: 20,
            to_ms: null,
            conditions: [
              { variable: 'Body.body.speed', compare: [{ op: 'ge', value: 999, tolerance: null }] },
            ],
          },
          failed: {
            at_ms: 20,
            code: 'scenario-failed',
            conditions: [{ condition: 0, value: 0, sample_ms: 20 }],
            writes: [],
            write: null,
          },
        },
      ],
      series: [
        makeSeries(
          'Body.body.speed',
          'sampled',
          [
            [0, 0],
            [20, 0],
          ],
          { last_ms: 20 },
        ),
      ],
      lines: [],
      findings: [],
      limits: { points_per_series: 100000, dropped: [] },
    };

    const Element = MockElement;
    const el = new Element();
    el.data = tl;
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));
    const banner = el._shadow.querySelectorAll('[data-testid=failure]')[0];
    assert.ok(banner, 'failure banner should render');
    const bannerText = banner.textContent;
    assert.ok(
      bannerText.includes('line 9 of scenarios/templates/inner.yaml') ||
        bannerText.includes('scenarios/templates/inner.yaml:9'),
      `expected failed_line 9 in banner, got: ${bannerText}`,
    );
    assert.ok(
      !bannerText.includes('line 5 of scenarios/templates/inner.yaml') &&
        !bannerText.includes('scenarios/templates/inner.yaml:5'),
      `banner should not show step line 5 when failed_line is 9: ${bannerText}`,
    );
    const stackEl = el._shadow.querySelectorAll('[data-testid=failure-call-stack]')[0];
    assert.ok(stackEl, 'failure call_stack should render');
    const stackText = stackEl.textContent;
    assert.ok(
      stackText.includes('line 4 of scenarios/test (cold).yaml'),
      `expected untruncated root paren filename: ${stackText}`,
    );
    assert.ok(
      stackText.includes('line 5 of scenarios/templates/outer (stage 1).yaml'),
      `expected untruncated outer paren filename: ${stackText}`,
    );

    const stepRow = findNodes(
      el._shadow.getElementById('tables'),
      (n) => n.tagName === 'tr' && n.attrs['data-step'] === '2',
    )[0];
    assert.ok(stepRow, 'step table row 2 should render');
    assert.ok(
      stepRow.textContent.includes('scenarios/templates/inner.yaml:9'),
      `expected failed_line 9 in step table row, got: ${stepRow.textContent}`,
    );
  });
});
