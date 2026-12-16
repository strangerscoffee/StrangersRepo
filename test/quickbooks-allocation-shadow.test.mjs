import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const bundle = await build({ entryPoints:['src/quickbooks/paymentAllocationSuggestions.ts'], bundle:true, platform:'node', format:'esm', write:false });
const { readRemittance, suggestAllocation } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

const asInvoice = ([number, outstandingPence, state = 'open'], index) => ({
  number, outstandingPence, state, invoiceId:index + 1, remoteId:String(index + 800), checkedAt:1,
});
const invoices = [['10418', 10800], ['10421', 15144], ['10422', 16356], ['10423', 9999]].map(asInvoice);
const split = [['10418', 10800], ['10421', 15144], ['10422', 16356]];
const extra = (number, pence, state = 'open') => [...invoices, asInvoice([number, pence, state], invoices.length)];
const labels = [
  { name:'exact invoice, case and prefix', reference:'Invoice #10418', pence:10800, expected:[['10418',10800]], method:'reference' },
  { name:'exact three-invoice remittance', reference:'10418 / 10421 & 10422', pence:42300, expected:split, method:'reference' },
  { name:'unique exact three-invoice sum, missing reference', reference:'', pence:42300, expected:split, method:'amount' },
  { name:'unique exact invoice balance, missing reference', reference:'', pence:15144, expected:[['10421',15144]], method:'amount' },
  { name:'explicit single invoice paid in part', reference:'10418', pence:5000, expected:[['10418',5000]], method:'reference' },
  { name:'explicit single invoice leaves credit', reference:'10418', pence:12000, expected:[['10418',10800]], remaining:1200, method:'reference' },
  { name:'explicit multiple invoices leave credit', reference:'10418/10421', pence:28000, expected:split.slice(0,2), remaining:2056, method:'reference' },
  { name:'reserved funds already subtracted before review', reference:'10421', pence:15143, expected:[['10421',15143]], method:'reference' },
  { name:'same sum could be paid to one or three invoices', reference:'', pence:42300, evidence:extra('10424',42300), review:'multiple-matches' },
  { name:'two invoices with the same amount', reference:'', pence:10800, evidence:extra('10424',10800), review:'multiple-matches' },
  { name:'duplicate invoice number, even with a closed record', reference:'10418', pence:10800, evidence:extra('10418',0,'closed'), review:'duplicate-reference' },
  { name:'invoice reference repeated in remittance', reference:'10418 / 10418', pence:10800, review:'duplicate-reference' },
  { name:'longer reference must never match by prefix', reference:'104180', pence:10800, review:'reference-unverified' },
  { name:'unknown bank reference cannot fall back to amount', reference:'BANK-10418', pence:10800, review:'reference-unverified' },
  { name:'a prior recurring amount cannot justify a partial', reference:'', pence:5000, review:'no-exact-match' },
  { name:'partial payment across references has no known split', reference:'10418 / 10421', pence:15000, review:'split-underdetermined' },
  { name:'a mentioned held invoice is excluded', reference:'10424', pence:30000, evidence:extra('10424',30000,'held'), review:'invoice-held' },
  { name:'stale alternative could invalidate an exact amount match', reference:'', pence:42300, evidence:extra('10424',42300,'unconfirmed'), review:'balance-unverified' },
  { name:'reference points to a settled invoice', reference:'10424', pence:500, evidence:extra('10424',0,'closed'), review:'balance-unverified' },
  { name:'previous allocation requires remittance for missing reference', reference:'', pence:10800, options:{alreadyAllocated:true}, review:'already-allocated' },
  { name:'incomplete candidate query', reference:'', pence:42300, options:{complete:false}, review:'too-many-invoices' },
  { name:'search avoids adjudicating oversized candidate set', reference:'', pence:42300,
    evidence:Array.from({length:17}, (_, i) => asInvoice([String(i + 1), i + 1], i)), review:'too-many-invoices' },
  { name:'no free funds', reference:'10418', pence:0, none:true },
  { name:'invalid noninteger funds', reference:'10418', pence:10800.5, none:true },
];

test('labelled shadow simulation measures suggestions separately from abstentions', t => {
  let emitted = 0, correct = 0, abstained = 0, correctAbstentions = 0;
  for (const label of labels) {
    const result = suggestAllocation(label.reference, label.pence, label.evidence ?? invoices, label.options);
    if (result?.status === 'suggested') {
      emitted++;
      assert.deepEqual(result.lines.map(line => [line.number, line.applyPence]), label.expected, label.name);
      assert.equal(result.remainingPence, label.remaining ?? 0, label.name);
      assert.equal(result.method, label.method, label.name);
      assert.equal(result.lines.reduce((sum, line) => sum + line.applyPence, result.remainingPence), label.pence, label.name);
      correct++;
    } else {
      abstained++;
      assert.equal(result?.reason ?? null, label.none ? null : label.review, label.name);
      correctAbstentions++;
    }
  }
  assert.equal(emitted, labels.filter(label => label.expected).length);
  t.diagnostic(JSON.stringify({ labelled:labels.length, emitted, correct, abstained, correctAbstentions,
    suggestionPrecision:correct/emitted, suggestionCoverage:emitted/labels.length }));
});

