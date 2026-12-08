// Pure invoice review and reconciliation. No network, writes or accounting side effects.
import { MAX_QUANTITY } from "../../public/wholesale/limits.js";
import type { InvoiceDocument, InvoiceLine } from "../wholesaleInvoices";

export type Environment = "sandbox" | "production";
export interface CompanyScope { environment: Environment; realmId: string }
export interface ScopedReference extends CompanyScope { id: string; active: boolean }
export interface QuickBooksMappings extends CompanyScope {
  installationId: string;
  company: { country: string; currency: string; vatNumber: string; reviewed: boolean; customNumbers?:boolean; serviceDates?:boolean };
  customer?: ScopedReference & { localCustomerId: string };
  items: Partial<Record<InvoiceLine["kind"], ScopedReference>>;
  /** Items for particular coffees and bag sizes ("<productId>:<pack>"), used before the general coffee item. */
  productItems?: Record<string, ScopedReference>;
  termRef?: ScopedReference;
  taxCodes: Record<string, ScopedReference & { basisPoints: number; sales: boolean; reviewed: boolean; taxRateRef?:string|null; taxable?:boolean }>;
}
export interface Issue { code: string; message: string }
export interface InvoiceCandidate {
  localInvoiceId: number; number: string; localCustomerId: string; customerRef: string | null;
  originalInvoiceNumber?: string;
  invoiceDate: string; supplyDate: string; dueDate: string | null;
  supplierVat:string;
  currency: "GBP"; priceBasis: "inclusive" | "exclusive";
  billTo: InvoiceDocument["billTo"]; paymentTerms: InvoiceDocument["paymentTerms"]; paymentInstructions: string;
  shipping: {name:string;address:string;postcode:string}; termRef:string|null;
  lines: { kind:InvoiceLine["kind"]; productKey?:string; taxRateRef:string|null; taxable:boolean; description: string; quantity: number; unitPricePence: number; itemRef: string | null; taxCodeRef: string | null; localRateId: string; vatBasisPoints: number; netPence: number; vatPence: number; grossPence: number }[];
  totals: InvoiceDocument["totals"];
}
export interface ExportPreview {
  mode: "preview-only"; canTransmit: false; state: "blocked" | "ready-for-sandbox-review" | "ready-for-live-review";
  scope: CompanyScope; requestId: string | null; fingerprint: string; blockers: Issue[]; notes: string[];
  candidate: InvoiceCandidate | null;
  /** Older saved exports must keep the original private-only payment instructions on retry. */
  customerPaymentInstructions?: boolean;
}
const amountFields = ["netPence", "vatPence", "grossPence"] as const;
const validId = (value: unknown): value is string => typeof value === "string" && /^[0-9]{1,32}$/.test(value);
const money = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const day = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value + "T12:00:00Z")) && new Date(value + "T12:00:00Z").toISOString().slice(0, 10) === value;
const installationId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(value);
const vatNumber = (value: string) => value.replace(/[^A-Za-z0-9]/g, "").replace(/^GB/i, "").toUpperCase();
const hash = async (value: unknown) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value))))].map(value => value.toString(16).padStart(2, "0")).join("");
const reference = (value: ScopedReference | undefined, scope: CompanyScope) => value && value.active === true && validId(value.id) && value.realmId === scope.realmId && value.environment === scope.environment ? value.id : null;
export const correctedInvoiceRequestId = async (previousRequestId: string, number: string) =>
  "sc-inv-" + (await hash([previousRequestId, number])).slice(0, 40);

