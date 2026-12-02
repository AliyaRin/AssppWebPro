import fs from 'fs';
import path from 'path';
import type { DownloadTask, Software } from '../types/index.js';
import { appleRootHint, isAppleRootTrusted } from './appleTrust.js';
import {
  completeExternalTask,
  createExternalTask,
  failExternalTask,
  setExternalTaskProgress,
  setTaskVersionFromPackage,
} from './downloadManager.js';
import { ipatoolAvailable, runIpatool, sessionExists } from './ipatoolAuth.js';

/**
 * Apple's buy and download endpoints validate device proving (anisette/AMD)
 * exactly like the auth endpoint does. The browser cannot produce those headers,
 * so a server-side session is used for the whole purchase + download path:
 * ipatool acquires the license and writes a ready-to-install IPA, which is then
 * handed to the existing install manifest route.
 */

export interface ServerDownloadInput {
  sessionId: string;
  /** Hash the client uses to scope downloads to an account. */
  accountHash: string;
  software: Software;
  /** External version id from the version history; latest when omitted. */
  versionId?: string;
}

export type ServerDownloadResult =
  | { status: 'started'; task: DownloadTask }
  | { status: 'error'; code: 'binary-missing' | 'trust-missing' | 'session-missing'; message: string };

const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const PROGRESS_INTERVAL_MS = 1000;

function estimateTotalBytes(software: Software): number {
  const advertised = Number.parseFloat(software.fileSizeBytes || '');
  if (!Number.isFinite(advertised) || advertised <= 0) return 0;
  // fileSizeBytes describes the installed payload; the IPA is usually larger.
  return Math.round(advertised * 1.25);
}

function fileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

export function startServerDownload(input: ServerDownloadInput): ServerDownloadResult {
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
  if (!sessionExists(input.sessionId)) {
    return {
      status: 'error',
      code: 'session-missing',
      message: 'This account is not signed in on the server anymore; please sign in again',
    };
  }

  const task = createExternalTask(input.software, input.accountHash);
  void runDownload(task, input);
  return { status: 'started', task };
}

async function runDownload(task: DownloadTask, input: ServerDownloadInput): Promise<void> {
  const outputPath = task.filePath as string;

  const args = [
    'download',
    '--non-interactive',
    '--format',
    'json',
    '--app-id',
    String(input.software.id),
    '--bundle-identifier',
    input.software.bundleID,
    '--output',
    outputPath,
    '--purchase',
    '--keychain-passphrase',
    input.sessionId,
  ];
  if (input.versionId) args.push('--external-version-id', input.versionId);

  const expected = estimateTotalBytes(input.software);
  const timer = setInterval(() => {
    const size = fileSize(outputPath);
    if (expected > 0) {
      setExternalTaskProgress(task.id, (size / expected) * 100);
    } else if (size > 0) {
      // Unknown total: acknowledge progress without claiming completion.
      setExternalTaskProgress(task.id, 50);
    }
  }, PROGRESS_INTERVAL_MS);

  try {
    const result = await runIpatool(args, input.sessionId, DOWNLOAD_TIMEOUT_MS);
    clearInterval(timer);

    if (result.timedOut) {
      failExternalTask(task.id, 'Download timed out');
      return;
    }

    // ipatool may rewrite the destination (it appends `.ipa` / uses the app
    // name when the requested path is a directory). Prefer its reported path.
    const reported = result.logs.find((line) => line.output)?.output;
    if (reported && fs.existsSync(reported) && reported !== outputPath) {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.renameSync(reported, outputPath);
    }

    const success = result.logs.some((line) => line.success === true) && result.code === 0;
    if (!success || !fs.existsSync(outputPath) || fileSize(outputPath) === 0) {
      const failure = result.logs.filter((line) => line.error).pop()?.error;
      failExternalTask(task.id, String(failure || 'Apple did not return a package'));
      return;
    }

    // A historical version is requested without its display version, so the
    // task was created with the latest one. Trust the package, not the request:
    // fix the version first so the completion event already carries it.
    setTaskVersionFromPackage(task.id);
    completeExternalTask(task.id);
  } catch (error) {
    clearInterval(timer);
    failExternalTask(task.id, error instanceof Error ? error.message : String(error));
  }
}
