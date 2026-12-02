import i18n from '../i18n';
import { appleRequest } from './request';
import { bodySnippet, buildPlist, looksLikePlist, parsePlist } from './plist';
import { extractAndMergeCookies } from './cookies';
import { fetchBag, normalizeAuthURL } from './bag';
import { connectSAP } from './sap';
import { toBase64 } from './sap/bytes';
import { countryToStoreId, userAgent } from './config';
import type { SAPSigner } from './sap/signer';
import type { Account, Cookie } from '../types';

export class AuthenticationError extends Error {
  constructor(
    message: string,
    public readonly codeRequired: boolean = false,
  ) {
    super(message);
    this.name = 'AuthenticationError';
  }
}

/** A transient auth response that is about to be retried after `delayMs`. */
export interface AuthRetry {
  status: number;
  attempt: number;
  attempts: number;
  delayMs: number;
}

// Mirrors ipatool's pkg/appstore/appstore_login.go. Apple's Store auth endpoint
// transiently answers with an empty 204/403/404/429 or a 5xx, and can drop the
// connection; replay the request up to three times, 10s then 20s apart.
const MAX_TRANSIENT_ATTEMPTS = 3;
const BASE_RETRY_DELAY_MS = 10_000;
const MAX_RETRY_DELAY_MS = 30_000;

// Login attempts and redirects have separate budgets, exactly like ipatool:
// redirects replay the same signed payload (same attempt value), while a first
// invalid-credentials response is retried once with a higher attempt value.
const MAX_AUTH_REDIRECTS = 4;
const INVALID_CREDENTIALS = '-5000';
const BAD_LOGIN = 'MZFinance.BadLogin.Configurator_message';
const ACCOUNT_DISABLED = 'Your account is disabled.';

// Use the same Configurator UA as the browser-side SAP setup. ipatool's newer
// 2.21 UA only works when the request is sent through Apple's private Store
// framework (which adds anisette/AMD headers). A plain HTTP client announcing
// 2.21 is rejected outright with an empty 403/204; 2.17 follows the normal
// pod-redirect flow. Keep the authentication UA in sync with `appleRequest`.
const STORE_AUTH_USER_AGENT = userAgent;

const AUTH_PATH = '/WebObjects/MZFinance.woa/wa/authenticate';
const NATIVE_PATH = '/auth/v1/native';

class RetryableTransportError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'RetryableTransportError';
  }
}

function isTransientAuthStatus(status: number): boolean {
  return status === 204 || status === 403 || status === 404 || status === 429 || Math.floor(status / 100) === 5;
}

/**
 * ipatool decodes any plist response normally, even for a 403/404/429 status.
 * Only empty or non-plist bodies (an HTML error page, a dropped connection)
 * are transient and worth replaying. Treating a populated 403 as transient
 * hides Apple's real message behind three blind retries.
 */
function isTransientAuthResponse(response: AuthResponse): boolean {
  if (isTransientAuthStatus(response.status) && !looksLikePlist(response.body)) return true;

  // Apple also refuses requests with a 3xx that carries no Location (verified
  // against the live endpoint: bare 204/301/500 are returned at random). It
  // looks like a redirect but cannot be followed, so treat it as transient
  // instead of failing with a bare "could not get redirect location".
  const isRedirect = response.status >= 300 && response.status < 400;
  return isRedirect && !response.headers['location']?.trim() && !looksLikePlist(response.body);
}

function retryAfterMs(header: string | undefined): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

type AuthResponse = Awaited<ReturnType<typeof appleRequest>>;

