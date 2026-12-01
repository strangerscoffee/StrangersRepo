import { elapsedCutoff } from "./collectionCutoff";

// One normal retry cycle after collection. This only changes the order of checks already due.
const collectionWindow = 2 * 3600_000;

export function recentPublicTrackingCollection(cutoff: string | null, now: number) {
  if (!cutoff) return null;
  const { at } = elapsedCutoff(cutoff, now);
  return now - at < collectionWindow ? at : null;
}

// Rank parcel IDs before loading the order payload. Limiting one combined queue first would let
// a backlog of handovers hide every in-transit parcel (or vice versa).
export function boundedPublicTrackingCandidates(dueSql: string) {
  return `WITH due AS NOT MATERIALIZED (${dueSql}), ranked AS (
      SELECT shipment, row_number() OVER (
        PARTITION BY (ready_for_dispatch AND NOT has_custody) ORDER BY due_at, shipment
      ) AS position FROM due
    )
    SELECT due.* FROM ranked CROSS JOIN due ON due.shipment=ranked.shipment
    WHERE ranked.position<=? ORDER BY due.due_at, due.shipment`;
}

interface DueParcel {
  shipment: string;
  due_at: number;
  label_downloaded_at: number;
  ready_for_dispatch: number;
  has_custody: number;
}

function awaitingCustody(parcel: DueParcel) {
  return !!parcel.ready_for_dispatch && !parcel.has_custody;
}

/** Input is already ordered by due time, then shipment ID. Only attempted carrier reads use a slot. */
export function createPublicTrackingQueue<T extends DueParcel>(rows: T[], batchSize: number, collectionAt: number | null) {
  const awaiting = rows.filter(awaitingCustody);
  const inTransit = rows.filter(row => !awaitingCustody(row));
  let awaitingReads = 0;
  let transitReads = 0;
  return {
    next(): T | undefined {
      const remaining = batchSize - awaitingReads - transitReads;
      if (remaining <= 0) return;
      if (!awaiting.length) return inTransit.shift();
      if (!inTransit.length) return awaiting.shift();
      if (remaining === 1) {
        if (awaitingReads && !transitReads) return inTransit.shift();
        if (transitReads && !awaitingReads) return awaiting.shift();
      }
      const handover = awaiting[0];
      const delivery = inTransit[0];
      if (collectionAt !== null && handover.label_downloaded_at <= collectionAt) return awaiting.shift();
      if (handover.due_at < delivery.due_at || handover.due_at === delivery.due_at && handover.shipment < delivery.shipment) {
        return awaiting.shift();
      }
      return inTransit.shift();
    },
    recordLookup(row: T) {
      if (awaitingCustody(row)) awaitingReads++;
      else transitReads++;
    },
  };
}
