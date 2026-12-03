# Workflow explainer videos

Every workflow (`apps/web/src/pages/workflows/<slug>/`) has a short animated explainer: what it is for, how to use it
and one worked example, 30 to 60 seconds, narrated. They are made from code, not recorded:

1. `scene.html` in a folder of your own (keep sources in `docs/explainers/<slug>/`): the animation, drawn from
   `window.seek(t)` with `window.DURATION` set, in the app's look (Neon Circuit palette, the Fraunces/Inter type of the
   web UI). Bring in real screenshots of the workflow from the mock app (`npm run dev:mock -w apps/web`, Playwright)
   and real example results where they help.
2. `narration.json`: `[{ "at": seconds, "text": "..." }]`, plain short sentences.
3. `node scripts/explainer/render.mjs docs/explainers/<slug> apps/web/public/explainers/<slug>.mp4` with
   `MOONPIE_KEY_FILE` pointing at a file that holds a `voice` key of this server (narration uses its Kokoro voice;
   `--no-voice` for a silent draft). It writes the MP4 (keep it under 6 MB) and the `.jpg` poster next to it.

The registry entry points at them: `explainer: '/explainers/<slug>.mp4', poster: '/explainers/<slug>.jpg'`.

While writing a scene, `node scripts/explainer/frames.mjs <scene-folder> <out-folder> 3 12.5 40` draws single frames at
those seconds, so the layout can be checked without rendering the whole video.
