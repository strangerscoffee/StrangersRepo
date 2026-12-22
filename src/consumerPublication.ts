import { documentBeforeNames, namedDocument, placedDocument, validateDocument } from "../public/consumer-preview/assets/editor-model.js";
import { displayProducts, readConsumerCatalogue, type RetailProduct } from "./consumerCatalogue";
import { readPublishedConsumerEditor } from "./consumerEditorClient";
import { ApiError, type Env, invalid, json, readJson } from "./http";

type Design = NonNullable<Awaited<ReturnType<typeof readPublishedConsumerEditor>>>;
type Kind = "design" | "catalogue";
type Pending = { schema: 1; state: "writing" | "withdrawn"; id: string; changedAt: number; lastVerifiedAt?: number };
type Edition<T> = { schema: 1; state: "active"; id: string; publishedAt: number; data: T };
type Publication<T> = Pending | Edition<T>;

const catalogueMaxAgeMs = 15 * 60 * 1000;
const path = (env: Env, kind: Kind) => kind === "catalogue"
  ? `retail-publication/v1/catalogue/${env.RETAIL_CATALOGUE_SNAPSHOT}/`
  : "retail-publication/v1/design/";
const available = (env: Env, kind: Kind) => Boolean(env.RETAIL_PUBLICATION &&
  (kind === "design" || /^[a-z0-9][a-z0-9-]{7,59}$/.test(env.RETAIL_CATALOGUE_SNAPSHOT ?? "")));
const unavailable = () => new ApiError(503, "publication_unavailable", "The storefront publication store is temporarily unavailable.");
const conflict = () => new ApiError(409, "publication_in_progress", "A storefront publication or product change is in progress. Check its status before retrying.");
function pending(state: Pending["state"], previous?: Publication<unknown>): Pending {
  const lastVerifiedAt = previous?.state === "active" ? previous.publishedAt : previous?.lastVerifiedAt;
  return {schema: 1, state, id: crypto.randomUUID(), changedAt: Date.now(), lastVerifiedAt};
}

async function current<T>(bucket: R2Bucket, prefix: string) {
  const stored = await bucket.get(prefix + "current.json");
  if (!stored) return null;
  const value = await stored.json<Publication<T>>();
  if (!value || value.schema !== 1 || !["writing", "withdrawn", "active"].includes(value.state) || !value.id) {
    throw unavailable();
  }
  return {etag: stored.etag, value};
}

async function switchCurrent(bucket: R2Bucket, prefix: string, value: Publication<unknown>, etag?: string) {
  const updated = await bucket.put(prefix + "current.json", JSON.stringify(value), {
    onlyIf: etag ? {etagMatches: etag} : {etagDoesNotMatch: "*"},
  });
  if (!updated) throw conflict();
  return updated.etag;
}

// Invalidate before forwarding any write that can affect the source. An ambiguous
// result leaves the lock in place so a second publisher cannot certify old data.
async function begin(env: Env, kind: Kind) {
  const bucket = env.RETAIL_PUBLICATION;
  if (!bucket || !available(env, kind)) throw new ApiError(404, "not_found", "Storefront publication is disabled.");
  const prefix = path(env, kind);
  const previous = await current(bucket, prefix);
  if (previous?.value.state === "writing") throw conflict();
  const lock = pending("writing", previous?.value);
  const etag = await switchCurrent(bucket, prefix, lock, previous?.etag);
  return {
    withdraw: () => switchCurrent(bucket, prefix, pending("withdrawn", lock), etag),
    async publish<T>(data: T, publishedAt: number) {
      const edition: Edition<T> = {schema: 1, state: "active", id: lock.id, publishedAt, data};
      // Keep an immutable edition for inspection. The active copy and withdrawal
      // status are read together in one strongly consistent R2 operation.
      const stored = await bucket.put(prefix + `editions/${edition.id}.json`, JSON.stringify(edition), {
        onlyIf: {etagDoesNotMatch: "*"},
      });
      if (!stored) throw conflict();
      await switchCurrent(bucket, prefix, edition, etag);
      return edition;
    },
  };
}

// Only validated anonymous display data can cross requests. R2 remains
// authoritative on every read. This saves repeated body transfer and parsing
// without a period during which a withdrawn product could stay visible.
type PublicData = { design: Design; catalogue: RetailProduct[] };
type CachedEdition = { key: string; etag: string; version: string; edition: Edition<PublicData[Kind]> };
const verified = new WeakMap<R2Bucket, Partial<Record<Kind, CachedEdition>>>();

