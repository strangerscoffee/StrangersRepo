// Offline replay of the receipt-detail suggestion against independently confirmed outcomes.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const source = fileURLToPath(new URL('../src/quickbooks/paymentAllocationSuggestions.ts', import.meta.url));
const fixture = fileURLToPath(new URL('../test/fixtures/quickbooks-allocation-shadow.json', import.meta.url));
const bundle = await build({entryPoints:[source], bundle:true, platform:'node', format:'esm', write:false});
const {suggestAllocation} = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const examples = JSON.parse(await readFile(process.argv[2] ?? fixture, 'utf8'));
function byInvoice(lines) {
  const totals = new Map();
  for (const {invoiceId,applyPence} of lines) {
    const sum = (totals.get(invoiceId) ?? 0) + applyPence;
    if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0 ||
      !Number.isSafeInteger(applyPence) || applyPence <= 0 || !Number.isSafeInteger(sum)) throw new Error('Invalid confirmed allocation line');
    totals.set(invoiceId, sum);
  }
  return [...totals].sort(([a],[b]) => a-b);
}
const summary = {examples:0, suggestions:0, correct:0, mismatches:0, abstentions:0, postPaymentSnapshotsIgnored:0};
const outcomes = [];

for (const {receipt, snapshots, confirmed} of examples) {
  summary.examples++;
  if (!Number.isSafeInteger(receipt.at) || !Number.isSafeInteger(receipt.availablePence) ||
      typeof receipt.reference !== 'string' || !Array.isArray(snapshots) || !Array.isArray(confirmed?.lines) ||
      !Number.isSafeInteger(confirmed.remainingPence)) throw new Error(`Invalid replay example ${summary.examples}`);
  const confirmedTotals = byInvoice(confirmed.lines);
  const earlier = [];
  for (const snapshot of snapshots) {
    if (!Number.isSafeInteger(snapshot.at)) throw new Error(`Invalid snapshot time in example ${summary.examples}`);
    if (snapshot.at < receipt.at) earlier.push(snapshot);
    else summary.postPaymentSnapshotsIgnored++;
  }
  earlier.sort((a,b) => b.at-a.at);
  const [snapshot, previous] = earlier;
  const usable = snapshot && snapshot.at !== previous?.at && snapshot.eligible === true && Array.isArray(snapshot.invoices)
    && snapshot.invoices.every(invoice => invoice.checkedAt == null || (Number.isSafeInteger(invoice.checkedAt) && invoice.checkedAt <= snapshot.at));
  const proposed = usable ? suggestAllocation(receipt.reference, receipt.availablePence, snapshot.invoices, {
    complete:snapshot.complete === true, alreadyAllocated:snapshot.alreadyAllocated !== false,
  }) : null;
  if (proposed?.status !== 'suggested') {
    summary.abstentions++;
    outcomes.push({example:summary.examples, outcome:'abstained', reason:proposed?.reason ?? 'insufficient-evidence'});
    continue;
  }
  summary.suggestions++;
  const correct = proposed.remainingPence === confirmed.remainingPence &&
    JSON.stringify(byInvoice(proposed.lines)) === JSON.stringify(confirmedTotals);
  summary[correct ? 'correct' : 'mismatches']++;
  outcomes.push({example:summary.examples, outcome:correct ? 'correct' : 'mismatch', method:proposed.method});
}

console.log(JSON.stringify({
  ...summary, precision:summary.suggestions ? summary.correct/summary.suggestions : null,
  coverage:summary.examples ? summary.suggestions/summary.examples : null, outcomes,
}, null, 2));
