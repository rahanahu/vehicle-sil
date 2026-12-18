import { DestroyRef, Injectable, computed, inject } from '@angular/core';
import { GUI_FRONT, readableSignal } from './gui-client';

/** One scope for this tab's editors and its persistent time controls. */
@Injectable({ providedIn: 'root' })
export class ManualInputScreen {
  readonly inputs = inject(GUI_FRONT).createManualInputs();
  readonly changes = readableSignal(this.inputs.changes);
  readonly busy = computed(() => {
    this.changes();
    return this.inputs.busy;
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => this.inputs.close());
  }
}
