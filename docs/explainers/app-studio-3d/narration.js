// The narration of the 3D studio explainer. narration.json is made from this file:
//   node -e "global.window={};require('./docs/explainers/app-studio-3d/narration.js');require('fs').writeFileSync('docs/explainers/app-studio-3d/narration.json',JSON.stringify(window.NARRATION,null,2)+'\n')"
window.NARRATION = [
  { at: 0.5, text: 'The 3D studio turns a picture of one object into a model you can turn around and download.' },
  { at: 8.6, text: 'Drop a cut-out of the object, or pick a picture from the gallery. TRELLIS 2 builds the mesh.' },
  { at: 16.7, text: 'One picture leaves the back to guesswork. Switch on Make side and back views first, and the image model draws them.' },
  { at: 26.0, text: 'Keep the views that look right, draw a wrong one again, then make the model from all of them.' },
  { at: 34.5, text: 'Here is the tin robot from the Images studio, on the turntable.' },
  { at: 40.2, text: 'Export and parts opens the workbench: pick a format, split the model into parts, or lower the face count.' },
  { at: 48.7, text: 'Then download it for a game engine, Blender or a 3D printer.' },
];
