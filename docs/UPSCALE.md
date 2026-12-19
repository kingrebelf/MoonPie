# Upscaling pictures (2x to 8K)

Make pictures fast at about 1024 px, then make the ones you keep bigger: **Upscale** turns a finished picture into a
new one 2x, 4x or 8x the size, up to 8192 px on the long side ("8K"). The original stays as it is; the bigger copy
appears beside it in the Studio, named "<name> (8x)", with the original as its parent.

## Where

- **Web Studio, Images:** the ⤢ button on a picture (hover), or **Upscale** in the lightbox: `2x · 2K`, `4x · 4K`,
  `8x · 8K`. Each choice shows the size it comes out at.
- **Desktop app, Images:** the picture's ⋯ menu, **Upscale 2x / 4x / 8x**.
- **API:** `POST /v1/images/upscale` with `{"image_id": "img_…", "scale": 8}` (scope `images`). See [API](API.md).
- **API, uploaded picture:** `{"image": "data:image/png;base64,…", "scale": 4}` upscales a picture that is not in the library yet.
- **Agents (MCP):** the `upscale_image` tool ([MCP](MCP.md)).
- **Agents in the desktop app, web Agents and web chat:** the `upscale_image` media tool. On the desktop and web Agents
  it takes a workspace path or a job id, `scale` (2, 4 or 8) and an optional `output` path, so an agent can upscale a
  folder of textures file by file ([AGENTS.md](AGENTS.md#media-tools)).

The buttons only show when the server has the upscaler installed (`upscale` in `GET /v1/capabilities`).

## What it does, and what it does not

It uses [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) (BSD-3-Clause): a network trained to enlarge pictures
and clean their edges. It keeps the picture exactly as it is (same faces, same text, same composition) and makes it
sharper than a plain resize. It does **not** repaint the picture or invent new fine detail, so at 8x a close look shows
smooth, slightly "painted" surfaces where a camera would show pores or fibres.

| Step | 1024 x 1024 becomes | How |
|---|---|---|
| 2x | 2048 x 2048 | the 2x network |
| 4x | 4096 x 4096 | the 4x network |
| 8x | 8192 x 8192 (67 megapixels) | 4x network, then the 2x network on its result |

- The long side is capped at 8192 px: an 8x of a 1536 x 1024 picture comes out at 8192 x 5461 (5.3x).
- Pictures up to 4096 px on the long side can be upscaled.
- Cutouts keep their transparency.
- The result is a PNG: an 8K picture is about 100 to 150 MB. Download it as JPEG or WebP from the lightbox when size
  matters.
- The network runs tile by tile (512 px), so it needs about 2 GB of VRAM whatever the picture size.

## Install

The upscaler is an optional worker, `image-upscale` (`workers/image-upscale`). It uses the image worker's Python
environment (torch, numpy, Pillow) and two 64 MB checkpoints:

```sh
mkdir -p "$MOONPIE_RUNTIME/models/upscale"   # or set MOONPIE_UPSCALE_MODELS in workers/paths.local.json
cd "$MOONPIE_RUNTIME/models/upscale"
curl -LO https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth
curl -LO https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.1/RealESRGAN_x2plus.pth
sha256sum RealESRGAN_x*.pth   # see workers/image-upscale/manifest.json
```

Then add it to the pool in `config.json` (any free GPU; it loads in seconds and leaves after 10 idle minutes):

```json
{ "pool": { "models": { "image-upscale": { "enabled": true, "home": [1], "eligible": [1, 2, 0, 3] } } } }
```

Check it with **Models → Health** or `moonpie-server doctor --workers`.

## Later: an "add detail" pass

A diffusion upscaler repaints the enlarged picture tile by tile and adds real fine detail. It is slower (a minute or
more) and may change small things. It is planned as a second option next to this one.
