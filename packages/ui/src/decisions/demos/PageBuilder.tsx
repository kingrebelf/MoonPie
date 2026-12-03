/**
 * Build a page from a brief: every part of the mock page comes from one answer (layout, colours, tone, sections,
 * button), and a chip on each part says which.
 */
import { useState, type CSSProperties, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import clsx from 'clsx';
import { Eye, EyeOff, Image as ImageIcon, Lock, Quote, Sparkles, Star } from 'lucide-react';
import { choiceOf, missing, MissingNote, scoreOf, Why, yesOf, type DemoProps } from './common';

const NEEDS = ['layout', 'palette', 'tone', 'pricing', 'photos', 'reviews', 'button'] as const;

type Palette = 'warm' | 'cool' | 'dark' | 'pastel' | 'mono';
const PALETTES: Record<Palette, { bg: string; ink: string; accent: string; soft: string; onAccent: string }> = {
  warm: { bg: '#fbf3ea', ink: '#3b2416', accent: '#c8642a', soft: '#f1dcc6', onAccent: '#fff' },
  cool: { bg: '#eef4fb', ink: '#0f2742', accent: '#2563eb', soft: '#d6e4f7', onAccent: '#fff' },
  dark: { bg: '#0b0b12', ink: '#f2f2ff', accent: '#39ff88', soft: '#1c1c2b', onAccent: '#06110a' },
  pastel: { bg: '#fff6f9', ink: '#4a3040', accent: '#ec6f9e', soft: '#fde1ec', onAccent: '#fff' },
  mono: { bg: '#ffffff', ink: '#111111', accent: '#111111', soft: '#eeeeee', onAccent: '#fff' },
};
const BUTTON: Record<string, string> = { sign_up: 'Sign up', buy: 'Buy now', book: 'Book your spot', contact: 'Contact us', download: 'Download' };

/** The brand name and a one-line pitch, read from the brief with plain text rules (not by the model). */
export function briefParts(text: string): { name: string; pitch: string; price: string | null } {
  const m = /\bfor ([A-Z][\w'&]*(?:\s(?:&|[A-Z][\w'&]*))*)/.exec(text);
  const name = m?.[1] ?? /([A-Z][A-Z0-9]{2,})/.exec(text)?.[1] ?? 'Your brand';
  const after = m ? text.slice(m.index + m[0].length) : text;
  const sentence = (after.split(/\.\s/)[0] ?? '').replace(/^[,\s]+/, '').replace(/^(an?|the)\s+/i, '').replace(/\.$/, '');
  const pitch = sentence ? sentence[0]!.toUpperCase() + sentence.slice(1) : 'Made for you';
  return { name, pitch, price: /\$\s?\d+(?:\.\d\d)?/.exec(text)?.[0] ?? null };
}

function Photo({ i, tall }: { i: number; tall?: boolean }) {
  return (
    <div className={clsx('pb-photo', tall && 'is-tall')} style={{ ['--h' as string]: `${(i * 47) % 360}deg` } as CSSProperties}>
      <ImageIcon size={tall ? 26 : 16} aria-hidden />
    </div>
  );
}

function Block({ show, why, children, className }: { show: boolean; why: ReactNode; children: ReactNode; className?: string }) {
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.section layout className={clsx('pb-block', className)} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.28 }}>
          <div className="pb-block__why">{why}</div>
          {children}
        </motion.section>
      )}
    </AnimatePresence>
  );
}

