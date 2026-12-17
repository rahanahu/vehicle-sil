import { DestroyRef, Directive, ElementRef, inject, input } from '@angular/core';
import { RunInputLifetime, RunInputPin } from './run-input-lifetime';

interface Activation {
  readonly button: HTMLButtonElement;
  readonly pin: RunInputPin | null;
  readonly context: unknown;
}

/**
 * Preserves native button clicks and form submission. A physical click belongs to its press,
 * and Space belongs to its initial keydown. Capture runs before Material's own click handler.
 */
@Directive({ selector: '[appRunAction]' })
export class RunAction {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly lifetime = inject(RunInputLifetime);
  readonly appRunActionContext = input<() => unknown>(() => undefined);

  private mouse: Activation | undefined;
  private key: { key: string; activation: Activation } | undefined;
  private keyExpiry: ReturnType<typeof setTimeout> | undefined;
  private submitClick: Activation | undefined;
  private submitExpiry: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    const listeners = new AbortController();
    const capture = { capture: true, signal: listeners.signal };
    this.host.addEventListener('pointerdown', this.pointerDown, capture);
    this.host.addEventListener('mousedown', this.chordDown, capture);
    this.host.addEventListener('pointercancel', () => (this.mouse = undefined), capture);
    this.host.addEventListener('keydown', this.keyDown, capture);
    this.host.addEventListener('keyup', this.keyUp, capture);
    this.host.addEventListener('focusout', () => this.clearKey(), capture);
    this.host.addEventListener('click', this.click, capture);
    if (this.host instanceof HTMLFormElement) {
      this.host.addEventListener('submit', this.submit, capture);
    }
    inject(DestroyRef).onDestroy(() => {
      listeners.abort();
      this.clearKey();
      clearTimeout(this.submitExpiry);
    });
  }

  private defaultSubmit(): HTMLButtonElement | null {
    return this.host.querySelector('button[type="submit"]');
  }

  private button(event: Event): HTMLButtonElement | null {
    if (!(event.target instanceof Element)) return null;
    const candidate = event.target.closest('button') ?? event.target.closest('label')?.control;
    if (!(candidate instanceof HTMLButtonElement) || !this.host.contains(candidate)) return null;
    if (this.host instanceof HTMLFormElement && candidate.type !== 'submit') return null;
    return candidate;
  }

  private enabled(button: HTMLButtonElement): boolean {
    return !button.disabled && button.getAttribute('aria-disabled') !== 'true';
  }

  private capture(button: HTMLButtonElement): Activation {
    return {
      button,
      pin: this.enabled(button) ? this.lifetime.capture() : null,
      context: this.appRunActionContext()(),
    };
  }

  private matches(activation: Activation | undefined, button: HTMLButtonElement): boolean {
    return (
      activation?.button === button &&
      this.lifetime.isCurrent(activation.pin) &&
      Object.is(activation.context, this.appRunActionContext()())
    );
  }

  private clearKey(): void {
    clearTimeout(this.keyExpiry);
    this.key = undefined;
  }

  private pointerDown = (event: PointerEvent): void => {
    if (event.button === 0) this.recordMouse(event);
  };

  private chordDown = (event: MouseEvent): void => {
    // Pointerdown is dispatched only for the first button in a chord.
    if (event.button === 0 && event.buttons > 1) this.recordMouse(event);
  };

  private recordMouse(event: Event): void {
    const button = this.button(event);
    this.mouse = button ? this.capture(button) : undefined;
  }

  private keyDown = (event: KeyboardEvent): void => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      (event.key !== 'Enter' && event.key !== ' ')
    ) {
      return;
    }
    // Implicit form submission fires a click on the default submit button.
    const button =
      this.button(event) ??
      (event.key === 'Enter' && event.target instanceof HTMLInputElement
        ? this.defaultSubmit()
        : null);
    if (!button) return;
    if (event.repeat) {
      event.preventDefault();
      return;
    }
    this.clearKey();
    this.key = { key: event.key, activation: this.capture(button) };
  };

  private keyUp = (event: KeyboardEvent): void => {
    if (event.key !== this.key?.key) {
      if (event.key === ' ' && this.button(event)) event.preventDefault();
      return;
    }
    // Space's default action follows keyup. If canceled, the next independent click can proceed.
    this.keyExpiry = setTimeout(() => this.clearKey(), 0);
  };

  private click = (event: MouseEvent): void => {
    const button = this.button(event);
    if (!button) return;
    const physical = event.detail > 0 || (event instanceof PointerEvent && event.pointerId >= 0);
    const activation = physical ? this.mouse : (this.key?.activation ?? this.capture(button));
    const onButton = event.target instanceof Node && button.contains(event.target);
    if (onButton) {
      if (physical) this.mouse = undefined;
      else this.clearKey();
    }
    if (!this.matches(activation, button) || !this.enabled(button)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (!onButton) return;

    // A mouse/key combination can complete only once on this button. Keep a held Space
    // recognizable until keyup, so its subsequent default click cannot start a new operation.
    this.mouse = undefined;
    if (this.key) this.key = { ...this.key, activation: { ...this.key.activation, pin: null } };

    if (this.host instanceof HTMLFormElement) {
      this.submitClick = activation;
      // Native click dispatch can run microtasks before the default submit.
      clearTimeout(this.submitExpiry);
      this.submitExpiry = setTimeout(() => (this.submitClick = undefined), 0);
    }
  };

  private submit = (event: Event): void => {
    const click = this.submitClick;
    this.submitClick = undefined;
    clearTimeout(this.submitExpiry);
    if (click && !this.matches(click, click.button)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
}
