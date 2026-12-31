import assert from 'node:assert/strict';
import test from 'node:test';
import { activeBandSlice, expectedAt, numericSliceDelta, sliceMatchesValue } from '../src/bands.ts';
import { text as i18nText } from '../src/i18n.ts';
import { valueAt } from '../src/layout.ts';
import {
  findNodes,
  flush,
  makeDynamicTimeline,
  makeSeries,
  makeStep,
  model,
  mount,
  reference,
  withMockDom,
} from './support.mjs';

test('expectedAt evaluates static, dynamic, once, and discrete expectations with EN/JA readouts and signed deltas', () => {
  const m = model(reference('fails_beside'));
  const speed = m.byName.get('Body.body.speed');
  const ja = (key, args) => i18nText('ja', key, args);

  // Outside band [50, 140]: no active expectation.
  assert.equal(expectedAt(speed, 25, valueAt(speed.sampled, 25, m.recordedTo)), null);

  // Inside band at 100 ms (actual <= 200): OK.
  const at100 = expectedAt(speed, 100, valueAt(speed.sampled, 100, m.recordedTo));
  assert.deepEqual(at100, { text: 'expected le 200 (OK)', status: 'ok' });
  assert.deepEqual(expectedAt(speed, 100, valueAt(speed.sampled, 100, m.recordedTo), ja), {
    text: '期待 le 200（OK）',
    status: 'ok',
  });

  // At failure 140 ms (actual 210 > 200): NG with +10 delta.
  const at140 = expectedAt(speed, 140, valueAt(speed.sampled, 140, m.recordedTo));
  assert.deepEqual(at140, { text: 'expected le 200 (NG, +10)', status: 'bad' });
  assert.deepEqual(expectedAt(speed, 140, valueAt(speed.sampled, 140, m.recordedTo), ja), {
    text: '期待 le 200（NG、+10）',
    status: 'bad',
  });

  // Dynamic near band resolves RHS value at cursor time and reports delta from allowed range.
  const dynTl = makeDynamicTimeline({
    steps: [
      makeStep({
        index: 1,
        line: 5,
        kind: 'expect',
        text: 'expect Dashboard.speed near Engine.speed (tolerance 10)',
        status: 'failed',
        start_ms: 0,
        at_ms: 40,
        end_ms: null,
        code: 'scenario-failed',
        message: 'mismatch',
        watch: {
          mode: 'always',
          from_ms: 0,
          to_ms: 100,
          conditions: [
            {
              variable: 'Dashboard.speed',
              compare: [{ op: 'near', value: null, variable: 'Engine.speed', tolerance: 10 }],
            },
          ],
        },
        failed: {
          at_ms: 40,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              value: 1650,
              sample_ms: 40,
              compared: [{ variable: 'Engine.speed', value: 1800, sample_ms: 30 }],
            },
          ],
          writes: [],
          write: null,
        },
      }),
    ],
    series: [
      makeSeries(
        'Engine.speed',
        'sampled',
        [
          [0, 1500],
          [30, 1800],
        ],
        { last_ms: 40 },
      ),
      makeSeries(
        'Dashboard.speed',
        'sampled',
        [
          [0, 1505],
          [30, 1650],
        ],
        { last_ms: 40 },
      ),
    ],
  });
  dynTl.scenario.status = 'failed';
  dynTl.recorded_to_ms = 40;
  const dm = model(dynTl);
  const dash = dm.byName.get('Dashboard.speed');
  assert.deepEqual(expectedAt(dash, 10, valueAt(dash.sampled, 10, dm.recordedTo)), {
    text: 'expected near 1500 ± 10 (OK)',
    status: 'ok',
  });
  assert.deepEqual(expectedAt(dash, 40, valueAt(dash.sampled, 40, dm.recordedTo)), {
    text: 'expected near 1800 ± 10 (NG, -140)',
    status: 'bad',
  });

  // Passing wait_until (once): pending/neutral before matching, ok when matched.
  const wm = model(reference('waits'));
  const wSpeed = wm.byName.get('Body.body.speed');
  const waitBand = wSpeed.bands.find((b) => b.step === 2);
  assert.ok(waitBand);
  const sl = activeBandSlice(waitBand, 0);
  assert.ok(sl && !sl.discrete);
  assert.equal(sliceMatchesValue(sl, 0), false);
  assert.equal(sliceMatchesValue(sl, 100), true);
  assert.equal(numericSliceDelta(sl, 80), -20);
  assert.equal(numericSliceDelta(sl, 120), null);
  assert.equal(expectedAt(wSpeed, 0, { value: 0 })?.status, 'neutral');
  assert.equal(expectedAt(wSpeed, 10, { value: 100 })?.status, 'ok');
});

test('waveform lanes render dashed expect bands, legible expect labels, NG diff callout badges, and hover expected-vs-actual comparison', async () => {
  await withMockDom(async ({ Element }) => {
    const el = await mount(Element, reference('fails_beside'));

    const shadow = el._shadow;
    // Legend shows expect dashed swatch on lanes that have watch bands.
    const expectKeys = shadow.querySelectorAll('.expect');
    assert.ok(expectKeys.length >= 1, 'legend includes expect key');

    // Numeric band draws expect label pill (outside .band-slice) and NG diff callout badge.
    const expectTags = shadow.querySelectorAll('.expect-tag');
    assert.ok(
      expectTags.some((tag) => tag.textContent.includes('expect le 200')),
      'numeric band renders legible expect le 200 label',
    );
    const ngBadges = shadow.querySelectorAll('[data-testid=ng-diff-badge]');
    assert.equal(ngBadges.length, 1);
    assert.equal(ngBadges[0].textContent, 'NG · Expected le 200 / Actual 210');

    // Moving cursor into the band populates hover-expect with OK at 100 ms and NG (+10) at 140 ms.
    el.cursor = 100;
    await flush();
    const hoverExpects100 = shadow.querySelectorAll('.hover-expect').filter((n) => !n.hidden);
    assert.ok(
      hoverExpects100.some(
        (n) => n.className.includes('ok') && n.textContent === 'expected le 200 (OK)',
      ),
      'hover readout shows OK comparison inside passing region',
    );

    el.cursor = 140;
    await flush();
    const hoverExpects140 = shadow.querySelectorAll('.hover-expect').filter((n) => !n.hidden);
    assert.ok(
      hoverExpects140.some(
        (n) => n.className.includes('bad') && n.textContent === 'expected le 200 (NG, +10)',
      ),
      'hover readout shows NG comparison with delta at failure',
    );

    // Switch to Japanese: expect label, NG diff badge, and hover readout localize cleanly.
    el.setAttribute('lang', 'ja');
    el.attributeChangedCallback('lang', null, 'ja');
    await flush();
    const ngBadgesJa = shadow.querySelectorAll('[data-testid=ng-diff-badge]');
    assert.equal(ngBadgesJa.length, 1);
    assert.equal(ngBadgesJa[0].textContent, 'NG · 期待 le 200 / 実測 210');
    assert.ok(
      shadow.querySelectorAll('.expect-tag').some((tag) => tag.textContent.includes('期待 le 200')),
    );
  });
});

