import { useTranslation } from 'react-i18next';
import { useAccounts } from './useAccounts';
import { useToastStore } from '../store/toast';
import { useDownloadsStore } from '../store/downloads';
import { getDownloadInfo } from '../apple/download';
import { purchaseApp } from '../apple/purchase';
import { authenticate } from '../apple/authenticate';
import { apiPost, apiGet } from '../api/client';
import { getAuthMethodCached } from '../api/auth';
import { accountHash, isServerAccount } from '../utils/account';
import { getErrorMessage } from '../utils/error';
import { getAccountContext } from '../utils/toast';
import type { Account, Software } from '../types';

/**
 * Shared hook for download & purchase actions.
 * Eliminates the duplicated flow across ProductDetail, VersionHistory, and AddDownload.
 */
export function useDownloadAction() {
  const { updateAccount } = useAccounts();
  const addToast = useToastStore((s) => s.addToast);
  const fetchTasks = useDownloadsStore((s) => s.fetchTasks);
  const { t } = useTranslation();

  async function startDownload(account: Account, app: Software, versionId?: string) {
    const ctx = getAccountContext(account, t);
    const appName = app.name;

    // A browser-mode account cannot download while the server is running
    // ipatool: Apple rejects the browser request with "license required" even
    // for owned apps. Say so instead of failing downstream with that message.
    if (!isServerAccount(account)) {
      const method = await getAuthMethodCached();
      if (method.method === 'ipatool') {
        throw new Error(t('errors.auth.legacyBrowserAccount'));
      }
    }

    try {
      const settings = await apiGet<{ maxDownloadMB: number }>('/api/settings');
      if (settings.maxDownloadMB > 0 && app.fileSizeBytes) {
        const sizeMB = parseInt(app.fileSizeBytes, 10) / (1024 * 1024);
        if (sizeMB > settings.maxDownloadMB) {
          addToast(
            t('toast.downloadLimit.message', {
              appName,
              size: sizeMB.toFixed(2),
              limit: settings.maxDownloadMB,
            }),
            'error',
            t('toast.title.downloadLimit'),
          );
          return;
        }
      }
    } catch {
      // Settings fetch failed — backend will still enforce the limit
    }

    const hash = await accountHash(account);

    // Server session: Apple's buy/download endpoints need the same device
    // proving the browser cannot produce, so the whole flow runs on the server.
    // ipatool also acquires the license here, so no separate purchase step.
    if (isServerAccount(account)) {
      if (!account.sessionId) {
        throw new Error(t('errors.auth.serverSessionMissing'));
      }
      await apiPost('/api/server/downloads', {
        software: app,
        accountHash: hash,
        sessionId: account.sessionId,
        versionId,
      });
      fetchTasks();
      addToast(t('toast.msg', { appName, ...ctx }), 'info', t('toast.title.downloadStarted'));
      return;
    }

    const { output, updatedCookies } = await getDownloadInfo(account, app, versionId);
    await updateAccount({ ...account, cookies: updatedCookies });

    await apiPost('/api/downloads', {
      software: { ...app, version: output.bundleShortVersionString },
      accountHash: hash,
      downloadURL: output.downloadURL,
      sinfs: output.sinfs,
      iTunesMetadata: output.iTunesMetadata,
    });

    fetchTasks();

    addToast(t('toast.msg', { appName, ...ctx }), 'info', t('toast.title.downloadStarted'));
  }

  async function acquireLicense(account: Account, app: Software) {
    // Server sessions buy the license inside the download call; there is no
    // browser-side token to renew and nothing to acquire separately.
    if (isServerAccount(account)) return;

    const ctx = getAccountContext(account, t);
    const appName = app.name;

    // Silently renew the password token before purchasing.
    // This prevents "token expired" (2034/2042) errors that would
    // otherwise require the user to manually re-authenticate.
    let currentAccount = account;
    try {
      const renewed = await authenticate(
        account.email,
        account.password,
        undefined,
        account.cookies,
        account.deviceIdentifier,
      );
      await updateAccount(renewed);
      currentAccount = renewed;
    } catch {
      // Ignore — proceed with existing token
    }

    const result = await purchaseApp(currentAccount, app);
    await updateAccount({ ...currentAccount, cookies: result.updatedCookies });

    addToast(
      t('toast.msg', { appName, ...ctx }),
      'success',
      result.alreadyOwned ? t('toast.title.licenseOwned') : t('toast.title.licenseSuccess'),
    );
  }

  function toastDownloadError(account: Account, app: Software, error: unknown) {
    const ctx = getAccountContext(account, t);
    addToast(
      t('toast.msgFailed', {
        appName: app.name,
        ...ctx,
        error: getErrorMessage(error, t('toast.title.downloadFailed')),
      }),
      'error',
      t('toast.title.downloadFailed'),
    );
  }

  function toastLicenseError(account: Account, app: Software, error: unknown) {
    const ctx = getAccountContext(account, t);
    addToast(
      t('toast.msgFailed', {
        appName: app.name,
        ...ctx,
        error: getErrorMessage(error, t('toast.title.licenseFailed')),
      }),
      'error',
      t('toast.title.licenseFailed'),
    );
  }

  return {
    startDownload,
    acquireLicense,
    toastDownloadError,
    toastLicenseError,
  };
}
