import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Box, Maximize2, Minimize2, RotateCcw, RotateCw } from 'lucide-react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import './media.css';

export interface GlbViewerProps {
  /** URL of a .glb (same origin, or a blob: URL), or the file itself. */
  src: string | Blob;
  height?: number;
  autoRotate?: boolean;
  className?: string;
  /** Accessible name, e.g. the asset's prompt. */
  label?: string;
  /** Called once the model is on screen, with a function that renders a picture of it from the home angle. */
  onReady?: (snapshot: () => Promise<Blob | null>) => void;
}

type Status = 'loading' | 'ready' | 'error' | 'no-webgl';

interface Stage {
  setWireframe(on: boolean): void;
  setAutoRotate(on: boolean): void;
  reset(): void;
  /** Turn the view around the model (radians): `azimuth` left / right, `polar` up / down. */
  rotate(azimuth: number, polar: number): void;
  /** Move closer (`factor` < 1) or further away (> 1), within the fitted limits. */
  zoom(factor: number): void;
  /** The current view from the home angle as a picture with a clear background (for a gallery thumbnail). */
  snapshot(): Promise<Blob | null>;
  dispose(): void;
}

/**
 * Whether the render loop asks for another frame. It renders on demand: while turning by itself, while the camera
 * still moves (damping after a drag) or while the pointer drags; otherwise it stops until something changes.
 */
export function wantsNextFrame(state: { autoRotate: boolean; moved: boolean; interacting: boolean; visible: boolean; hidden: boolean }): boolean {
  if (!state.visible || state.hidden) return false;
  return state.autoRotate || state.moved || state.interacting;
}

/** What a key on the focused viewer does: rotate (arrows), zoom (+ / -), fit again (0). */
export function glbKeyAction(key: string): { rotate: [number, number] } | { zoom: number } | { reset: true } | null {
  const step = Math.PI / 24;
  switch (key) {
    case 'ArrowLeft': return { rotate: [step, 0] };
    case 'ArrowRight': return { rotate: [-step, 0] };
    case 'ArrowUp': return { rotate: [0, step] };
    case 'ArrowDown': return { rotate: [0, -step] };
    case '+': case '=': return { zoom: 0.85 };
    case '-': case '_': return { zoom: 1 / 0.85 };
    case '0': return { reset: true };
    default: return null;
  }
}

function prefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function isDarkTheme(): boolean {
  const t = document.documentElement.dataset.theme;
  if (t === 'light') return false;
  if (t === 'dark') return true;
  return !(typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches);
}

/**
 * Soft round contact patch drawn once into a texture: far cheaper than a shadow map. On the light theme it is a
 * shadow; on the night theme a shadow would vanish, so it becomes a faint violet pool of light under the model.
 */
function groundTexture(dark: boolean): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  const rgb = dark ? '157,140,255' : '42,26,46';
  grad.addColorStop(0, `rgba(${rgb},${dark ? 0.3 : 0.4})`);
  grad.addColorStop(0.5, `rgba(${rgb},${dark ? 0.1 : 0.14})`);
  grad.addColorStop(1, `rgba(${rgb},0)`);
  g.fillStyle = grad;
  g.fillRect(0, 0, 256, 256);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function disposeObject(root: THREE.Object3D): void {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    const mats = mesh.material ? (Array.isArray(mesh.material) ? mesh.material : [mesh.material]) : [];
    for (const m of mats) {
      for (const v of Object.values(m as unknown as Record<string, unknown>)) {
        if (v && typeof v === 'object' && (v as THREE.Texture).isTexture) (v as THREE.Texture).dispose();
      }
      m.dispose();
    }
  });
}

