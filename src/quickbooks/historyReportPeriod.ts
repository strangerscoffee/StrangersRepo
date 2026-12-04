import { addDays, ukDay } from '../insightsMath';
import type { ReportMonth } from './historyReportControl';

export function monthOf(key:string):ReportMonth {
  const from=key+'-01', next=new Date(Date.parse(from+'T00:00:00Z')+32*86_400_000).toISOString().slice(0,7)+'-01';
  return {from,to:addDays(next,-1)};
}
export function latestHistoryReportMonth(run:{from_day:string;to_day:string;created_at:number}, now:number):ReportMonth|null {
  const latest=[run.to_day,addDays(ukDay(now).slice(0,7)+'-01',-1),addDays(ukDay(run.created_at),-1)].sort()[0];
  let period=monthOf(latest.slice(0,7));
  if(period.to>latest)period=monthOf(addDays(period.from,-1).slice(0,7));
  return run.from_day<=period.from?period:null;
}
