import type { RoyalMailPageBrowser } from "./royalMailPublicPage";
import type { IntegrationSignal } from "./integrationSignals";

export interface Env {
  WORKSPACE_METRICS?: AnalyticsEngineDataset;
  WORKSPACE_READ_MODE?: "direct" | "optimised";
  CRM_SYNC_ENABLED?: string;
  CRM_CONSUMER_LIVE?: string;
  CRM_EMAIL_FROM?: string; // Verified sender used exclusively for customer CRM mail.
  CRM_MESSAGING?: Fetcher; // Optional private messaging provider bridge.
  DB: D1Database;
  LIVE?: DurableObjectNamespace; // live updates (src/live.ts)
  QUICKBOOKS_RECEIPTS?: DurableObjectNamespace;
  CONSUMER_EDITOR?: DurableObjectNamespace; // Storefront content, revision history and photos only.
  RETAIL_PUBLICATION?: R2Bucket; // Private storage for anonymous storefront editions.
  RETAIL_CATALOGUE_SNAPSHOT?: string; // Opt-in catalogue generation under exclusive writer control.
  FILES: KVNamespace;
  ASSETS: Fetcher;
  WORKER_VERSION?: WorkerVersionMetadata;
  SCHEMA_DEPLOY_ONLY?: string;
  ROYAL_MAIL_TRACKING_READ?: Fetcher;
  DISPATCH_EMAIL_DELIVERY?: Fetcher;
  SLACK_ORDER_DELIVERY?: Fetcher;
  DISPATCH_EMAIL_QUEUE?: Queue<IntegrationSignal>;
  SLACK_ORDERS_QUEUE?: Queue<IntegrationSignal>;
  QUICKBOOKS_QUEUE?: Queue<IntegrationSignal>;
  SCHEDULED_OPERATIONS_QUEUE?: Queue<IntegrationSignal>;
  SCHEDULED_DELIVERY_QUEUE?: Queue<IntegrationSignal>;
  SCHEDULED_ACCOUNTS_QUEUE?: Queue<IntegrationSignal>;
  SCHEDULED_MAINTENANCE_QUEUE?: Queue<IntegrationSignal>;
  SCHEDULED_QUICKBOOKS_QUEUE?: Queue<IntegrationSignal>;
  SCHEDULED_ROYAL_MAIL_QUEUE?: Queue<IntegrationSignal>;
  SCHEDULED_REPORTING_QUEUE?: Queue<IntegrationSignal>;
  STAGING_LOGIN_SALT?: string; // staging only (src/staging.ts): its built-in login, from staging-login.json
  STAGING_LOGIN_HASH?: string;
  SETUP_CODE?: string; // creates the first admin and resets an admin password
  SYNC_TOKEN?: string; // older name for SETUP_CODE, still accepted
  WRITE_LIMIT_PER_15_MIN?: string;
  /** Tests only: overrides the 6 kg wholesale minimum order (grams); unset in production. */
  WHOLESALE_MINIMUM_ORDER_GRAMS?: string;
  COOKIE_DOMAIN?: string; // sign-in cookies are shared across this domain and its subdomains (wrangler.jsonc vars)
  STAFF_PASSKEYS_LOCAL?: string; // opt in to the isolated localhost relying party for development
  STAFF_HOST_SESSIONS?: string; // opt-in origin-bound staff sessions on the configured employee hosts
  ADMIN_HOST?: string; // the admin section's own hostname, e.g. admin.staffstrangerscoffee.com (wrangler.jsonc vars)
  ROTA_HOST?: string; // the rota app's own hostname, e.g. rota.staffstrangerscoffee.com (wrangler.jsonc vars)
  PREVIEW_HOST?: string; // canonical customer ordering hostname, strangerscoffee.trade
  LEGACY_PREVIEW_HOST?: string; // reserved for the isolated consumer preview
  CONSUMER_ADMIN_TOKEN?: string; // shared with the separate retail preview Worker
  RETAIL_SERVICE_SIGNING_KEY?: string; // optional private Worker secret, see docs/retail-publication.md
  RETAIL_INSTAGRAM_ACCESS_TOKEN?: string; // optional Instagram Login token, held only in the Worker
  WHATSAPP_APP_ID?: string;
  WHATSAPP_APP_SECRET?: string;
  WHATSAPP_LOGIN_CONFIG_ID?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_BUSINESS_ACCOUNT_ID?: string;
  WHATSAPP_TOKEN_KEY?: string;
  QUICKBOOKS_CLIENT_ID?: string;
  QUICKBOOKS_CLIENT_SECRET?: string;
  QUICKBOOKS_TOKEN_KEY?: string; // base64 32-byte AES key, held outside D1/backups
  QUICKBOOKS_REDIRECT_URI?: string;
  QUICKBOOKS_PRODUCTION_CLIENT_ID?: string;
  QUICKBOOKS_PRODUCTION_CLIENT_SECRET?: string;
  QUICKBOOKS_SANDBOX_WEBHOOK_TOKEN?: string;
  QUICKBOOKS_PRODUCTION_WEBHOOK_TOKEN?: string;
  QUICKBOOKS_AUTO_RESERVE_COMPANY?: string; // Explicitly approved environment:realm for exact-reference automatic reservations.
  QUICKBOOKS_PAYMENT_APPLICATION_SANDBOX_REALM?: string; // Explicit company for the reviewed UK Sandbox payment pilot.
  QUICKBOOKS_TEST_ORIGIN?: string; // local harness only; ignored on deployed hosts
  RESEND_API_KEY?: string; // rota emails (src/email/): a secret the host adds in Cloudflare; without it nothing is sent
  WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY?: string;
  WHOLESALE_ROYAL_MAIL_SERVICE_CODE?: string;
  WHOLESALE_ROYAL_MAIL_SERVICE_REGISTER_CODE?: string;
  WHOLESALE_ROYAL_MAIL_SHIPPING_ACCOUNT?: string;
  WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING?: string;
  WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING_PROFILE?: string;
  WHOLESALE_ROYAL_MAIL_PUBLIC_FORM_LOOKUP?: string; // use Browser Run's public form flow when available
  ROYAL_MAIL_BROWSER?: RoyalMailPageBrowser;
  EMAIL_DMARC_REPORT_TO?: string; // non-secret monitored aggregate-report inbox
  RESEND_WEBHOOK_SECRET?: string; // Svix signing secret; never sent to the browser or stored in backups
  RESEND_API_URL?: string; // for tests only: where to send instead of Resend
  EMAIL_FROM?: string; // default "Strangers Rota <rota@staffstrangerscoffee.com>"
  SLACK_ORDERS_WEBHOOK_URL?: string; // a secret the host adds: Slack incoming webhook for the new-order channel (src/slackOrders.ts)
  AI?: Ai; // Workers AI (email orders, src/emailOrders/read.ts)
  EMAIL_ORDERS_AI_URL?: string; // tests only (with SLACK_TEST_HOOKS): a local stand-in for Workers AI
  ZETTLE_CLIENT_ID?: string; // secret, added by the host: Zettle API key client ID (READ:PURCHASE)
  ZETTLE_API_KEY?: string; // secret, added by the host: Zettle API key
  ZETTLE_SALES_FROM?: string; // tests only (with SLACK_TEST_HOOKS): the first day of shop sales to read
  ZETTLE_TEST_URL?: string; // tests only (with SLACK_TEST_HOOKS): a local stand-in for Zettle
  SLACK_TEST_HOOKS?: string; // tests only: "1" lets the webhook be a local stand-in
  SLACK_CAFE_WEBHOOK_URL?: string; // secrets the host adds: Slack incoming webhooks for each site's channel, for the
  SLACK_ASG_WEBHOOK_URL?: string; // diary's morning and end-of-day reminders (src/slackDiary.ts)
  SLACK_ROASTERY_WEBHOOK_URL?: string;
  HOLIDAY_NOW?: string; // tests only (with SLACK_TEST_HOOKS): the time the holiday reminders work from
  SLACK_DIARY_NOW?: string; // tests only (with SLACK_TEST_HOOKS): the time the diary reminders work from
  ORDER_EMAIL_FROM?: string; // new wholesale order emails; default "Strangers Wholesale <orders@staffstrangerscoffee.com>"
  EMAIL_DAILY_LIMIT?: string; // default 100 (Resend's free plan)
  WEEKLY_ANY_TIME?: string; // tests only: "1" sends the Monday summary whenever its cron runs
}

