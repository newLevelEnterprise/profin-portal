// Shared Pluggy HTTP helpers for sync workers.

export type PluggyJson = Record<string, unknown>;

export async function createPluggyApiKey(clientId: string, clientSecret: string): Promise<string> {
  const res = await fetch("https://api.pluggy.ai/auth", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ clientId, clientSecret }),
  });

  if (!res.ok) {
    throw new Error(`Falha ao autenticar na Pluggy: HTTP ${res.status}`);
  }

  const data = await res.json();
  if (!data?.apiKey) {
    throw new Error("Pluggy não retornou apiKey.");
  }
  return data.apiKey;
}

export async function pluggyRequest(
  apiKey: string,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; data: any; text: string; retryAfterSec: number | null }> {
  const url = path.startsWith("http") ? path : `https://api.pluggy.ai${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-API-KEY": apiKey,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }

  const retryAfterHeader = res.headers.get("Retry-After");
  const retryAfterSec = retryAfterHeader && /^\d+$/.test(retryAfterHeader)
    ? Number(retryAfterHeader)
    : null;

  return { ok: res.ok, status: res.status, data, text, retryAfterSec };
}

export async function pluggyGet(apiKey: string, path: string): Promise<any> {
  const result = await pluggyRequest(apiKey, "GET", path);
  if (!result.ok) {
    throw new Error(`Erro Pluggy GET ${path}: HTTP ${result.status}`);
  }
  return result.data;
}

export function stringOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text : null;
}

export function numberOrNull(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function extractBalance(account: Record<string, unknown>): number | null {
  const directBalance = numberOrNull(account.balance);
  if (directBalance !== null) return directBalance;
  const balance = account.balance as Record<string, unknown> | undefined;
  if (balance && typeof balance === "object") {
    return (
      numberOrNull(balance.current) ??
      numberOrNull(balance.amount) ??
      numberOrNull(balance.available) ??
      null
    );
  }
  return null;
}

export function extractOwner(owner: unknown): string | null {
  if (!owner) return null;
  if (typeof owner === "string") return owner;
  if (typeof owner === "object") {
    const ownerObj = owner as Record<string, unknown>;
    return stringOrNull(ownerObj.name) || stringOrNull(ownerObj.fullName);
  }
  return null;
}

export function isItemStillUpdating(itemData: any): boolean {
  const status = String(itemData?.status || "").toUpperCase();
  const executionStatus = String(itemData?.executionStatus || "").toUpperCase();
  return (
    status === "UPDATING" ||
    status === "CREATING" ||
    status === "LOGIN_IN_PROGRESS" ||
    executionStatus === "UPDATING" ||
    executionStatus === "CREATING" ||
    executionStatus === "RUNNING" ||
    executionStatus === "LOGIN_IN_PROGRESS"
  );
}

export function parsePluggyError(data: any, text: string): {
  code: string | null;
  message: string;
  lastUpdatedAt: string | null;
  minHours: number | null;
} {
  const code = stringOrNull(data?.codeDescription) || stringOrNull(data?.code) || null;
  const message = stringOrNull(data?.message) || text.slice(0, 500) || "Erro Pluggy";
  const lastUpdatedAt = stringOrNull(data?.data?.lastUpdatedAt) || null;
  const minHours = numberOrNull(data?.data?.minUpdateFrequencyAllowedInHours);
  return { code, message, lastUpdatedAt, minHours };
}

export function hoursFromNow(hours: number): string {
  return new Date(Date.now() + hours * 3600_000).toISOString();
}

export function secondsFromNow(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}
