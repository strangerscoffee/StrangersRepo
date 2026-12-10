export const REST_MINS: number;
export function paidHours(shift: { start: string; end: string; breakMins: number }): number;
export function dailyRest(end: string, day: string, start: string): number;
export function coverBands(shifts: ReadonlyArray<{
  userId: string | null; start: string; end: string; actualStart?: string | null; actualEnd?: string | null;
}>, from: string | null, until: string | null, employee?: string | null): Array<{
  from: string; until: string; people: number; alreadyHere: boolean;
}>;
