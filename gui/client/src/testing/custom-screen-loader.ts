// Test-only dynamic loader for examples/gui_custom/screen.js. Do not import from production code.
import type { ActionError, CanFrame, Front, VariableView, watch } from '../index';
import type {
  bindActionButton,
  bindMomentary,
  bindNumberInput,
  createMomentary,
  createWaveforms,
} from '../ui';

export interface CustomScreenModule {
  THROTTLE_REF: string;
  SPEED_REF: string;
  deriveReadingState(
    status: ReturnType<Front['status']['get']>,
    clock: ReturnType<Front['clock']['get']>,
    view: VariableView,
  ): {
    kind: string;
    current: boolean;
    live: boolean;
    initialHold: boolean;
    measuredValue: unknown;
    lastValue: unknown;
    availability: string;
    sampleMs: number | null;
    simMs: number | null;
  };
  deriveInputState(
    view: VariableView,
    manual: ReturnType<Front['createManualInputs']> | null,
    ref: string,
  ): {
    draftValue: unknown;
    pendingTarget: 'none' | 'match' | 'mismatch' | 'unknown';
    draftDiscarded: boolean;
    coalescedPending: unknown;
    writePhase: string;
    writeSeq: number | null;
    writeValue: unknown;
    appliedAtMs: number | null;
    problemCode: string | null;
    problemMessage: string | null;
    timeFailure: {
      op: string;
      error: ActionError;
      timeOutcome: ActionError['outcome'];
    } | null;
    advancing: boolean;
    canWrite: boolean;
  };
  copyPublicCanFrame(frame: CanFrame): CanFrame;
  buildWaveformSegments(
    points: readonly { sampleMs: number; value: unknown }[],
    breakAfterMs: Iterable<number> | null | undefined,
    simMs: number | null,
    windowMs: number,
  ): { sampleMs: number; value: number }[][];
  mountCustomScreen(
    front: Front,
    doc: unknown,
    deps: {
      watch: typeof watch;
      ActionError: typeof ActionError;
      createWaveforms: typeof createWaveforms;
      createMomentary: typeof createMomentary;
      bindMomentary: typeof bindMomentary;
      bindActionButton: typeof bindActionButton;
      bindNumberInput: typeof bindNumberInput;
      ownsFront?: boolean;
    },
  ): () => void;
}

const SCREEN_URL = new URL('../../../../examples/gui_custom/screen.js', import.meta.url).href;

export async function loadCustomScreenModule(): Promise<CustomScreenModule> {
  return (await import(SCREEN_URL)) as CustomScreenModule;
}
