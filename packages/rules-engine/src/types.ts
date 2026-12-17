export interface LineAttribute {
  readonly key: string;
  readonly value: string;
}

export interface ProductMetafield {
  readonly namespace: string;
  readonly key: string;
  readonly value: string;
  readonly type?: string | undefined;
}

export interface CartLine {
  readonly metafields?: readonly ProductMetafield[] | undefined;
  readonly inventoryQuantity?: number | null | undefined;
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
  readonly totalSpentCents?: number | undefined;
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
  readonly metafields?: readonly ProductMetafield[] | undefined;
  readonly inventoryQuantity?: number | null | undefined;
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
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly nowIso?: string | undefined;
  readonly cartAttributes?: readonly LineAttribute[] | undefined;
  readonly appliedDiscountCodes?: readonly string[] | undefined;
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

interface LineScope {
  readonly requiredTag?: string | undefined;
  readonly requiredCollectionId?: string | undefined;
}

export type Condition =
  | {
      /** Exclusive bounds. Calendar dates use UTC, timestamps require an explicit zone. */
      readonly type: "date_window";
      readonly afterIso?: string | undefined;
      readonly beforeIso?: string | undefined;
    }
  | {
      readonly type: "cart_attribute";
      readonly key: string;
      readonly operator: StringOperator;
      readonly value?: string | undefined;
      readonly values?: readonly string[] | undefined;
    }
  | {
      readonly type: "discount_code";
      readonly operator: "in" | "not_in" | "exists" | "not_exists";
      readonly codes?: readonly string[] | undefined;
    }
  | {
      readonly type: "customer_total_spent";
      readonly minCents?: number | undefined;
      readonly maxCents?: number | undefined;
    }
  | (LineScope & {
      readonly type: "scoped_cart_subtotal";
      readonly minCents?: number | undefined;
      readonly maxCents?: number | undefined;
    })
  | (LineScope & {
      readonly type: "scoped_cart_quantity";
      readonly min?: number | undefined;
      readonly max?: number | undefined;
    })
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
      readonly type: "inventory_level";
      readonly variantIds?: readonly string[] | undefined;
      readonly min?: number | undefined;
      readonly max?: number | undefined;
      readonly scope?: "any_matching" | "all_matching" | undefined;
    }
  | {
      readonly type: "product_metafield";
      readonly namespace: string;
      readonly key: string;
      readonly operator: StringOperator;
      readonly value?: string | undefined;
      readonly values?: readonly string[] | undefined;
      readonly scope?: LineAttributeScope | undefined;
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

export interface AttributeBinding {
  readonly mode: "static" | "inherit_from_cart" | "requires_configuration";
  readonly requiredKeys?: readonly string[] | undefined;
  readonly optionalKeys?: readonly string[] | undefined;
  readonly sourceStrategy?: "trigger_line" | "primary_line" | "any_matching_line" | undefined;
  readonly configuratorFlowKey?: string | undefined;
  readonly presetKey?: string | undefined;
  readonly missingPolicy?:
    "hide" | "launch_configurator" | "fallback_static" | "configure" | "error" | undefined;
}

export interface CopyOverride {
  readonly heading?: string | undefined;
  readonly subheading?: string | undefined;
  readonly ctaLabel?: string | undefined;
  readonly badge?: string | undefined;
}

interface ProductActionOptions {
  readonly attributeBinding?: AttributeBinding | undefined;
  readonly copyOverride?: CopyOverride | undefined;
  readonly excludeInCart?: boolean | undefined;
  readonly customAttributes?: readonly LineAttribute[] | undefined;
}

export type RuleAction =
  | { readonly type: "no_products"; readonly attributeBinding?: AttributeBinding | undefined }
  | (ProductActionOptions &
      (
        | {
            readonly type: "metafield_references";
            readonly namespace: string;
            readonly key: string;
            readonly referenceType?: "variant" | "product" | undefined;
            readonly source?: "cart_lines" | "highest_value_item" | undefined;
            readonly limit?: number | undefined;
            readonly includeUnavailable?: boolean | undefined;
            readonly badge?: string | undefined;
          }
        | {
            readonly type: "static_variants";
            readonly variantIds: readonly string[];
            readonly badge?: string | undefined;
            readonly discountPercent?: number | undefined;
          }
        | {
            readonly type: "collection_filter";
            readonly collectionId: string;
            readonly minPriceCents?: number | undefined;
            readonly maxPriceCents?: number | undefined;
            readonly sortBy?: "bestselling" | "price_asc" | "price_desc" | "manual" | undefined;
            readonly limit?: number | undefined;
            readonly includeUnavailable?: boolean | undefined;
            readonly badge?: string | undefined;
          }
        | {
            readonly type: "copurchase";
            readonly source?: "cart_products" | "highest_value_item" | undefined;
            readonly minConfidence?: number | undefined;
            readonly minSupport?: number | undefined;
            readonly limit?: number | undefined;
            readonly badge?: string | undefined;
          }
        | {
            readonly type: "variant_upgrade";
            readonly upgrades: readonly VariantUpgradeMapping[];
          }
      ));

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
  readonly copyOverride?: CopyOverride | undefined;
  readonly attributeBinding?: AttributeBinding | undefined;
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
  readonly copyOverride?: CopyOverride | undefined;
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

export type QuantityBreakTier = { readonly minQuantity: number } & (
  | {
      readonly percentOff: number;
      readonly fixedCentsOff?: never;
      readonly fixedUnitPriceCents?: never;
    }
  | {
      readonly fixedCentsOff: number;
      readonly percentOff?: never;
      readonly fixedUnitPriceCents?: never;
    }
  | {
      readonly fixedUnitPriceCents: number;
      readonly percentOff?: never;
      readonly fixedCentsOff?: never;
    }
);

export interface QuantityBreakOffer extends DiscountFilter {
  readonly type: "quantity_break";
  readonly scope?: "per_variant" | "per_product" | "mix_and_match" | undefined;
  readonly tiers: readonly QuantityBreakTier[];
  /** Fixed amounts consume one use per bucket. Other rewards consume one per discounted unit. */
  readonly maxUsesPerOrder?: number | undefined;
}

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
  readonly excludedTags?: readonly string[] | undefined;
  readonly excludedVariantIds?: readonly string[] | undefined;
} & (
  | QuantityBreakOffer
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
  | "no_eligible_lines"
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
  readonly guardrails?:
    | {
        readonly minExposuresPerArm?: number | undefined;
        readonly minConversionsPerArm?: number | undefined;
        /** Decision threshold for the caller, independent of sample quality checks. */
        readonly minWinProbability?: number | undefined;
      }
    | undefined;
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
  readonly bayesianWinProbability: number;
  readonly guardrailsPassed: boolean;
  readonly guardrailReasons: readonly string[];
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

export type TreatmentLiftMetrics = TreatmentMetrics;

export type SampleSizeInput = {
  readonly baselineRate: number;
  readonly alpha?: number | undefined;
  readonly power?: number | undefined;
  readonly controlWeight?: number | undefined;
  readonly treatmentWeight?: number | undefined;
  readonly dailyTraffic?: number | undefined;
} & (
  | { readonly mdeRelative: number; readonly mdeAbsolute?: never }
  | { readonly mdeAbsolute: number; readonly mdeRelative?: never }
);

export interface SampleSizeResult {
  readonly controlExposures: number;
  readonly treatmentExposures: number;
  readonly totalExposures: number;
  readonly estimatedDays?: number;
}
