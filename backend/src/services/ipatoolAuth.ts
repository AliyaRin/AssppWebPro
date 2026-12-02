import { spawn } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { appleRootHint, isAppleRootTrusted } from './appleTrust.js';

/**
 * Server-side Apple authentication via ipatool.
 *
 * The browser-side SAP implementation cannot satisfy Apple's current device
 * proving (anisette/AMD headers are produced by Apple's Store framework), so
 * login is delegated to ipatool, which provisions a software identity and signs
 * requests with it. Credentials pass through the server — an explicit deviation
 * from the project's zero-trust model, disclosed in the UI.
 *
 * Two behaviours of ipatool drive this module's shape:
 *
 * 1. `auth login --non-interactive` exits 0 when Apple asks for a 2FA code and
 *    only logs a message. Treating a non-zero exit as the failure signal would
 *    report a generic error, so the 2FA message is checked first.
 * 2. Session state (anisette identity, cookie jar, keychain) lives in
 *    `$XDG_STATE_HOME/ipatool`. The code request must reuse the same directory
 *    as the password request or Apple sees a different device and the code is
 *    rejected. Every session therefore gets its own directory.
 */

export interface IpatoolLoginInput {
  email: string;
  password: string;
  code?: string;
  /** Opaque session id returned with a `codeRequired` result. */
  sessionId?: string;
}

export interface IpatoolAccount {
  email: string;
  name: string;
  /** Server-side session handle; also the ipatool state directory name. */
  sessionId: string;
}

export type IpatoolErrorCode = 'binary-missing' | 'trust-missing' | 'timeout' | 'auth-failed' | 'failed';

export type IpatoolLoginResult =
  | { status: 'ok'; account: IpatoolAccount }
  | { status: 'codeRequired'; sessionId: string }
  | { status: 'error'; message: string; code: IpatoolErrorCode };

const AUTH_CODE_REQUIRED = /2FA code is required/i;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const TRANSIENT_ATTEMPTS = 3;

/**
 * Apple's anisette endpoint is intermittently unreachable from some networks.
 * Those failures are worth retrying; a rejected password or a 2FA prompt is not.
 */
const TRANSIENT_ERROR =
  /dial tcp|connection attempt failed|i\/o timeout|bad gateway|tls handshake|connection reset|no such host/i;

interface IpatoolLogLine {
  level?: string;
  message?: string;
  error?: string;
  success?: boolean;
  email?: string;
  name?: string;
  output?: string;
  purchased?: boolean;
  /** Present on `list-versions` output. */
  externalVersionIdentifiers?: unknown;
  /** Present on `get-version-metadata` output. */
  displayVersion?: string;
  releaseDate?: string;
}

export interface IpatoolRunResult {
  code: number | null;
  timedOut: boolean;
  logs: IpatoolLogLine[];
  raw: string;
}

/** Root of all per-session state; never the server user's home directory. */
function stateRoot(): string {
  return process.env.IPATOOL_STATE_DIR || path.resolve(process.cwd(), 'data', 'ipatool');
}

export function sessionStateHome(sessionId: string): string {
  return path.join(stateRoot(), sessionId);
}

/** ipatool always appends `ipatool` to XDG_STATE_HOME. */
export function sessionStateDir(sessionId: string): string {
  return path.join(sessionStateHome(sessionId), 'ipatool');
}

export function isValidSessionId(value: string | undefined): value is string {
  return typeof value === 'string' && SESSION_ID_RE.test(value);
}

export function ipatoolExecutable(): string {
  return (
    process.env.IPATOOL_BINARY ||
    path.resolve(process.cwd(), 'bin', process.platform === 'win32' ? 'ipatool.exe' : 'ipatool')
  );
}

export function ipatoolAvailable(): boolean {
  return fs.existsSync(ipatoolExecutable());
}

/** A session is usable once ipatool persisted credentials for it. */
export function sessionExists(sessionId: string): boolean {
  if (!isValidSessionId(sessionId)) return false;
  const dir = sessionStateDir(sessionId);
  try {
    return fs.readdirSync(dir).some((name) => name.startsWith('keyring') || name === 'cookies');
  } catch {
    return false;
  }
}

function accountSessionId(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 24);
}

function parseLogs(raw: string): IpatoolLogLine[] {
  const lines: IpatoolLogLine[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{')) {
      try {
        lines.push(JSON.parse(trimmed) as IpatoolLogLine);
        continue;
      } catch {
        // Not a log record — keep it as raw text so errors are not swallowed
      }
    }
    lines.push({ message: trimmed });
  }
  return lines;
}

