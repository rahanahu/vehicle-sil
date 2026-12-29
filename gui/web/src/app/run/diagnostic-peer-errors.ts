/** Keep the original launcher detail alongside the explanation for the operator. */
export function peerErrorMessage(code: string | undefined, detail: string): string {
  switch (code) {
    case 'peer-op-busy':
      return $localize`ほかの操作中です。状態を確認してください。 ${detail}:detail:`;
    case 'already-active':
      return $localize`すでに起動しています。 ${detail}:detail:`;
    case 'selection-stale':
      return $localize`選択内容が古くなりました。もう一度選び直してください。 ${detail}:detail:`;
    case 'connection-mismatch':
      return $localize`接続先が変わりました。現在の接続を確認してください。 ${detail}:detail:`;
    case 'target-not-running':
      return $localize`停止対象は実行中ではありません。 ${detail}:detail:`;
    default:
      return detail;
  }
}