const hasBody = (object: R2Object): object is R2ObjectBody => "body" in object;
function freezeDisplayData(data: unknown) {
  if (!data || typeof data !== "object" || Object.isFrozen(data)) return;
  for (const child of Object.values(data)) freezeDisplayData(child);
  Object.freeze(data);
}

async function activeEdition<K extends Kind>(bucket: R2Bucket, kind: K, key: string, signal: AbortSignal): Promise<Edition<PublicData[K]> | null> {
  const cache = verified.get(bucket) ?? {};
  const previous = cache[kind];
  const current = previous?.key === key
    ? await bucket.get(key, {onlyIf: {etagDoesNotMatch: previous.etag}})
    : await bucket.get(key);
  if (!current) return null;
  if (!hasBody(current)) {
    return previous?.key === key && current.etag === previous.etag && current.version === previous.version
      ? previous.edition as Edition<PublicData[K]> : null;
  }
  // The editor accepts 512 KiB and the live bridge accepts 2 MiB. Leave
  // headroom for the edition envelope and normalized asset paths.
  if (signal.aborted || current.size > 3 * 1024 * 1024) {
    await current.body.cancel();
    return null;
  }
  const value = await current.json<Publication<PublicData[Kind]>>();
  if (value?.schema !== 1 || value.state !== "active" || typeof value.id !== "string" || !value.id ||
      !Number.isSafeInteger(value.publishedAt) || value.publishedAt <= 0 || value.publishedAt > Date.now()) return null;
  if (kind === "catalogue") {
    if (!Array.isArray(value.data) || value.data.some(item => item?.available !== false)) return null;
    const products = displayProducts(value.data);
    if (!products || products.length !== value.data.length) return null;
    value.data = products;
  } else {
    const data = value.data;
    if (!data || Array.isArray(data) || !Number.isSafeInteger(data.revision) || data.revision <= 0) return null;
    value.data = publicDesign(data);
  }
  // At most one small entry per kind per binding. New generations never
  // inherit the previous generation's validator. Never retain a live stream.
  if (!signal.aborted && current.size <= 768 * 1024) {
    freezeDisplayData(value);
    cache[kind] = {key, etag: current.etag, version: current.version, edition: value};
    verified.set(bucket, cache);
  }
  return value as Edition<PublicData[K]>;
}

// AbortSignal on fetch alone cannot bound an earlier signing-key read or
// an R2 binding. A timed-out read has no authority to serve a retained copy.
async function withinDisplayBudget<T>(ms: number, read: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const expired = new Promise<null>(resolve => {
    timer = setTimeout(() => { resolve(null); controller.abort(); }, ms);
  });
  try { return await Promise.race([expired, read(controller.signal)]); }
  catch { return null; }
  finally { clearTimeout(timer); }
}

async function readEdition<K extends Kind>(env: Env, kind: K) {
  if (!available(env, kind)) return null;
  return withinDisplayBudget(1000, signal => activeEdition(env.RETAIL_PUBLICATION!, kind, path(env, kind) + "current.json", signal));
}

export function anonymousRetailRequest(req: Request) {
  return !req.headers.has("cookie") && !req.headers.has("authorization");
}

export function canUseCatalogueEdition(env: Env, req: Request) {
  return available(env, "catalogue") && anonymousRetailRequest(req);
}

export async function readRetailDesignEdition(env: Env) {
  const edition = await readEdition(env, "design");
  return edition?.data;
}

export type DisplayCatalogue = {
  products: RetailProduct[];
  display?: { revision: string; publishedAt: number; expiresAt: number; checkedAt: number };
};

export async function readRetailDisplayCatalogue(env: Env, display: boolean): Promise<DisplayCatalogue | null> {
  const products = display
    ? await withinDisplayBudget(1600, signal => readConsumerCatalogue(env, signal))
    : await readConsumerCatalogue(env);
  if (products) return {products};
  if (!display) return null;
  const edition = await readEdition(env, "catalogue");
  if (!edition || !Array.isArray(edition.data)) return null;
  const expiresAt = edition.publishedAt + catalogueMaxAgeMs;
  const now = Date.now();
  if (!(edition.publishedAt <= now && now < expiresAt)) return null;
  return {products: edition.data, display: {revision: edition.id, publishedAt: edition.publishedAt, expiresAt, checkedAt: now}};
}

export async function startRetailProductChange(env: Env) {
  if (!available(env, "catalogue")) return null;
  const change = await begin(env, "catalogue");
  return change.withdraw;
}

async function approvedDesign(env: Env): Promise<Design> {
  const release = await readPublishedConsumerEditor(env);
  if (!release || !Number.isSafeInteger(release.revision) || release.revision <= 0) {
    throw new ApiError(409, "no_editor_release", "Publish the design in the storefront editor first.");
  }
  // Filed the way every earlier version of the site can read. Reading it gives each edit its name again.
  const { revision, document } = publicDesign(release);
  return { revision, document: documentBeforeNames(document) };
}

