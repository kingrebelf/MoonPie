import { RecipeSchema, type RecipeDoc } from '@moonpie/shared';

/** Example recipes every account sees (read-only: copy one to change it). */
const RAW: { id: string; recipe: unknown }[] = [
  {
    id: 'builtin_desk_toy',
    recipe: {
      name: 'Desk toy from one line',
      description: 'One line becomes a painted character, a cut-out, a 3D model and a spoken greeting, packed into one collection.',
      blanks: [{ name: 'input', label: 'The toy', example: 'a tin robot gardener with a tiny watering can' }],
      steps: [
        { id: 'write', kind: 'llm', title: 'Write', settings: { instruction: 'A small desk toy: {{input}}. Write a picture prompt for one product-style picture of it (the whole toy, front three-quarter view, plain light background, soft studio light) and a one-line greeting the toy would say.', fields: { prompt: 'The picture prompt, one sentence, no quotes', greeting: 'A friendly greeting of at most 20 words, in the toy\'s voice' } } },
        { id: 'paint', kind: 'image', title: 'Paint', settings: { prompt: '{{steps.write.prompt}}', width: 1024, height: 1024, variations: 4, name: '{{input}}' }, pick: true },
        { id: 'cutout', kind: 'cutout', title: 'Cut out', settings: { image: '{{steps.paint.result}}' } },
        { id: 'model', kind: '3d', title: '3D', settings: { image: '{{steps.cutout.result}}', name: '{{input}}' } },
        { id: 'speak', kind: 'speech', title: 'Speak', settings: { input: '{{steps.write.greeting}}', voice: 'af_heart' } },
        { id: 'pack', kind: 'assemble', title: 'Pack', settings: { collection: '{{input}}' } },
      ],
    },
  },
  {
    id: 'builtin_poster_jingle',
    recipe: {
      name: 'Poster and jingle',
      description: 'A poster picture and a short instrumental jingle for the same idea, made side by side.',
      blanks: [{ name: 'input', label: 'What it is for', example: 'the Saturday farmers market by the river' }],
      steps: [
        { id: 'write', kind: 'llm', title: 'Write', settings: { instruction: 'We need a poster and a jingle for: {{input}}. Write a picture prompt for the poster art (no text in the picture) and a short style description for a 30 second instrumental jingle.', fields: { poster: 'The picture prompt, one or two sentences', jingle: 'Music style: genre, mood, instruments, tempo' } } },
        { id: 'poster', kind: 'image', title: 'Paint', settings: { prompt: '{{steps.write.poster}}', width: 832, height: 1216, variations: 2, name: '{{input}} poster' }, pick: true },
        { id: 'jingle', kind: 'music', title: 'Music', settings: { prompt: '{{steps.write.jingle}}', instrumental: true, seconds: 30, name: '{{input}} jingle' } },
        { id: 'pack', kind: 'assemble', title: 'Pack', settings: { collection: '{{input}}' } },
      ],
    },
  },
];

export const BUILTIN_RECIPES: readonly { id: string; recipe: RecipeDoc }[] = RAW.map((entry) => ({ id: entry.id, recipe: RecipeSchema.parse(entry.recipe) }));
