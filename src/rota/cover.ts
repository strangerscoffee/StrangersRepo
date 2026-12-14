import { hoursFromMinutes, paidMinutes, workedMinutes } from "../../public/rota/staffing.js";
import type { Env } from "../http";
import { assignmentIssue } from "./problems";
import { ROTA_SITES, type Ctx, type Person, type Shift } from "./types";
import { isDay } from "./util";

const collections = new Map(ROTA_SITES.flatMap(({ id, prefix }) => prefix === null ? [] : [[prefix + "staff", id] as const]));
type Training = Map<string, Map<string, string | null>>;
export type Candidate = {
  userId: string; name: string; hoursBefore: number; hoursIfGiven: number; contractMax: number | null;
  overtimeIfGiven: number; primarySite: boolean; training: "confirmed" | "unknown" | null;
};

export async function loadCoverTraining(env: Env): Promise<Training> {
  const rows = await env.DB.prepare(`SELECT collection, data->>'ownerUserId' AS user_id, data->>'$.topics.diary.date' AS trained_on
    FROM docs WHERE collection IN (SELECT value FROM json_each(?)) AND deleted = 0 AND employee_privacy_version = seq
      AND typeof(data->>'ownerUserId') = 'text'`).bind(JSON.stringify([...collections.keys()]))
    .all<{ collection: string; user_id: string; trained_on: string | null }>();
  const all: Training = new Map();
  for (const { collection, user_id, trained_on } of rows.results) {
    const site = collections.get(collection)!;
    const atSite = all.get(site) ?? new Map<string, string | null>();
    const old = atSite.get(user_id);
    if (!old || (isDay(trained_on) && trained_on < old)) atSite.set(user_id, isDay(trained_on) ? trained_on : null);
    all.set(site, atSite);
  }
  return all;
}

function trainingNeeded(ctx: Ctx, shift: Shift) {
  return (shift.job === "opens" || shift.job === "closes") && !ctx.sites.get(shift.site)?.trainingOff.includes("diary")
    && [...collections.values()].includes(shift.site);
}

export function coverIssue(ctx: Ctx, person: Person, shift: Shift, now: number, training: Training) {
  const regular = assignmentIssue(ctx, person, shift, now);
  if (regular || !trainingNeeded(ctx, shift)) return regular;
  const records = training.get(shift.site);
  const trained = records?.get(person.id);
  if (records?.size && (!trained || trained > shift.day)) return `${person.name} has no confirmed opening and closing training at this site`;
  return null;
}

export function weekMinutes(ctx: Ctx) {
  const totals = new Map<string, number>();
  for (const shift of ctx.shifts) {
    if (shift.userId && ctx.days.includes(shift.day)) totals.set(shift.userId, (totals.get(shift.userId) ?? 0) + workedMinutes(shift));
  }
  return totals;
}

export function coverCandidates(ctx: Ctx, shift: Shift, minutes: Map<string, number>, now: number, training: Training): Candidate[] {
  const needsTraining = trainingNeeded(ctx, shift);
  return [...ctx.people.values()].flatMap(person => {
    if (person.id === shift.userId || coverIssue(ctx, person, shift, now, training)) return [];
    const before = minutes.get(person.id) ?? 0;
    const after = before + paidMinutes(shift);
    const over = person.contractMax === null ? null : Math.max(0, after - person.contractMax * 60);
    const shortfall = person.contractMin === null ? 0 : Math.max(0, person.contractMin * 60 - before);
    const primarySite = person.primarySite === shift.site;
    return [{ userId: person.id, name: person.name, hoursBefore: hoursFromMinutes(before),
      hoursIfGiven: hoursFromMinutes(after), contractMax: person.contractMax, overtimeIfGiven: hoursFromMinutes(over ?? 0),
      primarySite, training: needsTraining ? training.get(shift.site)?.get(person.id) ? "confirmed" as const : "unknown" as const : null,
      certainty: over === null ? 1 : over > 0 ? 2 : 0, shortfall, before }];
  }).sort((a, b) => a.certainty - b.certainty || a.overtimeIfGiven - b.overtimeIfGiven ||
    Number(b.primarySite) - Number(a.primarySite) || b.shortfall - a.shortfall || a.before - b.before || a.name.localeCompare(b.name))
    .slice(0, 12).map(({ certainty, shortfall, before, ...candidate }) => candidate);
}
