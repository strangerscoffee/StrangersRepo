/** Queues carry wake-up signals. Delivery and retries are still recorded in D1. */
export const historyStages = ['feed','comparison','reports','followup'] as const;
export interface HistoryStageSignal {
  stage: typeof historyStages[number];
  realm: string;
  generation: string;
  automationVersion: number;
  slot: number;
}
export interface IntegrationSignal {
  key?: string;
  exportId?: number;
  eventKeys?: string[];
  history?: HistoryStageSignal;
  scheduled?: { id: import("./scheduledJobHealth").ScheduledJobId; cron: string; slot: number };
}

export async function wakeIntegration(
  queue: Queue<IntegrationSignal> | undefined, signal: IntegrationSignal, fallback: () => Promise<unknown>,
) {
  if (queue) {
    try {
      await queue.send(signal);
      return;
    } catch {
      console.warn("Integration wake-up failed. Checking the durable work directly.");
    }
  }
  await fallback();
}
