import type { Env } from "../http";
import { wakeIntegration } from "../integrationSignals";

export type NotificationProvider = "email" | "slack";

export const notificationQueues = {
  email: "strangers-dispatch-email",
  slack: "strangers-slack-orders",
} satisfies Record<NotificationProvider, string>;

function deliveryBinding(env: Env, provider: NotificationProvider) {
  return provider === "email" ? env.DISPATCH_EMAIL_DELIVERY : env.SLACK_ORDER_DELIVERY;
}

/** Use the same guarded sender for a wake-up, a recovery sweep and legacy in-process runs. */
export async function runOrderNotifications(env: Env, provider: NotificationProvider, key?: string) {
  const binding = deliveryBinding(env, provider);
  if (binding) {
    const response = await binding.fetch("https://notifications.internal/v1/deliver", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(key === undefined ? {} : { key }),
    });
    if (response.status !== 204) {
      await response.body?.cancel();
      throw new Error("The notification worker did not complete the delivery check.");
    }
    return;
  }
  if (provider === "email") {
    const { deliverDispatchEmails } = await import("../email/outbox");
    await deliverDispatchEmails(env, key);
  } else {
    const { deliverSlackPosts } = await import("../slackOrders");
    await deliverSlackPosts(env, key);
  }
}

export function wakeOrderNotifications(env: Env, provider: NotificationProvider, key?: string) {
  const fallback = () => runOrderNotifications(env, provider, key);
  // An operator sweep needs no queue message in the isolated mode.
  if (key === undefined && deliveryBinding(env, provider)) return fallback();
  const queue = provider === "email" ? env.DISPATCH_EMAIL_QUEUE : env.SLACK_ORDERS_QUEUE;
  return wakeIntegration(queue, key === undefined ? {} : { key }, fallback);
}
