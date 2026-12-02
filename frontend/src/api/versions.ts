import { authHeaders } from './client';
import { listVersions } from '../apple/versionFinder';
import { getVersionMetadata } from '../apple/versionLookup';
import { isServerAccount } from '../utils/account';
import type { Account, Software, VersionMetadata } from '../types';

/**
 * Version listing and per-version metadata both require an authenticated,
 * device-proven Apple session — Apple answers the browser with "license
 * required" instead. Server-signed-in accounts therefore go through the
 * backend, which reuses the same ipatool session as downloads.
 */

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { headers: authHeaders() });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || `HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

function requireSession(account: Account): string {
  if (!account.sessionId) throw new Error('Server session is missing; sign in again');
  return account.sessionId;
}

export async function loadVersions(
  account: Account,
  app: Software,
): Promise<{ versions: string[]; updatedCookies: Account['cookies'] }> {
  if (!isServerAccount(account)) return listVersions(account, app);

  const params = new URLSearchParams({ sessionId: requireSession(account), appId: String(app.id) });
  if (app.bundleID) params.set('bundleId', app.bundleID);

  const data = await getJson<{ versions: string[] }>(`/api/server/versions?${params}`);
  // Nothing to merge: the cookies stay on the server in this mode.
  return { versions: data.versions, updatedCookies: account.cookies };
}

export async function loadVersionMetadata(
  account: Account,
  app: Software,
  versionId: string,
): Promise<{ metadata: VersionMetadata; updatedCookies: Account['cookies'] }> {
  if (!isServerAccount(account)) return getVersionMetadata(account, app, versionId);

  const params = new URLSearchParams({
    sessionId: requireSession(account),
    appId: String(app.id),
    versionId,
  });
  if (app.bundleID) params.set('bundleId', app.bundleID);

  const data = await getJson<{ metadata: VersionMetadata }>(`/api/server/versions/metadata?${params}`);
  return { metadata: data.metadata, updatedCookies: account.cookies };
}
