import { appleRootHint, isAppleRootTrusted } from './appleTrust.js';
import { ipatoolAvailable, runIpatool, sessionExists } from './ipatoolAuth.js';

/**
 * Version history needs the same authenticated Apple round trip as a download:
 * Apple only discloses `softwareVersionExternalIdentifiers` to an authenticated,
 * device-proven session, and answers everything else with "license required".
 * The browser cannot sign that request, so listing and metadata live here too.
 */

export interface ServerVersionInput {
  sessionId: string;
  appId: number;
  bundleId?: string;
}

export type ServerVersionErrorCode = 'binary-missing' | 'trust-missing' | 'session-missing' | 'failed';

export interface ServerVersionError {
  status: 'error';
  code: ServerVersionErrorCode;
  message: string;
}

export type ServerVersionListResult = { status: 'ok'; versions: string[] } | ServerVersionError;

export interface ServerVersionMetadata {
  displayVersion: string;
  releaseDate: string;
}

export type ServerVersionMetadataResult = { status: 'ok'; metadata: ServerVersionMetadata } | ServerVersionError;

const TIMEOUT_MS = 2 * 60 * 1000;

function preflight(sessionId: string): ServerVersionError | null {
  if (!ipatoolAvailable()) {
    return {
      status: 'error',
      code: 'binary-missing',
      message: 'ipatool is not installed on the server (expected backend/bin/ipatool.exe)',
    };
  }
  if (!isAppleRootTrusted()) {
    return { status: 'error', code: 'trust-missing', message: appleRootHint() };
  }
  if (!sessionExists(sessionId)) {
    return {
      status: 'error',
      code: 'session-missing',
      message: 'This account is not signed in on the server anymore; please sign in again',
    };
  }
  return null;
}

function appArgs(input: ServerVersionInput): string[] {
  const args = ['--non-interactive', '--format', 'json', '--app-id', String(input.appId)];
  if (input.bundleId) args.push('--bundle-identifier', input.bundleId);
  args.push('--keychain-passphrase', input.sessionId);
  return args;
}

function failureMessage(error: string | undefined): string {
  if (!error) return 'Apple did not return a version list';
  if (/licen[cs]e/i.test(error)) {
    return 'Apple reports no license for this app on the signed-in account. Download the latest version once, then retry.';
  }
  return error;
}

export async function listServerVersions(input: ServerVersionInput): Promise<ServerVersionListResult> {
  const blocked = preflight(input.sessionId);
  if (blocked) return blocked;

  const result = await runIpatool(['list-versions', ...appArgs(input)], input.sessionId, TIMEOUT_MS);
  const line = result.logs.find((entry) => Array.isArray(entry.externalVersionIdentifiers));

  if (result.timedOut) {
    return { status: 'error', code: 'failed', message: 'Apple did not answer in time while listing versions' };
  }

  if (result.code !== 0 || !line) {
    const error = result.logs.filter((entry) => entry.error).pop()?.error;
    return { status: 'error', code: 'failed', message: failureMessage(error) };
  }

  const raw = line.externalVersionIdentifiers;
  const identifiers = Array.isArray(raw) ? raw.map(String) : [];
  if (identifiers.length === 0) {
    return { status: 'error', code: 'failed', message: 'Apple returned an empty version list' };
  }

  // Apple lists oldest first; the UI renders newest first (matches the browser flow).
  return { status: 'ok', versions: identifiers.slice().reverse() };
}

export async function getServerVersionMetadata(
  input: ServerVersionInput & { versionId: string },
): Promise<ServerVersionMetadataResult> {
  const blocked = preflight(input.sessionId);
  if (blocked) return blocked;

  const args = ['get-version-metadata', ...appArgs(input), '--external-version-id', input.versionId];
  const result = await runIpatool(args, input.sessionId, TIMEOUT_MS);

  if (result.timedOut) {
    return { status: 'error', code: 'failed', message: 'Apple did not answer in time while reading version metadata' };
  }

  const line = result.logs.find((entry) => typeof entry.displayVersion === 'string');
  if (result.code !== 0 || !line) {
    const error = result.logs.filter((entry) => entry.error).pop()?.error;
    return { status: 'error', code: 'failed', message: failureMessage(error) };
  }

  return {
    status: 'ok',
    metadata: {
      displayVersion: line.displayVersion as string,
      releaseDate: line.releaseDate ? String(line.releaseDate) : '',
    },
  };
}
