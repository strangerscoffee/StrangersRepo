import { crmFeatureSQL } from "./crmFeatures";
import { ApiError, type Env } from "./http";
import { crmExternalId } from "./crmRetail";
import type { CrmSource } from "./crmTypes";

/** Scope every read of saved profiles, including totals and segment membership. */
export function crmView(env: Env) {
  const consumerMode = env.CRM_CONSUMER_LIVE === "1" ? "live" : "preview";
  return `FROM crm_sources s JOIN crm_profiles p ON p.source=s.id AND p.generation=s.active_generation
    AND ((s.id='consumer' AND s.mode='${consumerMode}' AND ${crmFeatureSQL("sources.consumer")}) OR
         (s.id='wholesale' AND ${crmFeatureSQL("sources.wholesale")}))`;
}

export function parseCrmCustomer(encoded: string) {
  let id: string;
  try { id = decodeURIComponent(encoded); } catch { id = ""; }
  const [,source,externalId] = /^(consumer|wholesale):(.+)$/.exec(id) || [];
  if (!source || !crmExternalId.test(externalId)) throw new ApiError(404, "not_found", "Unknown CRM customer.");
  return { source: source as CrmSource, externalId, id };
}