export function PageBuilderDemo({ answers, state }: DemoProps) {
  const [showWhy, setShowWhy] = useState(true);
  const layout = choiceOf(answers, 'layout');
  const palette = choiceOf<Palette>(answers, 'palette');
  const tone = scoreOf(answers, 'tone');
  const pricing = yesOf(answers, 'pricing');
  const photos = yesOf(answers, 'photos');
  const reviews = yesOf(answers, 'reviews');
  const button = choiceOf(answers, 'button');
  const { name, pitch, price } = briefParts(state);
  if (!answers) return <p className="dd-wait">Run it: the page is built from the answers.</p>;

  const pal = PALETTES[palette?.value ?? 'cool'] ?? PALETTES.cool;
  const t = tone ? Math.round(tone.score) : 1;
  const style = {
    '--pb-bg': pal.bg, '--pb-ink': pal.ink, '--pb-accent': pal.accent, '--pb-soft': pal.soft, '--pb-on': pal.onAccent,
    '--pb-radius': ['2px', '6px', '12px', '22px'][t] ?? '8px',
    '--pb-font': t === 0 ? 'Georgia, "Times New Roman", serif' : 'var(--mp-font-sans, system-ui)',
  } as CSSProperties;
  const cta = BUTTON[button?.value ?? 'contact'] ?? 'Get started';
  const ctaBtn = <span className="pb-cta">{cta}{t >= 3 && ' ✨'}</span>;
  const head = (
    <>
      <h1>{name}{t >= 3 && <span className="pb-sticker">new!</span>}</h1>
      <p>{pitch}</p>
    </>
  );
  const kind = layout?.value ?? 'banner';
  const showPhotos = (photos ?? 0) >= 0.5 && kind !== 'gallery';
  return (
    <div className="pb" data-testid="demo-page">
      <div className="pb-bar">
        <span className="pb-dots" aria-hidden><i /><i /><i /></span>
        <span className="pb-url"><Lock size={11} aria-hidden /> {name.toLowerCase().replace(/[^a-z0-9]+/g, '')}.example</span>
        <button type="button" className="pb-toggle" onClick={() => setShowWhy((v) => !v)} aria-pressed={showWhy}>
          {showWhy ? <EyeOff size={13} /> : <Eye size={13} />} {showWhy ? 'Hide' : 'Show'} the decisions
        </button>
      </div>
      <div className={clsx('pb-page', showWhy && 'show-why', `pb-tone-${t}`)} style={style}>
        <div className="pb-page__why">
          <Why name="palette" value={palette?.value} p={palette?.p} />
          <Why name="tone" value={['formal', 'neutral', 'friendly', 'playful'][t]} />
        </div>
        <nav className="pb-nav"><b>{name}</b><span>About</span><span>{(pricing ?? 0) >= 0.5 ? 'Pricing' : 'Work'}</span>{ctaBtn}</nav>
        <motion.div layout className={`pb-hero pb-hero--${kind}`} key={kind} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
          <div className="pb-block__why"><Why name="layout" value={kind} p={layout?.p} /><Why name="button" value={cta} p={button?.p} /></div>
          {kind === 'banner' && <div className="pb-banner">{head}{ctaBtn}</div>}
          {kind === 'split' && <div className="pb-split"><div>{head}{ctaBtn}</div><Photo i={3} tall /></div>}
          {kind === 'gallery' && <div className="pb-gal">{head}<div className="pb-grid">{[0, 1, 2, 3, 4, 5].map((i) => <Photo key={i} i={i} />)}</div>{ctaBtn}</div>}
          {kind === 'form' && (
            <div className="pb-split">
              <div>{head}</div>
              <div className="pb-form"><span className="pb-field">Your name</span><span className="pb-field">Email</span>{ctaBtn}</div>
            </div>
          )}
        </motion.div>
        <Block show={showPhotos} why={<Why name="photos" value="yes" p={photos} />}>
          <div className="pb-strip">{[5, 6, 7, 8].map((i) => <Photo key={i} i={i} />)}</div>
        </Block>
        <Block show={(pricing ?? 0) >= 0.5} why={<Why name="pricing" value="yes" p={pricing} />}>
          <div className="pb-pricing">
            <div className="pb-plan"><small>Single</small><b>{price ?? '$19'}</b>{ctaBtn}</div>
            <div className="pb-plan is-best"><small>Pack of 5</small><b>{price ? `$${Math.round(Number(price.replace(/[^\d.]/g, '')) * 4.5)}` : '$79'}</b>{ctaBtn}</div>
          </div>
        </Block>
        <Block show={(reviews ?? 0) >= 0.5} why={<Why name="reviews" value="yes" p={reviews} />}>
          <div className="pb-reviews">
            {['Absolutely loved it, coming back next month.', 'Friendly people and a great time.'].map((r, i) => (
              <figure key={i} className="pb-review">
                <Quote size={14} aria-hidden />
                <blockquote>{r}</blockquote>
                <figcaption>{[0, 1, 2, 3, 4].map((s) => <Star key={s} size={11} fill="currentColor" />)}</figcaption>
              </figure>
            ))}
          </div>
        </Block>
        <footer className="pb-foot">© {name}{t >= 3 && <Sparkles size={12} aria-hidden />}</footer>
      </div>
      <MissingNote names={missing(answers, NEEDS)} />
    </div>
  );
}
