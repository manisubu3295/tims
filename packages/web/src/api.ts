/** The only way the interface talks to TIMS: the versioned HTTP API. No business rules live here. */
export const API = "/api/v1";

export class ApiError extends Error {
  constructor(public readonly code: string, public readonly status: number, public readonly details?: unknown) {
    super(code);
  }
  /** Field-level problems from a validation error, keyed by field path. */
  fieldProblems(): Record<string, string> {
    const out: Record<string, string> = {};
    if (Array.isArray(this.details)) {
      for (const d of this.details as { field?: string; problem?: string }[]) if (d.field) out[d.field] = d.problem ?? "invalid";
    }
    return out;
  }
}

type Listener = (e: ApiError) => void;
const signedOutListeners = new Set<Listener>();
export function onSignedOut(l: Listener) { signedOutListeners.add(l); return () => signedOutListeners.delete(l); }

export async function api<T = unknown>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(API + path, {
      method,
      credentials: "same-origin",
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(method !== "GET" ? { "x-tims-request": "1" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new ApiError("network", 0, String(e));
  }
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  if (!res.ok) {
    const err = (data as { error?: { code?: string; details?: unknown } } | null)?.error;
    const e = new ApiError(err?.code ?? "unexpected", res.status, err?.details ?? text.slice(0, 500));
    if (res.status === 401 && path !== "/auth/login" && path !== "/auth/recover") signedOutListeners.forEach((l) => l(e));
    throw e;
  }
  return data as T;
}

export interface Me {
  id: string; username: string; displayName: string; role: "admin" | "hr" | "viewer";
  salaryAccess: boolean; language: "en" | "ta"; mustChangePassword: boolean; permissions: string[];
}
export interface UserRow {
  id: string; username: string; displayName: string; role: "admin" | "hr" | "viewer"; salaryAccess: boolean;
  language: "en" | "ta"; mustChangePassword: boolean; disabledAt: string | null; lockedUntil: string | null;
  lastLoginAt: string | null; createdAt: string;
}
export interface AuditRow { id: number; at: string; username: string | null; action: string; entity: string | null; detail: Record<string, unknown> }