test('dynamic near band renders dashed tolerance boundary lines and resolved NG diff callout badge', async () => {
  await withMockDom(async ({ Element }) => {
    const tl = makeDynamicTimeline({
      scenario: {
        file: 'scenarios/tracking.yaml',
        name: 'speed tracking',
        status: 'failed',
        over_at_ms: 40,
        end_ms: null,
      },
      recorded_to_ms: 40,
      steps: [
        makeStep({
          index: 1,
          line: 8,
          kind: 'expect',
          text: 'expect Dashboard.speed near Engine.speed (tolerance 10)',
          status: 'failed',
          start_ms: 0,
          at_ms: 40,
          end_ms: null,
          code: 'scenario-failed',
          message: 'mismatch',
          watch: {
            mode: 'always',
            from_ms: 0,
            to_ms: 100,
            conditions: [
              {
                variable: 'Dashboard.speed',
                compare: [{ op: 'near', value: null, variable: 'Engine.speed', tolerance: 10 }],
              },
            ],
          },
          failed: {
            at_ms: 40,
            code: 'scenario-failed',
            conditions: [
              {
                condition: 0,
                value: 1650,
                sample_ms: 40,
                compared: [{ variable: 'Engine.speed', value: 1800, sample_ms: 30 }],
              },
            ],
            writes: [],
            write: null,
          },
        }),
      ],
      series: [
        makeSeries(
          'Engine.speed',
          'sampled',
          [
            [0, 1650],
            [30, 1800],
          ],
          { last_ms: 40 },
        ),
        makeSeries('Dashboard.speed', 'sampled', [[0, 1650]], { last_ms: 40 }),
      ],
    });

    const el = await mount(Element, tl);
    el.resetView();

    const shadow = el._shadow;
    const boundLines = findNodes(
      shadow,
      (n) => n.tagName === 'line' && n.attrs.class === 'threshold-bound',
    );
    // 2 slices ([0,30] and [30,40]), each with upper + lower tolerance bound = 4 dashed bound lines.
    assert.equal(boundLines.length, 4);

    const ngBadges = shadow.querySelectorAll('[data-testid=ng-diff-badge]');
    assert.equal(ngBadges.length, 1);
    assert.equal(ngBadges[0].textContent, 'NG · Expected near 1800 ± 10 / Actual 1650');
  });
});

test('diamond step markers widen hit target, replace native <title>, and show zero-delay floating tooltip on hover/focus', async () => {
  await withMockDom(async ({ Element }) => {
    const tl = makeDynamicTimeline({
      scenario: {
        file: 'scenarios/brake_test.yaml',
        name: 'brake steps',
        status: 'failed',
        over_at_ms: 60,
        end_ms: null,
      },
      recorded_to_ms: 60,
      steps: [
        makeStep({
          index: 1,
          line: 12,
          kind: 'set',
          name: 'apply throttle',
          text: 'set Engine.speed = 1200',
          status: 'passed',
          start_ms: 10,
          at_ms: 10,
          end_ms: 10,
        }),
        makeStep({
          index: 2,
          line: 18,
          kind: 'expect',
          name: 'check <script>xss</script>',
          text: 'expect Dashboard.speed ge 1500',
          status: 'failed',
          start_ms: 60,
          at_ms: 60,
          end_ms: 60,
          code: 'scenario-failed',
          message: 'actual was 1200',
          watch: {
            mode: 'at',
            from_ms: 60,
            to_ms: null,
            conditions: [
              {
                variable: 'Dashboard.speed',
                compare: [{ op: 'ge', value: 1500, tolerance: null }],
              },
            ],
          },
          failed: {
            at_ms: 60,
            code: 'scenario-failed',
            conditions: [{ condition: 0, value: 1200, sample_ms: 60 }],
            writes: [],
            write: null,
          },
        }),
      ],
      series: [
        makeSeries('Engine.speed', 'sampled', [[0, 1200]], { last_ms: 60 }),
        makeSeries('Dashboard.speed', 'sampled', [[0, 1200]], { last_ms: 60 }),
      ],
    });

    const el = await mount(Element, tl);
    el.resetView();

    const shadow = el._shadow;
    const chart = shadow.getElementById('chart');
    const tooltip = shadow.getElementById('step-tooltip');
    assert.ok(tooltip, 'custom floating #step-tooltip exists');
    assert.equal(tooltip.hidden, true, 'tooltip starts hidden');

    // Both instantaneous steps are diamond markers with widened .marker-hit targets and NO native <title>.
    const pointSteps = shadow.querySelectorAll('[data-step-point]');
    assert.equal(pointSteps.length, 2);
    for (const g of pointSteps) {
      const hit = findNodes(g, (n) => n.tagName === 'rect' && n.attrs.class === 'marker-hit');
      assert.equal(hit.length, 1, 'diamond step has invisible hit rect');
      assert.ok(Number(hit[0].attrs.width) >= 24, `hit width=${hit[0].attrs.width} is widened`);
      assert.ok(Number(hit[0].attrs.height) >= 20, `hit height=${hit[0].attrs.height} is widened`);
      const titles = findNodes(g, (n) => n.tagName === 'title');
      assert.equal(titles.length, 0, 'diamond step does not rely on native SVG <title>');
    }

    // Hovering the widened hit rect of step 1 shows the floating tooltip immediately (0ms delay).
    const hit1 = findNodes(pointSteps[0], (n) => n.attrs.class === 'marker-hit')[0];
    chart.dispatchEvent({ type: 'pointermove', target: hit1, clientX: 120, pointerType: 'mouse' });
    assert.equal(tooltip.hidden, false, 'tooltip opens synchronously on pointermove');
    assert.equal(tooltip.querySelector('[data-testid=step-tooltip-time]').textContent, '10 ms');
    assert.equal(
      tooltip.querySelector('[data-testid=step-tooltip-action]').textContent,
      'set Engine.speed = 1200',
    );
    assert.match(tooltip.querySelector('[data-testid=step-tooltip-status]').textContent, /passed/);
    assert.match(
      tooltip.querySelector('[data-testid=step-tooltip-line]').textContent,
      /scenarios\/brake_test\.yaml · line 12/,
    );

    // Pin cursor and hover failed diamond step 2: tooltip still updates immediately and escapes XSS.
    el.pinCursor(10);
    const hit2 = findNodes(pointSteps[1], (n) => n.attrs.class === 'marker-hit')[0];
    chart.dispatchEvent({ type: 'pointermove', target: hit2, clientX: 500, pointerType: 'mouse' });
    assert.equal(tooltip.hidden, false, 'tooltip works while cursor is pinned');
    assert.equal(tooltip.querySelector('[data-testid=step-tooltip-time]').textContent, '60 ms');
    assert.equal(
      tooltip.querySelector('[data-testid=step-tooltip-action]').textContent,
      'expect Dashboard.speed ge 1500',
    );
    assert.match(tooltip.querySelector('[data-testid=step-tooltip-status]').textContent, /failed/);
    assert.match(tooltip.querySelector('[data-testid=step-tooltip-line]').textContent, /line 18/);
    assert.ok(tooltip.textContent.includes('actual was 1200'));
    assert.equal(shadow.querySelectorAll('script').length, 0, 'XSS in step.name is escaped');

    // Moving pointer to non-diamond plot area hides tooltip immediately.
    const axisSvg = shadow.querySelector('.lane-plot');
    chart.dispatchEvent({
      type: 'pointermove',
      target: axisSvg,
      clientX: 200,
      pointerType: 'mouse',
    });
    assert.equal(tooltip.hidden, true, 'tooltip hides when leaving diamond marker');

    // Keyboard focusin/focusout also shows/hides tooltip, and Japanese localizes status & line.
    el.setAttribute('lang', 'ja');
    el.attributeChangedCallback('lang', null, 'ja');
    await flush();
    const pointStepsJa = shadow.querySelectorAll('[data-step-point]');
    const tipJa = shadow.getElementById('step-tooltip');
    chart.dispatchEvent({ type: 'focusin', target: pointStepsJa[0] });
    assert.equal(tipJa.hidden, false);
    assert.match(tipJa.querySelector('[data-testid=step-tooltip-status]').textContent, /通った/);
    assert.match(tipJa.querySelector('[data-testid=step-tooltip-line]').textContent, /12 行/);
    chart.dispatchEvent({ type: 'focusout', target: pointStepsJa[0] });
    assert.equal(tipJa.hidden, true);
  });
});

