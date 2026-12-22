import { forceRemoveOwnedContainers } from '../container/runner.ts';

// SIGHUP: closing the terminal must stop the container like Ctrl+C does, or it
// would outlive the auth proxy it depends on. Not without a TTY on stdout:
// `nohup` always redirects it, and a handler would undo the ignored signal.
function handledSignals(): ('SIGHUP' | 'SIGINT' | 'SIGTERM')[] {
  return process.stdout.isTTY
    ? ['SIGINT', 'SIGTERM', 'SIGHUP']
    : ['SIGINT', 'SIGTERM'];
}

/**
 * Turn termination signals into an AbortSignal so the caller can stop its own
 * container in order; its reason is the signal name. A second signal exits at
 * once, after giving up whatever containers this process still owns.
 */
export function installSignalForwarding(): {
  detach: () => void;
  signal: AbortSignal;
} {
  const signals = handledSignals();
  const controller = new AbortController();
  const handler = (name: NodeJS.Signals) => {
    if (controller.signal.aborted) {
      forceRemoveOwnedContainers();
      process.exit(130);
    }
    controller.abort(name);
  };
  const detach = () => {
    for (const name of signals) {
      process.off(name, handler);
    }
  };
  for (const name of signals) {
    process.on(name, handler);
  }
  return { detach, signal: controller.signal };
}
