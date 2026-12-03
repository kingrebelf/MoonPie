// The narration of the Music studio explainer. narration.json is made from this file:
//   node -e "global.window={};require('./docs/explainers/app-studio-music/narration.js');require('fs').writeFileSync('docs/explainers/app-studio-music/narration.json',JSON.stringify(window.NARRATION,null,2)+'\n')"
window.NARRATION = [
  { at: 0.5, text: 'The Music studio makes full songs with sung lyrics, or instrumentals.' },
  { at: 6.0, text: 'Pick a model. ACE-Step makes songs up to ten minutes that you may use commercially. LeVo 2 has the best vocals, for personal use only.' },
  { at: 17.0, text: 'Write the lyrics, or press Write for me and say what the song is about. Then describe the style.' },
  { at: 25.5, text: 'An example: a dreamy lo-fi lullaby about a moonlit bakery. Press Create, and two takes arrive, each with cover art.' },
  { at: 34.6, text: 'The edit button repaints one part, makes a cover in a new style, or extends the song.' },
  { at: 41.9, text: 'The menu goes further: split vocals from backing, sing it in a voice from your library, and mix the stems.' },
  { at: 50.8, text: 'From here, a song can become a lyric video or play on Pie Radio.' },
];
