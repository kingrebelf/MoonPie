"""Isolated Pixal generation. The parent holds a shared GPU lease until this exits.

Moon-Pie port of ai3d/studio/services/pixal_job.py, started by workers/3d/worker.py (op generate_pixal) with the
envs/pixal3d interpreter and cwd src/Pixal3D. The generation code is unchanged. Edits: the hard-coded paths come from
the job spec (model_dir, naf_dir, pixal_src, trellis2_src, tmp_dir, output_dir), the helpers are imported from
trellis_common instead of worker_trellis2, and the process asks the kernel to kill it when the worker dies.
"""
import json, os, sys, gc, tempfile
from pathlib import Path
import ctypes, signal
try:  # die with the worker: a Pixal job that outlives its parent would keep ~14 GiB of the GPU
    ctypes.CDLL('libc.so.6', use_errno=True).prctl(1, int(signal.SIGKILL))  # PR_SET_PDEATHSIG
except OSError:
    pass
job = json.loads(Path(sys.argv[1]).read_text())
os.environ.setdefault('ATTN_BACKEND', 'xformers')
os.environ.setdefault('PYTORCH_CUDA_ALLOC_CONF', 'expandable_segments:True')
sys.path[:0] = [str(Path(__file__).resolve().parent), job['pixal_src'], job['trellis2_src']]
import trellis_common as worker
worker.load_o_voxel_without_postprocess()  # worker_trellis2 did this at import time
import pixal3d.modules.sparse.conv.config as config
worker.patch_sparse_conv_for_volta()
config.FLEX_GEMM_ALGO = 'explicit_gemm'
import inference, torch
from PIL import Image

for c in inference.IMAGE_COND_CONFIGS.values():
    c['model_name'] = 'facebook/dinov3-vitl16-pretrain-lvd1689m'
hub_load = torch.hub.load
def local_hub(repo, model, *args, **kwargs):
    if repo == 'valeoai/NAF':
        kwargs.pop('trust_repo', None)
        return hub_load(job['naf_dir'], model, *args, source='local', **kwargs)
    return hub_load(repo, model, *args, **kwargs)
torch.hub.load = local_hub
image = Image.open(job['image']).convert('RGBA')
pipeline = inference.init_pipeline(job['model_dir'], low_vram=True)
image = pipeline.preprocess_image(image)
pipeline.models['shape_slat_flow_model_512'].convert_to(torch.float32)
pipeline.models['shape_slat_flow_model_1024'].convert_to(torch.float32)
with tempfile.NamedTemporaryFile(suffix='.png', dir=job['tmp_dir']) as tmp:
    image.save(tmp.name)
    camera_model = inference.load_moge_model(device='cuda')
    camera = inference.get_camera_params_wild_moge(tmp.name, camera_model, device='cuda')
    camera_model.cpu()
    del camera_model
    gc.collect()
    torch.cuda.empty_cache()
print('CAMERA', camera, flush=True)
original_sample = pipeline.sample_shape_slat
def checked_sample(*args, **kwargs):
    result = original_sample(*args, **kwargs)
    f = result.feats
    print('SHAPE_DIAGNOSTIC', f.shape, 'finite', torch.isfinite(f).float().mean().item(), 'minmax', f.float().nan_to_num().min().item(), f.float().nan_to_num().max().item(), flush=True)
    return result
pipeline.sample_shape_slat = checked_sample
def monitor_sampler(sampler, label):
    orig = sampler.sample
    def wrapped(*args, **kwargs):
        cond = kwargs.get('cond', {})
        for name, obj in cond.items():
            value = obj if torch.is_tensor(obj) else getattr(obj, 'feats', None)
            if value is not None:
                invalid = int((~torch.isfinite(value)).sum().item())
                print('COND_DIAGNOSTIC', label, name, 'invalid', invalid, 'total', value.numel(), flush=True)
                if invalid / value.numel() > 0.00001: raise RuntimeError(f'{label} condition {name} has too many non-finite values')
                if invalid:
                    torch.nan_to_num_(value, nan=0.0, posinf=0.0, neginf=0.0)
                    print('SANITIZED_CONDITION', label, name, flush=True)
        result = orig(*args, **kwargs)
        values = result.samples.feats
        invalid = int((~torch.isfinite(values)).sum().item())
        print('SAMPLER_DIAGNOSTIC', label, 'invalid', invalid, 'total', values.numel(), flush=True)
        if invalid: raise RuntimeError(f'{label} produced non-finite values on this GPU')
        return result
    sampler.sample = wrapped
original_once = pipeline.shape_slat_sampler.sample_once
def checked_once(*args, **kwargs):
    out = original_once(*args, **kwargs)
    for name in ('pred_x_prev', 'pred_x_0'):
        value = getattr(out, name).feats
        invalid = int((~torch.isfinite(value)).sum().item())
        if invalid:
            print('STEP_DIAGNOSTIC', name, 't', args[2], 'invalid', invalid, 'total', value.numel(), flush=True)
            if invalid / value.numel() > 0.00001:
                raise RuntimeError(f'shape step {args[2]} produced too many non-finite values')
            torch.nan_to_num_(value, nan=0.0, posinf=0.0, neginf=0.0)
    return out
pipeline.shape_slat_sampler.sample_once = checked_once
monitor_sampler(pipeline.shape_slat_sampler, 'shape')
monitor_sampler(pipeline.tex_slat_sampler, 'texture')
params = job['params']
with torch.inference_mode():
    meshes = pipeline.run(image, camera_params=camera, preprocess_image=False, seed=job['seed'],
        pipeline_type='1024_cascade',
        sparse_structure_sampler_params={'steps': int(params.get('ss_steps',12)), 'guidance_strength': params.get('ss_cfg',7.5)},
        shape_slat_sampler_params={'steps': int(params.get('shape_steps',12)), 'guidance_strength': params.get('shape_cfg',7.5)},
        tex_slat_sampler_params={'steps': int(params.get('tex_steps',12)), 'guidance_strength': params.get('tex_cfg',1.0)})
    if not torch.isfinite(meshes[0].vertices).all() or not torch.isfinite(meshes[0].attrs).all():
        raise RuntimeError('Pixal produced non-finite mesh or material values')
    faces = worker.save_mesh(Path(job['output_dir']), meshes[0])
result = {'faces': faces, 'peak_allocated_gib': round(torch.cuda.max_memory_allocated()/1024**3,2)}
Path(job['result']).write_text(json.dumps(result))
print('PIXAL_JOB_OK',json.dumps(result),flush=True)

