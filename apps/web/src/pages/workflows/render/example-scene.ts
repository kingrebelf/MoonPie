/**
 * The example scene of the Render page and docs/RENDER.md: three glossy spheres on a floor, a soft key light and a
 * camera that circles them over 48 frames. Plain bpy from Blender's default scene; nothing outside Blender is used.
 */
export const EXAMPLE_SCENE = `import bpy, math

scene = bpy.context.scene
# Start empty: remove the default cube, light and camera.
for obj in list(scene.objects):
    bpy.data.objects.remove(obj, do_unlink=True)

def material(name, color, roughness=0.25, metallic=0.0):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = (*color, 1.0)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    return mat

bpy.ops.mesh.primitive_plane_add(size=30)
bpy.context.object.data.materials.append(material("Floor", (0.08, 0.08, 0.1), 0.6))

colors = [(0.95, 0.75, 0.2), (0.85, 0.25, 0.35), (0.25, 0.55, 0.95)]
for i, color in enumerate(colors):
    bpy.ops.mesh.primitive_uv_sphere_add(radius=1, location=(i * 2.4 - 2.4, 0, 1), segments=64, ring_count=32)
    bpy.ops.object.shade_smooth()
    bpy.context.object.data.materials.append(material(f"Ball{i}", color, 0.15, 0.6 if i == 1 else 0.0))

bpy.ops.object.light_add(type="AREA", location=(4, -4, 6))
key = bpy.context.object
key.data.energy = 1500
key.data.size = 4
key.rotation_euler = (math.radians(45), 0, math.radians(45))

world = scene.world or bpy.data.worlds.new("World")
scene.world = world
world.use_nodes = True
world.node_tree.nodes["Background"].inputs["Color"].default_value = (0.02, 0.02, 0.035, 1)

# A camera on an empty that turns once around the spheres.
bpy.ops.object.empty_add(location=(0, 0, 1))
pivot = bpy.context.object
bpy.ops.object.camera_add(location=(0, -10, 3.5))
cam = bpy.context.object
cam.parent = pivot
track = cam.constraints.new("TRACK_TO")
track.target = pivot
scene.camera = cam

scene.frame_start, scene.frame_end = 1, 48
pivot.rotation_euler = (0, 0, 0)
pivot.keyframe_insert("rotation_euler", frame=1)
pivot.rotation_euler = (0, 0, math.radians(360))
pivot.keyframe_insert("rotation_euler", frame=49)
for fc in pivot.animation_data.action.fcurves:
    for kp in fc.keyframe_points:
        kp.interpolation = "LINEAR"

scene.render.resolution_x, scene.render.resolution_y = 1280, 720
scene.cycles.samples = 64
`;
