// The inbox carries identifiers and change hints. Customer and transaction contents are read
// from the currently authorised company by the consumer.
export const HISTORY_FEED_ENTITIES = ['Customer', 'Invoice', 'SalesReceipt', 'CreditMemo', 'RefundReceipt', 'Payment'] as const;
export type HistoryFeedEntity = typeof HISTORY_FEED_ENTITIES[number];
export type HistoryOperation = 'create' | 'update' | 'delete' | 'void' | 'merge' | 'email';
export interface HistoryFeedChange {
  realm: string;
  generation: string;
  entity: HistoryFeedEntity;
  id: string;
  operation: HistoryOperation;
  eventAt: number;
  /** For a signed Customer merge, id survives and mergedId was deleted. */
  mergedId?: string;
  source: 'webhook' | 'cdc' | 'recheck';
  key: string;
  lease: string;
}
export interface FeedNotice {
  entity: HistoryFeedEntity; entityId: string; operation: HistoryOperation;
  key: string; at: number; mergedId?: string;
}
