export interface ProductRoute {
  id: string;
  name: string;
}
export const productRoutes: Readonly<Record<string, ProductRoute>>;
export const shopBase: string;
export const anonymous: 'same-origin' | 'omit';
export function shopPath<T extends string | null | undefined>(path: T): T;
export function productPath(product: { id: string }): string;
export function productFromPath(path: string, catalogue?: readonly ProductRoute[]): ProductRoute | null;
export function isReservedProductId(id: string): boolean;
export function isRetailProductPath(path: string): boolean;
