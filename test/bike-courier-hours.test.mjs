// The bike courier's hours (the owner's request, 2 Dec 2026): Monday to Thursday 08:00–16:00, Friday 08:00–11:00,
// UK time, nothing at the weekend. Anything outside waits until 08:00 on the next collection day.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({ entryPoints: [root + "src/wholesale/bikeCourierHours.ts"], bundle: true, platform: "node", format: "esm", write: false });
const { bikeSendTime, bikeSendLabel } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const at = iso => Date.parse(iso);

test("messages go straight away within the courier's hours and wait for 08:00 on the next collection day otherwise", () => {
  const cases = [
    // [when marked Ready (UTC), when it's sent (UTC)]: December is GMT, so UTC is UK time.
    ["2026-12-01T10:00:00Z", "2026-12-01T10:00:00Z"], // Tuesday morning: now
    ["2026-12-01T07:30:00Z", "2026-12-01T08:00:00Z"], // before 8: at 8
    ["2026-12-01T15:59:00Z", "2026-12-01T15:59:00Z"], // just before 4: now
    ["2026-12-01T16:00:00Z", "2026-12-02T08:00:00Z"], // 4pm Tuesday: Wednesday 8
    ["2026-12-03T18:00:00Z", "2026-12-04T08:00:00Z"], // Thursday evening: Friday 8
    ["2026-12-04T10:59:00Z", "2026-12-04T10:59:00Z"], // Friday before 11: now
    ["2026-12-04T11:00:00Z", "2026-12-07T08:00:00Z"], // Friday 11: Monday 8
    ["2026-12-05T09:00:00Z", "2026-12-07T08:00:00Z"], // Saturday: Monday 8
    ["2026-12-06T23:30:00Z", "2026-12-07T08:00:00Z"], // Sunday night: Monday 8
    ["2026-06-12T12:00:00Z", "2026-06-15T07:00:00Z"], // Friday 13:00 BST: Monday 08:00 BST
    ["2026-06-16T06:30:00Z", "2026-06-16T07:00:00Z"], // Tuesday 07:30 BST: 08:00 BST
  ];
  for (const [ready, sent] of cases) assert.equal(new Date(bikeSendTime(at(ready))).toISOString(), new Date(at(sent)).toISOString(), ready);
  assert.equal(bikeSendLabel(at("2026-12-07T08:00:00Z")), "Mon 7 Dec, 08:00");
});
