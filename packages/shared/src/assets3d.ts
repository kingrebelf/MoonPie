/**
 * The 3D workbench: what `POST /v1/jobs/{id}/preview`, `POST /v1/jobs/{id}/export/{fmt}`, `GET /v1/exports/{id}`,
 * `POST /v1/jobs/{id}/segment` and `GET|DELETE /v1/jobs/{id}/parts` take and answer (the 3D post worker's
 * BuildOptions, workers/3d/manifest.post.json). The server fills in where the mesh lives; a caller never sends paths.
 */

/** How the colours travel: per-vertex colours, a colour atlas baked by xatlas, or full PBR baked on the GPU. */
export type TextureMode3d = 'vertex' | 'baked' | 'pbr';
/** Texture sizes the bakes accept. PBR previews are capped at 2048; exports go up to 4096. */
export const TEXTURE_SIZES_3D = [512, 1024, 2048, 4096] as const;
export type TextureSize3d = (typeof TEXTURE_SIZES_3D)[number];
export type Pivot3d = 'keep' | 'center' | 'bottom';
export type UpAxis3d = 'Y' | 'Z';

/** Per part id: a name, whether the export keeps it, and a colour that replaces its own (exports only). */
export interface PartState3d {
  name?: string | null;
  visible?: boolean;
  /** `#rrggbb`, or null for the part's own colours. */
  color?: string | null;
}

/** BuildOptions a caller may send with a preview or an export (every field optional; the server applies defaults). */
export interface BuildOptions3d {
  /** Quadric decimation target, 100 to 5 000 000 faces; null keeps the full mesh. */
  target_faces?: number | null;
  /** 0 to 0.5: drop loose pieces smaller than this share of the largest. */
  remove_debris?: number;
  /** Smooth normals (false: flat shading). */
  smooth?: boolean;
  texture?: TextureMode3d;
  texture_size?: TextureSize3d;
  part_state?: Record<string, PartState3d>;
  /** Export only; Z rotates only obj, ply and stl. */
  up_axis?: UpAxis3d;
  /** Export only: scale to this height along the up axis (0 keeps the size). */
  height?: number;
  /** Export only. */
  pivot?: Pivot3d;
}

/** One part of a segmented mesh (`parts.json`). */
export interface MeshPart {
  id: number;
  name: string;
  /** Share of the faces, 0 to 1. */
  share: number;
  min: [number, number, number];
  max: [number, number, number];
  color: string;
}

export interface MeshParts {
  parts: MeshPart[] | null;
}

export type SegmentMethod = 'vehicle' | 'cluster' | 'components';

/** `POST /v1/jobs/{id}/segment`. */
export interface SegmentRequest {
  /** `vehicle` (car-shaped parts: body, wheels, glass, …), `cluster` (by shape and colour), `components` (loose pieces). */
  method?: SegmentMethod;
  /** 2 to 40 (cluster). */
  count?: number;
  /** 0 to 0.2: smaller parts merge into a neighbour. */
  min_share?: number;
  position_weight?: number;
  normal_weight?: number;
  color_weight?: number;
}

/** A preview GLB and the mesh statistics of its headers. */
export interface MeshPreviewStats {
  faces: number | null;
  vertices: number | null;
  parts: number | null;
  source_faces: number | null;
}

/** `202` from a PBR preview: the bake started (or runs); ask again later. */
export interface PreviewBaking {
  status: 'baking';
  elapsed_seconds: number;
  message: string;
}

/** `GET /v1/exports/{id}` (and the 202 answer of an export that runs in the background). */
export interface ExportStatus3d {
  id: string;
  job_id: string;
  format: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  message: string;
  status_url: string;
  download_url: string | null;
  created_at: number;
  updated_at: number;
  queue?: { request_id: string; state: string; gpu: number | null; queue_position: number | null; message: string };
  error?: string;
}

export type ExportFormat3d = 'glb' | 'gltf' | 'obj' | 'fbx' | 'blend' | 'usdz' | 'stl' | 'ply' | 'npz';

export interface ExportFormatInfo {
  id: ExportFormat3d;
  label: string;
  /** One plain sentence: what it is good for. */
  hint: string;
  /** The extension of the downloaded file (`gltf` and textured `obj` come zipped). */
  ext: string;
  /** Converted by Blender on the server (absent when Blender is not installed). */
  blender?: boolean;
  /** Can carry PBR materials (metal, roughness): glb, fbx, blend, obj, usdz, stl. */
  pbr: boolean;
  /** Keeps colours at all (stl does not). */
  colour: boolean;
}

/** The export formats in the order the Studio shows them. Gaussian splats are left out: no engine writes them. */
export const EXPORT_FORMAT_INFO_3D: readonly ExportFormatInfo[] = [
  { id: 'glb', label: 'GLB', hint: 'One file with everything. Opens in Blender, Unity, Godot, three.js and on the web.', ext: 'glb', pbr: true, colour: true },
  { id: 'gltf', label: 'glTF', hint: 'Text glTF with separate textures, zipped. Easy to edit by hand.', ext: 'zip', pbr: false, colour: true },
  { id: 'fbx', label: 'FBX', hint: 'For Unreal, Unity, Maya and 3ds Max.', ext: 'fbx', blender: true, pbr: true, colour: true },
  { id: 'obj', label: 'OBJ', hint: 'The classic. Zipped with its material and texture when it has one.', ext: 'obj', pbr: true, colour: true },
  { id: 'usdz', label: 'USDZ', hint: 'Apple AR Quick Look on iPhone and iPad, and Pixar USD tools.', ext: 'usdz', pbr: true, colour: true },
  { id: 'blend', label: 'Blender', hint: 'A ready .blend scene to open in Blender.', ext: 'blend', blender: true, pbr: true, colour: true },
  { id: 'stl', label: 'STL', hint: 'For 3D printing and slicers. Shape only, no colours.', ext: 'stl', pbr: true, colour: false },
  { id: 'ply', label: 'PLY', hint: 'Point and mesh tools such as MeshLab and CloudCompare, with vertex colours.', ext: 'ply', pbr: false, colour: true },
  { id: 'npz', label: 'Raw mesh', hint: 'The untouched NumPy mesh archive, for scripts. Ignores every option.', ext: 'npz', pbr: false, colour: true },
];

/** Face-count presets of the decimation control (null: keep every face). */
export const FACE_PRESETS_3D: readonly { label: string; faces: number | null; hint: string }[] = [
  { label: 'Full', faces: null, hint: 'Every face the generator made' },
  { label: 'High', faces: 200_000, hint: 'Close-ups and renders' },
  { label: 'Game', faces: 50_000, hint: 'Real-time games and the web' },
  { label: 'Low', faces: 10_000, hint: 'Mobile, AR and background props' },
];

/** The xatlas colour atlas handles at most this many faces; a bigger mesh is decimated first. */
export const BAKED_MAX_FACES_3D = 400_000;
