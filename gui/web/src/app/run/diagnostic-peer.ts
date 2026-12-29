import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import {
  HttpError,
  diagnosticPeers,
  errorMessage,
  type DiagnosticDefinition,
  type DiagnosticPreparation,
  type DiagnosticTarget,
} from '@vehicle-sil/gui-client/low';
import { GUI_CLIENT, readableSignal } from '../core/session/gui-client';
import { RunAction } from '../core/session/run-action';
import { RunInputLifetime, type RunInputPin } from '../core/session/run-input-lifetime';
import { peerErrorMessage } from './diagnostic-peer-errors';

@Component({
  selector: 'app-diagnostic-peer',
  imports: [MatButtonModule, RunAction],
  templateUrl: './diagnostic-peer.html',
  styles: [
    `
      :host {
        display: block;
        margin-block-start: 1rem;
      }
      .choices {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.75rem;
        margin-block: 0.75rem;
      }
      label {
        display: grid;
        gap: 0.25rem;
        max-width: 100%;
      }
      select {
        font: inherit;
        color: inherit;
        background: var(--mat-sys-surface);
        padding: 0.4rem;
        max-width: 100%;
      }
      code {
        overflow-wrap: anywhere;
      }
    `,
  ],
})
export class DiagnosticPeer {
  private readonly client = inject(GUI_CLIENT);
  private readonly lifetime = inject(RunInputLifetime);
  private readonly destroyed = inject(DestroyRef);
  private readonly variables = readableSignal(this.client.variables.state);
  protected readonly pin = signal<RunInputPin | null>(null);
  protected readonly valid = computed(() => this.lifetime.isCurrent(this.pin()));
  protected readonly definitions = signal<DiagnosticDefinition[] | null>(null);
  protected readonly selected = signal<DiagnosticDefinition | null>(null);
  protected readonly prepared = signal<DiagnosticPreparation | null>(null);
  protected readonly assignments = signal<Record<string, string>>({});
  protected readonly busy = signal(false);
  private readonly notice = signal<{ text: string; target?: DiagnosticTarget } | null>(null);
  protected readonly message = computed(() => {
    const notice = this.notice();
    if (!notice || (notice.target && !this.isActive(notice.target))) return '';
    return notice.text;
  });
  protected readonly revision = signal(0);
  protected readonly ports = computed(() => Object.entries(this.prepared()?.ports ?? {}));
  protected readonly complete = computed(() => {
    const chosen = this.assignments();
    return (
      this.ports().length > 0 &&
      this.ports().every(
        ([port, buses]) => Object.hasOwn(chosen, port) && buses.includes(chosen[port]),
      ) &&
      new Set(Object.values(chosen)).size === this.ports().length
    );
  });
  protected readonly active = computed(() => {
    const saved = new Set(this.definitions()?.flatMap((d) => (d.saved && d.peer ? [d.peer] : [])));
    return this.variables().peers.flatMap((p) =>
      saved.has(p.name) && p.connected && p.incarnation && p.connection_id
        ? [{ peer: p.name, incarnation: p.incarnation, connection_id: p.connection_id }]
        : [],
    );
  });
  private reset() {
    this.revision.update((v) => v + 1);
    this.selected.set(null);
    this.prepared.set(null);
    this.assignments.set({});
    this.notice.set(null);
  }
  protected cancel() {
    this.reset();
    this.definitions.set(null);
    this.pin.set(null);
    this.busy.set(false);
  }
  protected choose(id: string) {
    this.reset();
    this.selected.set(this.definitions()?.find((d) => d.definition_id === id) ?? null);
  }
  protected assign(port: string, bus: string) {
    this.revision.update((v) => v + 1);
    this.assignments.update((a) => ({ ...a, [port]: bus }));
  }
  private async execute(
    action: (api: ReturnType<typeof diagnosticPeers>) => Promise<() => void>,
    target?: DiagnosticTarget,
  ) {
    const pin = this.pin();
    if (this.busy() || !pin?.target || !this.lifetime.isCurrent(pin)) return;
    const rev = this.revision();
    this.busy.set(true);
    this.notice.set(null);
    try {
      const publish = await action(diagnosticPeers(this.client, pin));
      if (!this.destroyed.destroyed && rev === this.revision() && this.lifetime.isCurrent(pin))
        publish();
    } catch (error) {
      if (rev === this.revision() && this.lifetime.isCurrent(pin)) {
        this.prepared.set(null);
        this.notice.set({
          target,
          text: peerErrorMessage(
            error instanceof HttpError ? error.code : undefined,
            errorMessage(error),
          ),
        });
      }
    } finally {
      if (rev === this.revision()) this.busy.set(false);
    }
  }
  protected list() {
    this.cancel();
    this.pin.set(this.lifetime.capture());
    void this.execute(async (api) => {
      const rows = await api.definitions();
      return () => this.definitions.set(rows);
    });
  }
  protected prepare() {
    const choice = this.selected();
    if (!choice) return;
    void this.execute(async (api) => {
      const result = await api.prepare(choice);
      return () => {
        this.assignments.set({});
        this.prepared.set(result);
      };
    });
  }
  protected attach() {
    const prep = this.prepared();
    const choice = this.selected();
    if (!prep || !choice || !this.complete()) return;
    void this.execute(async (api) => {
      const joined = await api.attach(prep.selection_id, this.assignments());
      let rows: DiagnosticDefinition[] | null = null;
      try {
        rows = await api.definitions();
      } catch {
        // Keep the attached diagnostic stoppable even if the post-attach refresh fails.
      }
      return () => {
        this.reset();
        if (rows) {
          this.definitions.set(rows);
        } else {
          this.definitions.update(
            (current) =>
              current?.map((d) => (d === choice ? { ...d, saved: true, peer: joined.peer } : d)) ??
              null,
          );
        }
        this.notice.set({ text: $localize`診断器を追加しました。`, target: joined });
        this.busy.set(false);
      };
    });
  }
  private isActive(target: DiagnosticTarget) {
    return this.active().some(
      (p) =>
        p.peer === target.peer &&
        p.incarnation === target.incarnation &&
        p.connection_id === target.connection_id,
    );
  }
  protected stop(target: DiagnosticTarget) {
    if (!this.isActive(target)) return;
    void this.execute(async (api) => {
      await api.stop(target);
      return () => {
        this.reset();
        this.definitions.set(null);
        this.notice.set({ text: $localize`診断器を停止しました。` });
        this.busy.set(false);
      };
    }, target);
  }
}
