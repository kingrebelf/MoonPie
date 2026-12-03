import { describe, expect, it } from 'vitest';
import { EXPORT_FORMATS_3D, callerBuildOptions, callerSegmentOptions, listedExportFormats } from '../../src/generators/build-options.js';

describe('3D workbench request bodies', () => {
  it('drops the paths and names only the server sets, keeps every BuildOption', () => {
    const body = {
      source_dir: '/home/someone-else/jobs/3d/a3d_x',
      parts_dir: '/etc',
      pbr_glb: '/tmp/evil.glb',
      fmt: 'exe',
      stem: 'x',
      filename: 'y',
      texture: 'pbr',
      texture_size: 4096,
      target_faces: 20000,
      remove_debris: 0.05,
      smooth: false,
      pivot: 'bottom',
      up_axis: 'Z',
      height: 1.8,
      part_state: { '3': { visible: false, color: '#ff0000' } },
      boxes: [],
    };
    expect(callerBuildOptions(body)).toEqual({
      texture: 'pbr', texture_size: 4096, target_faces: 20000, remove_debris: 0.05, smooth: false, pivot: 'bottom', up_axis: 'Z', height: 1.8,
      part_state: { '3': { visible: false, color: '#ff0000' } }, boxes: [],
    });
    // An allowlist: keys the worker does not take from callers never pass, whatever they are called.
    expect(callerBuildOptions({ texture: 'vertex', input_dir: '/etc', output_dir: '/tmp', source: { path: '/etc/passwd' }, __proto__x: 1 })).toEqual({ texture: 'vertex' });
    expect(callerBuildOptions({ remove_wipers: true, clean_wheels: true, wheel_style: 'auto' })).toEqual({ remove_wipers: true, clean_wheels: true, wheel_style: 'auto' });
    expect(callerBuildOptions(null)).toEqual({});
    expect(callerBuildOptions(['texture'])).toEqual({});
  });

  it('keeps only the segment fields', () => {
    expect(callerSegmentOptions({ method: 'cluster', count: 6, min_share: 0.02, source_dir: '/etc', position_weight: 1, normal_weight: 0.5, color_weight: 0.2, extra: 1 }))
      .toEqual({ method: 'cluster', count: 6, min_share: 0.02, position_weight: 1, normal_weight: 0.5, color_weight: 0.2 });
    expect(callerSegmentOptions(undefined)).toEqual({});
  });

  it('never advertises Gaussian splats; fbx and blend only with Blender', () => {
    expect(EXPORT_FORMATS_3D).toContain('gaussian');
    expect(listedExportFormats(true)).toEqual(['glb', 'gltf', 'obj', 'fbx', 'blend', 'usdz', 'stl', 'ply', 'npz']);
    expect(listedExportFormats(false)).toEqual(['glb', 'gltf', 'obj', 'usdz', 'stl', 'ply', 'npz']);
  });
});
