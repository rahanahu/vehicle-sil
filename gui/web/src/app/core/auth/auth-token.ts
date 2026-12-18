import { DOCUMENT, DestroyRef, Injectable, inject, signal } from '@angular/core';
import { takeToken } from '@vehicle-sil/gui-client/low';

/** 同じオリジンの別タブ（時間の軸など）へトークンを渡すための BroadcastChannel 名。 */
export const AUTH_CHANNEL_NAME = 'vehicle-sil-gui-auth';

/**
 * サーバーが起動のたびに作るトークン。
 *
 * サーバーは `http://127.0.0.1:<port>/#token=<...>` を表示する。開いた URL の `#token=` を読み、すぐに URL から消し
 * （タブの戻る・進むの履歴からも。閲覧履歴には残ることがある）、メモリと sessionStorage に持つ（ライブラリの `takeToken`）。API は Authorization の Bearer、
 * WebSocket は最初のメッセージで送る。
 *
 * また同じオリジン（`127.0.0.1:<port>`）で開かれた別タブ（中クリックや opener が落ちる WebView 経由の時間の軸ページなど）から
 * BroadcastChannel でトークン要求（`{ type: 'need-token', nonce }`）を受けたら、保持している有効なトークンを返す。
 */
@Injectable({ providedIn: 'root' })
export class AuthToken {
  private readonly document = inject(DOCUMENT);
  private readonly current = signal<string | null>(this.take());
  private readonly refused = signal(false);

  /** いまのトークン。なければ null（サーバーが表示した URL から開いていない）。 */
  readonly token = this.current.asReadonly();

  /** サーバーがトークンを断った（サーバーを起動し直した、など）。 */
  readonly rejected = this.refused.asReadonly();

  constructor() {
    const view = this.document.defaultView;
    const Channel = view?.BroadcastChannel;
    if (typeof Channel === 'function') {
      let channel: BroadcastChannel | null = null;
      try {
        channel = new Channel(AUTH_CHANNEL_NAME);
        channel.addEventListener('message', (event: MessageEvent) => {
          const data = event.data as unknown;
          if (
            typeof data === 'object' &&
            data !== null &&
            !Array.isArray(data) &&
            (data as { type?: unknown }).type === 'need-token'
          ) {
            const nonce = (data as { nonce?: unknown }).nonce;
            const token = this.current();
            if (
              typeof nonce === 'string' &&
              nonce.length > 0 &&
              nonce.length <= 128 &&
              token !== null &&
              !this.refused()
            ) {
              try {
                channel?.postMessage({ type: 'token', nonce, token });
              } catch {
                // ignore closed channel races
              }
            }
          }
        });
      } catch {
        channel = null;
      }
      inject(DestroyRef).onDestroy(() => {
        try {
          channel?.close();
        } catch {
          // ignore
        }
      });
    }
  }

  /** サーバーが断ったことを知らせる（API の 401）。 */
  markRejected(): void {
    this.refused.set(true);
  }

  private take(): string | null {
    const window = this.document.defaultView;
    return window ? takeToken(window) : null;
  }
}
