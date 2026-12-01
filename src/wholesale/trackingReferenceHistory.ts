import type { Env } from "../http";

const history = "wholesale_royal_mail_reference_bookings";
const record = `INSERT INTO ${history}(number,shipment_id,provider_id,booking_connection)`;
const shipments = "wholesale_royal_mail_shipments";
const consignment = (id: string) => `substr(${id},36,2)='-C'`;
const firstPiece = (id: string) => `CASE WHEN ${consignment(id)} THEN substr(${id},1,35)||'-B1' ELSE ${id} END`;

// Click & Drop's order ID is stable within one booking connection. Reprinting a
// label or verifying an unchanged box can rotate our local operation token.
// A consignment parent repeats its first box's barcode.
function recordShipment(where: string) {
  const booked = `s.provider_id>0 AND s.booking_connection<>'' ${where}`;
  const packages = `CASE WHEN ${consignment("s.order_id")} AND json_valid(s.package_numbers) THEN s.package_numbers ELSE '[]' END`;
  return `${record}
    SELECT s.tracking_number,${firstPiece("s.order_id")},s.provider_id,s.booking_connection FROM ${shipments} s
    WHERE ${booked} AND s.tracking_number<>''
    UNION ALL
    SELECT piece.value,substr(s.order_id,1,35)||'-B'||(piece.key+1),s.provider_id,s.booking_connection
    FROM ${shipments} s JOIN json_each(${packages}) piece
    WHERE ${booked} AND typeof(piece.key)='integer' AND piece.key BETWEEN 0 AND 49 AND piece.type='text' AND piece.value<>''
    ON CONFLICT DO NOTHING`;
}

export async function ensureTrackingReferenceHistory(env: Env) {
  const onChange = recordShipment("AND s.order_id=NEW.order_id");
  // Capture the carrier assignment before the first poll, even when an older
  // Worker writes the booking, or a consignment has not yet mirrored its boxes.
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS ${history} (
      number TEXT NOT NULL, shipment_id TEXT NOT NULL, provider_id INTEGER NOT NULL, booking_connection TEXT NOT NULL,
      PRIMARY KEY(number,shipment_id,provider_id,booking_connection)
    ) WITHOUT ROWID`),
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS wholesale_reference_booked AFTER INSERT ON ${shipments}
      WHEN NEW.provider_id>0 AND NEW.booking_connection<>'' BEGIN ${onChange}; END`),
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS wholesale_reference_rebooked
      AFTER UPDATE OF order_id,tracking_number,provider_id,booking_connection,package_numbers ON ${shipments}
      WHEN NEW.provider_id>0 AND NEW.booking_connection<>'' AND
        (NEW.order_id,NEW.tracking_number,NEW.provider_id,NEW.booking_connection,NEW.package_numbers) IS NOT
        (OLD.order_id,OLD.tracking_number,OLD.provider_id,OLD.booking_connection,OLD.package_numbers)
      BEGIN ${onChange}; END`),
    // The schema is applied before the Worker switches. An in-flight lookup
    // from the previous release must not turn a reassigned reference into custody.
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS wholesale_reused_public_custody
      BEFORE INSERT ON wholesale_royal_mail_custody WHEN NEW.event_kind='public_tracking_page'
        AND EXISTS(SELECT 1 FROM ${history} WHERE number=NEW.number LIMIT 1 OFFSET 1)
      BEGIN SELECT RAISE(IGNORE); END`),
    env.DB.prepare(recordShipment("")),
    ...["wholesale_royal_mail_public_tracking","wholesale_royal_mail_custody","wholesale_royal_mail_collection_samples"].map(table =>
      env.DB.prepare(`${record} SELECT number,${firstPiece("shipment_id")},provider_id,booking_connection FROM ${table}
        WHERE number<>'' AND provider_id>0 AND booking_connection<>'' ON CONFLICT DO NOTHING`)),
  ]);
}
