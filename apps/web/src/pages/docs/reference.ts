/**
 * Turns `docs/API.md` (bundled at build time) into the sections the Docs page shows, and holds the two things the
 * page adds to it: the models-and-licences table and the list of legacy studio docs. Pure, so it is easy to test.
 */

export interface DocsSection {
  /** URL-safe id, the GitHub-style slug of the title (`auth-users-and-keys`). */
  id: string;
  title: string;
  /** Markdown of the section. Its sub-headings are `##` and `###`. */
  markdown: string;
}

/** GitHub-style heading slug: lower case, punctuation dropped, spaces to dashes. In-page links of the file use it. */
export const slug = (s: string): string =>
  s.toLowerCase().replace(/`/g, '').replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-').replace(/-+/g, '-') || 'section';

export interface ReferenceOptions {
  /** Origin the page is served from. Replaces the example base URL and `{{base_url}}`-style placeholders. */
  origin: string;
}

const PLACEHOLDER = /\{\{\s*(base_url|origin|server_url|moonpie_url)\s*\}\}/gi;

/** Put the real origin where the file uses a placeholder or sets the example `MOONPIE_URL`. */
export function fillPlaceholders(md: string, origin: string): string {
  if (!origin) return md;
  return md.replace(PLACEHOLDER, origin).replace(/^(\s*export\s+MOONPIE_URL=)(["']?)https?:\/\/[^\s"']+\2/gm, `$1$2${origin}$2`);
}

/**
 * Split the reference at its `##` headings. The text before the first one becomes "Overview" (its hand-written
 * contents list is dropped: the page draws its own). Inside a section `###` becomes `##` and `####` becomes `###`.
 * Headings inside code fences are left alone. Tolerates any content: a file with no `##` is one section.
 */
