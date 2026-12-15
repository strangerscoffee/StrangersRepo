import { checkoutDiagnosticsReport } from "./checkoutDiagnostics";
import { ApiError, Env, json, readJson, readBytes } from "./http";
import { crmFeatureSQL } from "./crmFeatures";
import { BRANDED_RETAIL_ORIGIN } from "./brandedRetail";
import { PRODUCT_UPLOAD_LIMIT, retailServiceRequest } from "./retailService";
import { productPhotoUpload, retailProductPhoto } from "./consumerCatalogue";

import { changePublishedRetailDesign, handleConsumerPublicationAdmin, startRetailProductChange } from "./consumerPublication";
import { handleConsumerEditorAdmin } from "./consumerEditorClient";
import { handleConsumerEditorCanvas } from "./consumerEditorCanvas";

import { isReservedProductId } from "../public/consumer-preview/assets/product-paths.js";

const CONTROL_PATH = "/api/control/consumer";
const MAX_OVERVIEW_BYTES = 2 * 1024 * 1024;
const ORDER_STATES = new Set(["placed", "preparing", "ready", "dispatched", "completed", "cancelled"]);
const CONTACT_LIMIT = 20;

async function hasCustomerDirectory(env: Env) {
  return env.CRM_CONSUMER_LIVE !== "1" && !!await env.DB.prepare(`SELECT 1 FROM crm_sources
    WHERE id='consumer' AND mode='preview' AND active_generation>0 AND ${crmFeatureSQL("customers","sources.consumer")}`).first();
}

function phoneDigits(value: string) {
  const digits = value.replace(/\D/g, "");
  return /^(?:\+|00)44/.test(value) ? "0" + digits.replace(/^(?:00)?44/, "").replace(/^0/, "") : digits;
}

function contactSearch(req: Request) {
  const params = new URL(req.url).searchParams;
  const query = (params.get("q") || "").trim();
  if (params.getAll("q").length > 1 || [...params.keys()].some(key => key !== "q") ||
      query.length > 120 || /[\u0000-\u001f\u007f]/.test(query)) throw new ApiError(400, "invalid_argument", "Check the contact search.");
  if (/^[+\d().\s-]+$/.test(query)) {
    return phoneDigits(query).length >= 4 ? query : "";
  }
  return (query.match(/\p{L}/gu)?.length ?? 0) >= 2 ? query : "";
}

async function savedPhones(req: Request, env: Env) {
  const q = contactSearch(req);
  if (!q) return json({ contacts: [], more: false });
  try {
    const response = await retailServiceRequest(env, CONTROL_PATH + "/contacts?" + new URLSearchParams({ q }), { method: "GET" });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Saved contact lookup failed.");
    }
    const result = JSON.parse(new TextDecoder().decode(await readBytes(response, 16 * 1024, "The saved contact response was too large.")));
    if (!Array.isArray(result?.contacts) || result.contacts.length > CONTACT_LIMIT || typeof result.more !== "boolean" ||
      result.contacts.some((row: unknown) => !row || typeof row !== "object" || !("name" in row) || typeof row.name !== "string" || row.name.length > 150 ||
        !("phone" in row) || typeof row.phone !== "string" || row.phone.length > 60 || !/\d/.test(row.phone))) {
      throw new Error("The storefront did not return saved contacts.");
    }
    return json({ contacts: result.contacts.map(({ name, phone }: { name: string; phone: string }) => ({ name, phone })), more: result.more });
  } catch {
    throw new ApiError(503, "consumer_contacts_unavailable", "Saved contacts could not be searched. Try again.");
  }
}

function offline(detail: string) {
  return json({
    connected: false,
    previewUrl: BRANDED_RETAIL_ORIGIN + "/",
    readiness: [{ label: "Consumer preview connection", state: "blocked", detail }],
    orders: [],
    customers: [],
    products: [],
    settings: { acceptOrders: false },
  });
}