test('B1: showStepTooltip resets --tip-x/--tip-y before measuring, hideStepTooltip removes them, and disconnectedCallback hides tooltip', async () => {
  await withMockDom(async ({ Element }) => {
    const tl = makeDynamicTimeline({
      recorded_to_ms: 100,
      steps: [
        makeStep({
          index: 1,
          line: 4,
          kind: 'set',
          name: 'mid step',
          text: 'set Engine.speed = 1000',
          status: 'passed',
          start_ms: 40,
          at_ms: 40,
          end_ms: 40,
        }),
        makeStep({
          index: 2,
          line: 8,
          kind: 'set',
          name: 'right-edge step',
          text: 'set Engine.speed = 2000',
          status: 'passed',
          start_ms: 95,
          at_ms: 95,
          end_ms: 95,
        }),
      ],
      series: [makeSeries('Engine.speed', 'sampled', [[0, 1000]], { last_ms: 100 })],
    });

    const el = await mount(Element, tl);
    el.resetView();

    const shadow = el._shadow;
    const chart = shadow.getElementById('chart');
    const tip = shadow.getElementById('step-tooltip');
    const pointSteps = shadow.querySelectorAll('[data-step-point]');
    const [g1, g2] = pointSteps;
    const marker1 = findNodes(g1, (n) => n.attrs.class === 'marker')[0];
    const marker2 = findNodes(g2, (n) => n.attrs.class === 'marker')[0];
    const hit1 = findNodes(g1, (n) => n.attrs.class === 'marker-hit')[0];
    const hit2 = findNodes(g2, (n) => n.attrs.class === 'marker-hit')[0];

    chart.clientWidth = 800;
    chart.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      right: 800,
      bottom: 300,
      width: 800,
      height: 300,
    });
    marker1.getBoundingClientRect = () => ({
      left: 300,
      top: 120,
      right: 312,
      bottom: 136,
      width: 12,
      height: 16,
    });
    marker2.getBoundingClientRect = () => ({
      left: 750,
      top: 120,
      right: 762,
      bottom: 136,
      width: 12,
      height: 16,
    });

    // Record --tip-x/--tip-y at measurement time; simulate browser shrink-to-fit if stale right-edge left remained.
    const measuredAt = [];
    Object.defineProperty(tip, 'offsetWidth', {
      configurable: true,
      get() {
        const curX = tip.style.getPropertyValue('--tip-x');
        const curY = tip.style.getPropertyValue('--tip-y');
        measuredAt.push({ x: curX, y: curY });
        return curX === '6px' ? 220 : 60;
      },
    });
    Object.defineProperty(tip, 'offsetHeight', {
      configurable: true,
      get() {
        return tip.style.getPropertyValue('--tip-x') === '6px' ? 64 : 180;
      },
    });

    // Hover right-edge diamond first: positions --tip-x near right edge (574px).
    chart.dispatchEvent({ type: 'pointermove', target: hit2, clientX: 756, pointerType: 'mouse' });
    assert.equal(tip.hidden, false);
    assert.deepEqual(measuredAt[0], { x: '6px', y: '4px' });
    assert.equal(tip.style.getPropertyValue('--tip-x'), '574px');

    // Immediately hover center diamond without hiding first: must reset to 6px/4px before measuring.
    chart.dispatchEvent({ type: 'pointermove', target: hit1, clientX: 306, pointerType: 'mouse' });
    assert.equal(tip.hidden, false);
    assert.deepEqual(measuredAt[1], { x: '6px', y: '4px' });
    assert.equal(tip.style.getPropertyValue('--tip-x'), '196px');
    assert.equal(tip.style.getPropertyValue('--tip-y'), '48px');

    // Leaving chart removes --tip-x/--tip-y via hideStepTooltip.
    chart.dispatchEvent({ type: 'pointerleave' });
    assert.equal(tip.hidden, true);
    assert.equal(tip.style.getPropertyValue('--tip-x'), '');
    assert.equal(tip.style.getPropertyValue('--tip-y'), '');

    // Re-open tooltip, then disconnect element: disconnectedCallback hides and clears coordinates.
    chart.dispatchEvent({ type: 'pointermove', target: hit1, clientX: 306, pointerType: 'mouse' });
    assert.equal(tip.hidden, false);
    el.disconnectedCallback();
    assert.equal(tip.hidden, true);
    assert.equal(tip.style.getPropertyValue('--tip-x'), '');
    assert.equal(tip.style.getPropertyValue('--tip-y'), '');
  });
});

