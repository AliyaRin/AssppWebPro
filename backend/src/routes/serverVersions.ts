import { Router, Request, Response } from 'express';
import { isValidSessionId } from '../services/ipatoolAuth.js';
import { getServerVersionMetadata, listServerVersions } from '../services/serverVersions.js';

const router = Router();

function readCommon(req: Request): { sessionId: string; appId: number; bundleId?: string } | null {
  const sessionId = String(req.query.sessionId || '');
  const appId = Number.parseInt(String(req.query.appId || ''), 10);
  const bundleId = req.query.bundleId ? String(req.query.bundleId) : undefined;

  if (!isValidSessionId(sessionId) || !Number.isFinite(appId) || appId <= 0) return null;
  return { sessionId, appId, bundleId };
}

function sendFailure(res: Response, code: string, message: string) {
  res.status(code === 'session-missing' ? 401 : 400).json({ error: message, code });
}

// Version history for a server-signed-in account: Apple only reveals it to an
// authenticated, device-proven session, which the browser cannot produce.
router.get('/server/versions', async (req: Request, res: Response) => {
  const input = readCommon(req);
  if (!input) {
    res.status(400).json({ error: 'Missing or invalid sessionId/appId' });
    return;
  }

  const result = await listServerVersions(input);
  if (result.status === 'error') {
    sendFailure(res, result.code, result.message);
    return;
  }

  res.json({ versions: result.versions });
});

router.get('/server/versions/metadata', async (req: Request, res: Response) => {
  const input = readCommon(req);
  const versionId = String(req.query.versionId || '');
  if (!input || !versionId) {
    res.status(400).json({ error: 'Missing or invalid sessionId/appId/versionId' });
    return;
  }

  const result = await getServerVersionMetadata({ ...input, versionId });
  if (result.status === 'error') {
    sendFailure(res, result.code, result.message);
    return;
  }

  res.json({ metadata: result.metadata });
});

export default router;
