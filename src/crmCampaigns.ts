import { crmEnabledSince, crmFeatureSQL, requireCrmFeatures } from "./crmFeatures";
import { reviewCrmRecipient, queueCrmCampaignContact } from "./crmDelivery";
import { deliveryChannel, deliveryOccasion, type Actor, type DeliveryChannel } from "./crmDeliveryModel";
import { crmExternalId } from "./crmRetail";
import { crmView } from "./crmScope";
import { findSegment, segmentFilter, type Segment } from "./crmSegments";
import { ApiError, invalid, json, readJson, type Env } from "./http";

export const CRM_CAMPAIGN_SCHEMA=[`CREATE TABLE IF NOT EXISTS crm_campaign_reviews (
  id TEXT PRIMARY KEY, draft_id TEXT NOT NULL, actor_id TEXT NOT NULL, channel TEXT NOT NULL, targets TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS crm_campaign_review_expiry ON crm_campaign_reviews(expires_at)",
  // A saved campaign may outlive its 90-day message bodies. Preserve one delivery per recipient until the draft is deleted.
  `CREATE TABLE IF NOT EXISTS crm_campaign_recipients (
    draft_id TEXT NOT NULL, external_id TEXT NOT NULL, destination_hash TEXT NOT NULL, outbox_id TEXT NOT NULL,
    PRIMARY KEY (draft_id,external_id), UNIQUE (draft_id,destination_hash))`,
  `CREATE TRIGGER IF NOT EXISTS crm_campaign_once BEFORE INSERT ON crm_delivery_outbox
    WHEN substr(NEW.request_key,1,9)='campaign:' AND (
      NOT EXISTS(SELECT 1 FROM crm_drafts WHERE id=substr(NEW.request_key,10)) OR
      EXISTS(SELECT 1 FROM crm_campaign_recipients WHERE draft_id=substr(NEW.request_key,10)
        AND (external_id=NEW.external_id OR destination_hash=NEW.destination_hash)))
    BEGIN SELECT RAISE(IGNORE); END`,
  `CREATE TRIGGER IF NOT EXISTS crm_campaign_record AFTER INSERT ON crm_delivery_outbox
    WHEN substr(NEW.request_key,1,9)='campaign:' BEGIN
    INSERT INTO crm_campaign_recipients(draft_id,external_id,destination_hash,outbox_id)
      VALUES(substr(NEW.request_key,10),NEW.external_id,NEW.destination_hash,NEW.id); END`,
  `CREATE TRIGGER IF NOT EXISTS crm_campaign_forget AFTER DELETE ON crm_drafts BEGIN
    DELETE FROM crm_campaign_recipients WHERE draft_id=OLD.id;
    DELETE FROM crm_campaign_reviews WHERE draft_id=OLD.id; END`];
const pageSize=10;
const notFound=()=>new ApiError(404,"not_found","This draft or its audience is no longer available.");
type Draft={id:string;segment_id:string;subject:string;body:string};
type Target={id:string;destinationHash:string;revision:string};
type Review={id:string;channel:DeliveryChannel;targets:string;created_at:number;expires_at:number};

async function draftAudience(env:Env,draftId:string) {
  const draft=await env.DB.prepare("SELECT id,segment_id,subject,body FROM crm_drafts WHERE id=?").bind(draftId).first<Draft>();
  if(!draft) return null;
  const segment=await findSegment(env,draft.segment_id);
  return segment?{draft,segment}:null;
}
function candidates(env:Env,segment:Segment) {
  const [filter,params]=segmentFilter(segment,Date.now());
  return {sql:`${crmView(env)} ${filter || "WHERE 1"} AND p.source='consumer'`,params};
}
export async function crmDraftIncludes(env:Env,draftId:string,externalId:string):Promise<boolean>{
  const data=await draftAudience(env,draftId);
  if(!data) return false;
  const {sql,params}=candidates(env,data.segment);
  return !!await env.DB.prepare(`SELECT 1 AS present ${sql} AND p.external_id=? AND s.mode='live'`).bind(...params,externalId).first();
}
async function campaignRecipientExists(env:Env,draftId:string,externalId:string,destinationHash:string) {
  return !!await env.DB.prepare(`SELECT 1 AS present FROM crm_campaign_recipients
    WHERE draft_id=? AND (external_id=? OR destination_hash=?) LIMIT 1`)
    .bind(draftId,externalId,destinationHash).first();
}

const flags=(channel:DeliveryChannel)=>["campaigns","sources.consumer","channel."+channel,"occasion.general"];

async function reviewPage(env:Env,actor:Actor,draft:Draft,segment:Segment,channel:DeliveryChannel,after:string) {
  deliveryOccasion(channel,"general");
  const startedAt=Date.now();
  await requireCrmFeatures(env,...flags(channel));
  const {sql,params}=candidates(env,segment);
  const {results}=await env.DB.prepare(`SELECT p.external_id,p.name,EXISTS(
    SELECT 1 FROM crm_campaign_recipients WHERE draft_id=? AND external_id=p.external_id
  ) AS already_queued ${sql} AND p.external_id>? ORDER BY p.external_id LIMIT ?`)
    .bind(draft.id,...params,after,pageSize+1).all<{external_id:string;name:string;already_queued:number}>();
  const checks=[];
  for(const row of results.slice(0,pageSize)){
    const id="consumer:"+row.external_id;
    const check=row.already_queued?null:await reviewCrmRecipient(env,id,channel,"general");
    checks.push({row,id,check});
  }
  const candidatesToCheck=checks.flatMap(({row,check})=>check?.destinationHash
    ? [{externalId:row.external_id,destinationHash:check.destinationHash}] : []);
  const queued=new Set<string>();
  if(candidatesToCheck.length){
    const {results}=await env.DB.prepare(`SELECT json_extract(candidate.value,'$.externalId') AS external_id
      FROM json_each(?) candidate WHERE EXISTS (
        SELECT 1 FROM crm_campaign_recipients saved
        WHERE saved.draft_id=? AND saved.external_id=json_extract(candidate.value,'$.externalId')
      ) OR EXISTS (
        SELECT 1 FROM crm_campaign_recipients saved
        WHERE saved.draft_id=? AND saved.destination_hash=json_extract(candidate.value,'$.destinationHash')
      )`).bind(JSON.stringify(candidatesToCheck),draft.id,draft.id).all<{external_id:string}>();
    for(const row of results) queued.add(row.external_id);
  }
  const targets:Target[]=[];
  const recipients:Array<{id:string;name:string;eligible:boolean;alreadyQueued:boolean;reason:string}>=[];
  const seen=new Set<string>();
  for(const {row,id,check} of checks){
    if(!check){
      recipients.push({id,name:row.name,eligible:false,alreadyQueued:true,reason:"This customer was already queued for this campaign."});
      continue;
    }
    const alreadyQueued=queued.has(row.external_id);
    const duplicate=!!check.destinationHash && seen.has(check.destinationHash);
    const eligible=!!(check.eligible && check.destinationHash && check.revision && !alreadyQueued && !duplicate);
    recipients.push({id,name:row.name,eligible,alreadyQueued,reason:alreadyQueued?"This destination was already queued for this campaign.":duplicate?"Another contact here uses the same destination.":check.reason});
    if(eligible){
      seen.add(check.destinationHash!);
      targets.push({id,destinationHash:check.destinationHash!,revision:check.revision!});
    }
  }
  const now=Date.now(),id=crypto.randomUUID(),expiresAt=now+10*60_000;
  const statements=[env.DB.prepare("DELETE FROM crm_campaign_reviews WHERE expires_at<=?").bind(now)];
  if(targets.length) statements.push(env.DB.prepare(`INSERT INTO crm_campaign_reviews (id,draft_id,actor_id,channel,targets,created_at,expires_at)
    SELECT ?,?,?,?,?,?,? WHERE ${crmFeatureSQL(...flags(channel))}
    AND NOT EXISTS(SELECT 1 FROM crm_features WHERE changed_at>? AND id IN
      ('workspace','messages','delivery','drafts','segments','campaigns','sources.consumer','occasion.general',?))
    AND EXISTS(SELECT 1 FROM crm_drafts WHERE id=?) AND (SELECT COUNT(*) FROM crm_campaign_reviews)<2000`)
    .bind(id,draft.id,actor.id,channel,JSON.stringify(targets),startedAt,expiresAt,startedAt,"channel."+channel,draft.id));
  const written=await env.DB.batch(statements);
  if(targets.length && !written.at(-1)?.meta.changes) throw new ApiError(409,"review_unavailable","Review this page again.");
  const alreadyQueuedCount=recipients.filter(recipient=>recipient.alreadyQueued).length;
  return json({reviewId:targets.length?id:null,channel,occasion:"general",matchedCount:recipients.length,eligibleCount:targets.length,
    alreadyQueuedCount,heldCount:recipients.length-targets.length-alreadyQueuedCount,recipients,nextCursor:results.length>pageSize?results[pageSize-1].external_id:null,expiresAt});
}

export async function handleCrmCampaign(req:Request,env:Env,actor:Actor,draftId:string,action:string) {
  await requireCrmFeatures(env,"campaigns","sources.consumer","occasion.general");
  const data=await readJson<Record<string,unknown>>(req,1024);
  if(!data || typeof data!=="object" || Array.isArray(data)) throw invalid("Check the campaign review.");
  const saved=await draftAudience(env,draftId);
  if(!saved) throw notFound();
  if(action==="review"){
    if(Object.keys(data).some(k=>k!=="channel" && k!=="after") ||
        (data.after!==undefined && data.after!==null && (typeof data.after!=="string" || !crmExternalId.test(data.after)))) throw invalid("Check the audience cursor.");
    return reviewPage(env,actor,saved.draft,saved.segment,deliveryChannel(data.channel),String(data.after||""));
  }
  if(data.confirmed!==true || typeof data.reviewId!=="string" || data.reviewId.length!==36 || Object.keys(data).some(k=>k!=="reviewId" && k!=="confirmed")) {
    throw invalid("Review and confirm the recipients before queueing a campaign.");
  }
  const review=await env.DB.prepare(`SELECT id,channel,targets,created_at,expires_at FROM crm_campaign_reviews
    WHERE id=? AND draft_id=? AND actor_id=? AND expires_at>?`).bind(data.reviewId,draftId,actor.id,Date.now()).first<Review>();
  if(!review) throw new ApiError(409,"review_expired","Review this audience page again.");
  const enabledSince=await crmEnabledSince(env,...flags(review.channel));
  if(enabledSince===null || enabledSince>review.created_at) throw new ApiError(409,"review_expired","The campaign settings changed. Review the recipients again.");
  let queued=0,alreadyQueued=0,held=0;
  for(const target of JSON.parse(review.targets) as Target[]){
    const externalId=target.id.slice("consumer:".length);
    if(await campaignRecipientExists(env,draftId,externalId,target.destinationHash)) {alreadyQueued++;continue;}
    if(!await crmDraftIncludes(env,draftId,externalId)) {held++;continue;}
    try {
      const result=await queueCrmCampaignContact(env,{draftId,customerId:target.id,channel:review.channel,subject:saved.draft.subject,body:saved.draft.body,
        destinationHash:target.destinationHash,revision:target.revision,reviewedAt:review.created_at},actor);
      if(result.duplicate) alreadyQueued++; else queued++;
    } catch(error) {
      if(!(error instanceof ApiError) || error.status>=500) throw error;
      held++;
    }
  }
  return json({queued,alreadyQueued,held});
}