test('B2: NG diff badge caps width to chosen side without crossing failure circle and coordinates with expect-tag', async () => {
  await withMockDom(async ({ Element }) => {
    const tl = makeDynamicTimeline({
      scenario: {
        file: 'scenarios/narrow_fail.yaml',
        name: 'narrow fail',
        status: 'failed',
        over_at_ms: 100,
        end_ms: null,
      },
      recorded_to_ms: 100,
      steps: [
        makeStep({
          index: 1,
          line: 10,
          kind: 'expect',
          text: 'expect Dashboard.speed near Engine.speed (tolerance 10)',
          status: 'failed',
          start_ms: 0,
          at_ms: 40,
          end_ms: null,
          code: 'scenario-failed',
          message: 'out of tolerance',
          watch: {
            mode: 'always',
            from_ms: 0,
            to_ms: 100,
            conditions: [
              {
                variable: 'Dashboard.speed',
                compare: [
                  { op: 'ge', value: 1490, tolerance: null },
                  { op: 'le', value: 1510, tolerance: null },
                  { op: 'near', value: null, variable: 'Engine.speed', tolerance: 10 },
                ],
              },
            ],
          },
          failed: {
            at_ms: 40,
            code: 'scenario-failed',
            conditions: [
              {
                condition: 0,
                value: 1650.12345,
                sample_ms: 40,
                compared: [{ variable: 'Engine.speed', value: 1500.5, sample_ms: 0 }],
              },
            ],
            writes: [],
            write: null,
          },
        }),
      ],
      series: [
        makeSeries('Engine.speed', 'sampled', [[0, 1500.5]], { last_ms: 100 }),
        makeSeries(
          'Dashboard.speed',
          'sampled',
          [
            [0, 1500],
            [40, 1650.12345],
          ],
          { last_ms: 100 },
        ),
      ],
    });

    for (const compact of [false, true]) {
      const el = new Element();
      if (compact) el.compact = true;
      el.data = tl;
      el.connectedCallback();
      await flush();
      const shadow = el._shadow;
      const chart = shadow.getElementById('chart');
      chart.clientWidth = compact ? 360 : 380;
      el.resetView();

      const svgs = findNodes(shadow, (n) => n.tagName === 'svg');
      const dashSvg = svgs.find(
        (svg) => findNodes(svg, (n) => n.attrs['data-testid'] === 'ng-diff-badge').length > 0,
      );
      assert.ok(dashSvg, 'found Dashboard.speed SVG with NG badge');
      const svgW = Number(dashSvg.attrs.width);
      const circle = findNodes(dashSvg, (n) => n.tagName === 'circle')[0];
      const cx = Number(circle.attrs.cx);
      const ngRect = findNodes(
        dashSvg,
        (n) => n.tagName === 'rect' && n.attrs.class === 'ng-diff-bg',
      )[0];
      const bx0 = Number(ngRect.attrs.x);
      const by0 = Number(ngRect.attrs.y);
      const bx1 = bx0 + Number(ngRect.attrs.width);
      const by1 = by0 + Number(ngRect.attrs.height);

      // Badge must stay strictly on one side of the failure circle and within [2, svgW - 2].
      assert.ok(bx0 >= 2 && bx1 <= svgW - 2, `NG badge [${bx0}, ${bx1}] within [2, ${svgW - 2}]`);
      assert.ok(
        bx0 >= cx + 9 || bx1 <= cx - 9,
        `NG badge [${bx0}, ${bx1}] must not cross or cover circle at cx=${cx}`,
      );

      // Every rendered .expect-tag must not overlap the .ng-diff-badge box.
      const tagRects = findNodes(
        dashSvg,
        (n) => n.tagName === 'rect' && n.attrs.class === 'expect-label-bg',
      );
      for (const tr of tagRects) {
        const tx0 = Number(tr.attrs.x);
        const ty0 = Number(tr.attrs.y);
        const tx1 = tx0 + Number(tr.attrs.width);
        const ty1 = ty0 + Number(tr.attrs.height);
        const overlaps = tx0 < bx1 && tx1 > bx0 && ty0 < by1 && ty1 > by0;
        assert.equal(
          overlaps,
          false,
          `expect-tag [${tx0},${ty0},${tx1},${ty1}] must not overlap NG badge [${bx0},${by0},${bx1},${by1}]`,
        );
      }
    }
  });
});

test('B3: BandSlice.atEnd prevents activeBandSlice from leaking past half-open ZOH gap, null-RHS, or empty-intersection transitions', () => {
  // 1. Dynamic slice ending at a sampled gap [40, 100): atEnd is false, activeBandSlice(40) is null.
  const gapTl = makeDynamicTimeline({
    steps: [
      makeStep({
        index: 1,
        line: 5,
        kind: 'expect',
        text: 'expect Dashboard.speed eq Engine.speed',
        status: 'passed',
        start_ms: 0,
        at_ms: 100,
        end_ms: 100,
        watch: {
          mode: 'always',
          from_ms: 0,
          to_ms: 100,
          conditions: [
            {
              variable: 'Dashboard.speed',
              compare: [{ op: 'eq', value: null, variable: 'Engine.speed', tolerance: null }],
            },
          ],
        },
      }),
    ],
    series: [
      makeSeries('Engine.speed', 'sampled', [[0, 1500]], { last_ms: 100 }),
      makeSeries('Dashboard.speed', 'sampled', [[0, 1500]], { last_ms: 100 }),
    ],
    limits: {
      points_per_series: 10000,
      points_total: 100000,
      dropped: [
        {
          variable: 'Engine.speed',
          source: 'sampled',
          dropped: 5,
          dropped_from_ms: 40,
          dropped_before_ms: 100,
        },
      ],
    },
  });
  const gm = model(gapTl);
  const gBand = gm.byName.get('Dashboard.speed').bands[0];
  assert.equal(gBand.slices.length, 1);
  assert.equal(gBand.slices[0].from, 0);
  assert.equal(gBand.slices[0].to, 40);
  assert.equal(gBand.slices[0].atEnd, false);
  assert.ok(activeBandSlice(gBand, 39), 'active inside [0, 40)');
  assert.equal(activeBandSlice(gBand, 40), null, 'half-open gap boundary returns null');

  // 2. Dynamic slice ending at null-RHS right at band.to = 50: atEnd is false, activeBandSlice(50) is null.
  const nullEndTl = makeDynamicTimeline({
    recorded_to_ms: 50,
    steps: [
      makeStep({
        index: 1,
        line: 5,
        kind: 'expect',
        text: 'expect Dashboard.speed eq Engine.speed',
        status: 'passed',
        start_ms: 0,
        at_ms: 50,
        end_ms: 50,
        watch: {
          mode: 'always',
          from_ms: 0,
          to_ms: 50,
          conditions: [
            {
              variable: 'Dashboard.speed',
              compare: [{ op: 'eq', value: null, variable: 'Engine.speed', tolerance: null }],
            },
          ],
        },
      }),
    ],
    series: [
      makeSeries(
        'Engine.speed',
        'sampled',
        [
          [0, 1500],
          [50, null],
        ],
        { last_ms: 50 },
      ),
      makeSeries('Dashboard.speed', 'sampled', [[0, 1500]], { last_ms: 50 }),
    ],
  });
  const nm = model(nullEndTl);
  const nBand = nm.byName.get('Dashboard.speed').bands[0];
  assert.equal(nBand.slices.length, 1);
  assert.equal(nBand.slices[0].atEnd, false);
  assert.equal(activeBandSlice(nBand, 50), null, 'null-RHS transition at band.to returns null');

  // 3. Dynamic slice ending at an empty-intersection transition at t=30: activeBandSlice(30) is null.
  const emptyTl = makeDynamicTimeline({
    recorded_to_ms: 60,
    steps: [
      makeStep({
        index: 1,
        line: 5,
        kind: 'expect',
        text: 'expect Dashboard.speed ge Engine.speed and le 20',
        status: 'passed',
        start_ms: 0,
        at_ms: 60,
        end_ms: 60,
        watch: {
          mode: 'always',
          from_ms: 0,
          to_ms: 60,
          conditions: [
            {
              variable: 'Dashboard.speed',
              compare: [
                { op: 'ge', value: null, variable: 'Engine.speed', tolerance: null },
                { op: 'le', value: 20, tolerance: null },
              ],
            },
          ],
        },
      }),
    ],
    series: [
      makeSeries(
        'Engine.speed',
        'sampled',
        [
          [0, 10],
          [30, 30],
        ],
        { last_ms: 60 },
      ),
      makeSeries('Dashboard.speed', 'sampled', [[0, 15]], { last_ms: 60 }),
    ],
  });
  const em = model(emptyTl);
  const eBand = em.byName.get('Dashboard.speed').bands[0];
  assert.equal(eBand.slices.length, 1);
  assert.equal(eBand.slices[0].to, 30);
  assert.equal(eBand.slices[0].atEnd, false);
  assert.equal(activeBandSlice(eBand, 30), null, 'empty-intersection boundary returns null');

  // 4. Static slice and dynamic slice covering band.to still have atEnd=true and match at band.to.
  const staticModel = model(reference('fails_beside'));
  const staticBand = staticModel.byName.get('Body.body.speed').bands[0];
  assert.equal(staticBand.slices[0].atEnd, true);
  assert.ok(activeBandSlice(staticBand, staticBand.to));
});

