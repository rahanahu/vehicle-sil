import { Injectable, inject } from '@angular/core';
import {
  ActionError,
  type DirectCandidate,
  type DirectChannel,
  type DirectPreparation,
  type DirectStatus,
  type RunTarget,
} from '@vehicle-sil/gui-client';
import { GUI_CLIENT, GUI_FRONT } from './gui-client';

export type Candidate = DirectCandidate;
export type Channel = DirectChannel;
export type Preparation = DirectPreparation;
export type { DirectStatus };

export function failure(error: unknown): string {
  if (error instanceof ActionError && error.outcome === 'refused')
    return $localize`拒否` + ' · ' + error.code;
  return $localize`送達不明。対象を確認してください。`;
}

@Injectable()
export class DirectDiagnostics {
  private readonly front = inject(GUI_FRONT);
  private readonly client = inject(GUI_CLIENT);

  instance() {
    return this.client.session.currentInstance();
  }

  candidates() {
    return this.front.direct.candidates();
  }

  status() {
    return this.front.direct.status();
  }

  prepare(instance: string, row: Candidate) {
    return this.front.direct.prepare({ instance, id: row.id, version: row.version });
  }

  start(instance: string, version: string, id: string) {
    return this.front.direct.start({ instance, version, id });
  }

  async stopRun(target: RunTarget) {
    await this.front.run.stop({ target });
  }

  async stopDirect(instance: string, targets: string[]) {
    const reply = await this.front.direct.stopAll({ instance, targets });
    return (
      reply.results
        .map((r) => {
          const request =
            r.request === 'failed'
              ? $localize`停止失敗`
              : r.request === 'unknown'
                ? $localize`送達不明`
                : r.request;
          const release = r.release === 'released' ? $localize`回収済み` : $localize`未回収`;
          return [r.target, request, release, r.reason].filter(Boolean).join(' · ');
        })
        .join(' / ') || $localize`対象なし`
    );
  }
}
