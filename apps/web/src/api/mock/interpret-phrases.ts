/**
 * The mock Interpreter's phrase book: a short two-person conversation the mock microphone "hears", and its
 * translations. Anything else comes back marked with the target language, so the page still shows both sides.
 */
import { languageName } from '@moonpie/shared';

type Phrase = Record<string, string>;

const PHRASES: Phrase[] = [
  { en: 'Can we move the meeting to Thursday afternoon?', es: '¿Podemos mover la reunión al jueves por la tarde?', fr: 'Pouvons-nous déplacer la réunion à jeudi après-midi ?', de: 'Können wir das Treffen auf Donnerstagnachmittag verschieben?', it: 'Possiamo spostare la riunione a giovedì pomeriggio?', pt: 'Podemos mudar a reunião para quinta-feira à tarde?' },
  { en: 'Yes, three works for me.', es: 'Sí, a las tres me va bien.', fr: 'Oui, quinze heures me convient.', de: 'Ja, drei Uhr passt mir.', it: 'Sì, alle tre mi va bene.', pt: 'Sim, às três está bom para mim.' },
  { en: 'Great. I will bring the drawings and the new price list.', es: 'Perfecto. Llevaré los planos y la nueva lista de precios.', fr: 'Parfait. J\'apporterai les plans et la nouvelle liste de prix.', de: 'Prima. Ich bringe die Zeichnungen und die neue Preisliste mit.', it: 'Perfetto. Porterò i disegni e il nuovo listino prezzi.', pt: 'Ótimo. Vou levar os desenhos e a nova lista de preços.' },
  { en: 'Thank you. See you on Thursday.', es: 'Gracias. Nos vemos el jueves.', fr: 'Merci. À jeudi.', de: 'Danke. Bis Donnerstag.', it: 'Grazie. Ci vediamo giovedì.', pt: 'Obrigado. Até quinta-feira.' },
  { en: 'Hello, can you hear me?', es: 'Hola, ¿me oyes?', fr: 'Bonjour, vous m\'entendez ?', de: 'Hallo, können Sie mich hören?', it: 'Ciao, mi senti?', pt: 'Olá, consegue ouvir-me?' },
];

const norm = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** `text` in `target`: from the phrase book, else the same words marked with the language. */
export function mockTranslate(text: string, source: string, target: string): string {
  const key = norm(text);
  const hit = PHRASES.find((phrase) => Object.values(phrase).some((line) => norm(line) === key));
  if (hit?.[target]) return hit[target] as string;
  return `(${languageName(target)}) ${text.trim()}`;
}

/**
 * What the mock microphone hears for the n-th spoken sentence: the conversation above, you and the other person in
 * turn when both talk (`auto`), otherwise the lines of whoever holds the button.
 */
export function mockHeard(plan: { from: string; to: string; speaker: 'me' | 'them' | 'auto' }, n: number): { text: string; language: string } {
  const them = plan.speaker === 'them' || (plan.speaker === 'auto' && n % 2 === 1);
  const language = them ? plan.to : plan.from;
  const index = plan.speaker === 'auto' ? n % 4 : (them ? [1, 3] : [0, 2])[n % 2] as number;
  const phrase = PHRASES[index] as Phrase;
  return { text: phrase[language] ?? phrase['en'] as string, language };
}