async function sendWithTransientRetry(
  send: () => Promise<AuthResponse>,
  onRetry?: (retry: AuthRetry) => void,
): Promise<AuthResponse> {
  const outcomes: string[] = [];
  for (let attempt = 1; ; attempt++) {
    let response: AuthResponse | undefined;
    try {
      response = await send();
    } catch (error) {
      if (!(error instanceof RetryableTransportError)) throw error;
      outcomes.push('transport error');
    }

    if (response && !isTransientAuthResponse(response)) return response;
    const status = response?.status ?? 0;
    if (response) outcomes.push(String(status));

    if (attempt === MAX_TRANSIENT_ATTEMPTS) {
      throw new AuthenticationError(
        i18n.t('errors.auth.transientFailure', { attempts: MAX_TRANSIENT_ATTEMPTS, statuses: outcomes.join(', ') }),
      );
    }

    let delayMs = Math.min(BASE_RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
    const requested = retryAfterMs(response?.headers['retry-after']);
    if (requested !== undefined) {
      if (requested > MAX_RETRY_DELAY_MS) {
        throw new AuthenticationError(i18n.t('errors.auth.retryLater', { seconds: Math.ceil(requested / 1000) }));
      }
      delayMs = Math.max(requested, 1000);
    }

    onRetry?.({ status, attempt: attempt + 1, attempts: MAX_TRANSIENT_ATTEMPTS, delayMs });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

/** Only Apple's authentication hosts and paths may receive credentials. */
function approvedAuthEndpoint(value: string): URL {
  const url = new URL(value);
  const path = url.pathname.replace(/\/+$/, '');

  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || url.hash) {
    throw new Error('Authentication requires an approved Apple HTTPS endpoint');
  }

  const host = url.hostname.toLowerCase();
  if (host === 'auth.itunes.apple.com') {
    if (path !== NATIVE_PATH && path !== `${NATIVE_PATH}/fast`) {
      throw new Error('Authentication requires an approved Apple HTTPS endpoint');
    }
    return url;
  }

  if (host === 'buy.itunes.apple.com' || /^p\d+-buy\.itunes\.apple\.com$/.test(host)) {
    if (path !== AUTH_PATH) {
      throw new Error('Authentication requires an approved Apple HTTPS endpoint');
    }
    return url;
  }

  throw new Error('Authentication requires an approved Apple HTTPS endpoint');
}

/** 301/302/307/308 replay the signed POST; 303 asks for a GET and is rejected. */
function isAuthenticationRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 307 || status === 308;
}

function normalizeAuthCode(code: string): string {
  let value = code.trim();
  if (value.startsWith('\x1b[200~') && value.endsWith('\x1b[201~')) {
    value = value.slice(6, -4);
  }
  value = value.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(value)) {
    throw new AuthenticationError(i18n.t('errors.auth.invalidCode'));
  }
  return value;
}

/** ipatool's phoneNumberStorefrontCountryCode: a routing hint for CN/IN IDs. */
function phoneStorefrontCountryCode(appleID: string): string | undefined {
  let number = appleID.trim().replace(/[ -]/g, '');
  let international = false;

  if (number.startsWith('+')) {
    international = true;
    number = number.slice(1);
  } else if (number.startsWith('00')) {
    international = true;
    number = number.slice(2);
  }

  if (!/^\d+$/.test(number)) return undefined;

  if (number.length === 13 && number.startsWith('861')) return 'CN';
  if (number.length === 12 && number.startsWith('91')) {
    number = number.slice(2);
  } else if (international) {
    return undefined;
  }

  if (number.length === 11 && number.startsWith('1')) return 'CN';
  if (!international && number.length === 11 && number.startsWith('0')) number = number.slice(1);
  if (number.length === 10 && /^[6-9]/.test(number)) return 'IN';
  return undefined;
}

/**
 * Non-cryptographic device metadata from ipatool's anisetteHeaders. These are
 * not AMD proofs (which require Apple's private ADI runtime and cannot be
 * produced in a browser), but Apple's Store endpoints expect them alongside a
 * signed request and a missing/inconsistent set can trigger soft rejections.
 */
function clientMetadataHeaders(guid: string): Record<string, string> {
  const now = new Date();
  const identifier = guid
    .replace(/[^0-9a-f]/gi, '')
    .padEnd(32, '0')
    .slice(0, 32);
  const deviceId = [
    identifier.slice(0, 8),
    identifier.slice(8, 12),
    identifier.slice(12, 16),
    identifier.slice(16, 20),
    identifier.slice(20),
  ].join('-');
  return {
    'X-Apple-I-Client-Time': now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    'X-Apple-I-TimeZone': Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    'X-Apple-Locale': (navigator.language || 'en-US').replace('-', '_'),
    'X-Apple-I-SRL-NO': '0',
    'X-Apple-I-MD-LU': identifier,
    'X-MMe-Device-Id': deviceId,
    'X-MMe-Client-Info': '<MacBookPro13,3> <Mac OS X;10.12.6;16G29> <com.apple.AuthKit/1 (com.apple.akd/1.0)>',
  };
}

function authenticationMachineAction(headers: Record<string, string>): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'x-apple-amd-action' && value.trim()) return value.trim();
  }
  return undefined;
}

function trustedDialogURL(action: Record<string, any>): string {
  if (
    String(action?.kind ?? '')
      .trim()
      .toLowerCase() !== 'openurl'
  )
    return '';
  const raw = String(action?.url ?? '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return '';
    if (url.port && url.port !== '443') return '';
    const host = url.hostname.toLowerCase();
    if (host !== 'apple.com' && !host.endsWith('.apple.com')) return '';
    return url.toString();
  } catch {
    return '';
  }
}

