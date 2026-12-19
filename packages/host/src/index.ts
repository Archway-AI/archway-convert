export {
  CONVERT_EVENT_NAMES,
  CONVERT_SOURCE_APP,
  createConvertEvent,
  type ArchwayEventV1,
  type ConvertEventName,
  type CreateConvertEventInput,
  type EventProperties,
  type EventPropertyValue,
} from "./events.ts";
export { hashCartToken } from "./hashing.ts";
export {
  createHostKitPort,
  HostPortError,
  mergeCatalogVariants,
  type AdminGraphql,
  type CatalogVariant,
  type ConvertHostPort,
  type HostFailureReason,
  type HostKitPortDeps,
  type MetafieldType,
  type MetafieldWriteOutcome,
  type OrderMetafieldWrite,
  type OrderOwnership,
  type TenantGrant,
} from "./host-port.ts";
export { normalizeOrderId } from "./order-id.ts";
export {
  AUTOMATIC_APP_DISCOUNT_SEARCH,
  CART_TRANSFORM_CONFIG_METAFIELD_KEY,
  CONVERT_METAFIELD_NAMESPACE,
  createShopifyFunctionAdminPort,
  createShopifyFunctionsReconciler,
  DEFAULT_CART_TRANSFORM_FUNCTION_HANDLE,
  DEFAULT_DISCOUNT_FUNCTION_HANDLE,
  DISCOUNT_CONFIG_METAFIELD_KEY,
  MAX_DISCOUNT_PAGES,
  ShopifyFunctionAdminError,
  type ShopifyFunctionAdminFailure,
  type ShopifyFunctionAdminPortDeps,
  type ShopifyFunctionsReconcileInput,
  type ShopifyFunctionsReconcileResult,
  type ShopifyFunctionsReconcilerDeps,
} from "./shopify-functions-admin.ts";
export {
  createConvertWebhookBridge,
  createConvertOAuthHandler,
  createNoPiiPrivacyHandlers,
  type ConvertOAuthHandler,
  type ConvertOAuthHandlerDeps,
  type ConvertWebhookBridgeDeps,
  type ConvertDataRequestRecord,
  type ShopLifecycleOutcome,
} from "./oauth-and-privacy.ts";
export {
  applyOrderToCopurchase,
  applyOrdersToCopurchaseBatch,
  bumpTenantOrderCounter,
  bumpTenantOrderCounterBatch,
  computeNextCopurchaseRefreshAtOrder,
  COPURCHASE_INLINE_REFRESH_MAX_ORDERS,
  distinctOrderItems,
  lockTenantCopurchase,
  MAX_COPURCHASE_PRODUCTS,
  rebuildCopurchaseMatrix,
  refreshCopurchaseMetrics,
  syncTenantOrderCounter,
  refreshCopurchaseMetricsForOrder,
  refreshCopurchaseMetricsForOrderBatch,
  runDeferredCopurchaseRefresh,
  type ProductVariantRef,
  type RefreshCopurchaseForOrderResult,
  type TenantOrderCounterBump,
} from "./copurchase.ts";
export {
  recordExposure,
  recordExposuresBatch,
  recordExposuresBatchDetailed,
  type ExposureRecord,
  type NewExposure,
} from "./exposures.ts";
export { EXPERIMENT_ROLLUP_BLOCK_KEY, refreshExperimentLift, type LiftKey } from "./lift.ts";
export {
  backgroundCopurchaseRefresh,
  CHECKOUT_EXPERIMENTS_ATTRIBUTE,
  consumeOrderCreated,
  createOrdersCreateTopicHandler,
  MAX_ORDER_BATCH_SIZE,
  OrderOwnershipUnavailableError,
  OrderPayloadError,
  parseOrderWebhook,
  UnknownConvertTenantError,
  type OrderConsumeResult,
  type OrderCreated,
  type OrderLine,
  type OrdersConsumerDeps,
  type OrdersCreateTopicDeps,
} from "./orders-consumer.ts";
export {
  BackfillSurveyMetafieldsInputSchema,
  CONVERT_WORKFLOW_NAMES,
  ensureWorkflowSchema,
  registerConvertWorkflows,
  startBackfillSurveyOrderMetafields,
  startExportSurveyResponses,
  startRebuildCopurchaseMatrix,
  startRollupExperimentLiftDaily,
  type BackfillSurveyMetafieldsInput,
  type BackfillSurveyMetafieldsResult,
  type ConvertWorkflowDeps,
  type ExportSurveyResponsesInput,
  type RebuildCopurchaseMatrixInput,
  type RollupExperimentLiftDailyInput,
  type SurveyExportRow,
  type SurveyExportSink,
} from "./workflows.ts";
// The host-kit secret and webhook receiver wrappers, so callers configure this package without importing host-kit themselves.
export {
  Secret,
  createFetchRouter,
  shopifyHost,
  isPrivacyTopic,
  isShopLifecycleTopic,
  type FetchRouter,
  type HostAdapter,
  type WebhookOutcome,
  type WebhookReceiver,
  type WebhookResponse,
} from "@archwayai/host-kit";
/** The Admin GraphQL version host-kit pins every Shopify call to; the runtime refuses any other configured version. */
export { ADMIN_API_VERSION as SHOPIFY_ADMIN_API_VERSION } from "@archwayai/host-kit/hosts";
export {
  createConvertWorker,
  startConvertWorker,
  type ConvertWorkerDeps,
  type ConvertWorkerHandle,
} from "./worker-runtime.ts";
export * from "./sinks/index.ts";
