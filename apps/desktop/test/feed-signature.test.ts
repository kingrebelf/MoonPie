/** SEC-16: signed update feeds. Keys are made here, in memory, for the test only. */
import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { feedFiles, offeredMatchesSigned, parseUpdateKeys, verifyFeedSignature, verifyOfferedUpdate, type FetchFeedText } from '../src/main/feed-signature';

const pair = () => generateKeyPairSync('ed25519');
const pemOf = (k: ReturnType<typeof pair>) => k.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const rawOf = (k: ReturnType<typeof pair>) => (k.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(12).toString('base64');
const sigOf = (k: ReturnType<typeof pair>, text: string) => sign(null, Buffer.from(text), k.privateKey).toString('base64');

const FEED = `version: 0.6.0
files:
  - url: Moon-Pie-0.6.0-linux-x64.AppImage
    sha512: AAAA
    size: 10
path: Moon-Pie-0.6.0-linux-x64.AppImage
sha512: AAAA
releaseDate: '2026-12-01T00:00:00.000Z'
`;
const OFFER = { version: '0.6.0', files: [{ url: 'Moon-Pie-0.6.0-linux-x64.AppImage', sha512: 'AAAA' }], path: 'Moon-Pie-0.6.0-linux-x64.AppImage', sha512: 'AAAA' };

describe('feed signatures', () => {
  const k = pair();
  it('reads PEM and raw base64 keys, ignores junk and private keys', () => {
    expect(parseUpdateKeys(pemOf(k))).toHaveLength(1);
    expect(parseUpdateKeys(`${rawOf(k)}, ${rawOf(pair())}`)).toHaveLength(2);
    expect(parseUpdateKeys('')).toHaveLength(0);
    expect(parseUpdateKeys('not a key')).toHaveLength(0);
    expect(parseUpdateKeys(k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())).toHaveLength(0);
  });

  it('accepts a good signature and refuses a tampered feed or another key', () => {
    const keys = parseUpdateKeys(pemOf(k));
    expect(verifyFeedSignature(FEED, sigOf(k, FEED), keys)).toBe(true);
    expect(verifyFeedSignature(FEED.replace('AAAA', 'BBBB'), sigOf(k, FEED), keys)).toBe(false);
    expect(verifyFeedSignature(FEED, sigOf(pair(), FEED), keys)).toBe(false);
    expect(verifyFeedSignature(FEED, 'garbage', keys)).toBe(false);
    // Key rotation: either trusted key will do.
    const next = pair();
    expect(verifyFeedSignature(FEED, sigOf(next, FEED), parseUpdateKeys(`${pemOf(k)}\n${rawOf(next)}`))).toBe(true);
  });

  it('reads files and checksums, and compares them with what the updater offers', () => {
    expect(feedFiles(FEED)).toMatchObject({ version: '0.6.0', files: [{ url: 'Moon-Pie-0.6.0-linux-x64.AppImage', sha512: 'AAAA' }], sha512: 'AAAA' });
    expect(offeredMatchesSigned(FEED, OFFER)).toBeNull();
    expect(offeredMatchesSigned(FEED, { ...OFFER, version: '0.6.1' })).toMatch(/0\.6\.1/);
    expect(offeredMatchesSigned(FEED, { ...OFFER, files: [{ url: OFFER.files[0]!.url, sha512: 'EVIL' }] })).toMatch(/checksum/);
    expect(offeredMatchesSigned(FEED, { ...OFFER, files: [...OFFER.files, { url: 'other.exe', sha512: 'X' }] })).toMatch(/other\.exe/);
  });

  it('verifyOfferedUpdate: missing .sig, bad signature, mismatch, good', async () => {
    const keys = parseUpdateKeys(pemOf(k));
    const site = (files: Record<string, string>): FetchFeedText => async (url) => (url in files ? { status: 200, text: files[url]! } : { status: 404, text: '' });
    const url = 'https://srv.example/downloads/latest-linux.yml';
    expect(await verifyOfferedUpdate(url, OFFER, keys, site({ [url]: FEED }))).toMatchObject({ ok: false, missing: true });
    expect(await verifyOfferedUpdate(url, OFFER, keys, site({ [url]: FEED, [`${url}.sig`]: sigOf(pair(), FEED) }))).toMatchObject({ ok: false, missing: false });
    expect(await verifyOfferedUpdate(url, { ...OFFER, version: '0.7.0' }, keys, site({ [url]: FEED, [`${url}.sig`]: sigOf(k, FEED) }))).toMatchObject({ ok: false });
    expect(await verifyOfferedUpdate(url, OFFER, keys, site({ [url]: FEED, [`${url}.sig`]: sigOf(k, FEED) }))).toEqual({ ok: true });
    expect(await verifyOfferedUpdate(url, OFFER, [], site({}))).toMatchObject({ ok: false });
    expect(await verifyOfferedUpdate(url, OFFER, keys, async () => { throw new Error('offline'); })).toMatchObject({ ok: false, reason: expect.stringMatching(/offline/) });
  });
});

// ---------------------------------------------------------------- the updater with a signed server feed

const updater = {
  autoDownload: true,
  autoInstallOnAppQuit: true,
  allowPrerelease: false,
  allowDowngrade: false,
  logger: null as unknown,
  on: vi.fn(),
  setFeedURL: vi.fn(),
  checkForUpdates: vi.fn(async () => ({ updateInfo: { ...OFFER, releaseNotes: null }, isUpdateAvailable: true })),
  downloadUpdate: vi.fn(async () => []),
  quitAndInstall: vi.fn(),
};
vi.mock('electron', () => ({ app: { getVersion: () => '0.5.2', isPackaged: true } }));
vi.mock('electron-updater', () => ({ autoUpdater: updater }));
const { Updater } = await import('../src/main/updater');

function makeUpdater(updatePublicKey: string, site: Record<string, string>) {
  const ctx = {
    settings: { value: { updates: { source: 'server', autoDownload: true, channel: 'stable', skipVersion: null } }, update: () => {} },
    emit: () => {},
    log: () => {},
  };
  const servers = { get: () => ({ url: 'https://srv.example', updateUrl: null }) };
  const fetchText: FetchFeedText = async (url) => (url in site ? { status: 200, text: site[url]! } : { status: 404, text: '' });
  return new Updater(ctx as never, servers as never, { runningAgents: () => 0, prepareQuit: async () => {} }, { updatePublicKey, fetchText });
}

describe('Updater and the signed feed (SEC-16)', () => {
  const k = pair();
  const yml = 'https://srv.example/downloads/latest-linux.yml';
  const platform = process.platform;
  beforeEach(() => {
    process.env.APPIMAGE = '/tmp/Moon-Pie.AppImage';
    Object.defineProperty(process, 'platform', { value: 'linux' });
    updater.downloadUpdate.mockClear();
  });
  afterEach(() => {
    delete process.env.APPIMAGE;
    Object.defineProperty(process, 'platform', { value: platform });
  });
  const arch = process.arch === 'x64' ? '' : `-${process.arch}`;
  const ymlUrl = arch ? yml.replace('latest-linux.yml', `latest-linux${arch}.yml`) : yml;

  it('a server feed with a bad signature ends in error and never downloads', async () => {
    const u = makeUpdater(pemOf(k), { [ymlUrl]: FEED, [`${ymlUrl}.sig`]: sigOf(pair(), FEED) });
    const status = await u.check();
    expect(status.state).toBe('error');
    expect(status.error).toMatch(/signature/);
    await u.download();
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
  });

  it('a missing signature is refused too when the app has a key', async () => {
    const u = makeUpdater(pemOf(k), { [ymlUrl]: FEED });
    expect((await u.check()).state).toBe('error');
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
  });

  it('a correctly signed server feed downloads in the background', async () => {
    const u = makeUpdater(pemOf(k), { [ymlUrl]: FEED, [`${ymlUrl}.sig`]: sigOf(k, FEED) });
    expect((await u.check()).state).toMatch(/available|downloading/);
    expect(updater.downloadUpdate).toHaveBeenCalledOnce();
  });

  it('without a key, a server feed is offered but never downloaded or installed unattended', async () => {
    const u = makeUpdater('', { [ymlUrl]: FEED });
    expect((await u.check()).state).toBe('available');
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
    await u.download();
    expect(updater.downloadUpdate).toHaveBeenCalledOnce();
  });
});
