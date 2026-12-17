import type {
  RenderRequest,
  RenderResponse,
  EventRequest,
  ImpressionRequest,
  SurveyRequest,
  SurveyResponse,
  ClarifyRequest,
} from "./contract.ts";

export interface CheckoutClient {
  renderBlock(req: RenderRequest): Promise<RenderResponse>;
  trackEvent(req: EventRequest): Promise<unknown>;
  recordSurveyImpression(req: ImpressionRequest): Promise<unknown>;
  submitSurvey(req: SurveyRequest): Promise<SurveyResponse>;
  clarifySurvey(req: ClarifyRequest): Promise<unknown>;
}

export interface ClientOptions {
  apiBaseUrl: string;
  fetch?: typeof fetch;
  /** A trusted host signs timestamp.body with HMAC-SHA256. Never ship a provider key in extension settings. */
  sign: (input: {
    tenantId: string;
    path: string;
    payload: string;
    signal: AbortSignal;
  }) => Promise<string>;
}

export const TIMEOUT_MS = 800;
export function createCheckoutClient(options: ClientOptions): CheckoutClient {
  async function post<T>(path: string, req: { tenantId: string }): Promise<T> {
    const abort = new AbortController();
    async function send(): Promise<T> {
      const url = new URL(path, options.apiBaseUrl);
      if (url.protocol !== "https:" || url.username || url.password)
        throw new Error("Invalid API origin");
      const body = JSON.stringify(req);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = await options.sign({
        tenantId: req.tenantId,
        path,
        payload: timestamp + "." + body,
        signal: abort.signal,
      });
      abort.signal.throwIfAborted();
      const response = await (options.fetch ?? fetch)(url, {
        method: "POST",
        body,
        redirect: "error",
        credentials: "omit",
        signal: abort.signal,
        headers: {
          "Content-Type": "application/json",
          "X-Archway-Tenant-Id": req.tenantId,
          "X-Archway-Timestamp": timestamp,
          "X-Archway-Signature": signature,
        },
      });
      if (!response.ok) throw new Error("Checkout request failed");
      return (await response.json()) as T;
    }
    // Include signing and body consumption even if an adapter ignores abort.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error("Checkout deadline exceeded"));
      }, TIMEOUT_MS);
    });
    try {
      return await Promise.race([send(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    renderBlock: (req) => post("/v1/checkout-blocks/render", req),
    trackEvent: (req) => post("/v1/checkout-blocks/event", req),
    recordSurveyImpression: (req) => post("/v1/surveys/impression", req),
    async submitSurvey(req) {
      // Some API revisions acknowledge the write without echoing the order and question.
      const result = await post<Omit<SurveyResponse, "surveyKey" | "orderId">>(
        "/v1/surveys/submit",
        req,
      );
      return { surveyKey: req.surveyKey, orderId: req.orderId, ...result };
    },
    clarifySurvey: (req) => post("/v1/surveys/clarify", req),
  };
}