function createStage(
  host: HTMLDivElement,
  source: string | Blob,
  autoRotate: boolean,
  onStatus: (s: Status, detail?: string) => void,
  onProgress: (fraction: number | null) => void,
  onStats: (s: { triangles: number; meshes: number }) => void,
): Stage | null {
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
  } catch {
    onStatus('no-webgl');
    return null;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.92;
  renderer.setClearColor(0x000000, 0);
  const canvas = renderer.domElement;
  canvas.className = 'mp-glb-canvas';
  host.appendChild(canvas);

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const env = pmrem.fromScene(room, 0.04);
  scene.environment = env.texture;
  scene.environmentIntensity = 0.32;

  // Studio: soft cream key from the upper left (the brand's moonlight), violet rim from behind, warm low fill.
  const hemi = new THREE.HemisphereLight(0xdcd6ff, 0x2a160d, 0.3);
  const key = new THREE.DirectionalLight(0xfff3dc, 1.5);
  key.position.set(-3, 5, 4);
  const rim = new THREE.DirectionalLight(0x9d8cff, 2.4);
  rim.position.set(3.5, 2.5, -5);
  const fill = new THREE.PointLight(0xf2bd6b, 7, 0, 2);
  fill.position.set(3, -0.5, 3.5);
  scene.add(hemi, key, rim, fill);

  const camera = new THREE.PerspectiveCamera(36, 1, 0.01, 1000);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.autoRotateSpeed = 1.4;
  controls.autoRotate = autoRotate && !prefersReducedMotion();
  controls.minPolarAngle = 0.15;
  controls.maxPolarAngle = Math.PI - 0.35;

  const shadowTex = groundTexture(isDarkTheme());
  const shadowMat = new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false, toneMapped: false });
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), shadowMat);
  shadow.rotation.x = -Math.PI / 2;
  shadow.renderOrder = -1;
  shadow.visible = false;
  scene.add(shadow);

  let model: THREE.Object3D | null = null;
  let disposed = false;
  let wantAuto = controls.autoRotate;
  let visible = true;
  let raf = 0;
  let interacting = false;
  let resumeTimer: ReturnType<typeof setTimeout> | null = null;
  const home = { position: new THREE.Vector3(2.6, 1.5, 3.4), target: new THREE.Vector3() };

  // Render on demand: an idle model with auto-rotate off costs no frames (it used to render at 60 fps forever).
  const frame = () => {
    if (disposed) {
      raf = 0;
      return;
    }
    // `raf` stays set during the update: the 'change' it fires must not queue a second frame.
    const moved = controls.update();
    raf = 0;
    renderer.render(scene, camera);
    if (wantsNextFrame({ autoRotate: controls.autoRotate, moved, interacting, visible, hidden: document.hidden })) raf = requestAnimationFrame(frame);
  };
  const kick = () => {
    if (!raf && !disposed && visible && !document.hidden) raf = requestAnimationFrame(frame);
  };

  const resize = () => {
    const w = Math.max(1, host.clientWidth);
    const h = Math.max(1, host.clientHeight);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    if (!raf) renderer.render(scene, camera);
  };
  const ro = new ResizeObserver(resize);
  ro.observe(host);
  const io = new IntersectionObserver((entries) => {
    visible = entries[entries.length - 1]?.isIntersecting ?? true;
    kick();
  });
  io.observe(host);
  const onVisibility = () => kick();
  document.addEventListener('visibilitychange', onVisibility);

  const onStart = () => {
    if (resumeTimer) clearTimeout(resumeTimer);
    interacting = true;
    controls.autoRotate = false;
    kick();
  };
  const onEnd = () => {
    if (resumeTimer) clearTimeout(resumeTimer);
    interacting = false;
    kick();
    resumeTimer = setTimeout(() => {
      controls.autoRotate = wantAuto;
      kick();
    }, 2600);
  };
  // A wheel zoom or any other camera change outside a drag draws a frame too.
  const onChange = () => kick();
  controls.addEventListener('start', onStart);
  controls.addEventListener('end', onEnd);
  controls.addEventListener('change', onChange);

  const fit = (object: THREE.Object3D) => {
    const box = new THREE.Box3().setFromObject(object);
    if (box.isEmpty()) return;
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const r = Math.max(sphere.radius, 1e-4);
    // Normalise the model to a unit-ish stage so lights, shadow and clip planes need no per-model tuning.
    const scale = 1 / r;
    object.scale.multiplyScalar(scale);
    object.position.sub(sphere.center.multiplyScalar(scale));
    const fitted = new THREE.Box3().setFromObject(object);
    const fov = (camera.fov * Math.PI) / 180;
    const dist = (1 / Math.sin(fov / 2)) * 1.12;
    home.target.set(0, 0, 0);
    home.position.set(0.62, 0.38, 0.69).normalize().multiplyScalar(dist);
    camera.near = dist / 100;
    camera.far = dist * 20;
    camera.updateProjectionMatrix();
    controls.minDistance = dist * 0.35;
    controls.maxDistance = dist * 3;
    shadow.position.set(0, fitted.min.y - 0.012, 0);
    const size = fitted.getSize(new THREE.Vector3());
    shadow.scale.setScalar(Math.max(size.x, size.z) * 1.35);
    shadow.visible = true;
  };

  const reset = () => {
    camera.position.copy(home.position);
    controls.target.copy(home.target);
    controls.update();
    kick();
  };

  const onLoaded = (gltf: { scene: THREE.Group }) => {
    if (disposed) {
      disposeObject(gltf.scene);
      return;
    }
    model = gltf.scene;
    let triangles = 0;
    let meshes = 0;
    model.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      meshes += 1;
      const g = mesh.geometry;
      triangles += g.index ? g.index.count / 3 : (g.attributes.position?.count ?? 0) / 3;
      if (!g.attributes.normal) g.computeVertexNormals();
    });
    fit(model);
    scene.add(model);
    reset();
    resize();
    onStats({ triangles: Math.round(triangles), meshes });
    onStatus('ready');
  };
  const onFailed = (err: unknown) => {
    if (!disposed) onStatus('error', err instanceof Error ? err.message : 'The model could not be loaded.');
  };
  // A Blob is parsed from its bytes rather than fetched through an object URL: one copy less, no URL to revoke, and
  // it works whatever `connect-src` says (the server's CSP allows blob: for the textures three.js reads out of the GLB).
  if (typeof source === 'string') new GLTFLoader().load(source, onLoaded, (e) => onProgress(e.lengthComputable && e.total > 0 ? e.loaded / e.total : null), onFailed);
  else source.arrayBuffer().then((bytes) => { if (!disposed) new GLTFLoader().parse(bytes, '', onLoaded, onFailed); }, onFailed);

  resize();
  kick();

  return {
    setWireframe(on) {
      model?.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
          if ('wireframe' in m) (m as THREE.MeshStandardMaterial).wireframe = on;
        }
      });
      shadow.visible = !on && model !== null;
      kick();
    },
    setAutoRotate(on) {
      wantAuto = on;
      controls.autoRotate = on;
      kick();
    },
    reset,
    rotate(azimuth, polar) {
      const offset = camera.position.clone().sub(controls.target);
      const sph = new THREE.Spherical().setFromVector3(offset);
      sph.theta += azimuth;
      sph.phi = Math.min(controls.maxPolarAngle, Math.max(controls.minPolarAngle, sph.phi - polar));
      camera.position.copy(controls.target).add(new THREE.Vector3().setFromSpherical(sph));
      controls.update();
      kick();
    },
    zoom(factor) {
      const offset = camera.position.clone().sub(controls.target);
      const len = Math.min(controls.maxDistance, Math.max(controls.minDistance, offset.length() * factor));
      camera.position.copy(controls.target).add(offset.setLength(len));
      controls.update();
      kick();
    },
    snapshot() {
      if (disposed || !model) return Promise.resolve(null);
      const keep = { position: camera.position.clone(), target: controls.target.clone() };
      camera.position.copy(home.position);
      controls.target.copy(home.target);
      camera.lookAt(home.target);
      renderer.render(scene, camera);
      // The bitmap is copied when `toBlob` is called, so the frame just drawn is the one encoded.
      const done = new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.85));
      camera.position.copy(keep.position);
      controls.target.copy(keep.target);
      controls.update();
      kick();
      return done;
    },
    dispose() {
      disposed = true;
      if (raf) cancelAnimationFrame(raf);
      if (resumeTimer) clearTimeout(resumeTimer);
      ro.disconnect();
      io.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      controls.removeEventListener('start', onStart);
      controls.removeEventListener('end', onEnd);
      controls.removeEventListener('change', onChange);
      controls.dispose();
      if (model) disposeObject(model);
      shadow.geometry.dispose();
      shadowMat.dispose();
      shadowTex.dispose();
      env.dispose();
      room.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}

