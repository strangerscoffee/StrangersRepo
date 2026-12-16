// A collection task can pause a reminder. It never changes payment evidence or invoice balances.
import { audit } from './audit';
import type { User } from './auth';
import { ApiError, type Env, invalid, json, readJson } from './http';
import { ukDay } from './insightsMath';
import { INVOICE_REVIEW_SQL, LIVE_ACCOUNTING_JOIN, OUTSTANDING_BALANCE_SQL, UNCONFIRMED_BALANCE_SQL } from './quickbooks/observations';
import { object, text, version } from './wholesaleStore';

type ManualHold = { reason: string; by: string; at: number | null };
export type FollowUp = {
  kind: 'promise' | 'dispute' | 'reported';
  amountPence: number | null;
  ownerId: string;
  owner: string;
  note: string;
  reviewOn: string;
  previousHold: ManualHold | null;
};
type HoldState = { hold: ManualHold & { version: number }; followUp?: FollowUp };

const pageSize = 25;
// Live observations can retain an amount while the invoice or payment is disputed.
// Use the same evidence check when displaying the balance and committing a promise.
const confirmedBalance = `CASE WHEN ${INVOICE_REVIEW_SQL} THEN NULL ELSE ${OUTSTANDING_BALANCE_SQL} END`;
const unavailable = () => new ApiError(409, 'follow_up_changed',
  'Check the latest balance, reminder status and assigned admin before saving again.');

export async function followUpList(req: Request, env: Env, user: User) {
  const query = new URL(req.url).searchParams;
  const page = Number(query.get('page') ?? 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw invalid('Choose a follow-up page.');
  const mine = query.get('mine') === '1';
  const today = ukDay(Date.now());
  const rows = await env.DB.prepare(`SELECT i.seq AS id,i.invoice_number AS number,json_extract(i.data,'$.billTo.name') AS business,
      json_extract(h.collection_case,'$.kind') AS kind,json_extract(h.collection_case,'$.reviewOn') AS reviewOn,
      json_extract(h.collection_case,'$.owner') AS owner,
      ${confirmedBalance} AS balancePence
    FROM wholesale_invoice_reminder_holds h JOIN wholesale_invoices i ON i.seq=h.invoice_id
    ${LIVE_ACCOUNTING_JOIN}
    WHERE h.collection_case IS NOT NULL ${mine ? "AND json_extract(h.collection_case,'$.ownerId')=?" : ''}
    ORDER BY json_extract(h.collection_case,'$.reviewOn'),h.invoice_id LIMIT ? OFFSET ?`)
    .bind(...(mine ? [user.id] : []), pageSize + 1, (page - 1) * pageSize).all();
  return json({ today, mine, page, more: rows.results.length > pageSize, items: rows.results.slice(0, pageSize) });
}

export async function followUpOptions(env: Env, invoiceId: number, user: User) {
  const [owners, invoice] = await Promise.all([
    env.DB.prepare("SELECT id,name FROM users WHERE role='admin' AND active=1 ORDER BY name COLLATE NOCASE,id").all(),
    env.DB.prepare(`SELECT ${confirmedBalance} AS balancePence
      FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN} WHERE i.seq=?`).bind(invoiceId).first(),
  ]);
  return json({ owners: owners.results, currentUserId: user.id, today: ukDay(Date.now()), ...invoice });
}

export async function saveFollowUp(req: Request, env: Env, user: User, id: number, number: string, state: HoldState) {
  const body = object(await readJson(req, 4096));
  const expected = version(body.ifVersion);
  if (expected !== state.hold.version) throw unavailable();
  const resolve = body.resolve === true;
  const now = Date.now();
  const previous = state.followUp ? state.followUp.previousHold : state.hold.reason
    ? { reason: state.hold.reason, by: state.hold.by, at: state.hold.at } : null;
  let task: FollowUp | null = null;
  if (resolve) {
    if (!state.followUp) throw unavailable();
  } else {
    const { kind, reviewOn } = body;
    if (!['promise', 'dispute', 'reported'].includes(kind)) throw invalid('Choose a follow-up type.');
    // Reassigning a missed promise must not quietly move its deadline forward.
    const sameDeadline = state.followUp?.kind === kind && state.followUp?.reviewOn === reviewOn;
    if (typeof reviewOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(reviewOn) || (!sameDeadline && reviewOn < ukDay(now))
        || !Number.isFinite(Date.parse(reviewOn)) || new Date(reviewOn).toISOString().slice(0, 10) !== reviewOn) {
      throw invalid('Choose today or a later date for the follow-up.');
    }
    const amountPence = kind === 'promise' ? body.amountPence : null;
    if (kind === 'promise' && (!Number.isSafeInteger(amountPence) || amountPence < 1)) throw invalid('Enter the promised amount in pence.');
    task = { kind, reviewOn, amountPence, note: text(body.note, 'follow-up note', 500, true),
      ownerId: text(body.ownerId, 'assigned admin', 100, true), owner: '', previousHold: previous };
  }

  // The task and the reminder barrier share a row and version. A concurrent send,
  // manual hold, reassignment, settlement or double submit cannot slip through.
  const eligible = task?.kind === 'promise'
    ? `${confirmedBalance} >= ?`
    : `(${OUTSTANDING_BALANCE_SQL} >= ? OR ${UNCONFIRMED_BALANCE_SQL})`;
  const saved = await env.DB.prepare(`INSERT INTO wholesale_invoice_reminder_holds
      (invoice_id,reason,version,actor,updated_at,collection_case)
    SELECT i.seq,?,1,?,?,${task ? "json_set(?,'$.owner',assigned.name)" : 'NULL'}
    FROM wholesale_invoices i
    ${task ? LIVE_ACCOUNTING_JOIN + " JOIN users assigned ON assigned.id=? AND assigned.role='admin' AND assigned.active=1" : ''}
    WHERE i.seq=?
      ${task ? 'AND ' + eligible : ''}
      AND EXISTS(SELECT 1 FROM users WHERE id=? AND role='admin' AND active=1)
      AND NOT EXISTS(SELECT 1 FROM wholesale_invoice_reminders WHERE invoice_id=i.seq AND status='sending')
      AND COALESCE((SELECT version FROM wholesale_invoice_reminder_holds WHERE invoice_id=i.seq),0)=?
    ON CONFLICT(invoice_id) DO UPDATE SET reason=excluded.reason,version=version+1,actor=excluded.actor,
      updated_at=excluded.updated_at,collection_case=excluded.collection_case
    WHERE version=? RETURNING version`)
    .bind(task ? 'Payment follow-up open' : previous?.reason || '', !task && previous ? previous.by : user.name,
      !task && previous?.at ? previous.at : now, ...(task ? [JSON.stringify(task), task.ownerId] : []),
      id, ...(task ? [task.amountPence ?? 1] : []), user.id, expected, expected).first();
  if (!saved) throw unavailable();
  const action = resolve ? 'resolved' : state.followUp ? 'updated' : 'opened';
  await audit(env, 'wholesale_invoice_collection', user.name,
    `${user.name} ${action} a payment follow-up for invoice ${number} (${task?.kind ?? state.followUp?.kind}).`);
}