export function splitReference(md: string, opts: ReferenceOptions): DocsSection[] {
  const lines = fillPlaceholders(md.replace(/\r\n?/g, '\n'), opts.origin).split('\n');
  const sections: { title: string; lines: string[] }[] = [];
  let current: { title: string; lines: string[] } = { title: 'Overview', lines: [] };
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const h = fenced ? null : /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (!h) {
      current.lines.push(line);
      continue;
    }
    const level = (h[1] ?? '').length;
    if (level === 1) continue; // the document title: the page has its own
    if (level === 2) {
      sections.push(current);
      current = { title: (h[2] ?? '').replace(/`/g, ''), lines: [] };
    } else current.lines.push(`${'#'.repeat(level - 1)} ${h[2] ?? ''}`);
  }
  sections.push(current);

  const used = new Set<string>();
  const out: DocsSection[] = [];
  for (const s of sections) {
    let markdown = s.lines.join('\n').trim();
    if (s.title === 'Overview') markdown = markdown.replace(/(^|\n)Contents:\s*\n(?:\s*\n)*(?:[ \t]*[-*] .*(?:\n|$))+/, '$1').trim();
    if (!markdown) continue;
    let id = slug(s.title);
    for (let n = 2; used.has(id); n += 1) id = `${slug(s.title)}-${n}`;
    used.add(id);
    out.push({ id, title: s.title, markdown });
  }
  return out;
}

// ---------------------------------------------------------------- models and licences

export interface LicenceRow {
  /** Worker directory under `workers/` whose `manifest.json` states the licence. */
  worker: string;
  models: string;
  use: string;
  /** The `license` field of the manifest, word for word. */
  licence: string;
}

/**
 * Licences of the generator models, copied from the `license` field of each worker manifest (the server has no
 * route that lists them). `test/docs/reference.test.ts` fails when a manifest and this table disagree.
 */
export const LICENCES: readonly LicenceRow[] = [
  { worker: 'image', models: 'FLUX.2 Klein 4B', use: 'Images', licence: 'Apache-2.0' },
  { worker: 'image-sdcpp', models: 'FLUX.2 Klein 4B (Q4_0 GGUF) with Qwen3-4B as the text encoder, run by stable-diffusion.cpp (MIT)', use: 'Images on AMD, Intel and small NVIDIA cards (Vulkan, ROCm or CUDA)', licence: 'Apache-2.0' },
  { worker: 'image-zimage', models: 'Z-Image-Turbo (Tongyi-MAI, 6B), optional second picture model', use: 'Images with clearer text; slower than Klein, no editing', licence: 'Apache-2.0' },
  { worker: 'image-upscale', models: 'Real-ESRGAN x4plus and x2plus (Xintao Wang et al.), optional', use: 'Upscale a finished picture 2x to 8x (up to 8192 px)', licence: 'BSD-3-Clause' },
  { worker: 'cutout', models: 'BiRefNet; for Recast also DWPose-L and YOLOX-L (Apache-2.0)', use: 'Background removal; the person mask and pose pictures of a recast', licence: 'MIT' },
  {
    worker: '3d', models: 'TRELLIS.2, Pixal3D', use: '3D assets',
    licence: 'MIT (TRELLIS.2 code and weights, CuMesh, FlexGEMM, o_voxel without its nvdiffrast post-process, BiRefNet); DINOv3 weights under the DINOv3 License; Pixal3D under its own licence (see src/Pixal3D/LICENSE)',
  },
  { worker: 'sound', models: 'MOSS-SoundEffect v2.0', use: 'Sound effects', licence: 'Apache-2.0' },
  { worker: 'sound-sa3', models: 'Stable Audio 3 Small SFX', use: 'Sound effects', licence: 'Stability AI Community License + Gemma Terms' },
  { worker: 'music-ace', models: 'ACE-Step 1.5 XL', use: 'Songs (commercial use allowed)', licence: 'MIT' },
  { worker: 'music-levo', models: 'LeVo 2 (SongGeneration v2)', use: 'Songs (personal, research and education use only)', licence: 'Tencent SongGeneration licence (non-commercial)' },
  { worker: 'music-voice', models: 'Seed-VC (singing, 44.1 kHz), with Whisper-small and CAM++ (Apache-2.0), BigVGAN v2, RMVPE and Demucs htdemucs_ft (MIT)', use: 'Singing a song again in a library voice (the new song keeps the first song\'s licence; Seed-VC runs as a separate process), and splitting any song or upload into vocals and backing track (Demucs only)', licence: 'GPL-3.0' },
  { worker: 'video', models: 'Wan 2.2 VACE-Fun A14B', use: 'Video, and Recast (a video made again with another character)', licence: 'Apache-2.0' },
  { worker: 'render', models: 'Blender 4.2 LTS with Cycles (run as an external program, not a model)', use: 'Render: Blender scenes rendered on one or more GPUs', licence: 'MIT (own code); Blender 4.2 (GPL, run as an external program)' },
  { worker: 'video-animate', models: 'Wan 2.2 Animate 14B', use: 'Recast, as a second engine (prepared; off unless `generators.recast.engine` is `animate`)', licence: 'Apache-2.0' },
  { worker: 'avatar-video', models: 'LatentSync 1.6, InfiniteTalk on Wan 2.1 I2V 14B (lightx2v LoRA), GFPGAN 1.4, Real-ESRGAN x2plus, BiRefNet', use: 'Avatar studio: talking videos of a person from their footage, and their lip-sync training (instant and trained modes use the InsightFace buffalo_l face detector: non-commercial)', licence: 'Apache-2.0 (LatentSync, InfiniteTalk, Wan 2.1, GFPGAN) + BSD-3 (Real-ESRGAN) + MIT (BiRefNet); InsightFace buffalo_l face detector (used by LatentSync): non-commercial research licence' },
  { worker: 'avatar-prep', models: 'MediaPipe Face Mesh and Hands (bundled)', use: 'Avatar studio: footage quality checks and preparation (CPU)', licence: 'Apache-2.0 (own code); OpenCV (Apache-2.0), MediaPipe (Apache-2.0), ffmpeg (LGPL/GPL, an external program)' },
  { worker: 'train', models: 'Unsloth, TRL, PEFT (your chosen base model)', use: 'Training (trained weights keep the base model\'s licence)', licence: 'Apache-2.0' },
  { worker: 'voice', models: 'Kokoro-82M, Chatterbox (and Multilingual), faster-whisper', use: 'Speech', licence: 'Kokoro-82M: Apache-2.0; Chatterbox: MIT; faster-whisper: MIT; whisper-large-v3-turbo weights: MIT' },
  { worker: 'openjev', models: 'OpenJev with Laya 1.0 (421M encoder)', use: 'Decisions (always-on service)', licence: 'Apache-2.0 (OpenJev; Laya weights convaiinnovations/laya-typed-decisions)' },
  { worker: 'voice-cosyvoice', models: 'Fun-CosyVoice 3 (0.5B)', use: 'Speech (style instruction, cloning)', licence: "Apache-2.0 (code: FunAudioLLM/CosyVoice; weights: FunAudioLLM/Fun-CosyVoice3-0.5B-2512, including the CosyVoice-BlankEN Qwen2.5-0.5B-derived tokenizer files)" },
  { worker: 'voice-indextts', models: 'IndexTTS-2', use: 'Speech (explicit emotions, cloning)', licence: "bilibili Model Use License Agreement (code and IndexTTS-2 weights: royalty-free incl. commercial use below 100 M monthly users / RMB 1 bn revenue; no use of outputs to improve other AI models except non-commercial ones; high-risk uses excluded) + CC-BY-NC-4.0 (amphion/MaskGCT semantic codec, required: NON-COMMERCIAL) + MIT (facebook/w2v-bert-2.0, nvidia/bigvgan_v2_22khz_80band_256x) + Apache-2.0 (funasr/campplus)" },
  {
    worker: 'avatar', models: 'MuseTalk, LivePortrait', use: 'Avatar',
    licence: 'MuseTalk: MIT (code and weights); LivePortrait: MIT; InsightFace buffalo_l models (used by LivePortrait): non-commercial research only; sd-vae-ft-mse, whisper-tiny, DWPose, face-parse-bisent, S3FD: see their upstream repositories',
  },
];

const cell = (s: string): string => s.replace(/\|/g, '\\|');

/** The "Models and licences" section, as Markdown so it is searched and linked like the rest. */
export function licencesSection(): DocsSection {
  const rows = LICENCES.map((r) => `| ${cell(r.models)} | ${r.use} | ${cell(r.licence)} | \`workers/${r.worker}\` |`).join('\n');
  return {
    id: 'models-and-licences',
    title: 'Models and licences',
    markdown: `The generator models this server can run and the licence each one ships under. The server has no route that lists
licences: every row is the \`license\` field of \`manifest.json\` in the worker directory of the Moon-Pie source named in
the last column.
Check a licence yourself before commercial use.

| Model | Used for | Licence | Source |
|---|---|---|---|
${rows}

Language models are not in this table. They are whatever model files the owner configured under Settings, Models, and
their licence is the licence of those files; the server does not record it.`,
  };
}

// ---------------------------------------------------------------- legacy studio docs

export interface StudioDoc {
  profile: string;
  url: string;
  loopback: boolean;
}

const STUDIO_NAMES: Record<string, string> = { 'studio:images': 'Image Studio', 'studio:3d': '3D Studio', 'studio:sound': 'Sound Studio', 'studio:video': 'Video Studio' };

/** A short Markdown block that links the `/docs` page of each legacy studio listener; empty when there is none. */
export function studioDocsMarkdown(studios: readonly StudioDoc[]): string {
  if (studios.length === 0) return '';
  const rows = studios.map((s) => `| ${STUDIO_NAMES[s.profile] ?? s.profile} | \`${s.profile}\` | [${s.url}/docs](${s.url}/docs)${s.loopback ? ' (this machine only)' : ''} |`).join('\n');
  return `## Legacy studio docs on this server

Each \`studio:*\` listener serves the routes of one old service at their old paths and documents them on its own
\`/docs\` page. These addresses come from the listeners of this server.

| Service | Profile | Docs |
|---|---|---|
${rows}`;
}
