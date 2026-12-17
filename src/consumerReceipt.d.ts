import type { ConsumerReceipt } from "./consumerReceiptPdf";

export const receiptRoute: RegExp;
export function receiptPath(reference: string): string;
export function consumerReceiptFromOrder(order: unknown, reference: string): ConsumerReceipt | null;
export function receiptSettlement(receipt: ConsumerReceipt): {
  notice: string;
  adjustments: { label: string; amount: number }[];
  label: string;
  total: number;
};
export function renderConsumerReceipt(receipt: ConsumerReceipt): string;
export function renderReceiptNotice(title: string, message: string, action: { href: string; label: string }): string;
