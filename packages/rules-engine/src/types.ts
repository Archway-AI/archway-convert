export interface LineAttribute {
  readonly key: string;
  readonly value: string;
}

export interface CartLine {
  readonly lineId: string;
  readonly productId: string;
  readonly variantId: string;
  readonly sku?: string | undefined;
  readonly quantity: number;
  readonly unitPriceCents: number;
  readonly collectionIds?: readonly string[] | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly attributes?: readonly LineAttribute[] | undefined;
}

export interface CartContext {
  readonly currencyCode: string;
  readonly subtotalCents: number;
  readonly lines: readonly CartLine[];
}

export interface CustomerContext {
  readonly tags?: readonly string[] | undefined;
  readonly isSubscriber?: boolean | undefined;
  readonly orderCount?: number | undefined;
}

export interface UtmContext {
  readonly utm_source?: string | undefined;
  readonly utm_medium?: string | undefined;
  readonly utm_campaign?: string | undefined;
  readonly utm_term?: string | undefined;
  readonly utm_content?: string | undefined;
  readonly ref?: string | undefined;
  readonly path?: string | undefined;
}

export type UtmParamKey = keyof UtmContext;

export interface CatalogCandidate {
  readonly productId: string;
  readonly variantId: string;
  readonly priceCents: number;
  readonly collectionIds: readonly string[];
  readonly available: boolean;
  readonly bestsellerRank?: number | undefined;
  readonly manualOrder?: number | undefined;
}

export interface CopurchaseEdge {
  readonly sourceProductId: string;
  readonly targetProductId: string;
  readonly targetVariantId: string;
  readonly cooccurrenceCount: number;
  readonly support: number;
  readonly confidence: number;
  readonly lift: number;
}

export interface EvaluationContext {
  readonly cart: CartContext;
  readonly customer?: CustomerContext | undefined;
  readonly countryCode?: string | undefined;
  readonly utm?: UtmContext | undefined;
  readonly catalog?: readonly CatalogCandidate[] | undefined;
  readonly copurchaseEdges?: readonly CopurchaseEdge[] | undefined;
}

export type SetOperator = "any" | "all" | "none";
export type StringOperator = "exists" | "not_exists" | "equals" | "not_equals" | "contains" | "in";
export type LineAttributeScope = "any_line" | "all_lines" | "no_line";

export type Condition =
  | {
      readonly type: "cart_contains_product";
      readonly operator: SetOperator;
      readonly productIds: readonly string[];
    }
  | {
      readonly type: "cart_contains_variant";
      readonly operator: SetOperator;
      readonly variantIds: readonly string[];
    }
  | {
      readonly type: "cart_contains_collection";
      readonly operator: SetOperator;
      readonly collectionIds: readonly string[];
    }
  | {
      readonly type: "cart_contains_tag";
      readonly operator: SetOperator;
      readonly tags: readonly string[];
    }
  | {
      readonly type: "cart_contains_sku";
      readonly operator: SetOperator;
      readonly skus: readonly string[];
    }
  | {
      readonly type: "cart_subtotal";
      readonly minCents?: number | undefined;
      readonly maxCents?: number | undefined;
    }
  | {
      readonly type: "cart_line_count";
      readonly min?: number | undefined;
      readonly max?: number | undefined;
      readonly mode?: "distinct_lines" | "total_quantity" | undefined;
    }
  | {
      readonly type: "line_attribute";
      readonly key: string;
      readonly operator: StringOperator;
      readonly value?: string | undefined;
      readonly values?: readonly string[] | undefined;
      readonly scope?: LineAttributeScope | undefined;
    }
  | {
      readonly type: "customer_tag";
      readonly operator: SetOperator;
      readonly tags: readonly string[];
    }
  | {
      readonly type: "customer_subscriber";
      readonly isSubscriber: boolean;
    }
  | {
      readonly type: "customer_order_count";
      readonly min?: number | undefined;
      readonly max?: number | undefined;
    }
  | {
      readonly type: "country_code";
      readonly operator: "in" | "not_in";
      readonly countries: readonly string[];
    }
  | {
      readonly type: "currency_code";
      readonly operator: "in" | "not_in";
      readonly currencies: readonly string[];
    }
  | {
      readonly type: "utm_param";
      readonly param: UtmParamKey;
      readonly operator: StringOperator;
      readonly value?: string | undefined;
      readonly values?: readonly string[] | undefined;
    }
  | {
      readonly type: "group";
      readonly match: "all" | "any" | "not";
      readonly conditions: readonly Condition[];
    };

