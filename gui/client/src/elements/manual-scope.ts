// A session (or the document for ungrouped parts) is one editing screen.
import { createManualInputs } from '../index';
import type { Front, ManualInputs } from '../index';
import { findSessionHost } from './part';

const scopes = new WeakMap<object, Map<Front, { manual: ManualInputs; refs: number }>>();

export function borrowManualInputs(
  element: HTMLElement,
  front: Front,
): {
  manual: ManualInputs;
  release: () => void;
} {
  const owner = findSessionHost(element) ?? element.ownerDocument;
  let entries = scopes.get(owner);
  if (!entries) {
    entries = new Map();
    scopes.set(owner, entries);
  }
  let entry = entries.get(front);
  if (!entry) {
    entry = { manual: createManualInputs(front), refs: 0 };
    entries.set(front, entry);
  }
  entry.refs++;
  const borrowed = entry;
  let released = false;
  return {
    manual: borrowed.manual,
    release: () => {
      if (released) return;
      released = true;
      if (--borrowed.refs === 0) {
        entries.delete(front);
        borrowed.manual.close();
      }
    },
  };
}
