import type {
  CartLine as RuleLine,
  CartContext,
  LineAttribute,
} from "@archwayai/convert-rules-engine/types";
export type { LineAttribute };
export interface CartLine extends RuleLine {
  readonly sellingPlanId?: string | null | undefined;
  readonly oneTimePriceCents?: number | undefined;
}
export interface Cart extends CartContext {
  readonly lines: readonly CartLine[];
}
export interface CartLineInput {
  merchandiseId: string;
  quantity: number;
  attributes: readonly LineAttribute[];
  sellingPlanId?: string | undefined;
}

export interface CartLineUpdateInput {
  id: string;
  sellingPlanId: string | null;
}
