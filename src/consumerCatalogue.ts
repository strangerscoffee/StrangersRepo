import { ApiError, type Env, json, readBytes } from "./http";
import { readEditorPhoto } from "./consumerEditorPhoto";
import { retailServiceRequest } from "./retailService";
import { STAGING } from "./staging";

const OPTIONAL_TEXT_FIELDS = ["category", "shortCopy", "story", "country", "region", "process", "profile", "image", "url"] as const;
const PRODUCT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
function stringList(value: unknown) {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}
const MAX_CATALOGUE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 220 * 1024;

export type RetailProduct = Record<string, unknown> & { id: string; name: string };

export async function readConsumerCatalogue(env: Env, signal?: AbortSignal): Promise<RetailProduct[] | null> {
  if (STAGING) { // staging can't contact the service, so it shows the range the shop's pages are built with
    const { products } = await import("../public/consumer-preview/assets/products.js");
    return displayProducts(products.map(({ url, ...product }) => ({ ...product, available: true })));
  }
  try {
    const response = await retailServiceRequest(env, "/consumer-bridge/catalogue", {method: "GET", signal});
    if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") || "")) {
      await response.body?.cancel();
      return null;
    }
    const bytes = await readBytes(response, MAX_CATALOGUE_BYTES, "The catalogue response was too large.");
    const {products} = JSON.parse(new TextDecoder().decode(bytes));
    return displayProducts(products);
  } catch {
    return null;
  }
}

// The bridge and a recovered edition share one public field allowlist.
export function displayProducts(products: unknown): RetailProduct[] | null {
  if (!Array.isArray(products)) return null;
  const retail: RetailProduct[] = [], seen = new Set<string>();
  for (const product of products) {
    if (!product || typeof product.id !== "string" || product.id.length > 100 || !PRODUCT_ID.test(product.id) ||
        typeof product.name !== "string" || !product.name.trim() || typeof product.available !== "boolean" ||
        product.archived || seen.has(product.id)) continue;
    // The signed service can evolve independently. Keep malformed items out
    // of the selectable range without crashing the rest of the catalogue.
    if (!product.prices || typeof product.prices !== "object" || Array.isArray(product.prices) ||
        !Array.isArray(product.grinds)) continue;
    const options = Object.entries(product.prices).filter(([key, price]) =>
      /^[a-z0-9][a-z0-9-]{0,29}$/i.test(key) && typeof price === "number" && Number.isSafeInteger(price) && price >= 0);
    const grinds = [...new Set(stringList(product.grinds).filter(grind => grind.trim()))];
    if (!options.length || !grinds.length) continue;
    const item: RetailProduct = { id: product.id, name: product.name, available: product.available,
      notes: stringList(product.notes), prices: Object.fromEntries(options), grinds };
    for (const field of OPTIONAL_TEXT_FIELDS) if (typeof product[field] === "string") item[field] = product[field];
    if (Array.isArray(product.contents)) item.contents = stringList(product.contents);
    if (Number.isSafeInteger(product.shippingWeightGrams) && product.shippingWeightGrams > 0) item.shippingWeightGrams = product.shippingWeightGrams;
    if (Number.isSafeInteger(product.shelfOrder)) item.shelfOrder = product.shelfOrder;
    if (typeof item.image === "string" && /^\/assets\/[a-z0-9-]+\.webp$/.test(item.image)) {
      item.image = "/consumer-preview" + item.image;
    }
    retail.push(item);
    seen.add(product.id);
  }
  // Do not replace a cart with an apparently empty range while product data is broken.
  return retail.length || !products.some(item => !item?.archived) ? retail : null;
}

export async function retailCatalogueResponse(env: Env) {
  const products = await readConsumerCatalogue(env);
  return products ? json({products}) : json({error: "catalogue_unavailable", message: "The shop catalogue is temporarily unavailable. Try again shortly."}, 503);
}

export function productPhotoUpload(input: Record<string, unknown>) {
  if (input.type !== "image/jpeg" && input.type !== "image/webp") throw new ApiError(400, "invalid_image", "Choose a JPEG or WebP photo.");
  const photo = readEditorPhoto({name: "product", type: input.type, data: input.data});
  if (photo.data.byteLength > MAX_IMAGE_BYTES) throw new ApiError(413, "too_large", "Resize the product photo to 220 KB or smaller.");
  let binary = "";
  for (let offset = 0; offset < photo.data.length; offset += 8192) {
    binary += String.fromCharCode(...photo.data.subarray(offset, offset + 8192));
  }
  return JSON.stringify({type: photo.type, data: btoa(binary)});
}

export async function retailProductPhoto(env: Env, digest: string, admin: boolean, method: string) {
  const path = (admin ? "/api/control/consumer/product-photos/" : "/consumer-bridge/product-photos/") + digest;
  try {
    const response = await retailServiceRequest(env, path, {method: "GET"});
    const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (response.status === 404) {
      await response.body?.cancel();
      return new Response(null, {status: 404, headers: {"cache-control": "no-store"}});
    }
    if (response.status === 200 && (type === "image/jpeg" || type === "image/webp")) {
      const image = await readBytes(response, MAX_IMAGE_BYTES, "The product photo was too large.");
      return new Response(method === "HEAD" ? null : image, {headers: {
        "content-type": type, "content-length": String(image.byteLength), "x-content-type-options": "nosniff",
        "cache-control": admin ? "private, no-store" : "public, no-cache, must-revalidate",
      }});
    }
    await response.body?.cancel();
  } catch {
    // Do not forward upstream errors, redirects or headers to either site.
  }
  return new Response(null, {status: 503, headers: {"cache-control": "no-store"}});
}
