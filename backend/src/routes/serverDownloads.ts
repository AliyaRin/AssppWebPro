import { Router, Request, Response } from 'express';
import { sanitizeTaskForResponse } from '../services/downloadManager.js';
import { isValidSessionId } from '../services/ipatoolAuth.js';
import { startServerDownload } from '../services/serverDownload.js';
import { requireAccountHash } from '../utils/route.js';
import type { Software } from '../types/index.js';

const router = Router();

/**
 * Purchase + download an app with a server-side Apple session.
 *
 * Exists because the browser cannot sign Apple's buy/download requests
 * (device proving). The task it creates is a normal download task, so listing,
 * progress streaming and the install manifest keep working unchanged.
 */
router.post('/server/downloads', (req: Request, res: Response) => {
  const { software, sessionId, versionId } = req.body as {
    software?: Software;
    sessionId?: string;
    versionId?: string;
  };

  if (!software || typeof software !== 'object' || !software.id || !software.bundleID) {
    res.status(400).json({ error: 'Missing required field: software' });
    return;
  }
  if (!isValidSessionId(sessionId)) {
    res.status(400).json({ error: 'Missing or invalid sessionId' });
    return;
  }

  const accountHash = requireAccountHash(req, res);
  if (!accountHash) return;

  const version = versionId && typeof versionId === 'string' ? versionId : undefined;
  // The task is keyed by the version the client asked for; ipatool reports the
  // real bundle version in the package, but the manifest needs a value up front.
  const result = startServerDownload({
    sessionId,
    accountHash,
    software: { ...software, version: software.version || 'latest' },
    versionId: version,
  });

  if (result.status === 'error') {
    const status = result.code === 'session-missing' ? 401 : 400;
    res.status(status).json({ error: result.message, code: result.code });
    return;
  }

  res.status(201).json(sanitizeTaskForResponse(result.task));
});

export default router;
