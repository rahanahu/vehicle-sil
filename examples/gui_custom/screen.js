// Pure state-derivation helpers and screen controller for a custom HTML/CSS screen on
// @vehicle-sil/gui-client + @vehicle-sil/gui-client/ui (no <vsil-*> custom elements).
// With npm/bundlers import from `@vehicle-sil/gui-client` and `@vehicle-sil/gui-client/ui`;
// under `vehicle-sil-gui --web`, main.js imports `/vsil/vehicle-sil-gui-client.mjs` and
// `/vsil/vehicle-sil-gui-ui.mjs`.

export const THROTTLE_REF = 'Engine.engine.throttle';
export const SPEED_REF = 'Engine.engine.speed';

function peerOf(ref) {
  if (typeof ref === 'string') {
    const dot = ref.indexOf('.');
    return dot > 0 ? ref.slice(0, dot) : ref;
  }
  return ref.peer;
}

/**
 * Derives an honest measured-value display model from FrontStatus, FrontClock, and VariableView.
 *
 * - Reads `view.current_value` directly (never `view.display_value`, and never hand-recomputing
 *   provenance from `view.stale` / `peer_connected` / `availability`).
 * - Preserves `0` and `false` as valid measured values (`view.current_value !== null`).
 * - Keeps `view.value` strictly as `lastValue` for callers that intentionally display historical
 *   or ended-run samples.
 * - Derives `kind` for state/reason text (normal `ended` vs `ended-error`, `disconnected`,
 *   0 ms initial hold `holding`, normal `paused`, `resuming`, `inactive`, etc.).
 */
export function deriveReadingState(status, clock, view) {
  let kind = 'unavailable';
  if (status.link !== 'online') {
    kind = 'disconnected';
  } else if (status.run === 'none') {
    kind = 'idle';
  } else if (status.run === 'crashed') {
    kind = 'ended-error';
  } else if (status.run === 'ended') {
    kind = status.result?.ok === false ? 'ended-error' : 'ended';
  } else if (status.run === 'stopping') {
    kind = 'stopping';
  } else if (status.run === 'starting' || status.run === 'waiting') {
    kind = 'starting';
  } else {
    const cond = view.condition;
    if (cond.kind === 'stale') {
      if (cond.why === 'connection') kind = 'disconnected';
      else if (cond.why === 'reconnecting') kind = 'reconnecting';
      else if (cond.why === 'peer') kind = 'peer-disconnected';
      else if (cond.awaitingStopPoint) {
        kind = cond.reading.holding === true ? 'holding' : 'awaiting-stop-point';
      } else {
        kind = 'read-failing';
      }
    } else if (cond.kind === 'missing') {
      kind = 'missing';
    } else if (cond.kind === 'unavailable') {
      kind = 'unavailable';
    } else if (cond.kind === 'ended') {
      kind = status.result?.ok === false ? 'ended-error' : 'ended';
    } else if (cond.kind === 'waiting') {
      kind = view.peer_connected === false ? 'peer-disconnected' : 'waiting';
    } else if (cond.kind === 'paused') {
      if (view.peer_connected === false) kind = 'peer-disconnected';
      else if (status.run === 'running') kind = 'resuming';
      else if (cond.reading.holding === true) kind = 'holding';
      else kind = view.current_value === null ? 'no-value' : 'paused';
    } else if (cond.kind === 'live') {
      if (view.peer_connected === false) kind = 'peer-disconnected';
      else if (status.run === 'paused') kind = 'awaiting-stop-point';
      else if (cond.reading.paused === true) kind = 'resuming';
      else kind = view.current_value === null ? 'no-value' : 'live';
    }
  }

  const measuredValue = view.current_value;
  const current = measuredValue !== null;
  return {
    kind,
    current,
    live: status.run === 'running' && current,
    initialHold: kind === 'holding',
    measuredValue,
    lastValue: view.value,
    availability: view.availability,
    sampleMs: view.sample_ms,
    simMs: clock.sim_ms,
  };
}

