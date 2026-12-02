import { buildPlist, bodySnippet, looksLikePlist, parsePlist } from '../plist';
import { appleRequest } from '../request';
import { defaultSapCertURL, defaultSapSetupURL } from '../bag';
import { createHandshake } from './handshake';
import { createSigner } from './signer';
import type { Bytes } from './bytes';

export interface SAPEndpoints {
  setupURL?: string;
  certificateURL?: string;
}

/** Only HTTPS Apple endpoints from the bag may be used for SAP setup. */
function trustedSAPEndpoint(value: string | undefined, fallback: string): URL {
  if (!value) return new URL(fallback);
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      (url.port && url.port !== '443') ||
      (!host.endsWith('.apple.com') && !host.endsWith('.mzstatic.com'))
    ) {
      throw new Error('untrusted SAP endpoint');
    }
    return url;
  } catch {
    return new URL(fallback);
  }
}

export async function connectSAP(endpoints: SAPEndpoints = {}) {
  const certificateURL = trustedSAPEndpoint(endpoints.certificateURL, defaultSapCertURL);
  const setupURL = trustedSAPEndpoint(endpoints.setupURL, defaultSapSetupURL);

  async function exchange(url: URL, key: string, payload?: Bytes): Promise<Bytes> {
    const response = await appleRequest({
      method: payload ? 'POST' : 'GET',
      host: url.hostname,
      path: url.pathname + url.search,
      headers: { 'Content-Type': 'application/x-plist' },
      body: payload ? buildPlist({ 'sign-sap-setup-buffer': payload }) : undefined,
    });
    if (response.status !== 200 || response.body.length > 2 * 1024 * 1024)
      throw new Error(`SAP setup failed (HTTP ${response.status})`);

    // Surface Apple's actual response instead of an opaque DOMParser error.
    if (!looksLikePlist(response.body)) {
      throw new Error(
        `SAP setup returned a non-plist response (HTTP ${response.status}): ${bodySnippet(response.body)}`,
      );
    }

    const value = parsePlist(response.body)?.[key];
    if (!(value instanceof Uint8Array) || !value.length || value.length > 1048576)
      throw new Error(`Invalid SAP setup service response: missing ${key}`);
    return new Uint8Array(value);
  }

  const certificate = await exchange(certificateURL, 'sign-sap-setup-cert');
  const handshake = await createHandshake(certificate);
  const reply = await exchange(setupURL, 'sign-sap-setup-buffer', handshake.request);
  return createSigner(await handshake.complete(reply));
}
