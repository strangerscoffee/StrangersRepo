import type { Env } from "./http";
import type { IntegrationSignal } from "./integrationSignals";
import { machineRequest, processEvents } from "./quickbooks/jobs";
import { processExport } from "./quickbooks/ledger";
import { processAutoInvoice } from "./autoInvoice";
import { ensureSchema } from "./schema";
import { notificationQueues, runOrderNotifications } from "./workers/notificationClient";

export async function deliverIntegrationBatch(batch: MessageBatch<IntegrationSignal>, env: Env) {
  await ensureSchema(env);
  for (const message of batch.messages) {
    const signal = message.body;
    try {
      switch (batch.queue) {
        case notificationQueues.email:
          await runOrderNotifications(env, "email", signal.key);
          break;
        case notificationQueues.slack:
          await runOrderNotifications(env, "slack", signal.key);
          break;
        case "strangers-quickbooks": {
          if (Object.hasOwn(signal,'history')) {
            const { runQueuedHistoryStage } = await import('./quickbooks/historyReliability');
            await runQueuedHistoryStage(env,signal.history);
            break;
          }
          const req = machineRequest(env);
          if (signal.key?.startsWith("auto:")) await processAutoInvoice(env, signal.key.slice(5), req);
          else if (signal.exportId !== undefined) await processExport(req, env, signal.exportId);
          else await processEvents(req, env, 3, signal.eventKeys);
          break;
        }
        default:
          throw new Error("Unknown integration queue");
      }
      message.ack();
    } catch {
      console.error("Integration queue processing failed", batch.queue);
      message.retry({ delaySeconds: 30 });
    }
  }
}
