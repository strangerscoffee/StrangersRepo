import type { Env } from '../http';
import type { Connection } from './connection';

// The business confirmed the accounting customer on this historical receipt. Use
// that evidence once to establish a realm and CustomerRef, then match only IDs.
const confirmedReceipt = {
  environment: 'production', companyName: 'STRANGERS COFFEE COMPANY LTD', country: 'GB', currency: 'GBP',
  paymentId: '20', customerName: 'Strangers Roastery', date: '2019-03-29', totalPence: 1853,
};

const binding = (environment: string, realm: string, customer: string) => `SELECT 1 FROM qb_internal_shop_customers shop
  WHERE shop.environment=${environment} AND shop.realm_id=${realm} AND shop.customer_id=${customer}`;
export const internalShopCustomer = (environment: string, realm: string, customer: string) => `EXISTS(${binding(environment, realm, customer)})`;
export const internalShopReceipt = (receipt: string) => internalShopCustomer(`${receipt}.environment`, `${receipt}.realm_id`, `${receipt}.customer_id`);

function bindConfirmedReceipt(env: Env, writeKey?: string) {
  const { environment, companyName, country, currency, paymentId, customerName, date, totalPence } = confirmedReceipt;
  return env.DB.prepare(`INSERT INTO qb_internal_shop_customers(environment,realm_id,customer_id,source_payment_id,confirmed_at)
    SELECT p.environment,p.realm_id,p.customer_id,p.payment_id,p.observed_at FROM qb_payment_receipts p
    JOIN quickbooks_connections c ON c.environment=p.environment AND c.realm_id=p.realm_id
      AND c.generation=p.connection_generation AND c.version=p.connection_version
    WHERE p.environment=? AND c.company_name=? AND c.country=? AND c.currency=? AND c.status='connected'
      AND p.payment_id=? AND p.customer_name=? AND p.txn_date=? AND p.currency=? AND p.total_pence=?
      AND p.status='applied' AND p.effect='cash' AND p.unapplied_pence=0 AND p.sync_token>=0 AND p.provider_updated_at>0
      AND length(p.customer_id) BETWEEN 1 AND 32 AND p.customer_id NOT GLOB '*[^0-9]*'
      AND length(p.realm_id) BETWEEN 1 AND 32 AND p.realm_id NOT GLOB '*[^0-9]*'
      ${writeKey ? 'AND p.write_key=?' : ''}
    ON CONFLICT DO NOTHING`)
    .bind(environment, companyName, country, currency, paymentId, customerName, date, currency, totalPence,
      ...(writeKey ? [writeKey] : []));
}

export async function migrateInternalShopPayments(env: Env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS qb_internal_shop_customers (
      environment TEXT NOT NULL CHECK(environment='production'), realm_id TEXT NOT NULL, customer_id TEXT NOT NULL,
      source_payment_id TEXT NOT NULL UNIQUE, confirmed_at INTEGER NOT NULL,
      PRIMARY KEY(environment,realm_id,customer_id)) WITHOUT ROWID`),
    bindConfirmedReceipt(env),
  ]);
}

export function bindInternalShopFromReceipt(env: Env, company: Connection, paymentId: string, writeKey: string) {
  const source = confirmedReceipt;
  if (paymentId === source.paymentId && company.environment === source.environment && company.company_name === source.companyName) {
    return bindConfirmedReceipt(env, writeKey);
  }
  return null;
}
