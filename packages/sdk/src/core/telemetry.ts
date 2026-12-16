interface CheckoutBlockFields {
  blockId: string;
  blockType?: string | undefined;
  slot?: string | undefined;
  experimentId?: string | undefined;
  variantKey?: string | undefined;
  sourceApp?: string | undefined;
  cartToken?: string | undefined;
  currencyCode?: string | undefined;
  subtotalCents?: number | undefined;
}

export type TelemetryEvent =
  | (CheckoutBlockFields & { event: "checkout_block_viewed" })
  | (CheckoutBlockFields & {
      event: "checkout_block_interacted";
      action?: string | undefined;
      variantId?: string | undefined;
    })
  | {
      event: "cart_cross_sell_added";
      variantId: string;
      quantity: number;
      sourceRuleId?: string | undefined;
      sellingPlanId?: string | undefined;
    }
  | {
      event: "cart_addon_toggled";
      variantId: string;
      enabled: boolean;
      lineIds?: readonly string[] | undefined;
    }
  | { event: "subscription_switch_toggled"; lineId: string; sellingPlanId: string | null };
export type TelemetryEmitter = (event: TelemetryEvent) => void;
export interface TelemetryOptions {
  onEvent?: TelemetryEmitter | undefined;
  pushToDataLayer?: boolean | undefined;
  dispatchCustomEvent?: boolean | undefined;
}
function deliver(send: () => unknown) {
  try {
    void Promise.resolve(send()).catch(() => {});
  } catch {
    // A broken analytics integration must never interrupt a cart mutation.
  }
}
export function createTelemetryEmitter(options: TelemetryOptions = {}): TelemetryEmitter {
  return (event) => {
    deliver(() => options.onEvent?.(event));
    if (typeof window === "undefined") return;
    if (options.pushToDataLayer)
      deliver(() => {
        const target = window as Window & { dataLayer?: unknown[] };
        (target.dataLayer ??= []).push({ ...event });
      });
    if (options.dispatchCustomEvent)
      deliver(() => window.dispatchEvent(new CustomEvent("archway:analytics", { detail: event })));
  };
}
