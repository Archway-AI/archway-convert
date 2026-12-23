import { expectTypeOf, it } from "vitest";
import type {
  ArchwayCommercePostPurchaseChargePort,
  ChargeRequest,
  FunnelEvent,
  LedgerRecord,
  LedgerState,
  PostPurchaseChargePort,
  PostPurchaseSession,
  RenderResult,
} from "../src/index.ts";
import { FakeChargePort } from "../src/testing.ts";

it("pins order edits to a single unit and typed steps", () => {
  expectTypeOf<FakeChargePort>().toExtend<PostPurchaseChargePort>();
  expectTypeOf<ArchwayCommercePostPurchaseChargePort>().toExtend<PostPurchaseChargePort>();
  expectTypeOf<
    Parameters<PostPurchaseChargePort["addOrderLineAndChargeOffSession"]>[0]["quantity"]
  >().toEqualTypeOf<1>();
  expectTypeOf<PostPurchaseSession["stepKey"]>().toEqualTypeOf<string | undefined>();
  expectTypeOf<PostPurchaseSession["stepHistory"]>().toEqualTypeOf<readonly string[] | undefined>();
  expectTypeOf<PostPurchaseSession["acceptedVariantIds"]>().toEqualTypeOf<
    readonly string[] | undefined
  >();
});

it("exports render and ledger contracts", () => {
  expectTypeOf<RenderResult["status"]>().toEqualTypeOf<
    "complete" | "expired" | "invalid" | "offered"
  >();
  expectTypeOf<FunnelEvent["name"]>().toExtend<string>();
  expectTypeOf<ChargeRequest["currencyCode"]>().toEqualTypeOf<string>();
  expectTypeOf<LedgerState>().toEqualTypeOf<
    "charged" | "declined" | "expired" | "pending" | "pending_approval" | "requires_action"
  >();
  expectTypeOf<LedgerRecord>().toEqualTypeOf<{
    readonly state: LedgerState;
    readonly offerDigest?: string | undefined;
    readonly approvalRequestId?: string | undefined;
  }>();
});
