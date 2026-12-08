import { Component } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatDialogModule } from '@angular/material/dialog';

/**
 * 「強制停止」の確かめ。既定のフォーカスは「やめる」（Enter の押し続けや連打で強制終了しない）。
 * 閉じた値は、止めるなら true。
 */
@Component({
  selector: 'app-force-stop-dialog',
  imports: [MatButtonModule, MatDialogModule],
  template: `
    <h2 mat-dialog-title i18n="@@forceStopDialogTitle">強制停止しますか</h2>
    <mat-dialog-content>
      <p i18n="@@forceStopDialogBody">
        participant の終わりを待たずに、ランチャーに強制停止を頼みます。participant
        が書き終えていない結果やログは失われることがあります。
      </p>
    </mat-dialog-content>
    <mat-dialog-actions [align]="'end'">
      <button matButton type="button" [mat-dialog-close]="false" cdkFocusInitial i18n>
        やめる
      </button>
      <button
        matButton="filled"
        type="button"
        class="danger"
        data-testid="force-stop-confirm"
        [mat-dialog-close]="true"
        i18n="@@forceStopLabel"
      >
        強制停止
      </button>
    </mat-dialog-actions>
  `,
  styles: `
    .danger {
      --mat-button-filled-container-color: var(--mat-sys-error);
      --mat-button-filled-label-text-color: var(--mat-sys-on-error);
    }
  `,
})
export class ForceStopDialog {}
