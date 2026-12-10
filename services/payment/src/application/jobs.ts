import { backoffMs, describeError, type Logger } from "@uber-clone/kafka";

/**
 * The payment service's background loop: provider operations and stored
 * webhooks every tick, the reconciliation sweep less often. Each step is
 * independent and idempotent (leases + fencing), so several replicas may run
 * it at once. A failing database slows the loop down instead of spinning.
 */
export function createPaymentJobs(options: {
  runOperations: () => Promise<number>;
  runWebhooks: () => Promise<number>;
  reconcile: () => Promise<number>;
  log: Logger;
  tickMs?: number;
  reconcileEveryMs?: number;
}) {
  const tickMs = options.tickMs ?? 1_000;
  const reconcileEveryMs = options.reconcileEveryMs ?? 30_000;
  let running = false;
  let timer: NodeJS.Timeout | null = null;
  let wake: (() => void) | null = null;
  let loop: Promise<void> | null = null;

  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      timer = setTimeout(done, ms);
      function done() {
        timer = null;
        wake = null;
        resolve();
      }
      wake = () => {
        if (timer) clearTimeout(timer);
        done();
      };
    });

  async function run() {
    let lastReconcile = 0;
    let failures = 0;
    while (running) {
      try {
        let busy = (await options.runOperations()) + (await options.runWebhooks());
        if (Date.now() - lastReconcile >= reconcileEveryMs) {
          lastReconcile = Date.now();
          busy += await options.reconcile();
        }
        failures = 0;
        if (busy === 0) await pause(tickMs);
      } catch (error) {
        failures += 1;
        options.log.warn({ err: describeError(error), failures }, "payment jobs tick failed");
        await pause(backoffMs(failures, tickMs, 30_000));
      }
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      loop = run();
    },
    /** Runs the next tick now (e.g. right after a webhook was stored). */
    poke() {
      wake?.();
    },
    async stop() {
      running = false;
      wake?.();
      await loop;
    },
  };
}
