// Worker-safe subset of the public API contract. No server runtime dependencies.
export type Surface = "checkout" | "thank_you" | "order_status";
export interface Attribute {
  key: string;
  value: string;
}
export interface CartLine {
  lineId: string;
  productId: string;
  variantId: string;
  quantity: number;
  unitPriceCents: number;
  sku?: string;
  collectionIds?: string[];
  tags?: string[];
  attributes?: Attribute[];
}
export interface RenderRequest {
  tenantId: string;
  slot: string;
  cartToken: string;
  clientId?: string;
  orderId?: string;
  orderTags?: string[];
  cartLines: CartLine[];
  subtotalCents: number;
  /** Omitted after checkout when Shopify reports no country; country-targeted content then fails closed. */
  countryCode?: string;
  currencyCode: string;
  customer?: { tags?: string[]; isSubscriber?: boolean; orderCount?: number };
  utm?: Partial<
    Record<
      "utm_source" | "utm_medium" | "utm_campaign" | "utm_term" | "utm_content" | "ref" | "path",
      string
    >
  >;
}
export interface ExperimentTag {
  experimentId: string;
  variantKey: string;
  sourceApp: "archway-convert";
}
export interface UpsellOffer {
  variantId: string;
  productId?: string;
  title?: string;
  priceCents?: number;
  currencyCode?: string;
  badge?: string;
  discountPercent?: number;
  upgradeFromVariantId?: string;
  priceDeltaCents?: number;
  customAttributes: Attribute[];
}
export interface SurveyOption {
  key: string;
  label: string;
}
export type SurveyQuestionType = "single_choice" | "multi_response" | "nps" | "open_ended" | "date";
export interface SurveyIncentive {
  couponCode: string;
  label?: string;
  autoApply?: boolean;
}
export type CheckoutBlock =
  | { type: "control_holdout"; blockKey: string; experiment: ExperimentTag }
  | {
      type: "upsell_offer";
      blockKey: string;
      heading: string;
      ctaLabel: string;
      offers: UpsellOffer[];
      experiment?: ExperimentTag;
    }
  | {
      type: "callout_banner";
      blockKey: string;
      title: string;
      body: string;
      tone: "info" | "success" | "warning" | "neutral";
    }
  | {
      type: "survey_card";
      blockKey: string;
      surveyKey: string;
      prompt: string;
      questionType?: SurveyQuestionType;
      maxSelections?: number;
      options: SurveyOption[];
      allowOther: boolean;
      otherLabel?: string;
    };
export interface RenderResponse {
  contract: "CHECKOUTBLOCKS1";
  tenantId: string;
  slot: string;
  failOpen: boolean;
  blocks: CheckoutBlock[];
}
export interface EventRequest {
  tenantId: string;
  blockKey: string;
  cartToken: string;
  slot: string;
  surface: Surface;
  event: "accept";
  variantId: string;
}
interface SurveyKey {
  tenantId: string;
  surveyKey: string;
  orderId: string;
}
export interface ImpressionRequest extends SurveyKey {
  surface: Exclude<Surface, "checkout">;
  slot: string;
}
export type SurveyAnswer =
  | { selectedOptionKey: string; otherText?: string }
  | { selectedOptionKeys: string[]; otherText?: string }
  | { npsScore: number }
  | { freeText: string }
  | { dateAnswer: string };
export type Clarification =
  | { selectedOptionKey: string; freeText?: string }
  | { selectedOptionKey?: string; freeText: string };
export type SurveyRequest = SurveyKey & SurveyAnswer;
export type ClarifyRequest = SurveyKey & Clarification;
export interface FollowUp {
  parentOptionKey: string;
  prompt: string;
  options?: SurveyOption[];
  allowFreeText: boolean;
}
export interface SurveyResponse extends Pick<SurveyKey, "orderId" | "surveyKey"> {
  status: "recorded";
  metafield: "pending" | "pending_approval" | "written" | "failed";
  followUp?: FollowUp;
  incentive?: SurveyIncentive;
}