/** Inputs are authoritative local invoice snapshots and separately reviewed company mappings, never customer POST data. */
export async function previewInvoice(invoice: InvoiceDocument, mappings: QuickBooksMappings, preparingCustomer = false): Promise<ExportPreview> {
  const blockers: Issue[] = [], add = (code: string, message: string) => blockers.push({ code, message });
  const scope = { environment: mappings.environment, realmId: mappings.realmId };
  if (!["sandbox", "production"].includes(scope.environment) || !validId(scope.realmId)) add("company_scope", "Choose a valid QuickBooks company and environment.");
  if (!installationId(mappings.installationId)) add("installation_id", "Use a stable installation ID retained with integration backups.");
  if (mappings.company.reviewed !== true || mappings.company.country !== "GB" || mappings.company.currency !== "GBP") add("company_review", "Verify the QuickBooks company is the intended UK business using GBP.");
  if(mappings.company.customNumbers===false)add("invoice_numbering","Enable custom transaction numbers in QuickBooks to preserve your issued invoice numbers.");
  if(mappings.company.serviceDates===false)add("supply_dates","Enable service dates in QuickBooks to preserve invoice supply dates.");
  if (!mappings.company.vatNumber || !invoice.seller.vatNumber || vatNumber(mappings.company.vatNumber) !== vatNumber(invoice.seller.vatNumber)) add("supplier_vat", "The QuickBooks company's VAT registration must match the issued invoice supplier.");
  if (!Number.isSafeInteger(invoice.id) || !invoice.id || invoice.id < 1 || !invoice.number || !money(invoice.issuedAt) || !invoice.issuedAt) add("issued_invoice", "Only a permanently issued invoice can be considered for export.");
  if (!invoice.number || invoice.number.length > 21 || /[\u0000-\u001f\u007f]/.test(invoice.number)) add("invoice_number", "Preserve the issued number exactly; QuickBooks DocNumber supports up to 21 characters. Do not truncate it.");
  if (!day(invoice.invoiceDate) || !day(invoice.supplyDate) || !day(invoice.dueDate)) add("invoice_dates", "Review valid invoice, supply and explicit due dates before exporting.");
  if (invoice.dueDate && day(invoice.invoiceDate) && invoice.dueDate < invoice.invoiceDate) add("due_date", "Review a due date earlier than the invoice date.");
  if (!["inclusive", "exclusive"].includes(invoice.priceBasis)) add("price_basis", "Use the price basis saved on the issued invoice.");
  const customerRef = mappings.customer?.localCustomerId === invoice.customerId ? reference(mappings.customer, scope) : null;
  if (!customerRef && !preparingCustomer) add("customer_mapping", "Link this exact wholesale business to an active customer in the selected QuickBooks company.");
  if (!Array.isArray(invoice.lines) || !invoice.lines.length || invoice.lines.length > 201) add("invoice_lines", "Review the saved invoice lines.");
  const sums = { netPence: 0, vatPence: 0, grossPence: 0 }, groups = new Map<string, { basisPoints: number; netPence: number; vatPence: number; grossPence: number }>();
  const lines = (Array.isArray(invoice.lines) ? invoice.lines : []).map((line, index) => {
    const productKey = line.kind === "coffee" && line.productId && line.pack ? line.productId + ":" + line.pack : undefined;
    const productItem = productKey && mappings.productItems && Object.hasOwn(mappings.productItems, productKey) ? mappings.productItems[productKey] : undefined;
    const itemRef = reference(productItem || mappings.items[line.kind], scope), tax = Object.hasOwn(mappings.taxCodes, line.rateId) ? mappings.taxCodes[line.rateId] : undefined;
    const taxCodeRef = tax?.reviewed === true && tax.sales === true && tax.basisPoints === line.vatBasisPoints ? reference(tax, scope) : null;
    if (!itemRef) add("item_mapping", `Line ${index + 1} needs an active ${line.kind} item mapping for this company.`);
    if (!taxCodeRef) add("vat_mapping", `Line ${index + 1} needs a reviewed sales VAT code for ${line.rateId} at ${line.vatBasisPoints / 100}%. Zero-rated and exempt codes must be reviewed separately.`);
    const valid = [line.unitPricePence, line.netPence, line.vatPence, line.grossPence].every(money) && Number.isSafeInteger(line.quantity) && line.quantity > 0 && line.quantity <= MAX_QUANTITY && Number.isSafeInteger(line.vatBasisPoints) && line.vatBasisPoints >= 0 && line.vatBasisPoints <= 10000;
    const base = line.quantity * line.unitPricePence;
    const denominator = invoice.priceBasis === "inclusive" ? 10000 + line.vatBasisPoints : 10000;
    const expectedVat = Math.floor((base * line.vatBasisPoints + denominator / 2) / denominator);
    if (!valid || !Number.isSafeInteger(base) || !Number.isSafeInteger(base * line.vatBasisPoints) || line.netPence + line.vatPence !== line.grossPence || (invoice.priceBasis === "inclusive" ? line.grossPence : line.netPence) !== base || line.vatPence !== expectedVat) add("line_totals", `Line ${index + 1} does not match its immutable price and VAT snapshot.`);
    for (const key of amountFields) sums[key] += line[key];
    const group = groups.get(line.rateId) || { basisPoints: line.vatBasisPoints, netPence: 0, vatPence: 0, grossPence: 0 };
    if (group.basisPoints !== line.vatBasisPoints) add("vat_breakdown", "A saved VAT rate has inconsistent percentages.");
    for (const key of amountFields) group[key] += line[key];
    groups.set(line.rateId, group);
    return { kind:line.kind,...(productItem ? { productKey } : {}),taxRateRef:tax?.taxRateRef||null,taxable:tax?.taxable!==false,description: [line.description, line.packLabel, line.grindLabel].filter(Boolean).join(" · "), quantity: line.quantity, unitPricePence: line.unitPricePence, itemRef, taxCodeRef, localRateId: line.rateId, vatBasisPoints: line.vatBasisPoints, netPence: line.netPence, vatPence: line.vatPence, grossPence: line.grossPence };
  });
  if (amountFields.some(key => !money(invoice.totals[key]) || !money(sums[key]) || sums[key] !== invoice.totals[key])) add("invoice_totals", "Saved line totals must exactly match the issued invoice totals.");
  const breakdown = Array.isArray(invoice.vatBreakdown) ? invoice.vatBreakdown : [];
  if (breakdown.length !== groups.size || new Set(breakdown.map(row => row.rateId)).size !== breakdown.length || breakdown.some(row => { const group = groups.get(row.rateId); return !group || group.basisPoints !== row.basisPoints || amountFields.some(key => row[key] !== group[key]); })) add("vat_breakdown", "Saved VAT breakdown must exactly match the issued lines.");
  const candidate: InvoiceCandidate = { localInvoiceId: invoice.id!, number: invoice.number!, localCustomerId: invoice.customerId, customerRef, invoiceDate: invoice.invoiceDate, supplyDate: invoice.supplyDate, dueDate: invoice.dueDate, supplierVat:invoice.seller.vatNumber,currency: "GBP", priceBasis: invoice.priceBasis, billTo: { ...invoice.billTo }, shipping:{name:String(invoice.deliveryLocation?.name||invoice.billTo.name),address:String(invoice.deliveryLocation?.address||invoice.billTo.address),postcode:String(invoice.deliveryLocation?.postcode||invoice.billTo.postcode)},termRef:reference(mappings.termRef,scope),paymentTerms: { ...invoice.paymentTerms }, paymentInstructions: invoice.paymentInstructions, lines, totals: { ...invoice.totals },
    ...(invoice.originalInvoiceNumber ? {originalInvoiceNumber:invoice.originalInvoiceNumber} : {}) };
  // Fingerprint only the export content. Payment/employee metadata is not part of a create operation.
  const fingerprint = await hash(candidate);
  const baseRequestId = Number.isSafeInteger(invoice.id) && invoice.id! > 0 && validId(scope.realmId) && installationId(mappings.installationId) ? "sc-inv-" + (await hash([mappings.installationId, scope.environment, scope.realmId, invoice.id])).slice(0, 40) : null;
  const requestId = baseRequestId && invoice.originalInvoiceNumber && invoice.number
    ? await correctedInvoiceRequestId(baseRequestId, invoice.number) : baseRequestId;
  return { mode: "preview-only", canTransmit: false, state: blockers.length ? "blocked" : scope.environment==="sandbox"?"ready-for-sandbox-review":"ready-for-live-review", scope, requestId, fingerprint, blockers, candidate: blockers.length ? null : candidate, customerPaymentInstructions: true, notes: ["This review is built from the issued invoice snapshot.", "Live export requires reviewed production settings and successful sandbox evidence.", "Manual paid status is not proof of a QuickBooks payment; no payment transaction is generated.", "Supply date, agreed terms and payment instructions must be preserved in the reviewed API mapping."] };
}