export interface VariantUpgradeMapping {
  readonly fromVariantId?: string | undefined;
  readonly fromProductTag?: string | undefined;
  readonly toVariantId: string;
  readonly priceDeltaCents?: number | undefined;
  readonly label?: string | undefined;
}

export type RuleAction =
  | {
      readonly type: "static_variants";
      readonly variantIds: readonly string[];
      readonly excludeInCart?: boolean | undefined;
      readonly customAttributes?: readonly LineAttribute[] | undefined;
      readonly badge?: string | undefined;
      readonly discountPercent?: number | undefined;
    }
  | {
      readonly type: "collection_filter";
      readonly collectionId: string;
      readonly sortBy?: "bestselling" | "price_asc" | "price_desc" | "manual" | undefined;
      readonly limit?: number | undefined;
      readonly excludeInCart?: boolean | undefined;
      readonly includeUnavailable?: boolean | undefined;
      readonly customAttributes?: readonly LineAttribute[] | undefined;
      readonly badge?: string | undefined;
    }
  | {
      readonly type: "copurchase";
      readonly source?: "cart_products" | "highest_value_item" | undefined;
      readonly minConfidence?: number | undefined;
      readonly minSupport?: number | undefined;
      readonly limit?: number | undefined;
      readonly excludeInCart?: boolean | undefined;
      readonly customAttributes?: readonly LineAttribute[] | undefined;
      readonly badge?: string | undefined;
    }
  | {
      readonly type: "variant_upgrade";
      readonly upgrades: readonly VariantUpgradeMapping[];
      readonly excludeInCart?: boolean | undefined;
      readonly customAttributes?: readonly LineAttribute[] | undefined;
    };

export interface Rule {
  readonly id: string;
  readonly name?: string | undefined;
  readonly priority?: number | undefined;
  readonly match: "all" | "any";
  readonly conditions: readonly Condition[];
  readonly action: RuleAction;
  readonly stopOnMatch?: boolean | undefined;
}

export interface Ruleset {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly enabled: boolean;
  readonly maxResults?: number | undefined;
  readonly rules: readonly Rule[];
  readonly fallbackAction?: RuleAction | undefined;
}

export interface RankedCandidate {
  readonly variantId: string;
  readonly sourceRuleId: string;
  readonly actionType: RuleAction["type"];
  readonly score: number;
  readonly customAttributes: readonly LineAttribute[];
  readonly badge?: string | undefined;
  readonly discountPercent?: number | undefined;
  readonly upgradeFromVariantId?: string | undefined;
  readonly priceDeltaCents?: number | undefined;
}

export interface EvaluationResult {
  readonly rulesetId: string;
  readonly matchedRuleIds: readonly string[];
  readonly usedFallback: boolean;
  readonly candidates: readonly RankedCandidate[];
  readonly evaluationTimeMs: number;
}

export type ExperimentStatus = "draft" | "running" | "paused" | "concluded" | "archived";

export interface ExperimentVariant {
  readonly variantKey: string;
  readonly weight: number;
  readonly isHoldout: boolean;
  readonly blockKey?: string | undefined;
}

export interface ExperimentDefinition {
  readonly experimentId: string;
  readonly status: ExperimentStatus;
  readonly variants: readonly ExperimentVariant[];
  readonly winnerVariantKey?: string | undefined;
}

export interface BucketAssignmentInput {
  readonly tenantSecret: string;
  readonly tenantId: string;
  readonly subjectToken: string;
  readonly experiment: ExperimentDefinition;
}

export type BucketAssignment =
  | {
      readonly assigned: true;
      readonly experimentId: string;
      readonly variantKey: string;
      readonly isHoldout: boolean;
      readonly bucket: number;
      readonly exposureHash: string;
      readonly blockKey?: string | undefined;
    }
  | {
      readonly assigned: false;
      readonly experimentId: string;
      readonly status: ExperimentStatus;
      readonly reason: "experiment_not_running" | "winner_not_found";
    };

