// Bundles the parts (custom elements, src/elements/index.ts) into one ES module that imports the main entry instead of
// copying it: the main entry keeps the page's one shared connection (`connect()`), and a copy of it would make a second.
// Also emits the zero-build baseline stylesheet (`vehicle-sil-elements.css`) and standalone Custom Panel SDK
// declaration file (`panel.d.ts`) into `dirname(outfile)`.
//
//   node build-elements.mjs <outfile> <main-entry-specifier>     (borrows esbuild from gui/web/node_modules)
//
// For example `node build-elements.mjs build/gui-client/vehicle-sil-gui-elements.mjs ./vehicle-sil-gui-client.mjs`.
// Used by `npm run build:client` (gui/web) and by pack.mjs.
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLIENT = dirname(fileURLToPath(import.meta.url));
const fromWeb = createRequire(join(CLIENT, '..', 'web', 'package.json'));

/**
 * Self-contained TypeScript declarations for zero-build custom dashboard panels (`/vsil/panel.d.ts` and
 * `<tools>/client/panel.d.ts`). Keep in sync with `gui/client/src/panel.ts`.
 */
export const PANEL_DTS = `// Standalone type declarations for vehicle-sil custom dashboard panels (/vsil/panel.d.ts).
// Use with JSDoc in zero-build panels served by vehicle-sil-gui:
//
//   /** @typedef {import('/vsil/panel.d.ts').PanelContext} PanelContext */
//   import { definePanel } from '/vsil/vehicle-sil-gui-client.mjs';
//
// To type-check zero-build panels locally with \`tsc --noEmit --checkJs\`, map both
// '/vsil/panel.d.ts' and '/vsil/vehicle-sil-gui-client.mjs' in tsconfig.json (adjust
// the path if your unpacked tools live elsewhere, e.g. './build/gui-client/panel.d.ts'
// in a repository checkout or './node_modules/@vehicle-sil/gui-client/dist/panel.d.ts'):
//
//   {
//     "compilerOptions": {
//       "allowJs": true,
//       "checkJs": true,
//       "noEmit": true,
//       "target": "es2022",
//       "module": "esnext",
//       "moduleResolution": "bundler",
//       "paths": {
//         "/vsil/panel.d.ts": ["./tools/current/client/panel.d.ts"],
//         "/vsil/vehicle-sil-gui-client.mjs": ["./tools/current/client/panel.d.ts"]
//       }
//     },
//     "include": ["panels/**/*.js", "panels/**/*.mjs"]
//   }
//
// DOM note: when passing \`styles\` to \`definePanel\` / \`mountPanel\`, a \`<style data-vsil-panel-style>\`
// element is prepended to \`ctx.host\`. Append a dedicated container (\`ctx.host.append(root)\`) and
// call \`root.replaceChildren(...)\` instead of \`ctx.host.replaceChildren(...)\` so injected styles
// are not removed.

export type PanelVariableScalar = number | boolean | string;
export type PanelVariableValue = number | boolean | null;
export type PanelVariableAvailability = 'unknown' | 'active' | 'inactive';
export type PanelWriteOutcomePhase =
  | 'idle'
  | 'sending'
  | 'queued'
  | 'applied'
  | 'not-applied'
  | 'unknown';

export interface PanelVariableRef {
  peer: string;
  name: string;
}

export interface PanelEnumItem {
  readonly name: string;
  readonly value: number;
}

export interface PanelReason {
  code: string;
  message: string;
}

export interface PanelVariableInfo {
  name: string;
  type: string;
  role: string;
  writable: boolean;
  builtin: boolean;
  unit: string;
  min: number | null;
  max: number | null;
  step: number | null;
  description: string;
  enum: { name: string; value: number }[] | null;
}

export interface PanelWriteTarget {
  readonly instance: string;
  readonly run_id: string;
}

export interface PanelSubscribeOptions {
  readonly signal?: AbortSignal;
  readonly immediate?: boolean;
  readonly periodMs?: number;
}

export interface PanelWriteOptions {
  atMs?: number;
  late?: 'reject' | 'apply';
  timeoutMs?: number;
  keepalive?: boolean;
  allowPausedWait?: boolean;
  target?: PanelWriteTarget;
  signal?: AbortSignal;
}

export interface PanelWriteLatestOptions {
  atMs?: number;
  late?: 'reject' | 'apply';
  target?: PanelWriteTarget;
  signal?: AbortSignal;
}

export interface PanelRangeInputLike {
  value: string;
  readonly valueAsNumber: number;
  min: string;
  max: string;
  step: string;
  disabled: boolean;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void;
}

export interface PanelBindRangeOptions {
  readonly signal?: AbortSignal;
  readonly periodMs?: number;
  readonly commitOn?: 'input' | 'change';
  readonly onInput?: (value: number) => void;
}

export interface PanelWriteResult {
  readonly run_id: string;
  readonly seq: number;
  readonly peer: string;
  readonly name: string;
  readonly value: PanelVariableScalar;
  readonly applied_at_ms: number | null;
  readonly late: boolean;
}

export interface PanelQueuedWrite {
  readonly run_id: string;
  readonly seq: number;
  readonly peer: string;
  readonly name: string;
  readonly value: PanelVariableScalar;
  applied(options?: {
    timeoutMs?: number;
    readonly allowPausedWait?: boolean;
    signal?: AbortSignal;
  }): Promise<PanelWriteResult>;
}

export interface PanelVariableView {
  readonly info: PanelVariableInfo | null;
  readonly value: PanelVariableValue;
  readonly display_value: PanelVariableValue;
  readonly pending_value: PanelVariableScalar | null;
  readonly text: string;
  readonly unit: string;
  readonly min: number | null;
  readonly max: number | null;
  readonly step: number | null;
  readonly sample_ms: number | null;
  readonly sample_ns: bigint | null;
  readonly sample_seq: bigint | null;
  readonly peer_connected: boolean | null;
  readonly stale: boolean;
  readonly note: string | null;
  readonly availability: PanelVariableAvailability;
  readonly can_write: boolean;
  readonly why: PanelReason | null;
  readonly writing: boolean;
  readonly write_phase: PanelWriteOutcomePhase;
  readonly problem: PanelReason | null;
}

export interface PanelFrontVariable {
  get(): PanelVariableView;
  subscribe(
    listener: (value: PanelVariableView) => void,
    options?: PanelSubscribeOptions,
  ): () => void;
  enqueue(value: PanelVariableScalar, options?: PanelWriteOptions): Promise<PanelQueuedWrite>;
  write(value: PanelVariableScalar, options?: PanelWriteOptions): Promise<PanelWriteResult>;
  writeLatest(value: PanelVariableScalar, options?: PanelWriteLatestOptions): void;
  bindRange(input: PanelRangeInputLike, options?: PanelBindRangeOptions): () => void;
}

export interface PanelFront {
  variable(ref: string | PanelVariableRef): PanelFrontVariable;
}

export interface DashboardPanelProps<
  Options extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly front: PanelFront;
  readonly options: Options;
  readonly variables: readonly PanelVariableRef[];
}

export interface PanelVariableSnapshot {
  readonly ref: PanelVariableRef;
  readonly view: PanelVariableView;
  readonly info: PanelVariableInfo | null;
  readonly value: PanelVariableValue;
  readonly display_value: PanelVariableValue;
  readonly text: string;
  readonly unit: string;
  /** Declared enum label for the confirmed value, or \`null\` when not an enum or unmatched. */
  readonly enum_label: string | null;
  /** Declared enum label for \`display_value\`, or \`null\` when not an enum or unmatched. */
  readonly display_enum_label: string | null;
  /** Declared enum choices for enum variables (empty array otherwise). */
  readonly items: readonly PanelEnumItem[];
  readonly can_write: boolean;
  readonly why: PanelReason | null;
  readonly writing: boolean;
  readonly write_phase: PanelWriteOutcomePhase;
  readonly problem: PanelReason | null;
}

export interface PanelVariableHandle {
  readonly ref: PanelVariableRef;
  readonly variable: PanelFrontVariable;
  get(): PanelVariableSnapshot;
  subscribe(
    listener: (snapshot: PanelVariableSnapshot) => void,
    options?: PanelSubscribeOptions,
  ): () => void;
  writeLatest(value: PanelVariableScalar, options?: PanelWriteLatestOptions): void;
  enqueue(value: PanelVariableScalar, options?: PanelWriteOptions): Promise<PanelQueuedWrite>;
  write(value: PanelVariableScalar, options?: PanelWriteOptions): Promise<PanelWriteResult>;
  bindRange(input: PanelRangeInputLike, options?: PanelBindRangeOptions): () => void;
}

export type PanelCleanup = () => void;

export interface PanelMounted<Options extends Record<string, unknown> = Record<string, unknown>> {
  update?: (context: PanelContext<Options>) => void;
  dispose?: () => void;
}

export type PanelMountResult<Options extends Record<string, unknown> = Record<string, unknown>> =
  | void
  | PanelCleanup
  | PanelMounted<Options>;

export interface PanelContext<
  Options extends Record<string, unknown> = Record<string, unknown>,
> extends DashboardPanelProps<Options> {
  readonly host: HTMLElement;
  readonly handles: readonly PanelVariableHandle[];
  readonly signal: AbortSignal;
  variable(refOrIndex: PanelVariableRef | string | number): PanelVariableHandle | null;
  onCleanup(fn: PanelCleanup): void;
}

export type PanelMountFn<Options extends Record<string, unknown> = Record<string, unknown>> = (
  context: PanelContext<Options>,
) => PanelMountResult<Options>;

export interface PanelDefinition<
  Options extends Record<string, unknown> = Record<string, unknown>,
> {
  mount: PanelMountFn<Options>;
  styles?: string;
}

export type PanelElementConstructor<
  Options extends Record<string, unknown> = Record<string, unknown>,
> = new () => HTMLElement & Partial<DashboardPanelProps<Options>>;

export type PanelImplementation<Options extends Record<string, unknown> = Record<string, unknown>> =
  | PanelMountFn<Options>
  | PanelDefinition<Options>
  | PanelElementConstructor<Options>;

export interface PanelMountHandle<
  Options extends Record<string, unknown> = Record<string, unknown>,
> {
  update(nextProps?: Partial<DashboardPanelProps<Options>>): void;
  dispose(): void;
}

export interface DefinePanelOptions {
  customElements?: Pick<CustomElementRegistry, 'define' | 'get'>;
  HTMLElement?: typeof HTMLElement;
}

export interface DefinePanelResult {
  readonly tag: string;
  readonly hotReloaded: boolean;
  readonly external: boolean;
}

export declare function createPanelVariableHandle(
  front: PanelFront,
  ref: PanelVariableRef | string,
  registerCleanup?: (fn: PanelCleanup) => void,
): PanelVariableHandle;

export declare function mountPanel<
  Options extends Record<string, unknown> = Record<string, unknown>,
>(
  host: HTMLElement,
  impl: PanelMountFn<Options> | PanelDefinition<Options>,
  props?: Partial<DashboardPanelProps<Options>>,
): PanelMountHandle<Options>;

export declare function definePanel<
  Options extends Record<string, unknown> = Record<string, unknown>,
>(
  tag: string,
  impl: PanelImplementation<Options>,
  options?: DefinePanelOptions,
): DefinePanelResult;
`;