/** Error the page understands: rejected to it as {code, message}. */
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public extra?: Record<string, unknown>) {
    super(message);
  }
}

export const invalid = (message: string) => new ApiError(400, "invalid_argument", message);

export function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  // Headers rather than an object spread, so a response can set more than one cookie.
  const h = new Headers(headers);
  h.set("content-type", "application/json; charset=utf-8");
  h.set("cache-control", "no-store");
  return new Response(JSON.stringify(body), { status, headers: h });
}

export function errorResponse(e: ApiError): Response {
  return json({ ...(e.extra || {}), code: e.code, message: e.message }, e.status);
}

/** Bound binary bodies while reading, including streams without Content-Length. */
export async function readBytes(req: Request | Response, maxBytes: number, message: string): Promise<Uint8Array> {
  if (Number(req.headers.get("content-length") || 0) > maxBytes) throw new ApiError(413, "too_large", message);
  const reader = req.body?.getReader(), chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new ApiError(413, "too_large", message);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

/** Reads a JSON request body, capped at `maxBytes`. */
export async function readJson<T = any>(req: Request, maxBytes: number): Promise<T> {
  const len = Number(req.headers.get("content-length") || 0);
  if (len > maxBytes) throw new ApiError(413, "invalid_argument", "Request body is too large.");
  const reader=req.body?.getReader(),decoder=new TextDecoder(),parts:string[]=[];
  let bytes=0;
  if(reader)try{
    for(;;){const {value,done}=await reader.read();if(done)break;bytes+=value.byteLength;
      if(bytes>maxBytes){await reader.cancel();throw new ApiError(413,"invalid_argument","Request body is too large.");}
      parts.push(decoder.decode(value,{stream:true}));
    }
  }finally{reader.releaseLock();}
  const text=parts.join('')+decoder.decode();
  try {
    return JSON.parse(text);
  } catch {
    throw invalid("Request body is not valid JSON.");
  }
}

/** Constant-time string comparison (via SHA-256 digests so lengths don't leak either). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}

/** SQL expression for the database's current time in ms. */
export const SQL_NOW_MS = "CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)";
