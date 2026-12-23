import { expect, it } from "vitest";
import * as host from "../src/index.ts";
import * as sinks from "../src/sinks/index.ts";

it("exports the reviews proof client, the Connections ZPD sink and net-margin aggregation", () => {
  expect(typeof host.createReviewsProofClient).toBe("function");
  expect(typeof host.attachReviewProofToOffers).toBe("function");
  expect(typeof host.aggregateNetMarginArms).toBe("function");
  expect(typeof host.createArchwayConnectionsZpdSink).toBe("function");
  expect(host.createArchwayConnectionsZpdSink).toBe(sinks.createConnectionsZpdSink);
  expect(typeof sinks.toConnectionsZpdBatch).toBe("function");
});
