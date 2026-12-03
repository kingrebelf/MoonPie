import { describe, expect, it } from 'vitest';
import { exportFileExt, exportMenuFormats } from '../src/shared/export3d';

describe('desktop 3D export formats', () => {
  it('offers what the server lists, in the Studio order, never Gaussian splats and not the main GLB', () => {
    const listed = ['glb', 'gltf', 'obj', 'fbx', 'blend', 'usdz', 'stl', 'ply', 'npz', 'gaussian'];
    expect(exportMenuFormats(listed).map((f) => f.id)).toEqual(['gltf', 'fbx', 'obj', 'usdz', 'blend', 'stl', 'ply', 'npz']);
    expect(exportMenuFormats(['glb', 'obj']).map((f) => f.label)).toEqual(['OBJ']);
    expect(exportMenuFormats(['stl'])[0]?.hint).toMatch(/3D printing/);
  });

  it('saves under the extension of what the server sends', () => {
    expect(exportFileExt('gltf', 'gltf')).toBe('zip');
    expect(exportFileExt('obj', 'obj')).toBe('obj');
    expect(exportFileExt('obj', 'zip')).toBe('zip');
    expect(exportFileExt('fbx')).toBe('fbx');
    expect(exportFileExt('usdz', 'usdz')).toBe('usdz');
  });
});
