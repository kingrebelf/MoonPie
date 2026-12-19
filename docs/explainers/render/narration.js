// The narration of the Render explainer. narration.json is made from this file:
//   node -e "global.window={};require('./docs/explainers/render/narration.js');require('fs').writeFileSync('docs/explainers/render/narration.json',JSON.stringify(window.NARRATION,null,2)+'\n')"
window.NARRATION = [
  { at: 0.5, text: 'Render puts your GPUs to work on 3D scenes: Blender and Cycles, on one, two or three GPUs at once.' },
  { at: 9.2, text: 'Give it the scene: a Blender file, or a Python script that builds it. Pick a still picture or an animation, and how many GPUs.' },
  { at: 21.2, text: 'A still picture is cut into strips. Each GPU renders its own strip, and the strips are joined back, pixel for pixel.' },
  { at: 31.2, text: 'An animation is split into runs of frames. When a GPU finishes, it takes the next run. The frames become a video and a zip.' },
  { at: 42.2, text: 'Agents can do it too. Ask for a scene in chat, and the agent writes the script, checks a quick preview, then renders it for real.' },
  { at: 55.4, text: 'The scene runs in a sandbox with no network, and GPU zero, where the chat model lives, is left alone. Find it under Workflows, Render.' },
];
