import { crmFeatureSQL } from "./crmFeatures";
import type { Env } from "./http";
import { addDays } from "./rota/util";

export async function accountAttention(env: Env, today: string, administrator: string) {
  const {results}=await env.DB.prepare(`SELECT r.id,r.kind,r.title,r.owner,r.due,r.branch,p.name,p.source,p.external_id,
    CASE WHEN r.branch='all' THEN '' ELSE coalesce((SELECT json_extract(j.value,'$.name') FROM json_each(b.data,'$.locations') j WHERE json_extract(j.value,'$.id')=r.branch),CASE WHEN r.branch='primary' THEN 'Main location' ELSE 'Former location' END) END location FROM crm_account_records r
    JOIN crm_sources s ON s.id=r.source AND s.mode=r.mode
    JOIN crm_profiles p ON p.source=s.id AND p.generation=s.active_generation AND p.external_id=r.customer
    LEFT JOIN wholesale_preview b ON r.source='wholesale' AND b.kind='customer' AND b.id=r.customer
    WHERE r.complete=0 AND r.due<>'' AND r.due<=? AND r.kind IN ('task','equipment','onboarding','training')
    AND (r.kind='task' AND ${crmFeatureSQL("account.tasks")} OR r.kind IN ('equipment','training') AND ${crmFeatureSQL("account.service")} OR r.kind='onboarding' AND ${crmFeatureSQL("account.onboarding")})
    AND (s.id='wholesale' AND ${crmFeatureSQL("sources.wholesale")} OR s.id='consumer' AND s.mode=? AND ${crmFeatureSQL("sources.consumer")})
    AND ${crmFeatureSQL("customers")} AND ${crmFeatureSQL("workspace")}
    ORDER BY (r.due>?), (r.owner<>?), r.due,r.title,r.customer,r.id LIMIT 12`)
    .bind(addDays(today, 7), env.CRM_CONSUMER_LIVE==="1"?"live":"preview", today, administrator)
    .all<{id:string;title:string;name:string;due:string;owner:string;location:string;source:string;external_id:string}>();
  return results.map(r=>({title:r.title,owner:r.owner,due:r.due,detail:[r.name,r.location,r.owner,r.due].filter(Boolean).join(" · "),href:"#crm/customers/"+encodeURIComponent(r.source+":"+r.external_id)+"?item="+encodeURIComponent(r.id)}));
}
