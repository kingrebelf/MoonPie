"""Headless Blender converter: blender -b --python blender_convert.py -- in.glb out.<fbx|blend> <fbx|blend>"""
import sys

import bpy

source, target, fmt = sys.argv[sys.argv.index("--") + 1:][:3]

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=source)

# glTF imports vertex colours as colour attributes; make sure materials actually show them.
for obj in bpy.data.objects:
    if obj.type != "MESH":
        continue
    attributes = obj.data.color_attributes
    for slot in obj.material_slots:
        material = slot.material
        if material is None or not material.use_nodes or not len(attributes):
            continue
        nodes, links = material.node_tree.nodes, material.node_tree.links
        bsdf = next((n for n in nodes if n.type == "BSDF_PRINCIPLED"), None)
        if bsdf is None or bsdf.inputs["Base Color"].is_linked:
            continue
        node = nodes.new("ShaderNodeVertexColor")
        node.layer_name = attributes[0].name
        links.new(node.outputs["Color"], bsdf.inputs["Base Color"])

if fmt == "fbx":
    bpy.ops.export_scene.fbx(filepath=target, path_mode="COPY", embed_textures=True,
                             add_leaf_bones=False, bake_space_transform=True)
elif fmt == "obj":      # writes the .obj plus its .mtl and texture images next to it
    bpy.ops.wm.obj_export(filepath=target, path_mode="COPY", export_materials=True, export_pbr_extensions=True,
                          export_normals=True, export_uv=True, export_material_groups=False)
elif fmt == "usdz":
    bpy.ops.wm.usd_export(filepath=target, export_materials=True, export_textures=True, overwrite_textures=True,
                          export_normals=True, export_uvmaps=True)
elif fmt == "stl":
    bpy.ops.wm.stl_export(filepath=target)
else:
    bpy.ops.wm.save_as_mainfile(filepath=target, compress=True)