/**
 * Separates the four ordinary-input axes:
 * 1. Local unsent paused edit (`manual.pending(ref)`, `manual.pendingTarget(ref)`, `manual.discarded`)
 * 2. Coalesced in-flight pending write (`view.pending_value`)
 * 3. Write lifecycle (`view.write_phase`, `view.write_status`, `view.problem` [strictly `Reason | null`])
 * 4. Time-command failure after confirmed write receipt (`manual.queuedFailure` with `timeOutcome`)
 */
export function deriveInputState(view, manual, ref) {
  const status = view.write_status;
  const problem = view.problem;
  return {
    draftValue: manual ? manual.pending(ref) : null,
    pendingTarget: manual ? manual.pendingTarget(ref) : 'none',
    draftDiscarded: manual?.discarded === true,
    coalescedPending: view.pending_value,
    writePhase: view.write_phase,
    writeSeq: 'seq' in status && typeof status.seq === 'number' ? status.seq : null,
    writeValue: 'value' in status && status.value !== undefined ? status.value : null,
    appliedAtMs: status.kind === 'applied' ? status.at_ms : null,
    problemCode: problem ? problem.code : null,
    problemMessage: problem ? problem.message : null,
    timeFailure: manual?.queuedFailure ?? null,
    advancing: manual?.busy === true,
    canWrite: view.can_write && manual?.busy !== true,
    whyCode: view.why ? view.why.code : null,
    whyMessage: view.why ? view.why.message : null,
  };
}

/**
 * Explicitly materializes the 13 public fields of a live `CanFrame` before passing it to
 * `JSON.stringify`, `structuredClone`, `postMessage`, or external code.
 * Live frames in `front.can.get().frames` compute several properties via lazy prototype getters.
 */
export function copyPublicCanFrame(frame) {
  return {
    seq: frame.seq,
    atMs: frame.atMs,
    deltaMs: frame.deltaMs,
    network: frame.network,
    id: frame.id,
    idHex: frame.idHex,
    extended: frame.extended,
    rtr: frame.rtr,
    fd: frame.fd,
    dlc: frame.dlc,
    dataHex: frame.dataHex,
    dataSpaced: frame.dataSpaced,
    j1939: frame.j1939 ? { ...frame.j1939 } : null,
  };
}

function formatMeasured(view) {
  const value = view.current_value;
  if (value === null || value === undefined) return '—';
  const raw =
    typeof value === 'number'
      ? Number.isInteger(value)
        ? String(value)
        : value.toFixed(1)
      : String(value);
  return view.unit ? `${raw} ${view.unit}` : raw;
}

function formatWriteSummary(input) {
  const parts = [input.writePhase];
  if (input.writeSeq !== null) parts.push(`#${input.writeSeq}`);
  if (input.writeValue !== null) parts.push(`value=${input.writeValue}`);
  if (input.appliedAtMs !== null) parts.push(`at ${input.appliedAtMs} ms`);
  if (input.problemCode !== null) parts.push(`(${input.problemCode}: ${input.problemMessage})`);
  return parts.join(' ');
}

/**
 * Splits virtual-time waveform history points into contiguous non-interpolating segments within
 * `[simMs - windowMs, simMs]`.
 *
 * Breaks a segment on any `null` / non-finite value, non-monotonic `sampleMs`, or recorded gap
 * boundary `b` in `breakAfterMs` (`prev.sampleMs <= b && b < pt.sampleMs`). Preserves `0` as a
 * valid numeric sample and never bridges across ECU stops, WebSocket disconnects, or same-name
 * ECU restarts (even when the reading returns to the exact same number).
 */
export function buildWaveformSegments(points, breakAfterMs, simMs, windowMs) {
  if (
    simMs === null ||
    typeof simMs !== 'number' ||
    !Number.isFinite(simMs) ||
    typeof windowMs !== 'number' ||
    !Number.isFinite(windowMs) ||
    windowMs <= 0 ||
    !points ||
    points.length === 0
  ) {
    return [];
  }

  const breaks = breakAfterMs
    ? Array.from(breakAfterMs).filter((b) => typeof b === 'number' && Number.isFinite(b))
    : [];
  const hasBreakBetween = (prevMs, nextMs) => {
    for (let i = 0; i < breaks.length; i += 1) {
      const b = breaks[i];
      if (prevMs <= b && b < nextMs) return true;
    }
    return false;
  };

  const segments = [];
  let current = [];
  const flush = () => {
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };

  for (const pt of points) {
    if (
      !pt ||
      typeof pt.sampleMs !== 'number' ||
      !Number.isFinite(pt.sampleMs) ||
      typeof pt.value !== 'number' ||
      !Number.isFinite(pt.value)
    ) {
      flush();
      continue;
    }
    const age = simMs - pt.sampleMs;
    if (age < 0 || age > windowMs) {
      flush();
      continue;
    }
    if (current.length > 0) {
      const prev = current[current.length - 1];
      if (pt.sampleMs <= prev.sampleMs || hasBreakBetween(prev.sampleMs, pt.sampleMs)) {
        flush();
      }
    }
    current.push({ sampleMs: pt.sampleMs, value: pt.value });
  }
  flush();
  return segments;
}

