import { withTenantTransaction } from "@archwayai/convert-db";
import {
  commerceHost,
  createConvertWebhookBridge,
  createFetchRouter,
  createHostKitPort,
  HttpSecretManagerBackend,
  parseShopDomain,
  parseTenantKey,
  SecretManagerTokenCustody,
  tenantKeyToString,
  type ConvertHostPort,
  type ConvertWebhookBridgeDeps,
  type SurveyExportPageSink,
  type WebhookReceiver,
} from "@archwayai/convert-host";
import { createPinnedSinkClient } from "@archwayai/convert-host/sinks";
import type pg from "pg";
import { z } from "zod";
import type { RuntimeConfig } from "./env.ts";
import { createHostClaims } from "./host-claims.ts";

interface CommerceRuntime {
  hostPort: ConvertHostPort;
  commerceReceiver: WebhookReceiver;
  surveyExportPageSink: SurveyExportPageSink;
}

/** One installed Commerce client per process. Only the trusted install service writes to custody. */
export async function bindInstalledCommerceHost(
  pool: pg.Pool,
  config: RuntimeConfig,
): Promise<CommerceRuntime | undefined> {
  const binding = config.commerceHost;
  if (!binding) return undefined;
  const {
    orgId: tenantId,
    clientId,
    clientSecret,
    origin,
    appOrigin,
    custodyOrigin,
    custodyToken,
    dispatchOrigin,
    dispatchSecret,
  } = binding;
  const deployment = new URL(origin).host;
  const domain = parseShopDomain(binding.shopDomain);
  const parsed = parseTenantKey({ kind: "stopgap", host: "commerce", deployment, clientId });
  if (!domain.ok || !parsed.ok) throw new Error("Invalid Commerce identity");
  const shop = domain.value;
  const tenant = parsed.value;
  const tenantKey = tenantKeyToString(tenant);
  const grant = { tenant, app: "convert" };
  const backend = new HttpSecretManagerBackend({
    baseUrl: custodyOrigin,
    bearerToken: custodyToken,
    fetchImpl: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(800) }),
  });
  const tokens = new SecretManagerTokenCustody({ backend });
  const custody: ConvertWebhookBridgeDeps["custody"] = {
    async get(request) {
      if (request.app !== grant.app || tenantKeyToString(request.tenant) !== tenantKey)
        throw new Error("Unexpected grant");
      const record = await tokens.get(request);
      if (
        record &&
        (record.host !== "commerce" ||
          record.deployment !== deployment ||
          record.shop !== shop ||
          record.mode !== "non-expiring")
      ) {
        throw new Error("Commerce grant mismatch");
      }
      return record;
    },
  };
  const installation = () =>
    withTenantTransaction(
      pool,
      tenantId,
      async (client) => {
        const result = await client.query<{ status: string; connected: boolean }>(
          `select t.status, exists(select 1 from convert.host_connections c
         where c.tenant_id=t.tenant_id and c.host=t.host and c.deployment=t.deployment
           and c.shop_domain=$5 and c.status='active') as connected
       from convert.tenants t where t.tenant_id=$1 and t.host='commerce'
         and t.tenant_key=$2 and t.deployment=$3 and t.client_id=$4`,
          [tenantId, tenantKey, deployment, clientId, shop],
        );
        const row = result.rows[0];
        if (!row) throw new Error("Missing Commerce tenant binding");
        return row;
      },
      { readOnly: true, statementTimeoutMs: 1000 },
    );
  const active = async () => {
    const row = await installation();
    return row.status === "active" && row.connected;
  };
  const scopes = ["read_orders", "read_products"];
  const initial = await installation();
  const token = await custody.get(grant);
  if (
    initial.status === "active" &&
    (!initial.connected || !token || !scopes.every((scope) => token.scopes.includes(scope)))
  ) {
    throw new Error("Active Commerce installation requires a verified grant");
  }

  const router = createFetchRouter();
  const host = commerceHost({
    deployment,
    origin,
    appOrigin,
    scopes,
    router,
    credentialsFor: (candidate) => (candidate === shop ? { clientId, clientSecret } : undefined),
  });
  router.install();
  const dispatch = (path: string) => {
    const client = createPinnedSinkClient({
      sink: "convert-" + path,
      url: dispatchOrigin + "/v1/convert/" + path,
      signingSecret: dispatchSecret,
    });
    return async (id: string, payload: unknown) => {
      if (id !== tenantId) throw new Error("Unexpected dispatch tenant");
      if (!(await client.postJson(payload)).ok) throw new Error("Commerce dispatch failed");
    };
  };
  const events = dispatch("events");
  const privacy = dispatch("privacy");
  const pages = dispatch("survey-pages");
  const complete = dispatch("survey-complete");
  const hostPort = createHostKitPort({
    resolveGrant: async (id) =>
      id === tenantId && (await active()) ? { host, shop, grant } : undefined,
    custody,
    analytics: (event) => events(event.tenantId, event),
  });
  const commerceReceiver: WebhookReceiver = {
    async receive(input) {
      return createConvertWebhookBridge({
        pool,
        host,
        custody,
        hostPort,
        subjectHashKey: config.subjectHashKey,
        ...createHostClaims(pool, tenantId),
        tenants: async (lookup) => {
          if (
            lookup.host !== "commerce" ||
            lookup.deployment !== deployment ||
            lookup.shop !== shop
          )
            return undefined;
          await installation();
          return tenant;
        },
        resolveTenantId: async (key) =>
          tenantKeyToString(key) === tenantKey ? tenantId : undefined,
        onLifecycleRefused: async () => {
          console.error(
            JSON.stringify({ service: "convert-api", error: "commerce_lifecycle_refused" }),
          );
        },
        onDataRequest: ({ customerId, dataRequestId, ordersRequested, webhookId }) =>
          privacy(tenantId, { tenantId, customerId, dataRequestId, ordersRequested, webhookId }),
        shopRedactionApproval: async (id) => {
          if (id !== tenantId) return undefined;
          const approval = await backend.getSecretVersion("convert/redaction-approval/" + tenantId);
          if (!approval) return undefined;
          return z
            .strictObject({ tenantId: z.literal(tenantId), grantId: z.string().min(1) })
            .parse(JSON.parse(approval.payload));
        },
      }).receive(input);
    },
  };
  return {
    hostPort,
    commerceReceiver,
    surveyExportPageSink: {
      writePage: (page) => pages(page.tenantId, page),
      async complete(summary) {
        await complete(summary.tenantId, summary);
        return { exportRef: summary.exportId };
      },
    },
  };
}
