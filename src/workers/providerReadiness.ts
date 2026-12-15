import { readBytes, type Env } from "../http";

export async function providerWorkerReadiness(env: Env) {
  const bindings = [
    ["Royal Mail tracking", env.ROYAL_MAIL_TRACKING_READ],
    ["Dispatch email", env.DISPATCH_EMAIL_DELIVERY],
    ["Wholesale Slack", env.SLACK_ORDER_DELIVERY],
  ] as const;
  return Promise.all(bindings.flatMap(([label, binding]) => binding ? [
    readiness(binding).then(state => ({ label, ...state })),
  ] : []));
}

export async function notificationProviderReady(binding: Fetcher | undefined, localReady: boolean) {
  return binding ? (await readiness(binding)).ready : localReady;
}

async function readiness(binding: Fetcher) {
  try {
    const response = await binding.fetch("https://provider.internal/v1/ready", { signal: AbortSignal.timeout(1800) });
    const { ready, version } = JSON.parse(new TextDecoder().decode(await readBytes(response, 1024, "Readiness response is too large.")));
    return { ready: response.ok && ready === true,
      version: typeof version === "string" && /^[0-9a-f-]{36}$/i.test(version) ? version : null };
  } catch {
    return { ready: false, version: null };
  }
}