function drawWaveformSegments(canvas, segments, simMs, windowMs) {
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  if (simMs === null || !segments || segments.length === 0) return;

  // Draw contiguous virtual-time segments as polylines and isolated single points as dots so
  // gaps across disconnects, ECU stops, or same-name restarts are never bridged.
  const maxRpm = 3200;
  const toX = (sampleMs) => Math.round(((windowMs - (simMs - sampleMs)) / windowMs) * (w - 8)) + 4;
  const toY = (value) => {
    const clamped = Math.max(0, Math.min(maxRpm, value));
    return Math.round((1 - clamped / maxRpm) * (h - 8)) + 4;
  };

  ctx.strokeStyle = '#2563eb';
  ctx.fillStyle = '#2563eb';
  ctx.lineWidth = 2;

  for (const seg of segments) {
    if (seg.length === 1) {
      const x = toX(seg[0].sampleMs);
      const y = toY(seg[0].value);
      ctx.fillRect(x - 2, y - 2, 4, 4);
      continue;
    }
    ctx.beginPath();
    ctx.moveTo(toX(seg[0].sampleMs), toY(seg[0].value));
    for (let i = 1; i < seg.length; i += 1) {
      ctx.lineTo(toX(seg[i].sampleMs), toY(seg[i].value));
    }
    ctx.stroke();
  }
}

/**
 * Mounts the custom HTML/CSS screen onto `doc` using a single `ManualInputs` scope and the public
 * `@vehicle-sil/gui-client/ui` binders (`bindActionButton`, `bindNumberInput`, `bindMomentary`).
 * Only closes `front` on dispose when `ownsFront: true` (never close a shared or borrowed `Front`).
 */
