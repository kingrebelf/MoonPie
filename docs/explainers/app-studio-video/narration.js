// The narration of the Video studio explainer. narration.json is made from this file:
//   node -e "global.window={};require('./docs/explainers/app-studio-video/narration.js');require('fs').writeFileSync('docs/explainers/app-studio-video/narration.json',JSON.stringify(window.NARRATION,null,2)+'\n')"
window.NARRATION = [
  { at: 0.5, text: 'The Video studio makes clips of up to five seconds, with Wan 2.2.' },
  { at: 6.9, text: 'Describe the shot. Add a start image and the clip begins on that picture. Keyframes are pictures it must pass through.' },
  { at: 15.8, text: 'An example: a rainy alley at night, a wooden door opens. When it is done, the clip plays in the gallery.' },
  { at: 25.1, text: 'Five seconds is short. Extend makes the next clip start where this one ended, and Join turns the parts into one video.' },
  { at: 34.8, text: 'Recast is the second mode. Give it a video of a person and pictures of a new character. It is made again with the same movements.' },
  { at: 45.7, text: 'Clips are silent. Add sound sends one to Foley.' },
];