test('B4: expectedAt returns neutral (expectPending) when actual value is missing/dropped/pre-sample except at failed band.to', () => {
  // Passing band with missing/dropped/null actual must report neutral, never false NG.
  const passTl = makeDynamicTimeline({
    recorded_to_ms: 100,
    steps: [
      makeStep({
        index: 1,
        line: 5,
        kind: 'expect',
        text: 'expect Dashboard.speed le 200',
        status: 'passed',
        start_ms: 0,
        at_ms: 100,
        end_ms: 100,
        watch: {
          mode: 'always',
          from_ms: 0,
          to_ms: 100,
          conditions: [
            { variable: 'Dashboard.speed', compare: [{ op: 'le', value: 200, tolerance: null }] },
          ],
        },
      }),
    ],
    series: [makeSeries('Dashboard.speed', 'sampled', [[50, 150]], { last_ms: 100 })],
  });
  const pm = model(passTl);
  const pDash = pm.byName.get('Dashboard.speed');
  assert.deepEqual(expectedAt(pDash, 20, null), {
    text: 'expected le 200',
    status: 'neutral',
  });
  assert.deepEqual(expectedAt(pDash, 20, { missing: true }), {
    text: 'expected le 200',
    status: 'neutral',
  });
  assert.deepEqual(expectedAt(pDash, 100, { value: null }), {
    text: 'expected le 200',
    status: 'neutral',
  });

  // Failed band [50, 140]: missing actual BEFORE failure (at 100ms) is neutral; AT failure (140ms) is bad (NG).
  const fm = model(reference('fails_beside'));
  const fSpeed = fm.byName.get('Body.body.speed');
  assert.deepEqual(expectedAt(fSpeed, 100, { missing: true }), {
    text: 'expected le 200',
    status: 'neutral',
  });
  assert.deepEqual(expectedAt(fSpeed, 100, null), {
    text: 'expected le 200',
    status: 'neutral',
  });
  assert.deepEqual(expectedAt(fSpeed, 140, null), {
    text: 'expected le 200 (NG)',
    status: 'bad',
  });
});

test('B5: hover-readout balances flex shrink across name, value, and expect without starving value or overflowing', async () => {
  const { TIMELINE_STYLES } = await import('../src/styles.ts');
  assert.match(
    TIMELINE_STYLES,
    /#chart\[data-hover\] \.hover-readout\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*gap:\s*6px;/,
    'hover-readout lays out as single-line flex row',
  );
  assert.match(
    TIMELINE_STYLES,
    /\.hover-readout strong,\s*\.hover-readout \.hover-value,\s*\.hover-expect\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/,
    'name, value, and expect all allow shrinking to prevent gap overflow',
  );
  assert.match(
    TIMELINE_STYLES,
    /\.hover-readout strong\s*\{[^}]*flex:\s*0\s+4\s+auto;/,
    'variable name shrinks fastest',
  );
  assert.match(
    TIMELINE_STYLES,
    /\.hover-readout \.hover-value\s*\{[^}]*flex:\s*0\s+1\s+auto;/,
    'hover-value preserves readable width ahead of name and expect',
  );
  assert.match(
    TIMELINE_STYLES,
    /\.hover-expect\s*\{[^}]*flex:\s*0\s+2\s+auto;/,
    'hover-expect shrinks proportionally instead of flex: none starving hover-value',
  );
  assert.doesNotMatch(
    TIMELINE_STYLES,
    /\.hover-expect\s*\{[^}]*flex:\s*none;/,
    'hover-expect must not use flex: none',
  );

  await withMockDom(async ({ Element }) => {
    const el = await mount(Element, reference('fails_beside'));
    const shadow = el._shadow;

    const hoverReadouts = shadow.querySelectorAll('.hover-readout');
    assert.ok(hoverReadouts.length >= 1);
    for (const hr of hoverReadouts) {
      assert.ok(hr.querySelector('strong'), 'hover-readout contains strong name');
      assert.ok(hr.querySelector('.hover-value'), 'hover-readout contains .hover-value');
      assert.ok(hr.querySelector('.hover-expect'), 'hover-readout contains .hover-expect');
    }

    el.cursor = 140;
    await flush();
    assert.ok(
      shadow.querySelectorAll('.hover-value').some((n) => n.textContent.includes('210')),
      'hover-value populated at cursor',
    );
    const chart = shadow.getElementById('chart');
    const room = chart.style.getPropertyValue('--cursor-room');
    assert.match(room, /^\d+px$/, '--cursor-room is clamped to a non-negative integer pixel value');

    el.cursor = null;
    await flush();
    assert.ok(
      shadow.querySelectorAll('.hover-value').every((n) => n.textContent === ''),
      'hover-value cleared when cursor is removed',
    );
  });
});

test('discrete bool/enum lanes avoid colliding .expect-label and .state-label with .ng-diff-badge', async () => {
  const { estimateTextWidth } = await import('../src/layout.ts');
  await withMockDom(async ({ Element }) => {
    const tl = makeDynamicTimeline({
      scenario: {
        file: 'scenarios/discrete_fail.yaml',
        name: 'discrete fail',
        status: 'failed',
        over_at_ms: 100,
        end_ms: null,
      },
      recorded_to_ms: 100,
      variables: [
        { name: 'ADAS.aeb_engaged', participant: 'ADAS', type: 'bool', causality: 'output' },
        { name: 'ADAS.aeb_ref', participant: 'ADAS', type: 'bool', causality: 'output' },
        {
          name: 'Trans.gear_mode',
          participant: 'Trans',
          type: 'enum',
          causality: 'output',
          items: [
            { name: 'PARK', value: 0 },
            { name: 'DRIVE', value: 1 },
          ],
        },
      ],
      steps: [
        makeStep({
          index: 1,
          line: 9,
          kind: 'expect',
          text: 'expect discrete states',
          status: 'failed',
          start_ms: 0,
          at_ms: 10,
          end_ms: null,
          code: 'scenario-failed',
          message: 'discrete mismatch',
          watch: {
            mode: 'always',
            from_ms: 0,
            to_ms: 100,
            conditions: [
              {
                variable: 'ADAS.aeb_engaged',
                compare: [{ op: 'eq', value: null, variable: 'ADAS.aeb_ref', tolerance: null }],
              },
              {
                variable: 'Trans.gear_mode',
                compare: [{ op: 'eq', value: 1, tolerance: null }],
              },
            ],
          },
          failed: {
            at_ms: 10,
            code: 'scenario-failed',
            conditions: [
              {
                condition: 0,
                value: false,
                sample_ms: 10,
                compared: [{ variable: 'ADAS.aeb_ref', value: true, sample_ms: 0 }],
              },
              { condition: 1, value: 0, sample_ms: 10 },
            ],
            writes: [],
            write: null,
          },
        }),
      ],
      series: [
        makeSeries('ADAS.aeb_engaged', 'sampled', [[0, false]], { last_ms: 100 }),
        makeSeries('ADAS.aeb_ref', 'sampled', [[0, true]], { last_ms: 100 }),
        makeSeries('Trans.gear_mode', 'written', [[0, 0]], { applied: [true], last_ms: 100 }),
        makeSeries('Trans.gear_mode', 'sampled', [[0, 0]], { last_ms: 100 }),
      ],
    });

    for (const width of [800, 360]) {
      const el = await mount(Element, tl);
      const shadow = el._shadow;
      const chart = shadow.getElementById('chart');
      chart.clientWidth = width;
      el.resetView();

      const svgs = findNodes(shadow, (n) => n.tagName === 'svg').filter(
        (svg) => findNodes(svg, (n) => n.attrs['data-testid'] === 'ng-diff-badge').length > 0,
      );
      assert.equal(svgs.length, 2, `both discrete lanes render NG badges at width=${width}`);

      for (const svg of svgs) {
        const ngRect = findNodes(
          svg,
          (n) => n.tagName === 'rect' && n.attrs.class === 'ng-diff-bg',
        )[0];
        const bx0 = Number(ngRect.attrs.x);
        const by0 = Number(ngRect.attrs.y);
        const bx1 = bx0 + Number(ngRect.attrs.width);
        const by1 = by0 + Number(ngRect.attrs.height);

        const labels = findNodes(
          svg,
          (n) =>
            n.tagName === 'text' &&
            typeof n.attrs.class === 'string' &&
            (n.attrs.class.includes('expect-label') || n.attrs.class.includes('state-label')),
        );
        for (const lbl of labels) {
          const lx0 = Number(lbl.attrs.x);
          const baseY = Number(lbl.attrs.y);
          const lx1 = lx0 + estimateTextWidth(lbl.textContent);
          const ly0 = baseY - 10;
          const ly1 = baseY + 2;
          const overlaps = lx0 < bx1 && lx1 > bx0 && ly0 < by1 && ly1 > by0;
          assert.equal(
            overlaps,
            false,
            `width=${width} ${lbl.attrs.class} "${lbl.textContent}" [${lx0},${ly0},${lx1},${ly1}] must not collide with NG badge [${bx0},${by0},${bx1},${by1}]`,
          );
        }
      }
    }
  });
});

