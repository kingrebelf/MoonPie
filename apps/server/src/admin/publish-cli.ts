import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openCore } from '../app.js';
import { errorMessage } from '../util/misc.js';
import { DownloadPublisher, publishKind } from './publish.js';

/**
 * `moonpie-server publish-desktop --dir <folder> [--keep N]`: publish the desktop release files found in a folder (a
 * local build, or files copied from elsewhere) into `web.downloads_dir`, with the same rules as the HTTP route:
 * release names only, atomic replace, SHA256SUMS merged, the newest N versions kept. Installers go first, then the
 * blockmaps and the latest*.yml (so a feed never names a file that is not there yet), then their .sig signatures,
 * the folder's SHA256SUMS last.
 */
export async function publishDesktop(home: string | undefined, dir: string | undefined, keepRaw: string | undefined, out: (line: string) => void = (l) => void process.stdout.write(`${l}\n`)): Promise<number> {
  if (!dir) throw new Error('--dir <folder> is required');
  const source = resolve(dir);
  if (!existsSync(source) || !statSync(source).isDirectory()) throw new Error(`${source} is not a folder`);
  const keep = keepRaw === undefined ? 2 : Number(keepRaw);
  if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep takes a whole number, 1 or more');
  const core = openCore(home);
  try {
    const target = core.config.value.web.downloads_dir;
    if (!target) throw new Error('web.downloads_dir is not set in config.json: set it to the folder the server publishes (for example <MOONPIE_HOME>/downloads/desktop) and restart the server');
    const publisher = new DownloadPublisher(resolve(target));
    // A feed's signature goes right after the feed (publishing a feed drops the old signature).
    const order = (name: string): number => (name === 'SHA256SUMS' ? 4 : publishKind(name) === 'feedsig' ? 3 : publishKind(name) === 'feed' ? 2 : name.endsWith('.blockmap') ? 1 : 0);
    const names = readdirSync(source).filter((name) => publishKind(name) !== null && statSync(join(source, name)).isFile()).sort((a, b) => order(a) - order(b) || a.localeCompare(b));
    if (names.length === 0) throw new Error(`no release files in ${source} (Moon-Pie-<version>-<os>-<arch>.<ext>, latest*.yml, SHA256SUMS)`);
    const skipped = readdirSync(source).filter((name) => publishKind(name) === null && statSync(join(source, name)).isFile());
    let removed: string[] = [];
    for (const name of names) {
      const result = await publisher.publishFile(join(source, name), name, keep);
      removed = removed.concat(result.removed);
      out(`published ${name}  ${statSync(join(source, name)).size} bytes  sha256 ${result.sha256}`);
    }
    if (skipped.length > 0) out(`not release files, left out: ${skipped.join(', ')}`);
    if (removed.length > 0) out(`older versions removed (keeping ${keep}): ${removed.join(', ')}`);
    core.audit.record({ action: 'cli.publish_desktop', actor: 'system', target: resolve(target), detail: { files: names, removed, keep } });
    out(`done: ${names.length} file(s) in ${resolve(target)}, served at /downloads/<name>`);
    return 0;
  } catch (error) {
    throw new Error(errorMessage(error));
  } finally {
    core.db.close();
  }
}