function authenticationDialogError(dict: Record<string, any>): string | undefined {
  const dialog = dict.dialog as Record<string, any> | undefined;
  if (!dialog) return undefined;

  const message = String(dialog.message ?? '').trim();
  const explanation = String(dialog.explanation ?? '').trim();
  const actionURL = trustedDialogURL(dialog.okButtonAction);
  if (!message && !explanation && !actionURL) return undefined;

  const parts = [message, explanation && explanation !== message ? explanation : ''].filter(Boolean);
  let detail = parts.join(': ') || i18n.t('errors.auth.dialogAction');
  if (actionURL) {
    const label = String(dialog.okButtonString ?? '').trim() || 'Continue';
    detail += ` (${label}: ${actionURL})`;
  }
  return detail;
}

const storeCookieDSIDPattern = /(?:^|[ ,])mz_at(?:0|_ssl)-(\d+)=/;

function authenticationResponseDSID(headers: Record<string, string>, rawHeaders: [string, string][]): string {
  const direct = headers['x-dsid'];
  if (direct?.trim()) return direct.trim();

  for (const [key, value] of rawHeaders) {
    if (key.toLowerCase() !== 'set-cookie') continue;
    const match = storeCookieDSIDPattern.exec(value);
    if (match?.[1]) return match[1];
  }
  return '';
}

interface AuthSession {
  signer: SAPSigner;
  cookies: Cookie[];
  storeFront: string;
  requestHost: string;
  requestPath: string;
  /** Bag endpoint, not the pod chosen by a redirect. */
  initialHost: string;
  initialPath: string;
  pod?: string;
}

/** Retain this instance when continuing with a verification code. */
export class Authenticator {
  private session?: AuthSession;
  private busy = false;

  constructor(
    private readonly deviceId: string,
    private readonly existingCookies: Cookie[] = [],
  ) {}

  private async connect(cookies: Cookie[] = this.existingCookies): Promise<AuthSession> {
    const bag = await fetchBag(this.deviceId);
    const endpoint = approvedAuthEndpoint(normalizeAuthURL(bag.authURL));
    endpoint.searchParams.set('guid', this.deviceId);
    const signer = await connectSAP({
      setupURL: bag.sapSetupURL,
      certificateURL: bag.sapCertURL,
    });
    return {
      signer,
      cookies: [...cookies],
      storeFront: '',
      requestHost: endpoint.hostname,
      requestPath: endpoint.pathname + endpoint.search,
      initialHost: endpoint.hostname,
      initialPath: endpoint.pathname + endpoint.search,
    };
  }

