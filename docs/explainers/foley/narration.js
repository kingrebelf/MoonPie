// The narration of the Foley explainer. narration.json is made from this file:
//   node -e "global.window={};require('./docs/explainers/foley/narration.js');require('fs').writeFileSync('docs/explainers/foley/narration.json',JSON.stringify(window.NARRATION,null,2)+'\n')"
window.NARRATION = [
  { at: 0.5, text: 'Every clip Moon-Pie makes is silent. Foley gives it sound.' },
  { at: 6.4, text: 'Press Add sound on any video. Moon-Pie looks at eight frames and works out what happens.' },
  { at: 14.4, text: 'It proposes a cue sheet: rain on a tin roof for the whole clip, a door creaking open, footsteps on gravel.' },
  { at: 22.6, text: 'Tick what you want, fix a description, and drag a cue to the right moment.' },
  { at: 29.4, text: 'Press Make it. The sound engines make each cue, and about half a minute later the mix is under the picture.' },
  { at: 37.6, text: 'It is a new clip, next to the original, which is never changed.' },
  { at: 43.4, text: 'Not happy with one sound? Redo only that cue. Move a cue or change its level, and the sounds you have are simply mixed again.' },
  { at: 53.6, text: 'Foley: on every video card, and under Workflows.' },
];