export type DiscountTier = { readonly thresholdCents: number } & (
  | { readonly percentOff: number; readonly fixedCentsOff?: never | undefined }
  | { readonly fixedCentsOff: number; readonly percentOff?: never | undefined }
);

export interface DiscountGift {
  readonly variantId: string;
  readonly quantity: number;
  readonly customAttributes?: readonly LineAttribute[] | undefined;
}

export interface DiscountFilter {
  readonly requiredTag?: string | undefined;
  readonly requiredCollectionId?: string | undefined;
  readonly productIds?: readonly string[] | undefined;
}

/** BXGY reserves separate buy and reward units. Bundle units must match both filters. */
interface OfferOptions {
  readonly buyFilter?: DiscountFilter | undefined;
  readonly getFilter?: DiscountFilter | undefined;
  readonly maxUsesPerOrder?: number | undefined;
}

/** Filters select qualifying lines. Gift units never count toward their own threshold. */
export type DiscountRule = {
  readonly currencyCode: string;
  readonly requiredTag?: string | undefined;
  readonly requiredCollectionId?: string | undefined;
  readonly excludedTag?: string | undefined;
} & (
  | { readonly type: "tiered_spend"; readonly tiers: readonly DiscountTier[] }
  | (OfferOptions & {
      readonly type: "bxgy";
      readonly buyQuantity: number;
      readonly getQuantity: number;
      readonly percentOff: number;
    })
  | (OfferOptions & {
      readonly type: "bundle";
      readonly quantity: number;
      readonly fixedPriceCents: number;
    })
  | { readonly type: "free_gwp"; readonly thresholdCents: number; readonly gift: DiscountGift }
);

export interface DiscountInput {
  readonly cart: Pick<CartContext, "currencyCode" | "lines">;
  readonly discount: DiscountRule;
}

export type DiscountReason =
  | "currency_mismatch"
  | "threshold_not_met"
  | "excluded_by_tag"
  | "required_tag_missing"
  | "required_collection_missing"
  | "no_savings";

export interface DiscountResult {
  readonly totalDiscountCents: number;
  readonly allocations: readonly { readonly lineId: string; readonly discountCents: number }[];
  readonly autoAddGifts: readonly (DiscountGift & {
    readonly customAttributes: readonly LineAttribute[];
  })[];
  readonly reason?: DiscountReason | undefined;
}

export interface LiftArm {
  readonly variantKey: string;
  readonly exposures: number;
  readonly orders: number;
  /** Orders with an accepted offer. Cannot exceed orders. */
  readonly accepts: number;
  readonly revenueCents: number;
  readonly weight?: number | undefined;
  readonly sumSquaredRevenueCents?: number | undefined;
  readonly orderTotalsCents?: readonly number[] | undefined;
}
export interface LiftInput {
  /** Sample ratio mismatch significance threshold. Defaults to 0.001. */
  readonly srmAlpha?: number | undefined;
  readonly control: LiftArm;
  readonly treatments: readonly LiftArm[];
}
export interface ArmMetrics {
  readonly variantKey: string;
  readonly checkoutCompletionRate: number;
  readonly attachRate: number;
  readonly aovCents: number;
  readonly rpsCents: number;
  readonly conversionRateCI95: readonly [number, number];
}
export interface TreatmentMetrics extends ArmMetrics {
  readonly conversionLiftAbs: number;
  readonly conversionLiftRel: number | null;
  readonly aovLiftCents: number;
  readonly rpsLiftCents: number;
  /** Welch comparisons are null when the arms lack sufficient variance data. */
  readonly aovLiftPValue: number | null;
  readonly aovLiftCI95Cents: readonly [number, number] | null;
  readonly rpsLiftPValue: number | null;
  readonly rpsLiftCI95Cents: readonly [number, number] | null;
  readonly zScore: number;
  readonly pValue: number;
  readonly conversionLiftCI95: readonly [number, number];
  readonly isStatisticallySignificant: boolean;
}
export interface LiftResult {
  readonly control: ArmMetrics;
  readonly treatments: readonly TreatmentMetrics[];
  readonly srmDetected: boolean;
  readonly srmPValue: number | null;
}
