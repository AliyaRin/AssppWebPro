import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPlist, parsePlist } from '../../src/apple/plist';
import { authenticate, Authenticator } from '../../src/apple/authenticate';
import { appleRequest } from '../../src/apple/request';
import { fetchBag } from '../../src/apple/bag';
import { connectSAP } from '../../src/apple/sap';

vi.mock('../../src/apple/sap', () => ({
  connectSAP: vi.fn(async () => ({ sign: async () => Uint8Array.of(1, 2, 3) })),
}));

vi.mock('../../src/apple/request', () => ({ appleRequest: vi.fn() }));

vi.mock('../../src/apple/bag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/apple/bag')>()),
  fetchBag: vi.fn(),
}));

const reply = (body: Record<string, unknown> = {}, headers: Record<string, string> = {}, status = 200) => ({
  status,
  statusText: '',
  headers,
  rawHeaders: [] as [string, string][],
  body: buildPlist(body),
});

const accountReply = (headers: Record<string, string> = {}) =>
  reply(
    {
      accountInfo: { appleId: 'test@example.com', address: {} },
      passwordToken: 'token',
      dsPersonId: '123',
    },
    headers,
  );

const login = (code?: string) => authenticate('test@example.com', 'password', code, undefined, 'aabbccddeeff');

describe('apple/authenticate — ipatool parity', () => {
  beforeEach(() => {
    vi.mocked(appleRequest).mockReset();
    vi.mocked(fetchBag).mockReset();
    vi.useFakeTimers();
    vi.mocked(fetchBag).mockResolvedValue({
      authURL: 'https://buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries a transient non-plist 403 like ipatool, not only 204/404/429/5xx', async () => {
    vi.mocked(appleRequest)
      .mockResolvedValueOnce({ ...reply({}, {}, 403), body: '<html>Service Unavailable</html>' })
      .mockResolvedValueOnce(accountReply());
    const pending = login();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toMatchObject({ passwordToken: 'token' });
    expect(appleRequest).toHaveBeenCalledTimes(2);
  });

  it('retries a dropped connection and rebuilds the signed body', async () => {
    vi.mocked(appleRequest)
      .mockRejectedValueOnce(new Error('connection reset by peer'))
      .mockResolvedValueOnce(accountReply());
    const pending = login();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toMatchObject({ passwordToken: 'token' });
    expect(appleRequest).toHaveBeenCalledTimes(2);
    expect(vi.mocked(appleRequest).mock.calls[0][0].body).toBe(vi.mocked(appleRequest).mock.calls[1][0].body);
  });

  it('starts at attempt 1 and retries an invalid-credentials response with attempt 2', async () => {
    vi.mocked(appleRequest)
      .mockResolvedValueOnce(reply({ failureType: '-5000' }))
      .mockResolvedValueOnce(accountReply());

    await expect(login()).resolves.toMatchObject({ passwordToken: 'token' });
    const bodies = vi.mocked(appleRequest).mock.calls.map(([request]) => parsePlist(request.body!));
    expect(bodies.map((body) => body.attempt)).toEqual(['1', '2']);
  });

  it('normalizes a spaced 2FA code before appending it to the password', async () => {
    vi.mocked(appleRequest)
      .mockResolvedValueOnce(reply({ failureType: '', customerMessage: 'MZFinance.BadLogin.Configurator_message' }))
      .mockResolvedValueOnce(accountReply());

    const authenticator = new Authenticator('aabbccddeeff');
    await expect(authenticator.authenticate('test@example.com', 'password')).rejects.toMatchObject({
      codeRequired: true,
    });
    await expect(authenticator.authenticate('test@example.com', 'password', ' 12 34 56 ')).resolves.toBeDefined();
    const bodies = vi.mocked(appleRequest).mock.calls.map(([request]) => parsePlist(request.body!));
    expect(bodies[1].password).toBe('password123456');
  });

  it('rejects a malformed 2FA code without contacting Apple', async () => {
    await expect(login('12345')).rejects.toThrow('six digits');
    expect(appleRequest).not.toHaveBeenCalled();
  });

  it('falls back to the X-Dsid header when the plist omits dsPersonId', async () => {
    vi.mocked(appleRequest).mockResolvedValueOnce(
      reply({ passwordToken: 'token', accountInfo: { address: {} } }, { 'x-dsid': ' 987654 ' }),
    );

    await expect(login()).resolves.toMatchObject({ directoryServicesIdentifier: '987654' });
  });

  it('does not repost credentials to a foreign redirect destination', async () => {
    vi.mocked(appleRequest).mockResolvedValueOnce(
      reply({}, { location: 'https://example.com/WebObjects/MZFinance.woa/wa/authenticate' }, 302),
    );

    await expect(login()).rejects.toThrow('approved Apple HTTPS endpoint');
    expect(appleRequest).toHaveBeenCalledTimes(1);
  });

  it('reports a successful HTTP response with no password token as unusable', async () => {
    vi.mocked(appleRequest).mockResolvedValueOnce(reply({ dsPersonId: '123' }));
    await expect(login()).rejects.toThrow('password token');
  });

  // Regression: a populated 403 used to be retried three times as a transient
  // failure, hiding Apple's actual credential/account error.
  it('decodes a plist 403 instead of retrying it as a transient response', async () => {
    vi.mocked(appleRequest)
      .mockResolvedValueOnce(reply({ failureType: '', customerMessage: 'Your account is disabled.' }, {}, 403))
      .mockResolvedValueOnce(accountReply());

    await expect(login()).rejects.toThrow('disabled');
    expect(appleRequest).toHaveBeenCalledTimes(1);
  });

  // Regression: HTML from Apple produced an opaque DOMParser error.
  it('reports an HTML auth response with its HTTP status and a readable snippet', async () => {
    vi.mocked(appleRequest).mockResolvedValueOnce({
      ...reply({}, {}, 200),
      body: '<html><body>Service temporarily unavailable</body></html>',
    });

    await expect(login()).rejects.toThrow('non-plist response (HTTP 200): Service temporarily unavailable');
    expect(appleRequest).toHaveBeenCalledTimes(1);
  });

  // Apple answers refused requests with an empty 301 that has no Location.
  // That is a soft rejection, not a pod redirect, so it must be replayed.
  it('retries a Location-less 3xx instead of failing with a redirect error', async () => {
    vi.mocked(appleRequest)
      .mockResolvedValueOnce({
        ...reply({}, {}, 301),
        body: '<html><head><title>301 Moved Permanently</title></head></html>',
      })
      .mockResolvedValueOnce(accountReply());
    const onRetry = vi.fn();
    const pending = authenticate('test@example.com', 'password', undefined, undefined, 'aabbccddeeff', onRetry);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toMatchObject({ passwordToken: 'token' });
    expect(appleRequest).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ status: 301, attempt: 2 }));
  });

  it('uses the SAP setup endpoints advertised by the bag', async () => {
    vi.mocked(fetchBag).mockResolvedValue({
      authURL: 'https://buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate',
      sapSetupURL: 'https://fpinit.itunes.apple.com/v1/signSapSetup/new',
      sapCertURL: 'https://s.mzstatic.com/sap/setupCertNew.plist',
    });
    vi.mocked(appleRequest).mockResolvedValueOnce(accountReply());
    vi.mocked(connectSAP).mockClear();

    await login();

    expect(connectSAP).toHaveBeenCalledWith({
      setupURL: 'https://fpinit.itunes.apple.com/v1/signSapSetup/new',
      certificateURL: 'https://s.mzstatic.com/sap/setupCertNew.plist',
    });
  });
});
