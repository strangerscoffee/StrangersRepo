import { json, readJson, type Env } from "../http";
import type { IntegrationSignal } from "../integrationSignals";
import { ensureSchema, schemaCurrent } from "../schema";
import { notificationQueues, type NotificationProvider } from "./notificationClient";

type NotificationEnv = Env & { WORKER_VERSION?: WorkerVersionMetadata };

function notificationSignal(value: unknown): value is { key?: string } {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => key === "key") &&
    (!("key" in value) || typeof value.key === "string" && value.key.length > 0 && value.key.length <= 256);
}

export function orderNotificationWorker(
  provider: NotificationProvider, configured: (env: Env) => boolean, deliver: (env: Env, key?: string) => Promise<unknown>,
): ExportedHandler<NotificationEnv, IntegrationSignal> {
  const checkSchema = (env: Env) => ensureSchema({ ...env, SCHEMA_DEPLOY_ONLY: "1" });
  return {
    async fetch(request, env) {
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/ready") {
        const providerConfigured = configured(env);
        const databaseReady = await schemaCurrent(env).catch(() => false);
        const ready = providerConfigured && databaseReady;
        return json({ ready, databaseReady, providerConfigured, version: env.WORKER_VERSION?.id ?? null }, ready ? 200 : 503);
      }
      if (request.method !== "POST" || path !== "/v1/deliver") return new Response(null, { status: 404 });
      let signal: unknown;
      try { signal = await readJson(request, 1024); }
      catch { return new Response(null, { status: 400 }); }
      if (!notificationSignal(signal)) return new Response(null, { status: 400 });
      if (!configured(env)) return new Response(null, { status: 503 });
      try {
        await checkSchema(env);
        await deliver(env, signal.key);
        return new Response(null, { status: 204 });
      } catch {
        console.error("Notification worker delivery check failed", provider);
        return new Response(null, { status: 503 });
      }
    },

    async queue(batch, env) {
      if (batch.queue !== notificationQueues[provider] || !configured(env)) throw new Error("Notification queue unavailable.");
      await checkSchema(env);
      for (const message of batch.messages) {
        try {
          if (!notificationSignal(message.body)) throw new Error("Invalid notification wake-up.");
          // Empty messages from the former combined consumer represent operator sweeps.
          await deliver(env, message.body.key);
          message.ack();
        } catch {
          console.error("Notification queue processing failed", provider);
          message.retry({ delaySeconds: 30 });
        }
      }
    },
  };
}
