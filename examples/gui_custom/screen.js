// Pure state-derivation helpers and screen controller for a custom HTML/CSS screen on
// @vehicle-sil/gui-client (existing public API only, no <vsil-*> custom elements).

export const THROTTLE_REF = 'Engine.engine.throttle';
export const SPEED_REF = 'Engine.engine.speed';

/**
 * Derives an honest measured-value display model from FrontStatus, FrontClock, and VariableView.
 *
 * - Always reads `view.value` (never `view.display_value`, which includes optimistic pending/sending values).
 * - Treats `0` and `false` as valid measured values (`view.value !== null`).
 * - Separates 0 ms initial hold (`holding`), awaiting stop point, resuming with a paused sample
 *   (`condition.kind === 'live' && condition.reading.paused === true`), peer disconnection, inactive I/O,
 *   and link disconnection from live readings.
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
      else kind = view.value === null ? 'no-value' : 'paused';
    } else if (cond.kind === 'live') {
      if (view.peer_connected === false) kind = 'peer-disconnected';
      else if (status.run === 'paused') kind = 'awaiting-stop-point';
      else if (cond.reading.paused === true) kind = 'resuming';
      else kind = view.value === null ? 'no-value' : 'live';
    }
  }

  const hasValue = view.value !== null;
  const activeAvailability = view.availability !== 'inactive';
  const current = (kind === 'live' || kind === 'paused') && hasValue && activeAvailability;
  return {
    kind,
    current,
    live: kind === 'live' && hasValue && activeAvailability,
    initialHold: kind === 'holding',
    measuredValue: current ? view.value : null,
    lastValue: view.value,
    availability: view.availability,
    sampleMs: view.sample_ms,
    simMs: clock.sim_ms,
  };
}

/**
 * Separates the four ordinary-input axes:
 * 1. Local unsent paused edit (`manual.pending(ref)` / `manual.discarded`)
 * 2. Coalesced in-flight pending write (`view.pending_value`)
 * 3. Write lifecycle (`view.write_phase`, `view.write_status`, `view.problem` [strictly `Reason | null`])
 * 4. Time-command failure after confirmed write receipt (`manual.queuedFailure`)
 */
