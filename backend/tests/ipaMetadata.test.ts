import { afterAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import AdmZip from 'adm-zip';
import bplistCreator from 'bplist-creator';
import plist from 'plist';
import { readIpaMetadata } from '../src/services/ipaMetadata.js';

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asspp-ipa-'));

afterAll(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

function makeIpa(name: string, infoPlist: Buffer): string {
  const file = path.join(workDir, `${name}.ipa`);
  const zip = new AdmZip();
  zip.addFile('Payload/Demo.app/Info.plist', infoPlist);
  zip.addFile('Payload/Demo.app/Demo', Buffer.from('binary'));
  zip.writeZip(file);
  return file;
}

describe('reading the version out of an IPA', () => {
  it('reads CFBundleShortVersionString from an XML Info.plist', () => {
    const file = makeIpa(
      'xml',
      Buffer.from(
        plist.build({
          CFBundleIdentifier: 'com.example.demo',
          CFBundleShortVersionString: '3.4.0',
          CFBundleVersion: '3.4.0.6',
        }),
      ),
    );

    expect(readIpaMetadata(file)).toEqual({
      version: '3.4.0',
      build: '3.4.0.6',
      bundleId: 'com.example.demo',
    });
  });

  it('reads a binary Info.plist, which is what App Store builds ship', () => {
    const file = makeIpa(
      'binary',
      bplistCreator({
        CFBundleIdentifier: 'com.example.demo',
        CFBundleShortVersionString: '5.3.3',
        CFBundleVersion: '5.3.3.3',
      }),
    );

    expect(readIpaMetadata(file)?.version).toBe('5.3.3');
  });

  it('returns null when the archive has no Payload/*.app/Info.plist', () => {
    const file = path.join(workDir, 'empty.ipa');
    const zip = new AdmZip();
    zip.addFile('readme.txt', Buffer.from('not an app'));
    zip.writeZip(file);

    expect(readIpaMetadata(file)).toBeNull();
  });

  it('returns null instead of throwing on a truncated file', () => {
    const file = path.join(workDir, 'broken.ipa');
    fs.writeFileSync(file, Buffer.from('PK\u0003\u0004 not really a zip'));

    expect(readIpaMetadata(file)).toBeNull();
    expect(readIpaMetadata(path.join(workDir, 'missing.ipa'))).toBeNull();
  });
});