export interface InvoiceLink extends CompanyScope { localInvoiceId: number; remoteInvoiceId: string; customerRef: string; number: string; requestId: string; fingerprint: string }
export function creationDecision(preview: ExportPreview, existing?: InvoiceLink): "blocked" | "review-create" | "already-linked" | "conflict" {
  if (preview.state === "blocked" || !preview.candidate || !preview.requestId) return "blocked";
  if (!existing) return "review-create";
  return validId(existing.remoteInvoiceId) && existing.realmId === preview.scope.realmId && existing.environment === preview.scope.environment && existing.localInvoiceId === preview.candidate.localInvoiceId && existing.customerRef === preview.candidate.customerRef && existing.number === preview.candidate.number && existing.requestId === preview.requestId && existing.fingerprint === preview.fingerprint ? "already-linked" : "conflict";
}

/** Strict GBP parser: reject sub-penny values instead of rounding an accounting discrepancy away. */
export function decimalPence(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value), match = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,2}))?$/.exec(text);
  if (!match) return null;
  const pence = Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0"));
  return money(pence) ? pence : null;
}
export interface TransactionStatus {
  TxnStatus?: unknown; status?: unknown; invoiceStatus?: unknown; PrivateNote?: unknown; TotalAmt?: unknown;
}

export function isVoided(transaction: TransactionStatus): boolean {
  // QuickBooks prepends “Voided” to any existing private note when it clears a transaction.
  return [transaction.TxnStatus, transaction.status, transaction.invoiceStatus].some(status => typeof status === "string" && /^void(?:ed)?$/i.test(status.trim()))
    || (decimalPence(transaction.TotalAmt) === 0 && typeof transaction.PrivateNote === "string" && /^Voided\b/i.test(transaction.PrivateNote.trimStart()));
}