/** Spawn ipatool with an isolated state directory. */
export function runIpatool(args: string[], sessionId: string, timeoutMs: number): Promise<IpatoolRunResult> {
  return new Promise((resolve) => {
    const stateHome = sessionStateHome(sessionId);
    fs.mkdirSync(stateHome, { recursive: true, mode: 0o700 });

    const child = spawn(ipatoolExecutable(), args, {
      env: {
        ...process.env,
        // Both variables are honoured by ipatool's state directory resolution;
        // setting them keeps sessions out of the server user's home.
        XDG_STATE_HOME: stateHome,
        XDG_DATA_HOME: stateHome,
      },
      windowsHide: true,
    });

    let raw = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      raw += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      raw += String(chunk);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, timedOut, logs: [{ error: error.message }], raw });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut, logs: parseLogs(raw), raw });
    });
  });
}

function errorMessage(logs: IpatoolLogLine[], fallback: string): string {
  const errors = logs
    .filter((line) => line.error)
    .map((line) => String(line.error))
    .filter(Boolean);
  if (errors.length > 0) return errors[errors.length - 1];

  const messages = logs
    .filter((line) => line.level === 'error' && line.message)
    .map((line) => String(line.message))
    .filter(Boolean);
  if (messages.length > 0) return messages[messages.length - 1];

  return fallback;
}

/**
 * Retry only when the run failed for a network reason and did not reach Apple's
 * verdict. A 2FA prompt or an explicit Apple error is returned on first pass so
 * the user never waits through retries for a decision Apple already made.
 */
async function runWithRetry(args: string[], sessionId: string, timeoutMs: number): Promise<IpatoolRunResult> {
  let last: IpatoolRunResult | null = null;

  for (let attempt = 1; attempt <= TRANSIENT_ATTEMPTS; attempt += 1) {
    const result = await runIpatool(args, sessionId, timeoutMs);
    last = result;

    const askedForCode = result.logs.some((line) => line.message && AUTH_CODE_REQUIRED.test(line.message));
    const succeeded = result.logs.some((line) => line.success === true);
    if (askedForCode || succeeded || result.code === 0 || result.timedOut) return result;

    if (!TRANSIENT_ERROR.test(errorMessage(result.logs, ''))) return result;

    if (attempt < TRANSIENT_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }

  return last as IpatoolRunResult;
}

export async function loginWithIpatool(input: IpatoolLoginInput): Promise<IpatoolLoginResult> {
  if (!ipatoolAvailable()) {
    return {
      status: 'error',
      code: 'binary-missing',
      message: 'ipatool is not installed on the server (expected backend/bin/ipatool.exe)',
    };
  }

  // Without the root CA ipatool fails early with "download Apple root: HTTP 403",
  // which reads like a network problem. Check first and say what to fix.
  if (!isAppleRootTrusted()) {
    return { status: 'error', code: 'trust-missing', message: appleRootHint() };
  }

  const sessionId = isValidSessionId(input.sessionId) ? input.sessionId : accountSessionId(input.email);

  const args = [
    'auth',
    'login',
    '--non-interactive',
    '--format',
    'json',
    '--email',
    input.email,
    '--password',
    input.password,
    '--keychain-passphrase',
    sessionId,
  ];
  if (input.code) args.push('--auth-code', input.code);

  const result = await runWithRetry(args, sessionId, LOGIN_TIMEOUT_MS);
  return interpretLoginRun(result, input.email, sessionId);
}

/**
 * Turn an ipatool run into a login result. Split out so the 2FA/exit-code
 * ordering can be tested without spawning the binary.
 */
export function interpretLoginRun(result: IpatoolRunResult, email: string, sessionId: string): IpatoolLoginResult {
  if (result.timedOut) {
    return {
      status: 'error',
      code: 'timeout',
      message: 'Apple did not answer in time; the first sign-in can take a few minutes, please retry',
    };
  }

  // ipatool exits 0 while asking for a code — this check must precede the exit
  // code check or a 2FA prompt is reported as success.
  if (result.logs.some((line) => line.message && AUTH_CODE_REQUIRED.test(line.message))) {
    return { status: 'codeRequired', sessionId };
  }

  const success = result.logs.find((line) => line.success === true && (line.email || line.name));
  if (result.code === 0 && success) {
    return {
      status: 'ok',
      account: {
        email: String(success.email || email),
        name: String(success.name || ''),
        sessionId,
      },
    };
  }

  const message = errorMessage(result.logs, `ipatool exited with status ${result.code}`);
  const authFailed = /invalid|incorrect|wrong password|credentials/i.test(message);

  return {
    status: 'error',
    code: authFailed ? 'auth-failed' : 'failed',
    message,
  };
}
