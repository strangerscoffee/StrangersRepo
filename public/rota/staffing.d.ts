export const REST_MINS: number;
type PlannedShift = { start: string; end: string; breakMins: number };
type WorkedShift = PlannedShift & { actualStart?: string | null; actualEnd?: string | null; actualBreakMins?: number | null };
export function hoursFromMinutes(minutes: number): number;
export function paidMinutes(shift: PlannedShift): number;
export function paidHours(shift: PlannedShift): number;
export function workedMinutes(shift: WorkedShift): number;
export function sumWorkedMinutes(shifts: readonly WorkedShift[]): number;
export function dailyRest(end: string, day: string, start: string): number;
export function shiftEndTimestamp(shift: { day: string; end: string }): number;

type Span = { from: string; until: string };
type PresenceShift = {
  day: string; userId: string | null; start: string; end: string; actualStart?: string | null; actualEnd?: string | null;
};
type Absence = {
  userId: string; from: string; to: string; fromTime?: string | null; toTime?: string | null;
};
type TimeOff = Absence & { status: string; kind?: string };
type CoverBand = Span & { people: number };
export function absenceOverlaps(off: Absence, userId: string, day: string, from?: string, until?: string): boolean;
export function shiftPresence(shift: PresenceShift, timeOff?: readonly TimeOff[]): Span[];
export function coverBands(shifts: readonly PresenceShift[], from: string | null, until: string | null, options?: {
  timeOff?: readonly TimeOff[]; employee?: string | null; boundaries?: readonly (string | null)[];
}): Array<CoverBand & { alreadyHere: boolean }>;
export function shortCoverBands(bands: readonly CoverBand[], minimum: number): CoverBand[];
