import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

/**
 * Apple authentication depends on a TLS chain rooted at Apple's 2006
 * "Apple Root CA". That root is present on Apple platforms but usually absent
 * from Windows and minimal Linux images, so ipatool's own fallback kicks in:
 * it downloads the certificate from `www.apple.com/appleca/...`, which now
 * answers HTTP 403 and aborts the login before any credential is sent.
 *
 * Installing the root into the OS trust store removes that failure mode:
 * Go (and therefore ipatool) validates the chain directly and never downloads
 * anything. The certificate itself is not secret — it is the public root that
 * anchors gsa.apple.com — so we ship it and verify it by thumbprint.
 */

export const APPLE_ROOT_CA_SHA1 = '611E5B662C593A08FF58D14AE22452D198DF6C60';
const APPLE_ROOT_CA_CN = 'Apple Root CA';

const LINUX_CA_BUNDLES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/ca-bundle.pem',
  '/etc/ssl/cert.pem',
];

export function appleRootCaFile(): string {
  return path.resolve(process.cwd(), 'bin', 'apple-root-ca.cer');
}

/** Base64 body of the shipped certificate, used to probe PEM bundles. */
function appleRootCaBody(): string | null {
  try {
    const pem = fs.readFileSync(path.resolve(process.cwd(), 'bin', 'apple-root-ca.pem'), 'utf8');
    const body = pem
      .replace(/-----BEGIN CERTIFICATE-----/, '')
      .replace(/-----END CERTIFICATE-----/, '')
      .replace(/\s+/g, '');
    return body || null;
  } catch {
    return null;
  }
}

function windowsTrusted(): boolean {
  try {
    const output = execFileSync('certutil', ['-user', '-store', 'Root'], {
      encoding: 'latin1',
      windowsHide: true,
      timeout: 20_000,
    });
    return output.replace(/[\s:]/g, '').toUpperCase().includes(APPLE_ROOT_CA_SHA1);
  } catch {
    return false;
  }
}

function pemBundleTrusted(): boolean {
  const body = appleRootCaBody();
  if (!body) return false;
  for (const bundle of LINUX_CA_BUNDLES) {
    try {
      if (fs.readFileSync(bundle, 'utf8').replace(/\s+/g, '').includes(body)) return true;
    } catch {
      // bundle missing — try the next candidate
    }
  }
  return false;
}

export function isAppleRootTrusted(): boolean {
  if (process.platform === 'win32') return windowsTrusted();
  return pemBundleTrusted();
}

export function appleRootHint(): string {
  if (process.platform === 'win32') {
    return 'Apple Root CA is not in the Windows trust store. Run: backend\\scripts\\install-apple-root.ps1';
  }
  return 'Apple Root CA is not in the system CA bundle. Run: sudo backend/scripts/install-apple-root.sh';
}

export const APPLE_ROOT_CA_SUBJECT = APPLE_ROOT_CA_CN;
