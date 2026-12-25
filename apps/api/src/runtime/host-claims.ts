import { createHash, randomUUID } from "node:crypto";
import { withTenantTransaction } from "@archwayai/convert-db";
import type { ConvertWebhookBridgeDeps } from "@archwayai/convert-host";
import type pg from "pg";

const key = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** One nonce per receiver invocation. A timed-out handler can never settle a newer attempt. */
export function createHostClaims(
  pool: pg.Pool,
  tenantId: string,
): Pick<ConvertWebhookBridgeDeps, "deliveries" | "replays"> {
  const nonce = randomUUID();
  const claim = async (digest: string) =>
    withTenantTransaction(pool, tenantId, async (client) => {
      const res = await client.query(
        `insert into convert.host_delivery_claims as d (tenant_id,key_digest,claim_id)
       values ($1,$2,$3)
       on conflict (tenant_id,key_digest) do update
       set claim_id=excluded.claim_id, claimed_at=now()
       where not d.completed and d.claimed_at < now() - interval '5 minutes'
       returning 1`,
        [tenantId, digest, nonce],
      );
      if (res.rowCount) return "claimed" as const;
      const previous = await client.query<{ completed: boolean }>(
        "select completed from convert.host_delivery_claims where tenant_id=$1 and key_digest=$2",
        [tenantId, digest],
      );
      return previous.rows[0]?.completed ? ("processed" as const) : ("in_flight" as const);
    });
  const settle = async (digest: string, done: boolean) =>
    withTenantTransaction(pool, tenantId, async (client) => {
      await client.query(
        done
          ? "update convert.host_delivery_claims set completed=true where tenant_id=$1 and key_digest=$2 and claim_id=$3"
          : "delete from convert.host_delivery_claims where tenant_id=$1 and key_digest=$2 and claim_id=$3 and not completed",
        [tenantId, digest, nonce],
      );
    });
  return {
    deliveries: {
      claim: (id) => claim(key("delivery", id)),
      complete: (id) => settle(key("delivery", id), true),
      release: (id) => settle(key("delivery", id), false),
    },
    replays: {
      async claimBody(_grant, body) {
        const result = await claim(key("body", body.topic, body.sha256));
        return result === "processed" ? "seen" : result;
      },
      settleBody: (_grant, body, done) => settle(key("body", body.topic, body.sha256), done),
      firstSeen: (_grant, sha, at) =>
        withTenantTransaction(pool, tenantId, async (client) => {
          const result = await client.query<{ claimed_at: Date }>(
            `insert into convert.host_delivery_claims as d (tenant_id,key_digest,claim_id,claimed_at,completed)
           values ($1,$2,$3,$4,true)
           on conflict (tenant_id,key_digest) do update set completed=true returning claimed_at`,
            [tenantId, key("first-seen", sha), nonce, at],
          );
          return result.rows[0]!.claimed_at;
        }),
    },
  };
}
