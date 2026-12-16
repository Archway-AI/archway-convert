import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createInMemoryHostPort } from "@archwayai/convert-host/testing";
import { createApp } from "../src/app.ts";
import { serveApi } from "../src/server.ts";
import {
  adminSessions,
  createHarness,
  PROVIDER_SECRET,
  SUBJECT_KEY,
  type Harness,
} from "./support/harness.ts";

describe("GET /health and GET /ready", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });

  afterAll(async () => {
    await h.db.drop();
  });

  it("reports liveness and Postgres readiness", async () => {
    const health = await h.app.request("/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });

    const ready = await h.app.request("/ready");
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ready" });
  });

  it("answers 503 when Postgres is unreachable, without leaking connection details", async () => {
    const deadPool = new pg.Pool({
      connectionString: "postgres://nobody:hunter2@127.0.0.1:1/none",
      connectionTimeoutMillis: 200,
    });
    try {
      const app = createApp({
        pool: deadPool,
        hostPort: createInMemoryHostPort(),
        providerSecret: PROVIDER_SECRET,
        subjectHashKey: SUBJECT_KEY,
        resolveAdminSession: adminSessions,
      });
      const res = await app.request("/ready");
      expect(res.status).toBe(503);
      const text = await res.text();
      expect(text).toBe(JSON.stringify({ status: "unavailable" }));
    } finally {
      await deadPool.end();
    }
  });

  it("serves the app over Node's HTTP server", async () => {
    const server = await serveApi(h.app, { port: 0, hostname: "127.0.0.1" });
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "ok" });
    } finally {
      await server.close();
    }
  });

  it("rejects instead of hanging when the port is already taken", async () => {
    const server = await serveApi(h.app, { port: 0, hostname: "127.0.0.1" });
    try {
      await expect(
        serveApi(h.app, { port: server.port, hostname: "127.0.0.1" }),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      await server.close();
    }
  });
});
