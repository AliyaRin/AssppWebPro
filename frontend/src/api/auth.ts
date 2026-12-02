import { authHeaders } from './client';

export type AuthMethod = 'browser' | 'ipatool';

/** What the server can report about a signed-in Apple account. */
export interface ServerAccount {
  email: string;
  name: string;
  sessionId: string;
}

export interface AuthMethodInfo {
  method: AuthMethod;
  /**
   * False when the server host does not trust Apple's root CA yet; ipatool
   * cannot complete a handshake until it does, so the UI surfaces the fix
   * instead of showing a misleading network error.
   */
  appleRootTrusted: boolean;
}

export interface AuthLoginResult {
  status: 'ok' | 'codeRequired' | 'error';
  account?: ServerAccount;
  sessionId?: string;
  message?: string;
  code?: string;
}

export async function getAuthMethod(): Promise<AuthMethodInfo> {
  try {
    const response = await fetch('/api/auth/method', { headers: authHeaders() });
    if (!response.ok) return { method: 'browser', appleRootTrusted: true };
    const data = (await response.json()) as { method?: AuthMethod; appleRootTrusted?: boolean };
    return {
      method: data.method === 'ipatool' ? 'ipatool' : 'browser',
      appleRootTrusted: data.appleRootTrusted !== false,
    };
  } catch {
    return { method: 'browser', appleRootTrusted: true };
  }
}

/** The auth method cannot change without a backend restart, so cache it. */
let methodPromise: Promise<AuthMethodInfo> | null = null;

export function getAuthMethodCached(): Promise<AuthMethodInfo> {
  if (!methodPromise) methodPromise = getAuthMethod();
  return methodPromise;
}

export async function serverLogin(input: {
  email: string;
  password: string;
  code?: string;
  sessionId?: string;
}): Promise<AuthLoginResult> {
  const response = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(input),
  });
  const data = (await response.json().catch(() => ({}))) as AuthLoginResult & { error?: string };
  if (!response.ok) {
    return { status: 'error', message: data.error || `HTTP ${response.status}` };
  }
  return data;
}
