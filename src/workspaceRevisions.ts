// A revision is a validator, never permission to read a workspace. A client
// cannot infer activity volume from it. seq is private and ordered by the D1
// commit that changed the source. Random validators avoid ABA across restores.
const inputs = {
  overview: [
    "docs", "users", "rota_time_off", "rota_leave_settings",
    "rota_leave_events", "rota_weeks",
    "rota_people", "rota_sites", "rota_shifts",
  ],
  overviewTrade: [
    "reporting_order_totals", "reporting_open_orders", "wholesale_accounts", "wholesale_preview",
    "wholesale_collection_handovers", "wholesale_royal_mail_shipments", "wholesale_royal_mail_box_plans",
    "wholesale_royal_mail_reference_bookings", "wholesale_invoices", "quickbooks_exports", "quickbooks_observations", "rota_requests", "users", "rota_time_off",
  ],
  orders: [
    "wholesale_preview", "reporting_order_totals", "wholesale_invoices", "wholesale_invoiced_elsewhere",
    "wholesale_invoice_coverage", "quickbooks_connections", "quickbooks_exports", "quickbooks_observations",
    "quickbooks_matched_observations", "quickbooks_payment_links", "quickbooks_payment_voids", "quickbooks_events",
    "bike_courier_replies", "wholesale_royal_mail_box_plans", "wholesale_royal_mail_custody",
    "wholesale_royal_mail_public_tracking", "wholesale_royal_mail_reference_bookings",
    "wholesale_royal_mail_settings", "wholesale_royal_mail_shipments",
  ],
};

export const workspaceInputs = inputs;
export type WorkspaceScope = keyof typeof inputs;
const scopes = Object.keys(inputs) as WorkspaceScope[];

// A normal diary note does not change shift coverage. Setup and site-day
// records can. Both sides of an update matter if a path or collection moves.
function condition(table: string, event: string) {
  const sides = event === "INSERT" ? ["NEW"] : event === "DELETE" ? ["OLD"] : ["OLD", "NEW"];
  if (table === "quickbooks_events") {
    // A payment can affect label eligibility only through an invoice link in
    // the same company. The link table itself invalidates Orders on a later
    // match. Avoid bumping every queue for each unrelated receipt in a scan.
    return " WHEN " + sides.map(row => `(${row}.entity='Invoice' OR
      (${row}.entity='Payment' AND EXISTS (
        SELECT 1 FROM quickbooks_payment_links p JOIN quickbooks_exports e ON e.id=p.export_id
        WHERE p.payment_id=${row}.entity_id AND e.environment=${row}.environment AND e.realm_id=${row}.realm_id
      )))`).join(" OR ");
  }
  if (table !== "docs") return "";
  return " WHEN " + sides.map(row =>
    `substr(${row}.path,-13)='settings/main' OR substr(${row}.collection,-4)='days'`
  ).join(" OR ");
}

// No request-provided identifiers. One trigger per table/action invalidates
// all its dependent views, including edits made from cron or queue consumers.
// Commit/rollback applies to both the source and its validators. Retrying an
// interrupted migration must neither serve a partial view nor reset a clock.
export async function migrateWorkspaceRevisions(db: D1Database): Promise<void> {
  const ddl = [
    "CREATE INDEX IF NOT EXISTS users_creation_rank ON users(created_at, id)",
    'CREATE TABLE IF NOT EXISTS workspace_revisions(scope TEXT PRIMARY KEY, revision TEXT NOT NULL, seq INTEGER NOT NULL) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS admin_overview_views(part TEXT PRIMARY KEY, revision TEXT NOT NULL, expires_at INTEGER NOT NULL, data TEXT, lease TEXT)',
    ...scopes.map(scope => `INSERT OR IGNORE INTO workspace_revisions(scope,revision,seq) VALUES('${scope}',lower(hex(randomblob(16))),0)`),
  ];
  const tables = new Set(Object.values(inputs).flat());
  for (const table of tables) {
    const keys = scopes.filter(scope => inputs[scope].includes(table)).map(scope => `'${scope}'`).join(",");
    for (const event of ["INSERT", "UPDATE", "DELETE"]) {
      const action = table === "users" && event === "UPDATE"
        ? "UPDATE OF id,active,role,created_at,name_key,name" : event;
      ddl.push(`CREATE TRIGGER IF NOT EXISTS workspace_${table}_${event} AFTER ${action} ON ${table}${condition(table, event)}
        BEGIN
          UPDATE workspace_revisions SET seq=seq+1,revision=lower(hex(randomblob(16))) WHERE scope IN (${keys});
        END`);
    }
  }
  // Bounded batches work with the deployment REST adapter as well as D1.
  for (let offset = 0; offset < ddl.length; offset += 30) {
    await db.batch(ddl.slice(offset, offset + 30).map(sql => db.prepare(sql)));
  }
}