function queueSearch(req: Request): string {
  const supplied = new URL(req.url).searchParams;
  const query = new URLSearchParams();
  const search = (supplied.get("q") || "").trim();
  const status = supplied.get("status") || "all";
  const cursor = supplied.get("cursor") || "";
  if (search.length > 120 || /[\u0000-\u001f\u007f]/.test(search) || cursor.length > 360 ||
      (status !== "all" && status !== "to-pack" && !ORDER_STATES.has(status))) {
    throw new ApiError(400, "invalid_argument", "Check the order search and try again.");
  }
  if (search) query.set("q", search);
  query.set("status", status);
  if (cursor) query.set("cursor", cursor);
  return "?" + query.toString();
}

function supportSearch(req: Request): string {
  const params = new URL(req.url).searchParams;
  const query = new URLSearchParams();
  const search = (params.get("q") || "").trim();
  const cursor = params.get("cursor");
  if (search.length > 120 || /[\u0000-\u001f\u007f]/.test(search) ||
      (cursor !== null && (cursor.length > 160 || !/^[A-Za-z0-9_-]+$/.test(cursor)))) {
    throw new ApiError(400, "invalid_argument", "Check the support search and try again.");
  }
  if (search) query.set("q", search);
  if (cursor) query.set("cursor", cursor);
  return query.size ? "?" + query : "";
}

function orderUpdate(input: Record<string, unknown>): string {
  const { ifVersion, status, packedLines, tracking } = input;
  const legacy = ifVersion === undefined && Object.keys(input).length === 1 && typeof status === "string";
  if ((!legacy && !(typeof ifVersion === "number" && Number.isSafeInteger(ifVersion) && ifVersion >= 0)) ||
      (status !== undefined && !(typeof status === "string" && ORDER_STATES.has(status))) ||
      (packedLines !== undefined && (!Array.isArray(packedLines) || packedLines.length > 250 ||
        packedLines.some(line => !Number.isInteger(line) || line < 0 || line >= 250))) ||
      (status === undefined && packedLines === undefined && tracking === undefined)) {
    throw new ApiError(400, "invalid_argument", "Check the fulfilment change and try again.");
  }
  let shipment;
  if (tracking !== undefined) {
    const { carrier, number } = (tracking ?? {}) as { carrier?: unknown; number?: unknown };
    if (carrier !== "royal-mail" || typeof number !== "string" || !/^[A-Z0-9 -]{5,35}$/i.test(number.trim())) {
      throw new ApiError(400, "invalid_tracking", "Enter a Royal Mail tracking number.");
    }
    shipment = { carrier, number: number.trim() };
  }
  return JSON.stringify({ ifVersion, status, packedLines, tracking: shipment });
}

