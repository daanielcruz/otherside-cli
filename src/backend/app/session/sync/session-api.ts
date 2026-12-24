// Cortex /v1/sessions surface: upsert, patch, get, delete.

import { CortexApiError, cortexFetch } from "@/backend/shared/cortex.ts";
import { appPermissionMode } from "@/backend/shared/permission-mode.ts";
import { httpError } from "@/backend/shared/session-crypto.ts";
import type { Broker } from "@/kernel/std/types/session.ts";
import { findCatalogModel } from "@/kernel/storage/model-catalog.ts";

export function sessionModelFields(broker: Broker): {
  provider: string;
  model: string;
  permission_mode: "accept" | "auto" | "yolo";
} {
  const brokerState = broker.read();
  const modelEntry = findCatalogModel({ provider: brokerState.provider, model: brokerState.model });
  return {
    provider: brokerState.provider,
    model: modelEntry?.displayName ?? brokerState.model,
    permission_mode: appPermissionMode(brokerState.permissionMode),
  };
}

export async function remoteSessionExists(
  sessionId: string,
  accessToken: string,
  signal?: AbortSignal,
): Promise<boolean | null> {
  try {
    await cortexFetch(`/v1/sessions/${sessionId}`, {
      method: "GET",
      token: accessToken,
      ...(signal ? { signal } : {}),
    });
    return true;
  } catch (err) {
    if (err instanceof CortexApiError) {
      if (err.code === "not_found") return false;
      if (err.code === "unauthorized" || err.code === "forbidden") return null;
      return null;
    }
    return null;
  }
}

export async function patchSessionRow(
  sessionId: string,
  accessToken: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  try {
    const data = await cortexFetch(`/v1/sessions/${sessionId}`, {
      method: "PATCH",
      token: accessToken,
      body,
      ...(signal ? { signal } : {}),
    });
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  } catch (err) {
    if (err instanceof CortexApiError) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (err.retryAfterMs !== undefined) {
        headers["retry-after"] = String(Math.ceil(err.retryAfterMs / 1000));
      }
      return new Response(JSON.stringify({ message: err.message, code: err.code }), {
        status: err.httpStatus || 500,
        headers,
      });
    }
    throw err;
  }
}

export async function upsertSessionRow(
  accessToken: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await cortexFetch("/v1/sessions", {
      method: "POST",
      token: accessToken,
      body,
      idempotencyKey: crypto.randomUUID(),
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (err instanceof CortexApiError) {
      throw httpError(err.httpStatus || 500, err.message, err.code, err.retryAfterMs);
    }
    throw err;
  }
}