/**
 * three.js GLB viewer. Default export so routes load it with React.lazy and three stays out of the main bundle.
 */
export default function GlbViewer({ src, height = 360, autoRotate = true, className, label = '3D model', onReady }: GlbViewerProps) {
  const readyRef = useRef(onReady);
  readyRef.current = onReady;
  const hostRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<Stage | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  const [detail, setDetail] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [stats, setStats] = useState<{ triangles: number; meshes: number } | null>(null);
  const [wire, setWire] = useState(false);
  const [spin, setSpin] = useState(autoRotate);
  const [full, setFull] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    setStatus('loading');
    setProgress(null);
    setStats(null);
    setWire(false);
    // A new model starts as the props say: the button must not read "off" while it turns.
    setSpin(autoRotate);
    const stage = createStage(
      host,
      src,
      autoRotate,
      (s, d) => {
        setStatus(s);
        setDetail(d ?? '');
        if (s === 'ready') readyRef.current?.(() => stageRef.current?.snapshot() ?? Promise.resolve(null));
      },
      setProgress,
      setStats,
    );
    stageRef.current = stage;
    return () => {
      stage?.dispose();
      stageRef.current = null;
    };
  }, [src, autoRotate]);

  useEffect(() => {
    const onChange = () => setFull(document.fullscreenElement === rootRef.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const toggleWire = useCallback(() => {
    setWire((w) => {
      stageRef.current?.setWireframe(!w);
      return !w;
    });
  }, []);
  const toggleSpin = useCallback(() => {
    setSpin((s) => {
      stageRef.current?.setAutoRotate(!s);
      return !s;
    });
  }, []);
  const toggleFull = useCallback(() => {
    const el = rootRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen?.().catch(() => undefined);
  }, []);

  const onKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    const stage = stageRef.current;
    const action = glbKeyAction(e.key);
    if (!stage || !action) return;
    e.preventDefault();
    if ('rotate' in action) stage.rotate(action.rotate[0], action.rotate[1]);
    else if ('zoom' in action) stage.zoom(action.zoom);
    else stage.reset();
  }, []);

  const ready = status === 'ready';
  return (
    <div
      ref={rootRef}
      className={`mp-glb${full ? ' is-full' : ''}${className ? ` ${className}` : ''}`}
      style={full ? undefined : { height }}
      data-status={status}
      data-testid="glb-viewer"
    >
      <div className="mp-glb-floor" aria-hidden="true" />
      <div
        ref={hostRef} className="mp-glb-host" role="application" aria-roledescription="3D viewer" tabIndex={ready ? 0 : -1} onKeyDown={onKeyDown}
        aria-label={`${label}. Drag or use the arrow keys to rotate, scroll or + and - to zoom, 0 to fit it again.`}
      />

      {status === 'loading' ? (
        <div className="mp-glb-state" role="status">
          <span className="mp-glb-spinner" aria-hidden="true" />
          <span>Loading model{progress !== null ? ` ${Math.round(progress * 100)}%` : '…'}</span>
        </div>
      ) : null}
      {status === 'error' ? (
        <div className="mp-glb-state mp-glb-state--error" role="alert">
          <Box size={28} aria-hidden="true" />
          <strong>This model could not be shown</strong>
          <span>{detail || 'The file may be damaged or is not a GLB.'}</span>
        </div>
      ) : null}
      {status === 'no-webgl' ? (
        <div className="mp-glb-state" role="status">
          <Box size={28} aria-hidden="true" />
          <strong>3D preview is not available</strong>
          <span>This browser has WebGL turned off. You can still download the GLB file.</span>
        </div>
      ) : null}

      {ready && stats ? (
        <div className="mp-glb-stats" aria-label="Model statistics">
          {stats.triangles.toLocaleString()} triangles
        </div>
      ) : null}

      {ready ? (
        <div className="mp-glb-tools" role="toolbar" aria-label="3D view">
          <button type="button" className="mp-media-btn" aria-pressed={spin} onClick={toggleSpin} title={spin ? 'Stop turning' : 'Turn slowly'} aria-label="Auto-rotate">
            <RotateCw size={15} aria-hidden="true" />
          </button>
          <button type="button" className="mp-media-btn" aria-pressed={wire} onClick={toggleWire} title="Wireframe" aria-label="Wireframe">
            <Box size={15} aria-hidden="true" />
          </button>
          <button type="button" className="mp-media-btn" onClick={() => stageRef.current?.reset()} title="Reset view" aria-label="Reset view">
            <RotateCcw size={15} aria-hidden="true" />
          </button>
          <button type="button" className="mp-media-btn" onClick={toggleFull} title={full ? 'Exit full screen' : 'Full screen'} aria-label={full ? 'Exit full screen' : 'Full screen'}>
            {full ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
          </button>
        </div>
      ) : null}
    </div>
  );
}
