import type {
  ChargeOutcome,
  ChargeRequest,
  LedgerRecord,
  PostPurchaseChargePort,
  PostPurchaseLedgerPort,
} from "./index.ts";

export class InMemoryLedger implements PostPurchaseLedgerPort {
  private records = new Map<string, LedgerRecord>();
  private locks = new Map<string, Promise<void>>();
  async exclusive<T>(
    key: string,
    run: (
      record: LedgerRecord | undefined,
      save: (next: LedgerRecord) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const result = previous.then(() =>
      run(this.records.get(key), async (next) => {
        this.records.set(key, next);
      }),
    );
    const done = result.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(key, done);
    try {
      return await result;
    } finally {
      if (this.locks.get(key) === done) this.locks.delete(key);
    }
  }
}

type Scenario = ChargeOutcome | "interrupt_after_accept";
export class FakeChargePort implements PostPurchaseChargePort {
  readonly calls: ChargeRequest[] = [];
  private outcomes = new Map<string, ChargeOutcome>();
  private scenarios: Scenario[];
  constructor(...scenarios: Scenario[]) {
    this.scenarios = scenarios;
  }
  async addOrderLineAndChargeOffSession(request: ChargeRequest): Promise<ChargeOutcome> {
    this.calls.push(request);
    const key = request.idempotencyKey;
    const known = this.outcomes.get(key);
    if (known) return known;
    const outcome = this.scenarios.shift() ?? "succeeded";
    if (outcome === "interrupt_after_accept") {
      this.outcomes.set(key, "succeeded");
      throw new Error("Response interrupted");
    }
    if (outcome !== "transient_error") this.outcomes.set(key, outcome);
    return outcome;
  }
  async reconcile(key: string) {
    return this.outcomes.get(key) ?? ("not_found" as const);
  }
  settle(key: string, outcome: "succeeded" | "declined") {
    const current = this.outcomes.get(key);
    if (current !== "pending_approval" && current !== "requires_action")
      throw new Error("No pending charge");
    this.outcomes.set(key, outcome);
  }
}