export interface RemoteInvoice extends TransactionStatus {
  Id?: string; DocNumber?: string; SyncToken?: string; CustomerRef?: { value?: string }; CurrencyRef?: { value?: string };
  Balance?: unknown; DueDate?: unknown; TxnTaxDetail?: { TotalTax?: unknown };
}
export type Reconciliation = { status: "review"; reason: string } | {
  status: "unpaid" | "part-paid" | "paid" | "settled" | "voided";
  outstandingPence: number; paidPence: number; dueDate: string | null; syncToken: string;
};
/** A read-only comparison. Caller must authenticate the response's company scope and persist observations with CAS. */
export function reconcileInvoice(preview: ExportPreview, link: InvoiceLink, observedScope: CompanyScope, remote: RemoteInvoice | null): Reconciliation {
  const review = (reason: string): Reconciliation => ({ status: "review", reason });
  if (creationDecision(preview, link) !== "already-linked" || !preview.candidate) return review("The saved QuickBooks link needs review.");
  if (!remote || [remote.status, remote.TxnStatus].some(status => String(status || "").trim().toLowerCase() === "deleted")) return review("QuickBooks could not find the original invoice.");
  if (observedScope.realmId !== link.realmId || observedScope.environment !== link.environment || remote.Id !== link.remoteInvoiceId || remote.DocNumber !== link.number || !validId(remote.SyncToken)) return review("The QuickBooks company, invoice number or revision could not be verified.");
  if (remote.CustomerRef?.value !== link.customerRef || remote.CurrencyRef?.value !== "GBP") return review("The customer or currency in QuickBooks differs from the saved link.");
  const total = decimalPence(remote.TotalAmt), balance = decimalPence(remote.Balance);
  if (isVoided(remote)) {
    if (total === 0 && balance === 0) return { status: "voided", outstandingPence: 0, paidPence: 0, dueDate: null, syncToken: remote.SyncToken };
    return review("The voided QuickBooks invoice still has a total or balance to check.");
  }
  if (total === null || balance === null || balance > total) return review("QuickBooks returned an invalid total or balance for this invoice.");
  if (total === 0 && preview.candidate.totals.grossPence > 0) return review("QuickBooks shows a zero invoice total without confirming a void.");
  if (link.environment === "sandbox" && (total !== preview.candidate.totals.grossPence || decimalPence(remote.TxnTaxDetail?.TotalTax) !== preview.candidate.totals.vatPence)) {
    return review("The Sandbox amounts differ from the saved invoice.");
  }
  return { status: total === 0 ? "settled" : balance === 0 ? "paid" : balance === total ? "unpaid" : "part-paid",
    outstandingPence: balance, paidPence: total - balance, dueDate: day(remote.DueDate) ? remote.DueDate : null, syncToken: remote.SyncToken };
}
