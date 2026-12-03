// The narration of the Lyric Video explainer. narration.json is made from this file:
//   node -e "global.window={};require('./docs/explainers/lyric-video/narration.js');require('fs').writeFileSync('docs/explainers/lyric-video/narration.json',JSON.stringify(window.NARRATION,null,2)+'\n')"
window.NARRATION = [
  { at: 0.5, text: 'Lyric Video turns any song into a video you can post.' },
  { at: 6.4, text: 'On a song, press Make video and pick a style: karaoke, visualiser, or music video.' },
  { at: 13.4, text: 'Karaoke lights the lines up in time, over the cover. The preview plays at once in your browser.' },
  { at: 21.0, text: 'The timing comes with the song, or Moon-Pie listens to the vocals and lines the words up.' },
  { at: 28.3, text: 'Choose tall, square or wide, the font and the colour.' },
  { at: 34.3, text: 'Visualiser shows the cover with a moving waveform.' },
  { at: 39.2, text: 'Music video paints one scene for every part of the song, animates it, and loops it under the lyrics. It runs in the background.' },
  { at: 50.3, text: 'Press Render. The MP4 lands in your Library, next to the song.' },
];
