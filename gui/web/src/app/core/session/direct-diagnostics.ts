import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { ActionError, type RunTarget } from '@vehicle-sil/gui-client';
import { firstValueFrom, timeout } from 'rxjs';
import { GUI_CLIENT, GUI_FRONT } from './gui-client';

export interface Candidate {
  id: string;
  version: string;
  label: string;
}

export interface Channel {
  id: string;
  label: string;
  hw_type: number;
  hw_index: number;
  serial: number;
  hw_channel: number;
  busy: boolean;
  shared: boolean;
}

export interface Preparation {
  version: string;
  peer: string;
  channels: Channel[];
}

export interface DirectStatus {
  instance: string;
  targets: {
    target: string;
    peer: string;
    channel: string;
    state: string;
    result: string | null;
    shared_bus: boolean;
  }[];
}

interface StopResult {
  target: string;
  request: string;
  release: string;
  reason: string | null;
}

export function failure(error: unknown): string {
  if (error instanceof ActionError && error.outcome === 'refused')
    return $localize`拒否` + ' · ' + error.code;
  if (error instanceof HttpErrorResponse && error.status >= 400 && error.status < 500) {
    return $localize`拒否` + ' · HTTP ' + error.status;
  }
  return $localize`送達不明。対象を確認してください。`;
}

@Injectable()
export class DirectDiagnostics {
  private readonly http = inject(HttpClient);
  private readonly front = inject(GUI_FRONT);
  private readonly client = inject(GUI_CLIENT);

  instance() {
    return this.client.session.currentInstance();
  }

  candidates() {
    return firstValueFrom(
      this.http
        .get<{ instance: string; candidates: Candidate[] }>('api/direct/candidates')
        .pipe(timeout(10000)),
    );
  }

  status() {
    return firstValueFrom(this.http.get<DirectStatus>('api/direct').pipe(timeout(10000)));
  }

  prepare(instance: string, row: Candidate) {
    return firstValueFrom(
      this.http
        .post<Preparation>('api/direct/prepare', {
          instance,
          id: row.id,
          version: row.version,
        })
        .pipe(timeout(25000)),
    );
  }

  start(instance: string, version: string, id: string) {
    return firstValueFrom(
      this.http
        .post<{ target: string }>('api/direct/start', { instance, version, id })
        .pipe(timeout(35000)),
    );
  }

  async stopRun(target: RunTarget) {
    await this.front.run.stop({ target });
  }

  async stopDirect(instance: string, targets: string[]) {
    const reply = await firstValueFrom(
      this.http
        .post<{ instance: string; results: StopResult[] }>('api/direct/stop-all', {
          instance,
          targets,
        })
        .pipe(timeout(20000)),
    );
    if (
      reply.instance !== instance ||
      reply.results.length !== targets.length ||
      !targets.every((id) => reply.results.some((r) => r.target === id))
    )
      throw new Error('unconfirmed batch');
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
