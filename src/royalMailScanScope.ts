import type { loadRoyalMailConnections } from "./royalMailAppSettings";
import { bookingConnection } from "./royalMailRecovery";

export async function royalMailScanScope(connections: Awaited<ReturnType<typeof loadRoyalMailConnections>>) {
  if (!connections.booking.key || !connections.tracking) return null;
  return bookingConnection(JSON.stringify([connections.booking.key, connections.tracking.clientId, connections.tracking.clientSecret]));
}
