import { Router, Request, Response } from 'express';
import { X509Certificate } from 'crypto';
import { loadCaCertificate } from '../config.js';

/**
 * Serves the local CA to phones. Mounted at the site root, not under /api:
 * iOS downloads the profile from the URL the user opens in Safari, and the
 * bootstrap HTTP listener forwards exactly /ca and /ca.crt here.
 *
 * The certificate is sent as DER, not PEM. iOS only offers "profile downloaded"
 * for a DER-encoded .crt; a PEM file is displayed as text instead, and the
 * user never gets the install prompt.
 */
const router = Router();

function toDer(pem: Buffer): Buffer | null {
  try {
    return new X509Certificate(pem).raw;
  } catch {
    return null;
  }
}

function sendCa(res: Response, der: boolean) {
  const ca = loadCaCertificate();
  if (!ca) {
    res.status(404).json({ error: 'No CA certificate on this server (run backend/scripts/make-local-cert.ps1)' });
    return;
  }

  const body = der ? toDer(ca) : ca;
  if (!body) {
    res.status(500).json({ error: 'The CA certificate on disk could not be parsed' });
    return;
  }

  res.setHeader('Content-Type', 'application/x-x509-ca-cert');
  res.setHeader('Content-Disposition', `attachment; filename="assppweb-ca.${der ? 'cer' : 'pem'}"`);
  res.send(body);
}

router.get('/ca.crt', (_req: Request, res: Response) => sendCa(res, true));
router.get('/ca.cer', (_req: Request, res: Response) => sendCa(res, true));
router.get('/ca.pem', (_req: Request, res: Response) => sendCa(res, false));

router.get('/ca', (_req: Request, res: Response) => {
  const available = loadCaCertificate() !== null;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(
    '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>安装 AssppWeb 根证书</title>' +
      '<body style="font:16px/1.7 -apple-system,sans-serif;padding:24px;max-width:640px;margin:auto">' +
      '<h1 style="font-size:20px">安装信任证书</h1>' +
      (available
        ? '<p><a href="/ca.crt" style="display:inline-block;padding:12px 20px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-size:17px">第 1 步：下载证书</a></p>'
        : '<p>服务端还没有生成证书，请先在电脑上运行 make-local-cert.ps1。</p>') +
      '<p>下载后如果出现「此网站正尝试下载一个配置描述文件」，点<b>允许</b>。</p>' +
      '<p>第 2 步：打开「设置」，顶部会出现「已下载描述文件」，点进去 → 右上角<b>安装</b>（要输锁屏密码）。</p>' +
      '<p>第 3 步：设置 → 通用 → 关于本机 → 拉到最下面 → <b>证书信任设置</b> → 打开「AssppWeb Local CA」的开关。</p>' +
      '<p style="color:#b45309">第 3 步最容易被跳过：只安装不打开信任开关，Safari 仍然会报证书无效。</p>' +
      '<p>做完这三步，回到 AssppWeb 点安装即可。</p>' +
      '</body>',
  );
});

export default router;
