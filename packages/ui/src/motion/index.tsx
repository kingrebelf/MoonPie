import { useEffect, useRef, type ReactNode } from 'react';
import clsx from 'clsx';
import { motion, useReducedMotionConfig, type HTMLMotionProps } from 'motion/react';

export const springs = {
  snappy: { type: 'spring', stiffness: 520, damping: 40 },
  soft: { type: 'spring', stiffness: 260, damping: 30 },
  bouncy: { type: 'spring', stiffness: 420, damping: 22 },
} as const;

/** Wrap a routed page: fades and lifts in. Key it by pathname to replay on navigation. */
export function PageTransition({ children, className }: { children: ReactNode; className?: string }) {
  const reduce = useReducedMotionConfig();
  return (
    <motion.div
      className={className}
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.38, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}

const staggerParent = { hidden: {}, show: { transition: { staggerChildren: 0.045, delayChildren: 0.04 } } };
const staggerChild = { hidden: { opacity: 0, y: 14, scale: 0.985 }, show: { opacity: 1, y: 0, scale: 1, transition: { type: 'spring' as const, stiffness: 380, damping: 32 } } };
const staggerChildReduced = { hidden: { opacity: 0 }, show: { opacity: 1 } };

/** Staggered reveal container; children must be <StaggerItem>. */
export function Stagger({ children, className, ...rest }: HTMLMotionProps<'div'>) {
  return (
    <motion.div className={className} variants={staggerParent} initial="hidden" animate="show" {...rest}>
      {children}
    </motion.div>
  );
}
export function StaggerItem({ children, className, ...rest }: HTMLMotionProps<'div'>) {
  const reduce = useReducedMotionConfig();
  return (
    <motion.div className={className} variants={reduce ? staggerChildReduced : staggerChild} {...rest}>
      {children}
    </motion.div>
  );
}

/** Reveal once when scrolled into view. */
export function Reveal({ children, className, delay = 0 }: { children: ReactNode; className?: string; delay?: number }) {
  const reduce = useReducedMotionConfig();
  return (
    <motion.div
      className={className}
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: 18 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: '-40px' }}
      transition={{ duration: 0.5, delay, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}

export interface NightSkyProps {
  /** Stars per 100k CSS px². */
  density?: number;
  aurora?: boolean;
  /** Position inside the nearest positioned ancestor instead of the viewport. */
  local?: boolean;
  shootingStars?: boolean;
  /** The faint circuit-board traces (on unless the Appearance option turns them off; see theme.css). */
  circuit?: boolean;
  className?: string;
}

/**
 * The page backdrop: gradient sky, drifting aurora (CSS transforms on blurred blobs), faint circuit traces and a
 * canvas starfield.
 * Cheap by design: stars are drawn at ~10 fps, only the twinkling subset is repainted, and everything stops
 * when the tab is hidden or the user prefers reduced motion (a single static frame is drawn instead).
 */
export function NightSky({ density = 9, aurora = true, local, shootingStars = true, circuit = true, className }: NightSkyProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotionConfig();
  useEffect(() => {
    const canvas = ref.current;
    const host = wrap.current;
    if (!canvas || !host) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    let w = 0;
    let h = 0;
    let raf = 0;
    let last = 0;
    let stars: { x: number; y: number; r: number; a: number; s: number; p: number; gold: boolean }[] = [];
    let shoot: { x: number; y: number; vx: number; vy: number; life: number } | null = null;
    let nextShoot = performance.now() + 6000 + Math.random() * 9000;
    let color = '#fff3dc';
    let gold = '#f2bd6b';
    const readColors = () => {
      const cs = getComputedStyle(host);
      color = cs.getPropertyValue('--mp-star').trim() || color;
      gold = cs.getPropertyValue('--mp-gold').trim() || gold;
    };
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    const layout = () => {
      const r = host.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      w = Math.max(1, Math.round(r.width));
      h = Math.max(1, Math.round(r.height));
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      seed = 7;
      const n = Math.min(420, Math.round(((w * h) / 100000) * density));
      stars = Array.from({ length: n }, () => {
        const big = rnd() > 0.93;
        return { x: rnd() * w, y: rnd() * rnd() * h * 1.15, r: big ? 1.1 + rnd() * 0.7 : 0.35 + rnd() * 0.65, a: 0.25 + rnd() * 0.65, s: 0.4 + rnd() * 1.6, p: rnd() * 6.28, gold: rnd() > 0.86 };
      });
      draw(performance.now());
    };
    const draw = (t: number) => {
      ctx.clearRect(0, 0, w, h);
      for (const s of stars) {
        const tw = reduce ? 1 : 0.62 + 0.38 * Math.sin(s.p + (t / 1000) * s.s);
        ctx.globalAlpha = s.a * tw;
        ctx.fillStyle = s.gold ? gold : color;
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, 6.2832);
        ctx.fill();
        if (s.r > 1.3) {
          ctx.globalAlpha = s.a * tw * 0.5;
          ctx.fillRect(s.x - s.r * 3, s.y - 0.25, s.r * 6, 0.5);
          ctx.fillRect(s.x - 0.25, s.y - s.r * 3, 0.5, s.r * 6);
        }
      }
      if (shoot) {
        const g = ctx.createLinearGradient(shoot.x, shoot.y, shoot.x - shoot.vx * 14, shoot.y - shoot.vy * 14);
        g.addColorStop(0, color);
        g.addColorStop(1, 'transparent');
        ctx.globalAlpha = Math.min(1, shoot.life / 12);
        ctx.strokeStyle = g;
        ctx.lineWidth = 1.4;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(shoot.x, shoot.y);
        ctx.lineTo(shoot.x - shoot.vx * 14, shoot.y - shoot.vy * 14);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    };
    // The stars twinkle slowly (periods of 3 to 15 seconds), so ten frames a second show it as well as sixty: the loop
    // sleeps 100 ms and then asks for ONE animation frame. Every canvas frame costs the page a main-thread frame.
    // (A frame requested on every vsync makes the browser run its whole main-thread pipeline 60 times a second on
    // every page that shows the sky, although nothing is drawn in two frames out of three.) A shooting star is
    // drawn on every frame while it lasts, about three quarters of a second.
    let timer: ReturnType<typeof setTimeout> | 0 = 0;
    const wake = () => {
      timer = 0;
      raf = requestAnimationFrame(loop);
    };
    const loop = (t: number) => {
      raf = 0;
      last = t;
      if (shootingStars && !shoot && t > nextShoot) {
        shoot = { x: Math.random() * w * 0.7 + w * 0.2, y: Math.random() * h * 0.3, vx: -5 - Math.random() * 3, vy: 2.2 + Math.random() * 1.6, life: 46 };
      }
      if (shoot) {
        shoot.x += shoot.vx;
        shoot.y += shoot.vy;
        if (--shoot.life <= 0) {
          shoot = null;
          nextShoot = t + 7000 + Math.random() * 14000;
        }
      }
      draw(t);
      if (shoot) raf = requestAnimationFrame(loop);
      else timer = setTimeout(wake, 100);
    };
    const stop = () => {
      cancelAnimationFrame(raf);
      if (timer) clearTimeout(timer);
      raf = 0;
      timer = 0;
    };
    const start = () => {
      stop();
      host.classList.toggle('mp-sky--paused', document.hidden);
      if (!reduce && !document.hidden) raf = requestAnimationFrame(loop);
    };
    readColors();
    layout();
    start();
    const ro = new ResizeObserver(layout);
    ro.observe(host);
    const mo = new MutationObserver(() => {
      readColors();
      draw(performance.now());
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-palette', 'style'] });
    document.addEventListener('visibilitychange', start);
    return () => {
      stop();
      ro.disconnect();
      mo.disconnect();
      document.removeEventListener('visibilitychange', start);
    };
  }, [density, reduce, shootingStars]);
  return (
    <div ref={wrap} className={clsx('mp-sky', local && 'mp-sky--local', className)} aria-hidden>
      {aurora && (
        <div className="mp-aurora">
          <i /><i /><i /><i />
        </div>
      )}
      {circuit && <div className="mp-sky__circuit" />}
      <canvas ref={ref} />
      <div className="mp-sky__grain" />
    </div>
  );
}
