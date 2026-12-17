import type { Front } from '../index';
import './index';
// Browser fixture. The actual session owns both objects. No projection of launch state.
const fixtures = new WeakMap<Front, HTMLElementTagNameMap['vsil-session']>();
export function scope(front: Front) {
  const old = fixtures.get(front);
  if (old?.isConnected) return old;
  const host = document.createElement('vsil-session');
  host.client = front;
  document.body.append(host);
  fixtures.set(front, host);
  return host;
}
