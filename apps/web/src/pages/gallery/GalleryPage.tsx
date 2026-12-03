import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { MotionConfig, motion } from 'motion/react';
import { Moon, Palette, Sun, Wind } from 'lucide-react';
import { Badge, Button, Segmented, Tooltip, productIconIds, illustrations, useTheme, type Theme } from '@moonpie/ui';
import { Page } from '../../components/Page';
import { GalSection, SECTIONS, SectionFallback, type SectionId } from './kit';
import { BrandSection } from './BrandSection';
import { ColourSection } from './ColourSection';
import { TypeSection } from './TypeSection';
import { FoundationsSection } from './FoundationsSection';
import { IconsSection } from './IconsSection';
import { IllustrationsSection } from './IllustrationsSection';
import { ComponentsSection } from './ComponentsSection';
import { VisualKitSection } from './VisualKitSection';
import './gallery.css';

// Charts, markdown (highlight.js) and the media players stay out of the gallery's first chunk.
const MarkdownSection = lazy(() => import('./MarkdownSection'));
const ChartsSection = lazy(() => import('./ChartsSection'));
const MediaSection = lazy(() => import('./MediaSection'));

/** Which section is under the sticky bar right now. Scroll-driven, one state change per section crossing. */
function useScrollSpy(): [SectionId, (id: SectionId) => void] {
  const [active, setActive] = useState<SectionId>('brand');
  const lock = useRef(0);
  useEffect(() => {
    let raf = 0;
    const measure = () => {
      raf = 0;
      if (performance.now() < lock.current) return;
      const line = 150; // px from the top of the viewport: below the app bar and the gallery bar
      let current: SectionId = 'brand';
      for (const el of document.querySelectorAll<HTMLElement>('[data-gal-section]')) {
        if (el.getBoundingClientRect().top <= line) current = el.dataset.galSection as SectionId;
      }
      // At the very bottom the last section may be too short to reach the line.
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) current = SECTIONS[SECTIONS.length - 1]!.id;
      setActive(current);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    measure();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    // A jump holds the highlight until the smooth scroll has landed.
    const onEnd = () => {
      lock.current = 0;
      onScroll();
    };
    window.addEventListener('scrollend', onEnd);
    return () => {
      window.removeEventListener('scrollend', onEnd);
      cancelAnimationFrame(raf);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, []);
  const jump = useCallback((id: SectionId) => {
    const el = document.getElementById(`gal-${id}`);
    if (!el) return;
    // Hold the highlight on the target while the smooth scroll passes the sections in between.
    lock.current = performance.now() + 2500; // released earlier by scrollend
    setActive(id);
    const reduce = document.documentElement.dataset.mpMotion === 'reduce' || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  }, []);
  return [active, jump];
}

export default function GalleryPage() {
  const { theme, setTheme } = useTheme();
  const [reduce, setReduce] = useState(false);
  const [active, jump] = useScrollSpy();
  const navRef = useRef<HTMLDivElement>(null);

  // Preview reduced motion for the whole document (dialogs and toasts render in portals), and undo it on leave.
  useEffect(() => {
    const root = document.documentElement;
    if (reduce) root.dataset.mpMotion = 'reduce';
    else delete root.dataset.mpMotion;
    return () => {
      delete root.dataset.mpMotion;
    };
  }, [reduce]);

  // Keep the active chip visible when the bar scrolls sideways (phone).
  useEffect(() => {
    const nav = navRef.current;
    const chip = nav?.querySelector<HTMLElement>(`[data-chip="${active}"]`);
    if (!nav || !chip) return;
    const left = chip.offsetLeft - (nav.clientWidth - chip.offsetWidth) / 2;
    nav.scrollTo({ left: Math.max(0, left), behavior: reduce ? 'auto' : 'smooth' });
  }, [active, reduce]);

  return (
    <MotionConfig reducedMotion={reduce ? 'always' : 'user'}>
      <Page
        title="Design gallery"
        eyebrow="Design system"
        icon={<Palette size={20} />}
        width="wide"
        className="gal"
        description="A living style guide for @moonpie/ui. Every token, icon, scene, primitive and chart, rendered from the same code the app runs."
        actions={
          <div className="mp-row mp-row--wrap gal-counts">
            <Badge tone="accent" outline>{productIconIds.length} product icons</Badge>
            <Badge tone="gold" outline>{Object.keys(illustrations).length} scenes</Badge>
            <Badge outline>{SECTIONS.length} sections</Badge>
          </div>
        }
      >
        <div className="gal-bar" role="toolbar" aria-label="Gallery navigation and preview options">
          <nav className="gal-nav" aria-label="Gallery sections" ref={navRef}>
            {SECTIONS.map((s) => (
              <button
                key={s.id}
                type="button"
                className="gal-nav__chip"
                data-chip={s.id}
                aria-current={active === s.id ? 'true' : undefined}
                onClick={() => jump(s.id)}
              >
                {active === s.id && <motion.span layoutId="gal-nav-pill" className="gal-nav__pill" transition={{ type: 'spring', stiffness: 480, damping: 40 }} />}
                <span className="gal-nav__text">{s.label}</span>
              </button>
            ))}
          </nav>
          <div className="gal-bar__tools">
            <Segmented<Theme>
              size="sm"
              aria-label="Theme"
              value={theme}
              onChange={setTheme}
              options={[
                { value: 'dark', label: <span className="gal-bar__label">Dark</span>, icon: <Moon size={14} aria-hidden />, title: 'Dark theme' },
                { value: 'light', label: <span className="gal-bar__label">Light</span>, icon: <Sun size={14} aria-hidden />, title: 'Light theme' },
              ]}
            />
            <Tooltip content={reduce ? 'Showing the reduced-motion experience' : 'Preview the reduced-motion experience'} side="bottom">
              <Button size="sm" variant={reduce ? 'primary' : 'default'} aria-pressed={reduce} aria-label="Reduce motion preview" icon={<Wind size={14} aria-hidden />} onClick={() => setReduce((r) => !r)}>
                <span className="gal-bar__label">Reduce motion</span>
              </Button>
            </Tooltip>
          </div>
        </div>

        <GalSection id="brand"><BrandSection /></GalSection>
        <GalSection id="colour"><ColourSection theme={theme} /></GalSection>
        <GalSection id="type"><TypeSection /></GalSection>
        <GalSection id="foundations"><FoundationsSection reduce={reduce} /></GalSection>
        <GalSection id="icons"><IconsSection /></GalSection>
        <GalSection id="illustrations"><IllustrationsSection /></GalSection>
        <GalSection id="kit"><VisualKitSection /></GalSection>
        <GalSection id="components"><ComponentsSection /></GalSection>
        <GalSection id="markdown">
          <Suspense fallback={<SectionFallback />}><MarkdownSection /></Suspense>
        </GalSection>
        <GalSection id="charts">
          <Suspense fallback={<SectionFallback rows={3} />}><ChartsSection /></Suspense>
        </GalSection>
        <GalSection id="media">
          <Suspense fallback={<SectionFallback rows={1} />}><MediaSection /></Suspense>
        </GalSection>

        <footer className="gal-foot">
          <span className="mp-mono">@moonpie/ui</span>
          <span>Tokens in <code>styles/tokens.css</code>. Usage notes in <code>packages/ui/README.md</code>.</span>
        </footer>
      </Page>
    </MotionConfig>
  );
}