export function mountCustomScreen(front, doc, deps) {
  const {
    watch,
    ActionError,
    createWaveforms,
    createMomentary,
    bindMomentary,
    bindActionButton,
    bindNumberInput,
    ownsFront = false,
    throttleRef = THROTTLE_REF,
    speedRef = SPEED_REF,
    waveWindowMs = 10_000,
  } = deps;

  const byId = (id) => doc.getElementById(id);
  const els = {
    linkState: byId('link-state'),
    runState: byId('run-state'),
    simClock: byId('sim-clock'),
    actionMessage: byId('action-message'),
    btnStart: byId('btn-start'),
    btnStartPaused: byId('btn-start-paused'),
    btnPause: byId('btn-pause'),
    btnStep10: byId('btn-step-10'),
    btnStep100: byId('btn-step-100'),
    btnResume: byId('btn-resume'),
    btnStop: byId('btn-stop'),
    rpmValue: byId('rpm-value'),
    rpmState: byId('rpm-state'),
    throttleMeasured: byId('throttle-measured'),
    throttleState: byId('throttle-state'),
    rpmWave: byId('rpm-wave'),
    waveMeta: byId('wave-meta'),
    slider: byId('throttle-slider'),
    form: byId('throttle-form'),
    numericInput: byId('throttle-input'),
    applyBtn: byId('throttle-apply'),
    preset15: byId('preset-15'),
    preset75: byId('preset-75'),
    preset85: byId('preset-85'),
    draftStatus: byId('draft-status'),
    coalescedStatus: byId('coalesced-status'),
    writeStatus: byId('write-status'),
    timeFailureStatus: byId('time-failure-status'),
    btnEnqueue50: byId('btn-enqueue-50'),
    explicitStatus: byId('explicit-status'),
    btnMomentary: byId('btn-momentary'),
    momentaryStatus: byId('momentary-status'),
  };

  const throttlePeer = peerOf(throttleRef);
  const speedPeer = peerOf(speedRef);
  const manual = front.createManualInputs();
  const throttleVar = front.variable(throttleRef);
  const speedVar = front.variable(speedRef);
  const waves = createWaveforms(front, { history: 600, periodMs: 50 });
  waves.setSignals([speedRef]);

  let disposed = false;
  let opBusy = false;
  let stopBusy = false;
  let explicitBusy = false;
  let explicitRunKey = '';
  let explicitRunActive = false;
  let explicitAttempt = 0;
  let waveRunKey = '';
  let lastWaveSampleMs = null;
  let lastLiveConn = null;
  let stoppedPeerConn = null;
  let lastSpeedPeerKey = '';
  let waveGapPending = false;
  const waveBreakAfterMs = new Set();
  let lastMomentaryOutcome = null;
  let actionMessageFromStatus = false;

  const setActionMessage = (text, fromStatus) => {
    actionMessageFromStatus = fromStatus;
    if (els.actionMessage) els.actionMessage.textContent = text;
  };
  const clearActionMessage = () => {
    actionMessageFromStatus = false;
    if (els.actionMessage) els.actionMessage.textContent = '';
  };

  const momentary = createMomentary(front, throttleRef, {
    on: 80,
    off: 20,
    periodMs: 50,
    onError: (err) => {
      if (disposed) return;
      lastMomentaryOutcome =
        err instanceof ActionError ? { outcome: err.outcome, code: err.code } : null;
      render();
    },
  });

  const cleanups = [];
  const listen = (target, type, handler) => {
    if (!target) return;
    target.addEventListener(type, handler);
    cleanups.push(() => target.removeEventListener(type, handler));
  };

  // Ordinary range slider: delegate exclusively to bindRange(slider, { manual }).
  // Never attach duplicate input/change write listeners to the same slider.
  if (els.slider) {
    cleanups.push(throttleVar.bindRange(els.slider, { manual, periodMs: 50 }));
  }

  if (els.btnMomentary) {
    cleanups.push(
      bindMomentary(momentary, els.btnMomentary, {
        activeClass: 'active',
        keys: ['Space'],
        keyTarget: els.btnMomentary,
      }),
    );
  }

  const render = () => {
    if (disposed) return;
    const status = front.status.get();
    const clock = front.clock.get();
    const controls = front.controls.get();
    const speedView = speedVar.get();
    const throttleView = throttleVar.get();
    const rpmReading = deriveReadingState(status, clock, speedView);
    const thrReading = deriveReadingState(status, clock, throttleView);
    const inputState = deriveInputState(throttleView, manual, throttleRef);
    const momState = momentary.state.get();

    const runKey = status.target ? `${status.target.instance}:${status.target.run_id}` : '';
    const runTerminalOrAbsent =
      status.run === 'ended' || status.run === 'crashed' || status.run === 'none';
    if (runKey !== explicitRunKey || (runTerminalOrAbsent && explicitRunActive)) {
      explicitRunKey = runKey;
      explicitRunActive = !runTerminalOrAbsent;
      explicitAttempt += 1;
      explicitBusy = false;
      if (els.explicitStatus) els.explicitStatus.textContent = 'idle';
    } else if (!runTerminalOrAbsent) {
      explicitRunActive = true;
    }

    const online = status.link === 'online';
    const active = online && (status.run === 'running' || status.run === 'paused');

    if (els.linkState) els.linkState.textContent = status.link;
    if (els.runState) els.runState.textContent = online ? status.run : 'unconfirmed (offline)';
    if (els.simClock) {
      els.simClock.textContent =
        active && clock.sim_ms !== null ? `${Math.round(clock.sim_ms)} ms` : '—';
    }
    if (els.actionMessage) {
      if (status.problem) {
        if (!els.actionMessage.textContent || actionMessageFromStatus) {
          setActionMessage(`${status.problem.code}: ${status.problem.message}`, true);
        }
      } else if (actionMessageFromStatus) {
        clearActionMessage();
      }
    }

    // Current values come directly from `view.current_value` (null renders as '—'; 0 and false stay valid).
    if (els.rpmValue) {
      els.rpmValue.textContent = formatMeasured(speedView);
      els.rpmValue.dataset.current = String(speedView.current_value !== null);
    }
    if (els.rpmState) {
      els.rpmState.textContent = `${rpmReading.kind} · availability=${rpmReading.availability}`;
    }
    if (els.throttleMeasured) {
      els.throttleMeasured.textContent = formatMeasured(throttleView);
      els.throttleMeasured.dataset.current = String(throttleView.current_value !== null);
    }
    if (els.throttleState) {
      els.throttleState.textContent = `${thrReading.kind} · availability=${thrReading.availability}`;
    }

    // Run/time button enablement:
    // - Most controls require online + controls.<op>.ok.
    // - Stop remains allowed when offline if a known target exists and controls.stop.ok is true.
    if (els.btnStart) els.btnStart.disabled = !online || opBusy || manual.busy || !controls.start.ok;
    if (els.btnStartPaused) {
      els.btnStartPaused.disabled = !online || opBusy || manual.busy || !controls.start.ok;
    }
    if (els.btnPause) els.btnPause.disabled = !online || opBusy || manual.busy || !controls.pause.ok;
    if (els.btnStep10) els.btnStep10.disabled = !online || opBusy || manual.busy || !controls.step.ok;
    if (els.btnStep100) {
      els.btnStep100.disabled = !online || opBusy || manual.busy || !controls.step.ok;
    }
    if (els.btnResume) {
      els.btnResume.disabled = !online || opBusy || manual.busy || !controls.resume.ok;
    }
    if (els.btnStop) {
      els.btnStop.disabled = stopBusy || !controls.stop.ok || status.target === null;
    }

    // Single authoritative owner of disabled across opBusy and write_phase === 'sending'
    // (`bindNumberInput` is bound with `syncDisabled: false` so it never conflicts with `render()`).
    const canEditOrdinary = online && inputState.canWrite && !opBusy;
    const canEditNumeric = canEditOrdinary && throttleView.write_phase !== 'sending';
    if (els.numericInput) els.numericInput.disabled = !canEditNumeric;
    if (els.applyBtn) els.applyBtn.disabled = !canEditNumeric;
    for (const presetBtn of [els.preset15, els.preset75, els.preset85]) {
      if (presetBtn) presetBtn.disabled = !canEditOrdinary;
    }

    if (els.btnEnqueue50) {
      els.btnEnqueue50.disabled =
        !online || opBusy || explicitBusy || !throttleView.can_write || status.target === null;
    }

    // 4-axis ordinary input readout
    if (els.draftStatus) {
      if (inputState.draftValue !== null) {
        const targetNote =
          inputState.pendingTarget === 'mismatch'
            ? 'target changed — inspect ECU before stepping'
            : inputState.pendingTarget === 'unknown'
              ? 'target unconfirmed'
              : 'target fixed at edit time';
        els.draftStatus.textContent = `unsent ${inputState.draftValue} % (${targetNote})`;
      } else if (inputState.draftDiscarded) {
        els.draftStatus.textContent = 'discarded (simulation left edited pause)';
      } else {
        els.draftStatus.textContent = 'none';
      }
    }
    if (els.coalescedStatus) {
      els.coalescedStatus.textContent =
        inputState.coalescedPending !== null ? `${inputState.coalescedPending} %` : 'none';
    }
    if (els.writeStatus) {
      els.writeStatus.textContent = formatWriteSummary(inputState);
    }
    if (els.timeFailureStatus) {
      if (!inputState.timeFailure) {
        els.timeFailureStatus.textContent = 'none';
      } else {
        const tf = inputState.timeFailure;
        const timeDetail =
          tf.timeOutcome === 'refused'
            ? 'this time command was refused (inspect clock before retrying)'
            : 'time command outcome unknown (inspect clock before retrying)';
        els.timeFailureStatus.textContent = `${tf.op} failed after receipt (${tf.timeOutcome}/${tf.error.code}) — ${timeDetail}`;
      }
    }

    if (els.momentaryStatus) {
      if (!momState.problem) lastMomentaryOutcome = null;
      const problemText = momState.problem
        ? `${lastMomentaryOutcome?.code === momState.problem.code ? `${lastMomentaryOutcome.outcome}/` : ''}${momState.problem.code}: ${momState.problem.message}`
        : '';
      if (momState.release_unconfirmed) {
        els.momentaryStatus.textContent = problemText
          ? `release unconfirmed (${problemText}) — inspect readings before continuing`
          : 'release unconfirmed — inspect readings before continuing';
      } else if (momState.problem) {
        els.momentaryStatus.textContent = `momentary error (${problemText})`;
      } else if (momState.writing) {
        els.momentaryStatus.textContent = momState.pressed ? 'sending 80 %…' : 'releasing…';
      } else {
        els.momentaryStatus.textContent = momState.pressed ? 'pressed (80 %)' : 'released';
      }
    }

    if (runKey !== waveRunKey) {
      waveRunKey = runKey;
      waveBreakAfterMs.clear();
      lastWaveSampleMs = null;
      lastLiveConn = null;
      stoppedPeerConn = null;
      lastSpeedPeerKey = '';
      waveGapPending = false;
    }

    const series = waves.series.get();
    const points = series[0]?.points ?? [];
    const rawLatestMs = points.length > 0 ? points[points.length - 1]?.sampleMs : null;
    const latestMs =
      typeof rawLatestMs === 'number' && Number.isFinite(rawLatestMs) ? rawLatestMs : null;

    const speedPeerInfo = front.peers.get().find((p) => p.name === speedPeer) ?? null;
    const speedPeerKey = speedPeerInfo
      ? `${speedPeerInfo.connected ? '1' : '0'}:${speedPeerInfo.connection_id ?? ''}:${speedPeerInfo.incarnation ?? ''}`
      : '';
    const speedPeerChanged = lastSpeedPeerKey !== '' && speedPeerKey !== lastSpeedPeerKey;

    const cond = speedView.condition;
    const rawConn = 'reading' in cond ? cond.reading?.sampleConnection : null;
    const readingConn =
      typeof rawConn === 'number' && Number.isSafeInteger(rawConn) && rawConn > 0 ? rawConn : null;

    // 1. Detect connection-ID change first (handles post-restart `values` arriving before `variables`).
    const connChanged =
      lastLiveConn !== null && readingConn !== null && readingConn !== lastLiveConn;
    if (connChanged) {
      if (lastWaveSampleMs !== null) {
        waveBreakAfterMs.add(lastWaveSampleMs);
      }
      lastLiveConn = readingConn;
      waveGapPending = false;
      if (latestMs !== null) {
        lastWaveSampleMs = latestMs;
      }
    }

    // 2. Detect genuine outages (never arm on Pause `awaiting-stop-point` / `resuming` / `holding`).
    const wsDown =
      !online ||
      (cond.kind === 'stale' && (cond.why === 'connection' || cond.why === 'reconnecting'));
    const peerConnId =
      typeof speedPeerInfo?.connection_id === 'number' && speedPeerInfo.connection_id > 0
        ? speedPeerInfo.connection_id
        : null;
    const rawPeerDown =
      speedPeerInfo?.connected === false || (cond.kind === 'stale' && cond.why === 'peer');
    if (!rawPeerDown) {
      stoppedPeerConn = null;
    }
    const knownDownConn = peerConnId ?? stoppedPeerConn;
    const aheadOfDownPeer =
      readingConn !== null && knownDownConn !== null && readingConn > knownDownConn;
    const peerDown = rawPeerDown && !aheadOfDownPeer;
    if (peerDown && stoppedPeerConn === null) {
      stoppedPeerConn = peerConnId ?? lastLiveConn;
    }

    // 3. Update gap-pending state and last observed pre-gap sample timestamp.
    if (wsDown) {
      // Freeze lastWaveSampleMs while offline/reconnecting so multi-frame reconnect bursts break at the real gap.
      if (lastWaveSampleMs !== null) {
        waveGapPending = true;
      }
    } else if (peerDown) {
      // Allow a same-batch trailing pre-stop sample from the SAME old connection without bridging post-restart samples.
      if (
        latestMs !== null &&
        (!waveGapPending || (readingConn !== null && readingConn === lastLiveConn))
      ) {
        lastWaveSampleMs = latestMs;
      }
      if (lastWaveSampleMs !== null) {
        waveGapPending = true;
      }
    } else if (aheadOfDownPeer) {
      if (latestMs !== null) {
        lastWaveSampleMs = latestMs;
      }
    } else if (speedView.current_value !== null) {
      const fallbackPeerChange = readingConn === null && speedPeerChanged;
      if ((waveGapPending || fallbackPeerChange) && lastWaveSampleMs !== null) {
        waveBreakAfterMs.add(lastWaveSampleMs);
        waveGapPending = false;
      }
      if (readingConn !== null) {
        lastLiveConn = readingConn;
      }
      if (latestMs !== null) {
        lastWaveSampleMs = latestMs;
      }
    }
    if (speedPeerKey !== '') {
      lastSpeedPeerKey = speedPeerKey;
    }
    if (points.length > 0 && waveBreakAfterMs.size > 0) {
      const oldestMs = points[0].sampleMs;
      for (const b of waveBreakAfterMs) {
        if (b < oldestMs) waveBreakAfterMs.delete(b);
      }
    }

    const waveSegments = active
      ? buildWaveformSegments(points, waveBreakAfterMs, clock.sim_ms, waveWindowMs)
      : [];
    drawWaveformSegments(els.rpmWave, waveSegments, active ? clock.sim_ms : null, waveWindowMs);
    if (els.waveMeta) {
      els.waveMeta.textContent =
        `${points.length} pts · ${waveSegments.length} segs (virtual-time sampleMs, non-interpolating live ring buffer; use run.start({ record: [...] }) + front.timeline() for recorded history)`;
    }
  };

  const runAction = async (isStop, action) => {
    if (isStop) stopBusy = true;
    else opBusy = true;
    clearActionMessage();
    render();
    try {
      await action();
    } catch (err) {
      if (!disposed) {
        setActionMessage(
          err instanceof ActionError
            ? `[${err.outcome}/${err.code}] ${err.message}`
            : String(err),
          false,
        );
      }
    } finally {
      if (isStop) stopBusy = false;
      else opBusy = false;
      render();
    }
  };

  // Start / Start Paused are intentionally NOT bound with `bindActionButton`: before a run starts
  // there is no target Run to pin (`bindActionButton` only commits when `pin.target !== null`).
  const bindStartButton = (button, intent) => {
    if (!button) return;
    listen(button, 'click', () => {
      if (
        disposed ||
        button.disabled ||
        opBusy ||
        manual.busy ||
        front.status.get().link !== 'online' ||
        !front.controls.get().start.ok
      ) {
        return;
      }
      void runAction(false, () => front.run.start(intent, { waitUntil: 'ready' }));
    });
  };
  bindStartButton(els.btnStart, { speed: 1 });
  bindStartButton(els.btnStartPaused, { start_paused: true });

  // Run-targeted buttons use the public `bindActionButton` from `@vehicle-sil/gui-client/ui`.
  const bindRunButton = (button, scope, isStop, action) => {
    if (!button) return;
    cleanups.push(
      bindActionButton(front, button, {
        scope,
        onCommit: (pin) => runAction(isStop, () => action(pin)),
      }),
    );
  };
  bindRunButton(els.btnPause, 'run', false, (pin) => front.time.pause({ target: pin.target }));
  bindRunButton(els.btnStep10, 'point', false, (pin) => manual.step(10, pin));
  bindRunButton(els.btnStep100, 'point', false, (pin) => manual.step(100, pin));
  bindRunButton(els.btnResume, 'point', false, (pin) => manual.resume(pin));
  bindRunButton(els.btnStop, 'same-run', true, (pin) => front.run.stop({ target: pin.target }));

  // Ordinary presets share `manual` and pin both Run/pause-point and ECU `{ incarnation, connection_id }`.
  for (const presetBtn of [els.preset15, els.preset75, els.preset85]) {
    if (!presetBtn) continue;
    const presetVal = Number(presetBtn.dataset.preset);
    if (!Number.isFinite(presetVal)) continue;
    cleanups.push(
      bindActionButton(front, presetBtn, {
        scope: 'point',
        peer: throttlePeer,
        onCommit: (pin, info) => {
          if (disposed || !info.peerTarget) return;
          clearActionMessage();
          const accepted = manual.write(throttleRef, presetVal, pin);
          if (!accepted) {
            setActionMessage(`refused: could not accept ${presetVal} % at current state`, false);
          }
          render();
        },
      }),
    );
  }

  // Ordinary numeric form delegates submit, Enter->blur deduplication, Esc cancel, run/pause/peer
  // pinning, validation, and ManualInputs staging to the public `bindNumberInput`.
  // `syncDisabled: false` keeps `render()` as the single writer of `disabled` (including `opBusy`).
  if (els.numericInput) {
    cleanups.push(
      bindNumberInput(front, throttleRef, {
        input: els.numericInput,
        form: els.form,
        submit: els.applyBtn,
        manual,
        periodMs: 50,
        syncDisabled: false,
        onInvalid: (detail) => {
          if (!disposed) setActionMessage(`${detail.problem}: ${detail.message}`, false);
        },
        onError: (err) => {
          if (!disposed) setActionMessage(`[${err.outcome}/${err.code}] ${err.message}`, false);
        },
        onCommit: () => {
          if (!disposed) {
            clearActionMessage();
            render();
          }
        },
      }),
    );
  }

  // Explicit immediate send: pins Run/pause-point and ECU `{ incarnation, connection_id }`, and
  // separates receipt (`enqueue`) from application (`applied`) and interrupted wait (`unknown`).
  if (els.btnEnqueue50) {
    cleanups.push(
      bindActionButton(front, els.btnEnqueue50, {
        scope: 'point',
        peer: throttlePeer,
        isValid: () => !explicitBusy,
        onCommit: async (pin, info) => {
          if (disposed || !info.peerTarget) return;
          const attempt = ++explicitAttempt;
          explicitBusy = true;
          if (els.explicitStatus) els.explicitStatus.textContent = 'sending 50 %…';
          render();
          let queued = null;
          try {
            queued = await throttleVar.enqueue(50, {
              target: pin.target,
              targets: { [throttlePeer]: info.peerTarget },
            });
            if (disposed || attempt !== explicitAttempt) return;
            if (front.status.get().run === 'paused') {
              if (els.explicitStatus) {
                els.explicitStatus.textContent =
                  `queued #${queued.seq} (50 %) — accepted by ECU; applies on next virtual-time step`;
              }
              return;
            }
            if (els.explicitStatus) {
              els.explicitStatus.textContent = `queued #${queued.seq} (50 %) — waiting for ECU application…`;
            }
            const applied = await queued.applied();
            if (disposed || attempt !== explicitAttempt) return;
            if (els.explicitStatus) {
              els.explicitStatus.textContent =
                `applied #${applied.seq} (50 %) at ${applied.applied_at_ms} ms`;
            }
          } catch (err) {
            if (disposed || attempt !== explicitAttempt || !els.explicitStatus) return;
            if (err instanceof ActionError) {
              if (queued) {
                els.explicitStatus.textContent =
                  err.outcome === 'unknown'
                    ? `queued #${queued.seq}; apply wait interrupted (unknown/${err.code}) — do not assume applied`
                    : `queued #${queued.seq}; not applied (${err.outcome}/${err.code}): ${err.message}`;
              } else {
                els.explicitStatus.textContent =
                  err.outcome === 'unknown'
                    ? `send outcome unknown (${err.code}) — inspect readings before retrying`
                    : `refused (${err.code}): ${err.message}`;
              }
            } else {
              els.explicitStatus.textContent = String(err);
            }
          } finally {
            if (attempt === explicitAttempt) {
              explicitBusy = false;
              render();
            }
          }
        },
      }),
    );
  }

  cleanups.push(
    watch([front.status, front.clock, front.controls, front.peers], render),
    speedVar.subscribe(render, { periodMs: 50 }),
    throttleVar.subscribe(render, { periodMs: 50 }),
    watch(manual.changes, render),
    watch(waves.series, render),
    watch(momentary.state, render),
  );

  render();

  return function dispose() {
    if (disposed) return;
    disposed = true;
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      cleanups[i]();
    }
    cleanups.length = 0;
    momentary.close();
    waves.close();
    manual.close();
    if (ownsFront) front.close();
  };
}
