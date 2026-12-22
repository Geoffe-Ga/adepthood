/**
 * Read a mounted view's box off its host DOM node, in viewport coordinates.
 *
 * Web only, and synchronous: a drag has to know where it started before the
 * first move arrives, and ``measureInWindow`` answers a tick later there. Off
 * web nothing is read, so a caller gets ``null`` and must cope without a box.
 */
import { Platform } from 'react-native';

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface HostNode {
  getBoundingClientRect: () => Box;
  offsetParent?: unknown;
}

function isHostNode(node: unknown): node is HostNode {
  return typeof (node as Partial<HostNode> | null)?.getBoundingClientRect === 'function';
}

/** ``node``'s box, or ``null`` off web or before it is mounted. */
export function webBoxOf(node: unknown): Box | null {
  if (Platform.OS !== 'web' || !isHostNode(node)) return null;
  const { left, top, right, bottom } = node.getBoundingClientRect();
  return { left, top, right, bottom };
}

/** The box of the positioned view that ``node`` is laid out against. */
export function webContainerBoxOf(node: unknown): Box | null {
  return isHostNode(node) ? webBoxOf(node.offsetParent) : null;
}
