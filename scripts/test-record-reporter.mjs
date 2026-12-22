// A test reporter that writes the whole run's results once, at the end, for scripts/test-record.mjs. A run that is
// stopped part way writes nothing.
export default async function* record(events) {
  const files = new Set(), failed = [], skipped = [];
  let counts = null;
  for await (const { type, data } of events) {
    if (!['test:pass', 'test:fail', 'test:summary'].includes(type)) continue;
    if (data.file) files.add(data.file);
    if (type === 'test:summary') { if (!data.file) counts = data.counts; continue; }
    if (data.skip !== undefined || data.todo !== undefined) skipped.push(data.name);
    else if (type === 'test:fail') failed.push(data.name);
  }
  yield JSON.stringify({ counts, files: [...files].sort(), failed, skipped });
}
