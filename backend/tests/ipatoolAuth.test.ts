import { describe, it, expect } from 'vitest';
import { interpretLoginRun, isValidSessionId, type IpatoolRunResult } from '../src/services/ipatoolAuth.js';

function run(partial: Partial<IpatoolRunResult>): IpatoolRunResult {
  return { code: 0, timedOut: false, logs: [], raw: '', ...partial };
}

describe('ipatool login result interpretation', () => {
  it('treats a 2FA prompt as codeRequired even though ipatool exits 0', () => {
    // ipatool logs the prompt and returns success; reading the exit code first
    // would report a 2FA prompt as a completed login.
    const result = interpretLoginRun(
      run({
        code: 0,
        logs: [
          {
            level: 'info',
            message: '2FA code is required; run the command again and supply a code using the `--auth-code` flag',
          },
        ],
      }),
      'user@example.com',
      'session123456',
    );

    expect(result).toEqual({ status: 'codeRequired', sessionId: 'session123456' });
  });

  it('returns the account reported by ipatool on success', () => {
    const result = interpretLoginRun(
      run({
        logs: [{ level: 'info', name: 'Jane Doe', email: 'user@example.com', success: true }],
      }),
      'fallback@example.com',
      'session123456',
    );

    expect(result).toEqual({
      status: 'ok',
      account: { email: 'user@example.com', name: 'Jane Doe', sessionId: 'session123456' },
    });
  });

  it('falls back to the requested email when the log omits it', () => {
    const result = interpretLoginRun(
      run({ logs: [{ level: 'info', name: 'Jane Doe', success: true }] }),
      'fallback@example.com',
      'session123456',
    );

    expect(result.status).toBe('ok');
    if (result.status === 'ok') expect(result.account.email).toBe('fallback@example.com');
  });

  it('reports rejected credentials as auth-failed', () => {
    const result = interpretLoginRun(
      run({ code: 1, logs: [{ level: 'error', error: 'login: invalid credentials' }] }),
      'user@example.com',
      'session123456',
    );

    expect(result).toMatchObject({ status: 'error', code: 'auth-failed' });
  });

  it('surfaces the last Apple error instead of a bare exit status', () => {
    const result = interpretLoginRun(
      run({
        code: 1,
        logs: [
          { level: 'error', error: 'something earlier' },
          { level: 'error', error: 'download Apple root: HTTP 403' },
        ],
      }),
      'user@example.com',
      'session123456',
    );

    expect(result).toMatchObject({ status: 'error', code: 'failed', message: 'download Apple root: HTTP 403' });
  });

  it('reports a timeout distinctly from an Apple rejection', () => {
    const result = interpretLoginRun(run({ code: null, timedOut: true }), 'user@example.com', 'session123456');

    expect(result).toMatchObject({ status: 'error', code: 'timeout' });
  });

  it('does not accept an exit code without a success record', () => {
    const result = interpretLoginRun(run({ code: 0, logs: [] }), 'user@example.com', 'session123456');

    expect(result).toMatchObject({ status: 'error' });
  });
});

describe('session id validation', () => {
  it('accepts generated hex ids', () => {
    expect(isValidSessionId('a'.repeat(24))).toBe(true);
  });

  it('rejects path traversal and short values', () => {
    expect(isValidSessionId('../../etc')).toBe(false);
    expect(isValidSessionId('short')).toBe(false);
    expect(isValidSessionId(undefined)).toBe(false);
  });
});
