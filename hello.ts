import { attachDatabasePool } from "@neon/functions";
import { createRealtime, rawSql } from "@neon/realtime/server";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { Pool } from "pg";

const required = (name: string): string => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const databaseUrl = required("DATABASE_URL");
const authBaseUrl = required("NEON_AUTH_BASE_URL").replace(/\/$/, "");
const authJwksUrl = required("NEON_AUTH_JWKS_URL");
const gatewayBaseUrl = required("NEON_AI_GATEWAY_BASE_URL").replace(/\/$/, "");
const gatewayToken = required("NEON_AI_GATEWAY_TOKEN");
const databaseName = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ""));
const pool = new Pool({ connectionString: databaseUrl, max: 3 });
attachDatabasePool(pool);

const realtime = createRealtime({
  secret: required("NEON_REALTIME_SECRET"),
  db: databaseName,
});
const jwks = createRemoteJWKSet(new URL(authJwksUrl));

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "600",
};

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: corsHeaders });
}

async function requireUser(request: Request): Promise<string | Response> {
  const header = request.headers.get("authorization") ?? "";
  const token = header.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return json({ error: "Sign in is required." }, 401);
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer: authBaseUrl });
    if (typeof payload.sub !== "string" || !payload.sub) {
      return json({ error: "The session token has no user id." }, 401);
    }
    return payload.sub;
  } catch {
    return json({ error: "The session token is invalid or expired." }, 401);
  }
}

async function getModels(): Promise<Response> {
  const response = await fetch(`${gatewayBaseUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${gatewayToken}` },
  });
  if (!response.ok) {
    return json({ error: "Neon AI Gateway could not list models." }, 502);
  }
  const models = (await response.json()) as { data?: Array<{ enabled?: boolean }> };
  return json({ ...models, data: (models.data ?? []).filter((model) => model.enabled === true) });
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/") {
    return json({ service: "walkthrough-neon-function", status: "ok" });
  }

  if (request.method === "GET" && url.pathname === "/health") {
    const [database, auth, ai] = await Promise.allSettled([
      pool.query("SELECT 1 AS ok"),
      fetch(authJwksUrl),
      fetch(`${gatewayBaseUrl}/v1/models`, {
        headers: { Authorization: `Bearer ${gatewayToken}` },
      }),
    ]);
    const authOk = auth.status === "fulfilled" && auth.value.ok;
    const aiOk = ai.status === "fulfilled" && ai.value.ok;
    const modelCount = aiOk
      ? (((await (ai as PromiseFulfilledResult<Response>).value.json()) as { data?: Array<{ enabled?: boolean }> }).data ?? [])
          .filter((model) => model.enabled === true).length
      : 0;
    return json({
      service: "walkthrough-neon-function",
      status: database.status === "fulfilled" && authOk && aiOk ? "ok" : "degraded",
      postgres: database.status === "fulfilled" ? "ok" : "error",
      auth: authOk ? "ok" : "error",
      ai_gateway: aiOk ? (modelCount > 0 ? "ok" : "no_enabled_models") : "error",
      enabled_models: modelCount,
      realtime: "configured",
    }, database.status === "fulfilled" && authOk && aiOk ? 200 : 503);
  }

  if (request.method === "GET" && url.pathname === "/ai/models") {
    const user = await requireUser(request);
    if (user instanceof Response) return user;
    return getModels();
  }

  if (request.method === "POST" && url.pathname === "/ai/chat") {
    const user = await requireUser(request);
    if (user instanceof Response) return user;
    let body: { model?: string; messages?: Array<{ role?: string; content?: string }> };
    try {
      body = await request.json();
    } catch {
      return json({ error: "Expected a JSON chat request." }, 400);
    }
    if (!body.model || !Array.isArray(body.messages) || body.messages.length > 20) {
      return json({ error: "Provide a model and at most 20 messages." }, 400);
    }
    const modelResponse = await fetch(`${gatewayBaseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${gatewayToken}` },
    });
    if (!modelResponse.ok) return json({ error: "Neon AI Gateway is unavailable." }, 502);
    const models = (await modelResponse.json()) as { data?: Array<{ id: string; enabled?: boolean }> };
    if (!models.data?.some((model) => model.id === body.model && model.enabled === true)) {
      return json({ error: "That model is not enabled for this Neon branch." }, 503);
    }
    const response = await fetch(`${gatewayBaseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${gatewayToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: body.model, messages: body.messages, stream: false }),
    });
    return new Response(response.body, {
      status: response.status,
      headers: { ...corsHeaders, "Content-Type": response.headers.get("content-type") ?? "application/json" },
    });
  }

  if (request.method === "POST" && url.pathname === "/realtime/jobs") {
    const user = await requireUser(request);
    if (user instanceof Response) return user;
    let body: { job_id?: string };
    try {
      body = await request.json();
    } catch {
      return json({ error: "Expected a JSON request." }, 400);
    }
    if (!body.job_id || !/^[A-Za-z0-9_-]{1,64}$/.test(body.job_id)) {
      return json({ error: "Invalid reconstruction job id." }, 400);
    }
    const query = rawSql(
      `SELECT job_id, status, stage, progress, message, splat_url, frames_extracted, splat_count, estimated_seconds_remaining, gps, created_at, updated_at FROM reconstruction_jobs WHERE job_id = $1 AND owner_id = $2`,
      [body.job_id, user],
    );
    return json(await realtime.seal({ query }));
  }

  return json({ error: "Not found." }, 404);
}
