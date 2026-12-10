import { invalid, json } from "../../http";
import { applyPreparedWeek, prepareChoices, prepareWeek } from "../prepareWeek";
import { createRoutine, listRoutines, setRoutineEnabled } from "../routines";
import { RotaRequest } from "../types";
import { addDays, isDay, mondayOf } from "../util";

function readWeek(day: unknown) {
  if (!isDay(day)) throw invalid("Choose a real week.");
  const week = mondayOf(day);
  if (!isDay(week) || !isDay(addDays(week, -12 * 7)) || !isDay(addDays(week, 7))) throw invalid("Choose a real week.");
  return week;
}

export async function routineRoutes(r: RotaRequest): Promise<Response | null> {
  const { env, route, seg, m, q, needMgr, adminWrite, body, user } = r;
  if (route === "week/prepare" && m === "GET") {
    needMgr();
    const replacements = q("replace");
    return json(await prepareWeek(env, user.id, readWeek(q("start")), prepareChoices(q("source"), replacements?.split(","))));
  }
  if (route === "week/prepare" && m === "POST") {
    needMgr();
    const input = await body();
    return json(await applyPreparedWeek(env, user.id, readWeek(input.week), input.token, input.assignments,
      prepareChoices(input.source, input.replacements), await adminWrite()));
  }
  if (route === "routines" && m === "GET") {
    needMgr();
    return json(await listRoutines(env, readWeek(q("week"))));
  }
  if (route === "routines" && m === "POST") {
    needMgr();
    return json({ routine: await createRoutine(env, await body(), await adminWrite()) });
  }
  if (seg[0] === "routines" && seg.length === 2 && m === "PATCH") {
    needMgr();
    return json({ routine: await setRoutineEnabled(env, seg[1], await body(), await adminWrite()) });
  }
  return null;
}