export function deriveInputState(view, manual, ref) {
  const status = view.write_status;
  const problem = view.problem;
  return {
    draftValue: manual ? manual.pending(ref) : null,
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

function formatMeasured(reading, unit) {
  if (reading.measuredValue === null) return '—';
  const raw =
    typeof reading.measuredValue === 'number'
      ? Number.isInteger(reading.measuredValue)
        ? String(reading.measuredValue)
        : reading.measuredValue.toFixed(1)
      : String(reading.measuredValue);
  return unit ? `${raw} ${unit}` : raw;
}

function formatWriteSummary(input) {
  const parts = [input.writePhase];
  if (input.writeSeq !== null) parts.push(`#${input.writeSeq}`);
  if (input.writeValue !== null) parts.push(`value=${input.writeValue}`);
  if (input.appliedAtMs !== null) parts.push(`at ${input.appliedAtMs} ms`);
  if (input.problemCode !== null) parts.push(`(${input.problemCode}: ${input.problemMessage})`);
  return parts.join(' ');
}

function drawWaveformPoints(canvas, points, simMs, windowMs) {
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  if (simMs === null || !points || points.length === 0) return;

  // Plot discrete points against virtual time (point.sampleMs) so gaps/restarts are never interpolated.
  ctx.fillStyle = '#2563eb';
  const maxRpm = 3200;
  for (const pt of points) {
    if (typeof pt.value !== 'number' || !Number.isFinite(pt.value)) continue;
    const age = simMs - pt.sampleMs;
    if (age < 0 || age > windowMs) continue;
    const x = Math.round(((windowMs - age) / windowMs) * (w - 8)) + 2;
    const clamped = Math.max(0, Math.min(maxRpm, pt.value));
    const y = Math.round((1 - clamped / maxRpm) * (h - 8)) + 2;
    ctx.fillRect(x, y, 4, 4);
  }
}

/**
 * Mounts the custom HTML/CSS screen onto `doc` using a single `ManualInputs` and `RunInputLifetime`.
 * Only closes `front` on dispose when `ownsFront: true` (never close a shared or borrowed `Front`).
 */
export function mountCustomScreen(front, doc, deps) {
  const {
    watch,
    ActionError,
    createWaveforms,
    createMomentary,
    bindMomentary,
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

  const manual = front.createManualInputs();
  const lifetime = front.createRunInputLifetime();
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
  let lastMomentaryOutcome = null;
  let actionMessageFromStatus = false;
  let formPin = null;
  let applyPointerActive = false;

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
    if (runTerminalOrAbsent) {
      formPin = null;
      applyPointerActive = false;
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

    if (els.rpmValue) {
      els.rpmValue.textContent = formatMeasured(rpmReading, speedView.unit);
      els.rpmValue.dataset.current = String(rpmReading.current);
    }
    if (els.rpmState) {
      els.rpmState.textContent = `${rpmReading.kind} · availability=${rpmReading.availability}`;
    }
    if (els.throttleMeasured) {
      els.throttleMeasured.textContent = formatMeasured(thrReading, throttleView.unit);
      els.throttleMeasured.dataset.current = String(thrReading.current);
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

    const canEditOrdinary = online && inputState.canWrite && !opBusy;
    if (els.numericInput) els.numericInput.disabled = !canEditOrdinary;
    if (els.applyBtn) els.applyBtn.disabled = !canEditOrdinary;
    for (const presetBtn of [els.preset15, els.preset75, els.preset85]) {
      if (presetBtn) presetBtn.disabled = !canEditOrdinary;
    }

    if (els.btnEnqueue50) {
      els.btnEnqueue50.disabled =
        !online || opBusy || explicitBusy || !throttleView.can_write || status.target === null;
    }

    // 4-axis ordinary input readout
    if (els.draftStatus) {
      els.draftStatus.textContent =
        inputState.draftValue !== null
          ? `unsent ${inputState.draftValue} % (target fixed at edit time)`
          : inputState.draftDiscarded
            ? 'discarded (simulation left edited pause)'
            : 'none';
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

    const series = waves.series.get();
    const points = series[0]?.points ?? [];
    drawWaveformPoints(els.rpmWave, active ? points : [], active ? clock.sim_ms : null, waveWindowMs);
    if (els.waveMeta) {
      els.waveMeta.textContent =
        `${points.length} pts (virtual-time sampleMs, live ring buffer; use run.start({ record: [...] }) + front.timeline() for recorded history)`;
    }
  };

  // Pin-captured run/time button helper
  const bindActionButton = (button, mode, runAction) => {
    if (!button) return;
    let capturedPin = null;
    const capture = () => {
      if (!button.disabled) capturedPin = lifetime.capture();
    };
    listen(button, 'pointerdown', capture);
    listen(button, 'keydown', (e) => {
      if (!e.repeat && (e.key === 'Enter' || e.key === ' ')) capture();
    });
    listen(button, 'click', async (e) => {
      const pin = capturedPin ?? (e.detail === 0 ? lifetime.capture() : null);
      capturedPin = null;
      if (disposed || button.disabled || !pin) return;
      const valid =
        mode === 'stop'
          ? lifetime.isSameRun(pin) && pin.target !== null
          : mode === 'point'
            ? lifetime.isCurrent(pin, 'point')
            : lifetime.isCurrent(pin);
      if (!valid) return;

      const isStop = mode === 'stop';
      if (isStop) stopBusy = true;
      else opBusy = true;
      clearActionMessage();
      render();
      try {
        await runAction(pin);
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
    });
  };

  bindActionButton(els.btnStart, 'run', () =>
    front.run.start({ speed: 1 }, { waitUntil: 'ready' }),
  );
  bindActionButton(els.btnStartPaused, 'run', () =>
    front.run.start({ start_paused: true }, { waitUntil: 'ready' }),
  );
  bindActionButton(els.btnPause, 'run', (pin) => front.time.pause({ target: pin.target }));
  bindActionButton(els.btnStep10, 'point', (pin) => manual.step(10, pin));
  bindActionButton(els.btnStep100, 'point', (pin) => manual.step(100, pin));
  bindActionButton(els.btnResume, 'point', (pin) => manual.resume(pin));
  bindActionButton(els.btnStop, 'stop', (pin) => front.run.stop({ target: pin.target }));

  // Ordinary presets: capture at gesture start, write via ManualInputs
  for (const presetBtn of [els.preset15, els.preset75, els.preset85]) {
    if (!presetBtn) continue;
    const presetVal = Number(presetBtn.dataset.preset);
    let presetPin = null;
    const capturePreset = () => {
      if (!presetBtn.disabled) presetPin = manual.capture();
    };
    listen(presetBtn, 'pointerdown', capturePreset);
    listen(presetBtn, 'keydown', (e) => {
      if (!e.repeat && (e.key === 'Enter' || e.key === ' ')) capturePreset();
    });
    listen(presetBtn, 'click', (e) => {
      const pin = presetPin ?? (e.detail === 0 ? manual.capture() : null);
      presetPin = null;
      if (disposed || presetBtn.disabled || !pin || !Number.isFinite(presetVal)) return;
      clearActionMessage();
      const accepted = manual.write(throttleRef, presetVal, pin);
      if (!accepted) {
        setActionMessage(`refused: could not accept ${presetVal} % at current state`, false);
      }
      render();
    });
  }

  // Ordinary numeric form: submit-only (no duplicate Enter + change write), permits intentional same-value re-apply.
  // Capture the edit pin once when editing starts (never overwrite mid-edit on subsequent keystrokes),
  // and clear it when focus leaves the form without activating Apply, on Escape, on submit, or on run end.
  const captureFormPinIfUnset = () => {
    if (!formPin && !els.numericInput?.disabled) formPin = manual.capture();
  };
  listen(els.numericInput, 'focus', captureFormPinIfUnset);
  listen(els.numericInput, 'keydown', (e) => {
    if (e.key === 'Escape') {
      formPin = null;
      return;
    }
    if (!e.repeat && e.key !== 'Enter') captureFormPinIfUnset();
  });
  listen(els.numericInput, 'input', captureFormPinIfUnset);
  listen(els.numericInput, 'blur', (e) => {
    const movingToApply = e?.relatedTarget === els.applyBtn || applyPointerActive;
    applyPointerActive = false;
    if (!movingToApply) formPin = null;
  });
  listen(els.applyBtn, 'pointerdown', () => {
    if (els.applyBtn?.disabled) return;
    applyPointerActive = true;
    if (!formPin) formPin = manual.capture();
  });
  listen(els.applyBtn, 'pointercancel', () => {
    applyPointerActive = false;
  });
  listen(els.applyBtn, 'blur', (e) => {
    applyPointerActive = false;
    if (e?.relatedTarget !== els.numericInput) formPin = null;
  });
  listen(els.applyBtn, 'keydown', (e) => {
    if (!e.repeat && (e.key === 'Enter' || e.key === ' ') && !formPin && !els.applyBtn?.disabled) {
      formPin = manual.capture();
    }
  });
  listen(els.form, 'submit', (e) => {
    e.preventDefault();
    applyPointerActive = false;
    if (disposed || els.applyBtn?.disabled || !els.numericInput) return;
    const raw = els.numericInput.value.trim();
    const parsed = Number(raw);
    const pin = formPin ?? manual.capture();
    formPin = null;
    if (raw === '' || !Number.isFinite(parsed)) {
      setActionMessage('invalid-argument: enter a finite number', false);
      return;
    }
    clearActionMessage();
    const accepted = manual.write(throttleRef, parsed, pin);
    if (!accepted) {
      setActionMessage(`refused: ${parsed} % was not accepted`, false);
    }
    render();
  });

  // Explicit immediate send: separates receipt (`enqueue`) from application (`applied`) and interrupted wait (`unknown`).
  if (els.btnEnqueue50) {
    let explicitPin = null;
    const captureExplicit = () => {
      if (!els.btnEnqueue50.disabled) explicitPin = lifetime.capture();
    };
    listen(els.btnEnqueue50, 'pointerdown', captureExplicit);
    listen(els.btnEnqueue50, 'keydown', (e) => {
      if (!e.repeat && (e.key === 'Enter' || e.key === ' ')) captureExplicit();
    });
    listen(els.btnEnqueue50, 'click', async (e) => {
      const pin = explicitPin ?? (e.detail === 0 ? lifetime.capture() : null);
      explicitPin = null;
      if (disposed || els.btnEnqueue50.disabled || !pin || !lifetime.isCurrent(pin) || !pin.target) {
        return;
      }
      const attempt = ++explicitAttempt;
      explicitBusy = true;
      if (els.explicitStatus) els.explicitStatus.textContent = 'sending 50 %…';
      render();
      let queued = null;
      try {
        queued = await throttleVar.enqueue(50, { target: pin.target });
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
    });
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
