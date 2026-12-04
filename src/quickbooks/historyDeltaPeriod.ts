import { ukDay } from '../insightsMath';

// A full UK calendar month must elapse after the first comparison in a continuous clean sequence.
export function eligibleMonthEnd(start:number):number {
  const [year,month,day]=ukDay(start).split('-').map(Number);
  const endMonth=new Date(Date.UTC(year,month-1+(day===1&&ukDay(start-1)!==ukDay(start)?1:2),1));
  const utc=endMonth.getTime();
  return ukDay(utc-1)===ukDay(utc)?utc-3_600_000:utc;
}