/**
 * Writes `outfile`, the baseline stylesheet (`vehicle-sil-elements.css`), and standalone panel types (`panel.d.ts`)
 * into `dirname(outfile)`.
 * `mainEntry` is what the parts import (`../index` in the sources) written as the browser will read it.
 */
export async function buildElements(outfile, mainEntry) {
  const mainEntryIsExternal = {
    name: 'main-entry-is-external',
    setup(build) {
      build.onResolve({ filter: /^\.\.\/index$/ }, () => ({ path: mainEntry, external: true }));
    },
  };
  await fromWeb('esbuild').build({
    entryPoints: [join(CLIENT, 'src', 'elements', 'index.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    outfile,
    plugins: [mainEntryIsExternal],
    logLevel: 'error',
  });
  const outDir = dirname(outfile);
  mkdirSync(outDir, { recursive: true });
  copyFileSync(
    join(CLIENT, 'src', 'elements', 'elements.css'),
    join(outDir, 'vehicle-sil-elements.css'),
  );
  writeFileSync(join(outDir, 'panel.d.ts'), PANEL_DTS);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [outfile, mainEntry] = process.argv.slice(2);
  if (!outfile || !mainEntry) {
    console.error('usage: node build-elements.mjs <outfile> <main-entry-specifier>');
    process.exit(2);
  }
  await buildElements(outfile, mainEntry);
}