test('single-layer any: renders pass/fail step details, band labels, legend, and expectedAt OR semantics', async () => {
  const { readTimeline } = await import('../src/reader.ts');

  const makeAnyTl = (status, actual) =>
    makeDynamicTimeline({
      scenario: {
        file: 'scenarios/any.yaml',
        name: 'any test',
        status,
        over_at_ms: 30,
        end_ms: null,
        ...(status === 'failed' ? { failed_at_ms: 20 } : {}),
      },
      recorded_to_ms: 20,
      variables: [
        {
          name: 'Engine.speed',
          participant: 'Engine',
          type: 'real',
          causality: 'output',
          watched: true,
        },
        {
          name: 'Dashboard.speed',
          participant: 'Dashboard',
          type: 'real',
          causality: 'output',
          watched: true,
        },
      ],
      steps: [
        makeStep({
          index: 1,
          line: 4,
          kind: 'expect',
          text: 'expect any(Engine.speed lt 10 or Engine.speed gt 20)',
          status,
          start_ms: 20,
          at_ms: 20,
          end_ms: 20,
          code: status === 'failed' ? 'scenario-failed' : null,
          watch: {
            mode: 'at',
            combinator: 'any',
            from_ms: 20,
            to_ms: null,
            conditions: [
              { variable: 'Engine.speed', compare: [{ op: 'lt', value: 10, tolerance: null }] },
              { variable: 'Engine.speed', compare: [{ op: 'gt', value: 20, tolerance: null }] },
            ],
          },
          failure:
            status === 'failed'
              ? {
                  at_ms: 20,
                  code: 'scenario-failed',
                  conditions: [
                    {
                      condition: 0,
                      variable: 'Engine.speed',
                      expected: [{ op: 'lt', value: 10, tolerance: null }],
                      actual,
                      sample_ms: 20,
                    },
                    {
                      condition: 1,
                      variable: 'Engine.speed',
                      expected: [{ op: 'gt', value: 20, tolerance: null }],
                      actual,
                      sample_ms: 20,
                    },
                  ],
                  writes: [],
                  write: null,
                }
              : null,
        }),
      ],
      series: [
        makeSeries(
          'Engine.speed',
          'sampled',
          [
            [0, actual],
            [20, actual],
          ],
          { last_ms: 20 },
        ),
        makeSeries(
          'Dashboard.speed',
          'sampled',
          [
            [0, 0],
            [20, 0],
          ],
          { last_ms: 20 },
        ),
      ],
    });

  // 1. Reader accepts valid combinator "any" and rejects invalid combinator "xor".
  const passTl = makeAnyTl('passed', 5);
  assert.equal(readTimeline(passTl).error, undefined);
  const badTl = JSON.parse(JSON.stringify(passTl));
  badTl.steps[0].watch.combinator = 'xor';
  assert.ok(readTimeline(badTl).error, 'invalid combinator rejected');

  // 2. Same-variable pass: value 5 satisfies < 10 -> expectedAt is OK (not NG despite failing > 20!).
  const pm = model(passTl);
  const pEng = pm.byName.get('Engine.speed');
  assert.equal(pEng.bands.length, 2);
  assert.equal(pEng.bands[0].combinator, 'any');
  assert.equal(pEng.bands[1].combinator, 'any');
  const okReadout = expectedAt(pEng, 20, { value: 5 });
  assert.equal(okReadout.status, 'ok');
  assert.match(okReadout.text, /any\(lt 10 or gt 20\).*OK/);

  // 3. Same-variable fail: value 15 fails both -> expectedAt is bad (NG).
  const failTl = makeAnyTl('failed', 15);
  const fm = model(failTl);
  const fEng = fm.byName.get('Engine.speed');
  const ngReadout = expectedAt(fEng, 20, { value: 15 });
  assert.equal(ngReadout.status, 'bad');
  assert.match(ngReadout.text, /any\(lt 10 or gt 20\).*NG/);

  // 4. DOM rendering for BOTH pass and fail shows step.matchAny*, expect (any) band labels, and legend.
  await withMockDom(async ({ Element }) => {
    for (const tl of [passTl, failTl]) {
      const el = await mount(Element, tl);
      const shadow = el._shadow;
      const details = shadow.getElementById('step-details');
      assert.match(details.textContent, /Any one condition must hold at 20 ms/);
      const legends = shadow.querySelectorAll('.expect');
      assert.ok(
        legends.some((n) => n.textContent.includes('expect (any)')),
        'lane legend distinguishes expect (any)',
      );
      if (tl === passTl) {
        const expectTags = shadow.querySelectorAll('.expect-tag');
        assert.ok(
          expectTags.some((tag) => tag.textContent.includes('expect (any)')),
          'numeric band renders legible expect (any) label',
        );
      } else {
        const marks = findNodes(shadow, (n) => (n.getAttribute?.('class') || '') === 'mark bad');
        assert.equal(marks.length, 1, 'same-variable multi-branch any: failure emits one mark');
        const ngBadges = shadow.querySelectorAll('[data-testid=ng-diff-badge]');
        assert.equal(
          ngBadges.length,
          1,
          'failed any: point band renders a single deduplicated NG diff badge',
        );
        const badgeText = findNodes(ngBadges[0], (n) => n.tagName === 'text')[0]?.textContent || '';
        assert.equal(
          badgeText,
          'NG · Expected any(lt 10 or gt 20) / Actual 15',
          'NG diff badge combines all failed same-variable any: branches',
        );
      }
      const titles = findNodes(shadow, (n) => n.tagName === 'title').map((n) => n.textContent);
      assert.ok(
        titles.some((txt) => txt.includes('(at, any):')),
        'band tooltip includes any combinator',
      );
    }
  });

  // 5. Cross-variable hold_for_ms failure: at holding times (at < fail_at_ms), non-matching branch
  //    stays neutral (never false NG); at fail_at_ms both failed branches report bad (NG).
  const crossHoldFail = makeDynamicTimeline({
    scenario: {
      file: 'scenarios/cross_hold_fail.yaml',
      name: 'cross hold fail',
      status: 'failed',
      over_at_ms: 300,
      end_ms: null,
      failed_at_ms: 290,
    },
    recorded_to_ms: 290,
    variables: [
      {
        name: 'Engine.speed',
        participant: 'Engine',
        type: 'real',
        causality: 'output',
        watched: true,
      },
      {
        name: 'Dashboard.speed',
        participant: 'Dashboard',
        type: 'real',
        causality: 'output',
        watched: true,
      },
    ],
    steps: [
      makeStep({
        index: 1,
        line: 5,
        kind: 'expect',
        text: 'expect any(Engine.speed lt 1500 or Dashboard.speed gt 5000) (for 300 ms)',
        status: 'failed',
        start_ms: 50,
        at_ms: 290,
        end_ms: 350,
        code: 'scenario-failed',
        watch: {
          mode: 'always',
          combinator: 'any',
          from_ms: 50,
          to_ms: 350,
          conditions: [
            { variable: 'Engine.speed', compare: [{ op: 'lt', value: 1500, tolerance: null }] },
            { variable: 'Dashboard.speed', compare: [{ op: 'gt', value: 5000, tolerance: null }] },
          ],
        },
        failure: {
          at_ms: 290,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              variable: 'Engine.speed',
              expected: [{ op: 'lt', value: 1500, tolerance: null }],
              actual: 1500,
              sample_ms: 290,
            },
            {
              condition: 1,
              variable: 'Dashboard.speed',
              expected: [{ op: 'gt', value: 5000, tolerance: null }],
              actual: 1050,
              sample_ms: 290,
            },
          ],
          writes: [],
          write: null,
        },
      }),
    ],
    series: [
      makeSeries(
        'Engine.speed',
        'sampled',
        [
          [50, 300],
          [170, 900],
          [290, 1500],
        ],
        { last_ms: 290 },
      ),
      makeSeries(
        'Dashboard.speed',
        'sampled',
        [
          [50, 50],
          [170, 550],
          [290, 1050],
        ],
        { last_ms: 290 },
      ),
    ],
  });
  const chm = model(crossHoldFail);
  const chEng = chm.byName.get('Engine.speed');
  const chDash = chm.byName.get('Dashboard.speed');
  assert.deepEqual(expectedAt(chEng, 50, { value: 300 }), {
    text: 'expected any(lt 1500) (OK)',
    status: 'ok',
  });
  assert.deepEqual(expectedAt(chDash, 50, { value: 50 }), {
    text: 'expected any(gt 5000)',
    status: 'neutral',
  });
  assert.deepEqual(expectedAt(chDash, 170, { value: 550 }), {
    text: 'expected any(gt 5000)',
    status: 'neutral',
  });
  assert.deepEqual(expectedAt(chEng, 290, { value: 1500 }), {
    text: 'expected any(lt 1500) (NG)',
    status: 'bad',
  });
  assert.deepEqual(expectedAt(chDash, 290, { value: 1050 }), {
    text: 'expected any(gt 5000) (NG)',
    status: 'bad',
  });

  // 6. Unhealthy-other-branch failure (only Dashboard.speed failed due to disconnect; Engine.speed
  //    is healthy and not in failure.conditions): Engine.speed must NOT be marked bad (NG).
  const otherUnhealthy = makeDynamicTimeline({
    scenario: {
      file: 'scenarios/other_unhealthy.yaml',
      name: 'other unhealthy',
      status: 'failed',
      over_at_ms: 30,
      end_ms: null,
      failed_at_ms: 20,
    },
    recorded_to_ms: 20,
    variables: [
      {
        name: 'Engine.speed',
        participant: 'Engine',
        type: 'real',
        causality: 'output',
        watched: true,
      },
      {
        name: 'Dashboard.speed',
        participant: 'Dashboard',
        type: 'real',
        causality: 'output',
        watched: true,
      },
    ],
    steps: [
      makeStep({
        index: 1,
        line: 5,
        kind: 'expect',
        text: 'expect any(Engine.speed lt 10 or Engine.speed gt 20 or Dashboard.speed gt 100)',
        status: 'failed',
        start_ms: 20,
        at_ms: 20,
        end_ms: 20,
        code: 'scenario-failed',
        watch: {
          mode: 'at',
          combinator: 'any',
          from_ms: 20,
          to_ms: null,
          conditions: [
            { variable: 'Engine.speed', compare: [{ op: 'lt', value: 10, tolerance: null }] },
            { variable: 'Engine.speed', compare: [{ op: 'gt', value: 20, tolerance: null }] },
            { variable: 'Dashboard.speed', compare: [{ op: 'gt', value: 100, tolerance: null }] },
          ],
        },
        failure: {
          at_ms: 20,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 2,
              variable: 'Dashboard.speed',
              expected: [{ op: 'gt', value: 100, tolerance: null }],
              actual: null,
              sample_ms: null,
            },
          ],
          writes: [],
          write: null,
        },
      }),
    ],
    series: [
      makeSeries(
        'Engine.speed',
        'sampled',
        [
          [0, 15],
          [20, 15],
        ],
        { last_ms: 20 },
      ),
      makeSeries('Dashboard.speed', 'sampled', [[0, 50]], { last_ms: 10 }),
    ],
  });
  const oum = model(otherUnhealthy);
  assert.deepEqual(expectedAt(oum.byName.get('Engine.speed'), 20, { value: 15 }), {
    text: 'expected any(lt 10 or gt 20)',
    status: 'neutral',
  });
  assert.deepEqual(expectedAt(oum.byName.get('Dashboard.speed'), 20, null), {
    text: 'expected any(gt 100) (NG)',
    status: 'bad',
  });

  // 7. Same-variable multi-branch any: hold_for_ms + discrete enum failures render a single
  //    deduplicated mark and NG diff badge combining all failed branches (EN and JA).
  const sameVarHoldFail = makeDynamicTimeline({
    steps: [
      makeStep({
        index: 0,
        kind: 'expect',
        text: 'expect any(Engine.speed lt 10 or Engine.speed gt 20) (for 20 ms)',
        status: 'failed',
        start_ms: 10,
        at_ms: 30,
        end_ms: 30,
        code: 'scenario-failed',
        watch: {
          mode: 'always',
          combinator: 'any',
          from_ms: 10,
          to_ms: 30,
          conditions: [
            { variable: 'Engine.speed', compare: [{ op: 'lt', value: 10, tolerance: null }] },
            { variable: 'Engine.speed', compare: [{ op: 'gt', value: 20, tolerance: null }] },
          ],
        },
        failure: {
          at_ms: 30,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              variable: 'Engine.speed',
              expected: [{ op: 'lt', value: 10, tolerance: null }],
              actual: 15,
              sample_ms: 30,
            },
            {
              condition: 1,
              variable: 'Engine.speed',
              expected: [{ op: 'gt', value: 20, tolerance: null }],
              actual: 15,
              sample_ms: 30,
            },
          ],
          writes: [],
          write: null,
        },
      }),
    ],
    variables: [{ name: 'Engine.speed', participant: 'Engine', type: 'real', watched: true }],
    series: [
      makeSeries(
        'Engine.speed',
        'sampled',
        [
          [0, 5],
          [20, 5],
          [30, 15],
        ],
        { last_ms: 30 },
      ),
    ],
  });
  const sameVarEnumFail = makeDynamicTimeline({
    steps: [
      makeStep({
        index: 0,
        kind: 'expect',
        text: 'expect any(Gearbox.gear eq DRIVE or Gearbox.gear eq SPORT)',
        status: 'failed',
        start_ms: 20,
        at_ms: 20,
        end_ms: 20,
        code: 'scenario-failed',
        watch: {
          mode: 'at',
          combinator: 'any',
          from_ms: 20,
          to_ms: 20,
          conditions: [
            { variable: 'Gearbox.gear', compare: [{ op: 'eq', value: 1, tolerance: null }] },
            { variable: 'Gearbox.gear', compare: [{ op: 'eq', value: 2, tolerance: null }] },
          ],
        },
        failure: {
          at_ms: 20,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              variable: 'Gearbox.gear',
              expected: [{ op: 'eq', value: 1, tolerance: null }],
              actual: 0,
              sample_ms: 20,
            },
            {
              condition: 1,
              variable: 'Gearbox.gear',
              expected: [{ op: 'eq', value: 2, tolerance: null }],
              actual: 0,
              sample_ms: 20,
            },
          ],
          writes: [],
          write: null,
        },
      }),
    ],
    variables: [
      {
        name: 'Gearbox.gear',
        participant: 'Gearbox',
        type: 'enum',
        watched: true,
        items: [
          { name: 'PARK', value: 0 },
          { name: 'DRIVE', value: 1 },
          { name: 'SPORT', value: 2 },
        ],
      },
    ],
    series: [
      makeSeries(
        'Gearbox.gear',
        'sampled',
        [
          [0, 0],
          [20, 0],
        ],
        { last_ms: 20 },
      ),
    ],
  });

  await withMockDom(async ({ Element }) => {
    for (const [label, doc, expectedBadge, lang] of [
      ['hold_for_ms EN', sameVarHoldFail, 'NG · Expected any(lt 10 or gt 20) / Actual 15', 'en'],
      [
        'enum EN',
        sameVarEnumFail,
        'NG · Expected any(eq DRIVE (1) or eq SPORT (2)) / Actual PARK (0)',
        'en',
      ],
      ['hold_for_ms JA', sameVarHoldFail, 'NG · 期待 いずれか(lt 10 または gt 20) / 実測 15', 'ja'],
    ]) {
      const el = await mount(Element, doc);
      if (lang !== 'en') {
        el.setAttribute('lang', lang);
        el.attributeChangedCallback('lang', null, lang);
        await flush();
      }
      el.resetView();
      const shadow = el._shadow;
      const marks = findNodes(shadow, (n) => (n.getAttribute?.('class') || '') === 'mark bad');
      assert.equal(marks.length, 1, `${label}: single deduplicated mark`);
      const ngBadges = shadow.querySelectorAll('[data-testid=ng-diff-badge]');
      assert.equal(ngBadges.length, 1, `${label}: single deduplicated NG diff badge`);
      const badgeText = findNodes(ngBadges[0], (n) => n.tagName === 'text')[0]?.textContent || '';
      assert.equal(badgeText, expectedBadge, `${label}: NG diff badge shows combined any(...)`);
    }
  });

  // 8. Separate-step coexistence of transition: (empty compare: []) and any: on the same timeline;
  //    neither the transition step nor a synthetic empty-compare any: band ever falsely passes as OK.
  const coexistDoc = makeDynamicTimeline({
    variables: [
      {
        name: 'Dashboard.engine_lost',
        participant: 'Dashboard',
        type: 'bool',
        causality: 'output',
        watched: true,
      },
      {
        name: 'Engine.speed',
        participant: 'Engine',
        type: 'real',
        causality: 'output',
        watched: true,
      },
    ],
    steps: [
      makeStep({
        index: 0,
        kind: 'wait_until',
        text: 'wait_until Dashboard.engine_lost transition rising (timeout 20 ms)',
        status: 'passed',
        start_ms: 0,
        at_ms: 10,
        end_ms: 20,
        watch: {
          mode: 'once',
          from_ms: 0,
          to_ms: 20,
          conditions: [{ variable: 'Dashboard.engine_lost', compare: [], transition: 'rising' }],
        },
      }),
      makeStep({
        index: 1,
        kind: 'expect',
        text: 'expect any(Engine.speed lt 10 or Engine.speed gt 20)',
        status: 'failed',
        start_ms: 30,
        at_ms: 30,
        end_ms: 30,
        code: 'scenario-failed',
        watch: {
          mode: 'at',
          combinator: 'any',
          from_ms: 30,
          to_ms: 30,
          conditions: [
            { variable: 'Engine.speed', compare: [{ op: 'lt', value: 10, tolerance: null }] },
            { variable: 'Engine.speed', compare: [{ op: 'gt', value: 20, tolerance: null }] },
          ],
        },
        failure: {
          at_ms: 30,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              variable: 'Engine.speed',
              expected: [{ op: 'lt', value: 10, tolerance: null }],
              actual: 15,
              sample_ms: 30,
            },
            {
              condition: 1,
              variable: 'Engine.speed',
              expected: [{ op: 'gt', value: 20, tolerance: null }],
              actual: 15,
              sample_ms: 30,
            },
          ],
          writes: [],
          write: null,
        },
      }),
    ],
    series: [
      makeSeries(
        'Dashboard.engine_lost',
        'sampled',
        [
          [0, false],
          [10, true],
        ],
        { last_ms: 30 },
      ),
      makeSeries(
        'Engine.speed',
        'sampled',
        [
          [0, 15],
          [30, 15],
        ],
        { last_ms: 30 },
      ),
    ],
  });
  const com = model(coexistDoc);
  // Transition step at mid-window (t=5 < to=10) stays neutral (never false OK on empty compare: []).
  assert.deepEqual(expectedAt(com.byName.get('Dashboard.engine_lost'), 5, { value: false }), {
    text: 'expected transition rising',
    status: 'neutral',
  });
  // Transition step at passed endpoint (t=10) is ok.
  assert.deepEqual(expectedAt(com.byName.get('Dashboard.engine_lost'), 10, { value: true }), {
    text: 'expected transition rising (OK)',
    status: 'ok',
  });
  // Any step at failure time (t=30) is bad (NG).
  assert.deepEqual(expectedAt(com.byName.get('Engine.speed'), 30, { value: 15 }), {
    text: 'expected any(lt 10 or gt 20) (NG)',
    status: 'bad',
  });
  // Synthetic any: band with empty compare: [] must never evaluate as OK.
  const syntheticEmptyAny = {
    info: { name: 'Engine.speed', type: 'real' },
    bands: [
      {
        step: 0,
        condition: 0,
        mode: 'at',
        combinator: 'any',
        from: 10,
        to: 10,
        until: 10,
        status: 'passed',
        failed: false,
        compare: [{ op: 'lt', value: 10, tolerance: null }],
        availability: null,
        transition: null,
        dynamic: false,
        slices: [{ from: 10, to: 10, atEnd: true, resolved: [] }],
      },
    ],
  };
  syntheticEmptyAny.bands[0].compare = [];
  syntheticEmptyAny.bands[0].transition = 'rising';
  assert.equal(expectedAt(syntheticEmptyAny, 10, { value: 15 }), null);
});