  async authenticate(
    email: string,
    password: string,
    code?: string,
    onRetry?: (retry: AuthRetry) => void,
  ): Promise<Account> {
    if (this.busy) throw new Error('An authentication request is already in progress');
    this.busy = true;
    let session: AuthSession | undefined;
    let cookies: Cookie[] = [...this.existingCookies];
    let storeFront = '';
    let requestHost = '';
    let requestPath = '';
    let pod: string | undefined;
    try {
      const verificationCode = code ? normalizeAuthCode(code) : '';
      // ipatool handles 2FA by running Login() again from scratch (see cmd/auth.go's
      // retry.Do): a fresh bag + fresh SAP signer, with the cookie jar carried over.
      // A single signer used across both requests produces a broken signature
      // sequence, which Apple answers with repeated empty 204s.
      if (verificationCode && this.session) {
        const carriedCookies = [...this.session.cookies];
        this.session = await this.connect(carriedCookies);
      }
      session = this.session ??= await this.connect();
      const activeSession = session;
      ({ cookies, storeFront, requestHost, requestPath, pod } = activeSession);
      requestHost = activeSession.initialHost;
      requestPath = activeSession.initialPath;
      let attempt = 1;
      let redirects = 0;

      const storefront = countryToStoreId(phoneStorefrontCountryCode(email) ?? '');

      for (;;) {
        const body: Record<string, string> = {
          appleId: email,
          // ipatool starts at 1. Redirects replay this body; only a first
          // invalid-credentials response bumps the attempt to 2.
          attempt: String(attempt),
          guid: this.deviceId,
          password: verificationCode ? `${password}${verificationCode}` : password,
          rmp: '0',
          why: 'signIn',
        };

        const plistBody = buildPlist(body);

        const response = await sendWithTransientRetry(async () => {
          // Re-sign the exact bytes on every replay: Apple binds the signature
          // to the request body and rejects a reused signature.
          const headers: Record<string, string> = {
            'Content-Type': 'application/x-apple-plist',
            'User-Agent': STORE_AUTH_USER_AGENT,
            ...clientMetadataHeaders(this.deviceId),
            'X-Apple-ActionSignature': toBase64(await activeSession.signer.sign(new TextEncoder().encode(plistBody))),
          };
          if (storefront) headers['X-Apple-Store-Front'] = storefront;

          try {
            const sent = await appleRequest({
              method: 'POST',
              host: requestHost,
              path: requestPath,
              headers,
              body: plistBody,
              cookies,
            });
            cookies = extractAndMergeCookies(sent.rawHeaders, cookies);
            return sent;
          } catch (error) {
            // Network/TLS failures are transient; signing or local errors are not.
            throw new RetryableTransportError(error);
          }
        }, onRetry);

        const machineAction = authenticationMachineAction(response.headers);
        if (machineAction) {
          throw new Error(i18n.t('errors.auth.machineAction', { action: machineAction }));
        }

        const storeHeader =
          response.headers['x-set-apple-store-front'] ?? response.headers['x-apple-request-store-front'];
        if (storeHeader) {
          storeFront = storeHeader.split('-')[0] || storeFront;
        }
        pod = response.headers['pod'] || pod;

        const isRedirect = response.status >= 300 && response.status < 400;
        let dict: Record<string, any> = {};
        if (!isRedirect) {
          // Report Apple's actual response (status + readable snippet) instead
          // of letting DOMParser throw "root element is not <plist>".
          if (!response.body.trim() || !looksLikePlist(response.body)) {
            throw new Error(
              i18n.t('errors.auth.nonPlistResponse', {
                status: response.status,
                detail: bodySnippet(response.body),
              }),
            );
          }
          dict = parsePlist(response.body) as Record<string, any>;
        }

        const dialogError = authenticationDialogError(dict);
        if (dialogError) throw new Error(dialogError);

        if (isRedirect) {
          if (!isAuthenticationRedirect(response.status)) {
            throw new Error(i18n.t('errors.auth.unsupportedRedirect'));
          }
          const location = response.headers['location']?.trim();
          if (!location) {
            throw new Error(
              i18n.t('errors.auth.redirectLocationDetail', {
                status: response.status,
                detail: bodySnippet(response.body),
              }),
            );
          }
          if (redirects >= MAX_AUTH_REDIRECTS) {
            throw new Error(
              i18n.t('errors.auth.tooManyRedirectsDetail', {
                attempts: MAX_AUTH_REDIRECTS,
                host: requestHost,
              }),
            );
          }

          // Resolve relative pod locations against the endpoint that sent them.
          // A trailing slash is required on the legacy authenticate path; the
          // bare path can answer with a Location-less 301 on some pods.
          const destination = new URL(location, `https://${requestHost}${requestPath}`);
          const url = approvedAuthEndpoint(normalizeAuthURL(destination.toString()));
          requestHost = url.hostname;
          requestPath = url.pathname + url.search;
          redirects++;
          continue;
        }

        const failureType = String(dict.failureType ?? '');
        const customerMessage = String(dict.customerMessage ?? '');

        if (failureType === INVALID_CREDENTIALS && attempt === 1) {
          attempt = 2;
          continue;
        }
        if (failureType === '' && customerMessage === BAD_LOGIN) {
          if (!verificationCode) throw new AuthenticationError(i18n.t('errors.auth.requiresVerification'), true);
          throw new Error(i18n.t('errors.auth.incompleteVerification'));
        }
        if (failureType === '' && customerMessage === ACCOUNT_DISABLED) {
          throw new Error(i18n.t('errors.auth.accountDisabled'));
        }
        if (failureType) {
          throw new Error(customerMessage || i18n.t('errors.auth.unknownReason'));
        }
        if (response.status !== 200) {
          throw new Error(i18n.t('errors.auth.emptyBody', { status: response.status }));
        }
        if (!dict.passwordToken) throw new Error(i18n.t('errors.auth.noPasswordToken'));

        const accountInfo = (dict.accountInfo ?? {}) as Record<string, any>;
        const address = (accountInfo.address ?? {}) as Record<string, any>;
        const directoryServicesIdentifier =
          String(dict.dsPersonId ?? '') || authenticationResponseDSID(response.headers, response.rawHeaders);
        if (!directoryServicesIdentifier) throw new Error(i18n.t('errors.auth.noDirectoryServicesId'));

        return {
          email,
          password,
          appleId: String(accountInfo.appleId ?? '') || email,
          store: storeFront,
          firstName: String(address.firstName ?? ''),
          lastName: String(address.lastName ?? ''),
          passwordToken: String(dict.passwordToken),
          directoryServicesIdentifier,
          cookies,
          deviceIdentifier: this.deviceId,
          pod,
        };
      }
    } finally {
      if (session) {
        Object.assign(session, { cookies, storeFront, requestHost, requestPath, pod });
      }
      this.busy = false;
    }
  }
}

export async function authenticate(
  email: string,
  password: string,
  code?: string,
  existingCookies?: Cookie[],
  deviceId: string = '',
  onRetry?: (retry: AuthRetry) => void,
): Promise<Account> {
  return new Authenticator(deviceId, existingCookies).authenticate(email, password, code, onRetry);
}