function publicDesign(release: Design): Design {
  // An edition saved before places had names still opens. Only what has a place is ever published.
  const document = placedDocument(validateDocument(namedDocument(release.document)));
  delete document.pages.account;
  delete document.pages.checkout;
  return {revision: release.revision, document};
}

export async function changePublishedRetailDesign(env: Env, send: () => Promise<Response>) {
  if (!available(env, "design")) return send();
  const change = await begin(env, "design");
  const response = await send();
  if (!response.ok) {
    await change.withdraw().catch(() => undefined);
    return response;
  }
  try {
    await change.publish(await approvedDesign(env), Date.now());
  } catch {
    // The editor committed already. Its response remains authoritative even if
    // the optional publication cannot be written. Reads use the editor again.
    await change.withdraw().catch(() => undefined);
    const headers = new Headers(response.headers);
    headers.set("x-retail-design-edition", "unavailable");
    return new Response(response.body, {status: response.status, headers});
  }
  return response;
}

function publicationStatus(state: Publication<Design | RetailProduct[]> | undefined, kind: Kind) {
  if (!state) return {state: "unpublished"};
  if (state.state !== "active") return state;
  const expiresAt = kind === "catalogue" ? state.publishedAt + catalogueMaxAgeMs : null;
  const sourceRevision = "revision" in state.data ? state.data.revision : undefined;
  return {state: expiresAt && Date.now() >= expiresAt ? "expired" : "active", id: state.id,
    publishedAt: state.publishedAt, expiresAt, sourceRevision};
}

async function publicationOverview(env: Env) {
  const bucket = env.RETAIL_PUBLICATION;
  if (!bucket) return json({editions: {}});
  const kinds = (["design", "catalogue"] as const).filter(kind => available(env, kind));
  const editions = await Promise.all(kinds.map(async kind => {
    try {
      const stored = await current<Design | RetailProduct[]>(bucket, path(env, kind));
      return [kind, publicationStatus(stored?.value, kind)] as const;
    } catch {
      return [kind, {state: "unavailable"}] as const;
    }
  }));
  return json({editions: Object.fromEntries(editions)});
}

export async function handleConsumerPublicationAdmin(req: Request, env: Env, route: string) {
  if (route === "publication" && req.method === "GET") return publicationOverview(env);
  const match = /^publication\/(design|catalogue)(\/reconcile)?$/.exec(route);
  if (!match || !env.RETAIL_PUBLICATION || !available(env, match[1] as Kind)) {
    throw new ApiError(404, "not_found", "Storefront publication is disabled.");
  }
  const kind = match[1] as Kind;
  const bucket = env.RETAIL_PUBLICATION;
  const prefix = path(env, kind);
  const stored = await current<Design | RetailProduct[]>(bucket, prefix);
  if (match[2] && req.method === "POST") {
    const body = await readJson(req, 1024);
    if (!body || typeof body.id !== "string") throw invalid("Include the ID of the reconciled publication or change.");
    if (stored?.value.state !== "writing" || stored.value.id !== body.id) throw conflict();
    await switchCurrent(bucket, prefix, pending("withdrawn", stored.value), stored.etag);
    return json({state: "withdrawn"});
  }
  if (!match[2] && req.method === "GET") return json(publicationStatus(stored?.value, kind));
  if (!match[2] && req.method === "DELETE") {
    if (stored?.value.state === "writing") throw conflict();
    await switchCurrent(bucket, prefix, pending("withdrawn", stored?.value), stored?.etag);
    return json({state: "withdrawn"});
  }
  if (!match[2] && req.method === "POST") {
    const change = await begin(env, kind);
    try {
      const publishedAt = Date.now();
      const data = kind === "design" ? await approvedDesign(env) : await readConsumerCatalogue(env);
      if (!data) throw new ApiError(503, "catalogue_unavailable", "The catalogue could not be checked. Publish again once it is available.");
      const publicData = Array.isArray(data) ? data.filter(item => item.available === true)
        .map(item => ({...item, available: false})) : data;
      const edition = await change.publish(publicData, publishedAt);
      return json({state: "active", id: edition.id, publishedAt, expiresAt: kind === "catalogue" ? publishedAt + catalogueMaxAgeMs : null}, 201);
    } catch (error) {
      await change.withdraw().catch(() => undefined);
      throw error;
    }
  }
  throw new ApiError(405, "method_not_allowed", "Check the storefront publication action and try again.");
}
