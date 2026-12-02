import { Router, Request, Response } from 'express';
import { config, accessPasswordHash, verifyAccessToken } from '../config.js';
import { isAppleRootTrusted } from '../services/appleTrust.js';
import { ipatoolAvailable, loginWithIpatool } from '../services/ipatoolAuth.js';

const router = Router();

router.get('/auth/method', (_req: Request, res: Response) => {
  const available = ipatoolAvailable();
  res.json({
    method: available ? 'ipatool' : 'browser',
    // The client shows a fix-it hint instead of letting a login fail with a
    // misleading "network error" when the root CA is missing.
    appleRootTrusted: available ? isAppleRootTrusted() : false,
  });
});

// Server-side Apple sign-in via ipatool. Credentials pass through the server:
// this route only exists because Apple's device checks cannot be met by the
// browser-only SAP client.
router.post('/auth/login', async (req: Request, res: Response) => {
  const { email, password, code, sessionId } = req.body as {
    email?: string;
    password?: string;
    code?: string;
    sessionId?: string;
  };

  if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
    res.status(400).json({ error: 'email and password are required' });
    return;
  }

  try {
    const result = await loginWithIpatool({ email, password, code, sessionId });
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

router.get('/auth/status', (_req: Request, res: Response) => {
  res.json({ required: config.accessPassword.length > 0 });
});

router.post('/auth/verify', (req: Request, res: Response) => {
  const { token } = req.body as { token?: string };

  if (!accessPasswordHash) {
    res.json({ ok: true });
    return;
  }

  if (!token || typeof token !== 'string') {
    res.json({ ok: false });
    return;
  }

  res.json({ ok: verifyAccessToken(token) });
});

export default router;
