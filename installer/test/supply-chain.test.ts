// SEC-32: what the installer downloads, clones and pip-installs is pinned to one exact thing.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLOUDFLARED } from '../src/steps/network.js';

const REPO = new URL('../../', import.meta.url).pathname;
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** Every object below `value` that has `key`, with its JSON path. */
function withKey(value: unknown, key: string, path = ''): { path: string; item: Record<string, unknown> }[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => withKey(item, key, `${path}[${index}]`));
  if (!value || typeof value !== 'object') return [];
  const item = value as Record<string, unknown>;
  return [...(key in item ? [{ path, item }] : []), ...Object.entries(item).flatMap(([name, child]) => withKey(child, key, `${path}/${name}`))];
}

const catalog = (name: string): unknown => JSON.parse(readFileSync(join(REPO, 'installer', 'catalog', name), 'utf8'));

describe('catalog lint', () => {
  it('every git source names a full 40-hex commit', () => {
    const sources = withKey(catalog('generators.json'), 'git');
    expect(sources.length).toBeGreaterThan(0);
    for (const { path, item } of sources) expect(String(item.commit), `${path} (${String(item.git)})`).toMatch(HEX40);
  });

  it('every downloaded model file names a revision and a sha256', () => {
    for (const name of ['llm.json', 'generators.json']) {
      for (const { path, item } of withKey(catalog(name), 'file')) {
        const file = item.file as Record<string, unknown> | string;
        if (typeof file !== 'object' || file === null) continue;
        expect(String(file.sha256), `${name}${path}`).toMatch(HEX64);
        if ('repo' in file) expect(String(file.revision), `${name}${path}`).toMatch(HEX40);
      }
    }
  });

  it('cloudflared is pinned by version and by a sha256 per architecture', () => {
    expect(CLOUDFLARED.version).toMatch(/^\d{4}\.\d{1,2}\.\d+$/);
    expect(Object.keys(CLOUDFLARED.assets).sort()).toEqual(['arm', 'arm64', 'x64']);
    for (const asset of Object.values(CLOUDFLARED.assets)) expect(asset.sha256).toMatch(HEX64);
  });

  it('install.sh builds llama.cpp from a commit and installs JavaScript packages with npm ci', () => {
    const script = readFileSync(join(REPO, 'install.sh'), 'utf8');
    expect(/LLAMA_CPP_REF="\$\{LLAMA_CPP_REF:-([0-9a-f]+)\}"/.exec(script)?.[1]).toMatch(HEX40);
    expect(script).not.toMatch(/\bnpm install\b/);
    expect(script).toMatch(/\bnpm ci\b/);
  });

  it('install.sh pins every download it installs by version and sha256, and pipes nothing into a shell', () => {
    const script = readFileSync(join(REPO, 'install.sh'), 'utf8');
    expect(/^NODE_VERSION=(\S+)$/m.exec(script)?.[1]).toMatch(/^22\.\d+\.\d+$/);
    for (const arch of ['x64', 'arm64']) expect(new RegExp(`^NODE_SHA256_${arch}=(\\S+)$`, 'm').exec(script)?.[1], arch).toMatch(HEX64);
    // The prebuilt llama.cpp is the release of the same tag as the source build's pinned commit.
    expect(/^LLAMA_BIN_TAG=(b\d+)$/m.exec(script)?.[1]).toBe(/LLAMA_CPP_REF="[^"]*" # tag (b\d+)/.exec(script)?.[1]);
    for (const variant of ['ubuntu_x64', 'ubuntu_vulkan_x64', 'ubuntu_arm64']) expect(new RegExp(`^LLAMA_BIN_SHA256_${variant}=(\\S+)$`, 'm').exec(script)?.[1], variant).toMatch(HEX64);
    expect(script).not.toMatch(/\|\s*(ba|z)?sh\b/);
  });
});

/**
 * One requirement line is acceptable when it names exactly one artefact:
 *   name==version                                         (PyPI or the PyTorch index; local versions such as +cu128)
 *   name @ git+https://...@<40 hex>                       (a commit)
 *   name @ https://...#sha256=<64 hex>                    (a wheel with its hash)
 *   [-e] [name @ ]file://${MOONPIE_RUNTIME}/...           (a local build from a checkout the catalog pins)
 *   --extra-index-url https://download.pytorch.org/whl/<cuda>   (only in uv environments: uv's default
 *       first-index strategy takes a package from the first index that has it, so PyPI cannot shadow the PyTorch
 *       index, and every torch line carries the index's local version)
 * Anything else (a bare name, >=, a file:///home/... path someone else can create) fails.
 */
export function requirementProblem(line: string): string | null {
  const text = line.replace(/\s+#.*$/, '').trim();
  if (!text || text.startsWith('#')) return null;
  if (/^[A-Za-z0-9_.-]+(\[[A-Za-z0-9_,.-]+\])?==[A-Za-z0-9_.+!-]+$/.test(text)) return null;
  if (/^[A-Za-z0-9_.-]+ @ git\+https:\/\/\S+@[0-9a-f]{40}$/.test(text)) return null;
  if (/^[A-Za-z0-9_.-]+ @ https:\/\/\S+#sha256=[0-9a-f]{64}$/.test(text)) return null;
  if (/^(-e |[A-Za-z0-9_.-]+ @ )file:\/\/\$\{MOONPIE_[A-Z_]+\}\/\S+$/.test(text)) return null;
  if (/^--extra-index-url https:\/\/download\.pytorch\.org\/whl\/cu\d+$/.test(text)) return null;
  return `not pinned to one artefact: ${text}`;
}

describe('requirements lint', () => {
  const files = readdirSync(join(REPO, 'workers'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => readdirSync(join(REPO, 'workers', entry.name)).filter((name) => /^requirements.*\.txt$/.test(name)).map((name) => join('workers', entry.name, name)));

  it('finds the requirements files', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it('every line of every requirements file is pinned', () => {
    const problems = files.flatMap((file) => {
      const text = readFileSync(join(REPO, file), 'utf8');
      const uv = /\buv (venv|pip)\b/.test(text);
      return text.split('\n').flatMap((line, index) => {
        const problem = requirementProblem(line) ?? (line.startsWith('--extra-index-url') && !uv ? 'an extra index outside a uv environment (pip merges indexes)' : null);
        return problem ? [`${file}:${index + 1}: ${problem}`] : [];
      });
    });
    expect(problems).toEqual([]);
  });

  it('the lint itself refuses what SEC-32 found', () => {
    expect(requirementProblem('safetensors')).not.toBeNull();
    expect(requirementProblem('tokenizers>=0.20.3')).not.toBeNull();
    expect(requirementProblem('packaging @ file:///home/conda/feedstock_root/build_artifacts/bld/x/work')).not.toBeNull();
    expect(requirementProblem('moge @ git+https://github.com/microsoft/MoGe.git@74fbce05')).not.toBeNull();
    expect(requirementProblem('--extra-index-url https://example.org/simple')).not.toBeNull();
    expect(requirementProblem('torch==2.9.1+cu128')).toBeNull();
    expect(requirementProblem('setuptools==80.9.0  # below 81')).toBeNull();
  });
});
