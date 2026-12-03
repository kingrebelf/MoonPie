// Renders every icon the app and its installers need from brand/moonpie-mark.svg (48 px and smaller from the small
// and tiny marks in packages/ui/src/brand, which drop the glow and the circuit traces so the pie stays legible):
//   build/icons/NxN.png   Linux icon set for electron-builder
//   build/icon.png        1024 px master
//   build/icon.ico        Windows icon (PNG-compressed entries 16..256)
//   build/icon.icns       macOS icon (PNG entries 16..1024, normal and @2x)
//   resources/icons/*     icons loaded at run time (window, notifications, tray)
import { Resvg } from '@resvg/resvg-js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const svg = await readFile(resolve(root, '../../brand/moonpie-mark.svg'), 'utf8');
const small = await readFile(resolve(root, '../../packages/ui/src/brand/moonpie-mark-small.svg'), 'utf8');
const tiny = await readFile(resolve(root, '../../packages/ui/src/brand/moonpie-mark-tiny.svg'), 'utf8');

function render(size) {
  const source = size <= 16 ? tiny : size <= 48 ? small : svg;
  return new Resvg(source, { fitTo: { mode: 'width', value: size }, background: 'rgba(0,0,0,0)' }).render().asPng();
}

/** ICO container whose entries are PNG files (supported since Windows Vista). */
export function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + dir.length;
  entries.forEach(({ size, png }, i) => {
    const o = i * 16;
    dir.writeUInt8(size >= 256 ? 0 : size, o); // width (0 = 256)
    dir.writeUInt8(size >= 256 ? 0 : size, o + 1); // height
    dir.writeUInt8(0, o + 2); // palette
    dir.writeUInt8(0, o + 3); // reserved
    dir.writeUInt16LE(1, o + 4); // colour planes
    dir.writeUInt16LE(32, o + 6); // bits per pixel
    dir.writeUInt32LE(png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += png.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

/**
 * ICNS container: "icns" + total length, then one chunk per image (4-byte type, length including the 8-byte chunk
 * header, PNG data). All lengths are big-endian. The types below take PNG data on macOS 10.7 and later.
 */
export const ICNS_TYPES = [
  ['icp4', 16], ['icp5', 32], ['icp6', 64], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024],
  ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512],
];
export function buildIcns(chunks) {
  const parts = chunks.map(({ type, png }) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([head, png]);
  });
  const header = Buffer.alloc(8);
  header.write('icns', 0, 'ascii');
  header.writeUInt32BE(8 + parts.reduce((n, p) => n + p.length, 0), 4);
  return Buffer.concat([header, ...parts]);
}

const LINUX = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const ICO = [16, 24, 32, 48, 64, 128, 256];
const RUNTIME = { 'icon-32.png': 32, 'icon-128.png': 128, 'icon-256.png': 256, 'tray-24.png': 24, 'tray-32.png': 32 };

await mkdir(resolve(root, 'build/icons'), { recursive: true });
await mkdir(resolve(root, 'resources/icons'), { recursive: true });

const cache = new Map();
const png = (size) => cache.get(size) ?? cache.set(size, render(size)).get(size);

for (const size of LINUX) await writeFile(resolve(root, `build/icons/${size}x${size}.png`), png(size));
await writeFile(resolve(root, 'build/icon.png'), png(1024));
const ico = buildIco(ICO.map((size) => ({ size, png: png(size) })));
await writeFile(resolve(root, 'build/icon.ico'), ico);
const icns = buildIcns(ICNS_TYPES.map(([type, size]) => ({ type, png: png(size) })));
await writeFile(resolve(root, 'build/icon.icns'), icns);
for (const [name, size] of Object.entries(RUNTIME)) await writeFile(resolve(root, 'resources/icons', name), png(size));

// Read the ICO back to make sure the directory is consistent.
const count = ico.readUInt16LE(4);
for (let i = 0; i < count; i++) {
  const o = 6 + i * 16;
  const len = ico.readUInt32LE(o + 8);
  const off = ico.readUInt32LE(o + 12);
  if (ico.subarray(off, off + 8).toString('hex') !== '89504e470d0a1a0a' || off + len > ico.length) throw new Error(`icon.ico entry ${i} is broken`);
}
// And the ICNS: chunk lengths must add up to the header's total, and each chunk must hold a PNG.
let at = 8;
let chunks = 0;
while (at < icns.length) {
  const len = icns.readUInt32BE(at + 4);
  if (len < 16 || icns.subarray(at + 8, at + 16).toString('hex') !== '89504e470d0a1a0a') throw new Error(`icon.icns chunk at ${at} is broken`);
  at += len;
  chunks++;
}
if (at !== icns.readUInt32BE(4) || at !== icns.length) throw new Error('icon.icns length does not add up');
console.log(`icons: ${LINUX.length} PNG sizes, icon.ico with ${count} entries (${ico.length} bytes), icon.icns with ${chunks} entries (${icns.length} bytes), ${Object.keys(RUNTIME).length} runtime icons`);
