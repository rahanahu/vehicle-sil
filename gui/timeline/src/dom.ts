import type { Translator } from './i18n.ts';
import type { MessagePart } from './messages.ts';
import { SVG } from './types.ts';

export type HtmlAttrValue = string | number | boolean | null | undefined | ((ev: Event) => void);

export type HtmlChild = Node | string | null | undefined | false | HtmlChild[];

/** An HTML element; children are elements or strings (set as text, never parsed). */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, HtmlAttrValue>,
  ...children: HtmlChild[]
): HTMLElementTagNameMap[K];
export function h(
  tag: string,
  attrs?: Record<string, HtmlAttrValue>,
  ...children: HtmlChild[]
): HTMLElement;
export function h(
  tag: string,
  attrs?: Record<string, HtmlAttrValue>,
  ...children: HtmlChild[]
): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, val] of Object.entries(attrs || {})) {
    if (val === null || val === undefined || val === false) continue;
    if (k === 'class') e.className = String(val);
    else if (k === 'text') e.textContent = String(val);
    else if (k.startsWith('on') && typeof val === 'function')
      e.addEventListener(k.slice(2), val as EventListener);
    else e.setAttribute(k, val === true ? '' : String(val));
  }
  const flat = (items: HtmlChild[]): void => {
    for (const c of items) {
      if (Array.isArray(c)) {
        flat(c);
      } else if (c !== null && c !== undefined && c !== false) {
        e.append(typeof c === 'string' ? document.createTextNode(c) : c);
      }
    }
  };
  flat(children);
  return e;
}

/** An SVG element. */
export function s(
  tag: string,
  attrs?: Record<string, string | number | null | undefined>,
  parent?: Element | null,
): SVGElement {
  const e = document.createElementNS(SVG, tag);
  for (const [k, val] of Object.entries(attrs || {})) {
    if (val === null || val === undefined) continue;
    if (k === 'text') e.textContent = String(val);
    else e.setAttribute(k, String(val));
  }
  if (parent) parent.append(e);
  return e;
}

export function tooltip<T extends SVGElement>(el: T, text: string): T {
  s('title', { text }, el);
  return el;
}

/** A text of messages.ts into an element: a string, or an array of strings and [tag, text] (never parsed). */
export function fill(el: Element, value: string | MessagePart[]): void {
  const parts = Array.isArray(value) ? value : [value];
  el.replaceChildren(
    ...parts.map((part) => (Array.isArray(part) ? h(part[0], { text: part[1] }) : part)),
  );
}

/** The headings of a table's columns. */
export function cols(tr: Translator, ...names: string[]): string[] {
  return names.map((name) => tr(`col.${name}`));
}
