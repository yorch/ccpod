import { forceRemoveOwnedContainers } from '../container/runner.ts';

// SIGHUP: closing the terminal must stop the container like Ctrl+C does, or it
// would outlive the auth proxy it depends on.
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Turn termination signals into an AbortSignal so the caller can stop its own
 * container in order.
 *
 * With `keepListening` (proxy mode, where shutdown is coordinated) the first
 * signal aborts and a second one exits at once, after removing whatever this
 * process still owns. Without it, the default behaviour returns after the first.
 */
export function installSignalForwarding(keepListening = false): {
  detach: () => void;
  signal: AbortSignal;
} {
  const controller = new AbortController();
  const handler = () => {
    if (controller.signal.aborted) {
      forceRemoveOwnedContainers();
      process.exit(130);
    }
    controller.abort();
    if (!keepListening) {
      detach();
    }
  };
  const detach = () => {
    for (const name of SIGNALS) {
      process.off(name, handler);
    }
  };
  for (const name of SIGNALS) {
    process.on(name, handler);
  }
  return { detach, signal: controller.signal };
}
