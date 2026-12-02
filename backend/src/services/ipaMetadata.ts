import AdmZip from 'adm-zip';
import bplistParser from 'bplist-parser';
import plist from 'plist';

/**
 * Reads the version an IPA actually contains.
 *
 * Why this exists: the UI knows the *latest* App Store version, so a historical
 * download used to be stored under the newest version number even when the
 * package was an older release. The package itself is the source of truth, and
 * its Info.plist is what iOS reports after installation.
 */
export interface IpaMetadata {
  /** CFBundleShortVersionString — what users call "the version" (3.4.0). */
  version: string;
  /** CFBundleVersion — the build number (3.4.0.6). */
  build: string;
  bundleId: string;
}

function parseInfoPlist(data: Buffer): Record<string, unknown> {
  // Info.plist is normally a binary plist, but some apps ship XML.
  if (data.subarray(0, 6).toString('latin1') === 'bplist') {
    return bplistParser.parseBuffer<Record<string, unknown>>(data)[0];
  }
  return plist.parse(data.toString('utf8')) as unknown as Record<string, unknown>;
}

export function readIpaMetadata(filePath: string): IpaMetadata | null {
  try {
    const zip = new AdmZip(filePath);
    const entry = zip
      .getEntries()
      .find((candidate) => /^Payload\/[^/]+\.app\/Info\.plist$/i.test(candidate.entryName));
    if (!entry) return null;

    const info = parseInfoPlist(entry.getData());
    const version = typeof info.CFBundleShortVersionString === 'string' ? info.CFBundleShortVersionString : '';
    if (!version) return null;

    return {
      version,
      build: typeof info.CFBundleVersion === 'string' ? info.CFBundleVersion : '',
      bundleId: typeof info.CFBundleIdentifier === 'string' ? info.CFBundleIdentifier : '',
    };
  } catch {
    // A truncated or protected archive must never break the download flow.
    return null;
  }
}