test('offline replay ignores post-payment snapshots and reports amount-only misses', async () => {
  const {stdout} = await promisify(execFile)(process.execPath, ['scripts/quickbooks-allocation-shadow.mjs']);
  const {outcomes, ...summary} = JSON.parse(stdout);
  assert.deepEqual(summary, {examples:12,suggestions:6,correct:5,mismatches:1,abstentions:6,postPaymentSnapshotsIgnored:4,
    precision:5/6,coverage:1/2});
  assert.deepEqual(outcomes[2], {example:3,outcome:'correct',method:'amount'});
  assert.deepEqual(outcomes[3], {example:4,outcome:'abstained',reason:'multiple-matches'});
  assert.deepEqual(outcomes[9], {example:10,outcome:'abstained',reason:'insufficient-evidence'});
  assert.deepEqual(outcomes[11], {example:12,outcome:'mismatch',method:'amount'});
});

test('remittance drafts use explicit pence, only on verified, uniquely identified open invoices', () => {
  const lines = [{ number:'10421', applyPence:9999 }, { number:'10418', applyPence:5001 }];
  const suggest = (reference = '', evidence = invoices, options = {}) =>
    suggestAllocation(reference, 16000, evidence, {remittance:readRemittance(lines), ...options});
  for (const reference of ['', '10418 / 10421', 'BANK-ADVICE']) {
    const draft = suggest(reference);
    assert.equal(draft.method, 'remittance');
    assert.equal(draft.remainingPence, 1000);
    assert.deepEqual(draft.lines.map(({number,applyPence}) => ({number,applyPence})), lines);
    assert.deepEqual(draft.lines.map(line => line.outstandingPence - line.applyPence), [5145,5799]);
  }
  assert.equal(suggest('10418 / 10422').reason, 'remittance-conflict');
  assert.equal(suggest('10422').reason, 'remittance-conflict');
  assert.equal(suggest('10418 / 10418').reason, 'duplicate-reference');
  assert.equal(suggest('', extra('10421',0,'closed')).reason, 'duplicate-reference');
  assert.equal(suggest('', invoices.slice(1)).reason, 'reference-unverified');
  assert.equal(suggest('', invoices, {alreadyAllocated:true}).reason, 'already-allocated');
  assert.equal(suggest('', invoices, {complete:false}).reason, 'too-many-invoices');
  assert.equal(suggest('', invoices, {remittance:[lines[0], lines[0]]}).reason, 'duplicate-reference');
  for (const state of ['held', 'unconfirmed', 'history', 'closed']) {
    const evidence = [{...invoices[0], state}, ...invoices.slice(1)];
    assert.equal(suggest('', evidence).reason, state === 'held' ? 'invoice-held' : 'balance-unverified');
  }
  for (const [applyPence, reason] of [[10801,'remittance-over-balance'], [6002,'remittance-over-funds']]) {
    assert.equal(suggest('', invoices, {remittance:[lines[0], {...lines[1], applyPence}]}).reason, reason);
  }
});

test('an absent invoice reference cannot be replaced by a remittance for another open invoice', () => {
  const evidence = invoices.slice(0, 1);
  const draft = reference => suggestAllocation(reference, 5000, evidence,
    {remittance:readRemittance([{number:'10418', applyPence:5000}])});
  for (const reference of ['10422', 'INV-10422', 'INVOICE-10422', 'inv10422', 'Invoice.10422', 'INV_10422']) {
    assert.deepEqual(draft(reference), {status:'review', reason:'remittance-conflict'}, reference);
  }
  assert.equal(draft('BANK-ADVICE').status, 'suggested');
});

test('remittance input requires bounded, positive pence and exact invoice numbers', () => {
  const valid = {number:'INV.123-4', applyPence:1};
  for (const lines of [null, {}, [], [null], Array(9).fill(valid), ...[0,-1,NaN,Infinity,1.5,'100',Number.MAX_SAFE_INTEGER+1]
    .map(applyPence => [{...valid,applyPence}]), ...['', 'X'.repeat(22), '12,123', 'abc123', '😀', []].map(number => [{...valid,number}])]) {
    assert.throws(() => readRemittance(lines), error => error.status === 400);
    assert.equal(suggestAllocation('', 10800, invoices, {remittance:lines}).status, 'review');
  }
  assert.deepEqual(readRemittance([{...valid,invoiceId:42,outstandingPence:1000}]), [valid]);
});
