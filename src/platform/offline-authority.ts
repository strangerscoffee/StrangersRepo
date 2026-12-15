export { default, ConsumerEditorStore, LiveHub, QuickBooksReceiptAlarm,
  PlatformCoreV1, WorkforceV1, TradeV1, CrmV1, ConsumerV1 } from "./authority";

// The lab packages have no network integrations. In particular, a fresh D1
// can generate a signing key, so removing secrets alone does not isolate retail.
// Asset, database and Durable Object binding operations do not use global fetch.
globalThis.fetch = () => Promise.reject(new TypeError("External requests are disabled in the Strangers platform lab."));