/** Signs requests that manage the separate test storefront. */
export async function handleConsumerAdmin(req: Request, env: Env, route: string): Promise<Response> {
  const editor = route === "editor" || route.startsWith("editor/");
  const publication = route === "publication" || route.startsWith("publication/");
  const products = route === "products";
  const collection = route === "collection";
  const checkoutSettings = route === "settings" && req.method === "GET";
  const navigation = route === "navigation" && req.method === "GET";
  const contacts = route === "contacts" && req.method === "GET";
  const diagnostics = route === "checkout-diagnostics" && req.method === "GET";
  const cafe = /^collection\/[a-z0-9-]{1,40}$/.test(route);
  const product = /^products\/[a-z0-9][a-z0-9-]{0,99}$/.test(route);
  const upload = route === "product-photos" && req.method === "POST";
  const photo = /^product-photos\/([a-f0-9]{64})$/.exec(route)?.[1];
  if (editor || publication || products || product || upload || photo || collection || cafe || checkoutSettings || navigation || contacts || diagnostics) {
    const url = new URL(req.url);
    if (env.ADMIN_HOST && url.hostname !== env.ADMIN_HOST) throw new ApiError(404, "not_found", "Consumer admin page not found.");
    if (req.method !== "GET" && req.method !== "HEAD" && req.headers.get("origin") !== url.origin) {
      throw new ApiError(403, "bad_origin", "Open the consumer dashboard on the admin site to make changes.");
    }
  }
  if (navigation) return json({ customerDirectory: await hasCustomerDirectory(env) });
  if (contacts) return savedPhones(req, env);
  if (diagnostics) return json(await checkoutDiagnosticsReport(env));
  if (photo && (req.method === "GET" || req.method === "HEAD")) return retailProductPhoto(env, photo, true, req.method);
  if (publication) return handleConsumerPublicationAdmin(req, env, route);
  if (editor) {
    if ((req.method === "GET" || req.method === "HEAD") && (route === "editor/canvas" || route.startsWith("editor/assets/"))) {
      return handleConsumerEditorCanvas(req, env, route);
    }
    return handleConsumerEditorAdmin(req, env, route.slice("editor".length) || "/", send => changePublishedRetailDesign(env, send));
  }
  const queue = route === "orders";
  const reading = (route === "" || queue || route === "support" || products || collection || checkoutSettings) && req.method === "GET";
  const order = /^orders\/(SC-[A-F0-9]{8})$/.exec(route);
  const editingProduct = products && req.method === "POST" || product && (req.method === "PATCH" || req.method === "DELETE");
  const updatingSettings = route === "settings" && req.method === "PUT";
  const updatingCollection = cafe && req.method === "PUT";
  const support = /^support\/HELP-[A-F0-9]{8}$/.test(route);
  const patching = (order || support) && req.method === "PATCH";
  if (!reading && !updatingSettings && !updatingCollection && !patching && !editingProduct && !upload) {
    throw new ApiError(404, "not_found", "Consumer preview action not found.");
  }

  let body: string | undefined;
  if (!reading) {
    if ((editingProduct || upload || updatingCollection) && !/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type") || "")) {
      throw new ApiError(415, "unsupported_media_type", updatingCollection ? "Send collection changes as JSON." : "Send product changes as JSON.");
    }
    const limit = upload ? PRODUCT_UPLOAD_LIMIT : editingProduct || updatingCollection ? 32 * 1024 : order ? 8192 : 2048;
    const input = await readJson(req, limit);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new ApiError(400, "invalid_argument", "Check the Consumer preview change and try again.");
    }
    if (order) {
      body = orderUpdate(input);
    } else if (support && typeof input.resolved === "boolean") {
      body = JSON.stringify({ resolved: input.resolved });
    } else if (upload) {
      body = productPhotoUpload(input);
    } else if (editingProduct) {
      if (products && typeof input.id === "string" && isReservedProductId(input.id)) {
        throw new ApiError(409, "reserved_product_url", "This product URL is already reserved. Choose a different URL.");
      }
      // The separate consumer service validates the product schema, price variants and revision together.
      body = JSON.stringify(input);
    } else if (updatingCollection) {
      body = JSON.stringify(input);
    } else if (updatingSettings && typeof input.acceptOrders === "boolean") {
      body = JSON.stringify({ acceptOrders: input.acceptOrders });
    } else {
      throw new ApiError(400, "invalid_argument", "Check the Consumer preview change and try again.");
    }
  }

  const query = queue ? queueSearch(req) : route === "support" ? supportSearch(req) : "";
  // The existing retail overview owns the checkout setting. Return only its availability to Admin Settings.
  const destination = CONTROL_PATH + (route && !checkoutSettings ? "/" + route : "") + query;
  const finishProductChange = editingProduct ? await startRetailProductChange(env) : null;
  try {
    const response = await retailServiceRequest(env, destination, {
      method: req.method, body,
    });
    if (response.ok || [400, 404, 409, 413, 415, 422].includes(response.status)) {
      await finishProductChange?.().catch(() => undefined);
      const bytes = await readBytes(response, MAX_OVERVIEW_BYTES, "The preview response was too large.");
      const result = JSON.parse(new TextDecoder().decode(bytes));
      if (response.ok && checkoutSettings) {
        if (result.connected !== true || typeof result.settings?.acceptOrders !== "boolean") {
          return json({ connected: false });
        }
        return json({ connected: true, settings: { acceptOrders: result.settings.acceptOrders } });
      }
      if (response.ok && route === "") {
        result.previewUrl = BRANDED_RETAIL_ORIGIN + "/";
        result.customerDirectory = await hasCustomerDirectory(env);
      }
      if (response.ok && route === "support") result.supportGateway = 1;
      return json(result, response.status);
    }
    await response.body?.cancel();
  } catch {
    // A preview outage must not expose credentials or break the staff dashboard.
  }

  if (reading && route === "") return offline("The Consumer preview could not be reached. Check the connection and try again.");
  throw new ApiError(503, "consumer_unavailable", "The Consumer preview could not complete the request. Refresh and try again.");
}
