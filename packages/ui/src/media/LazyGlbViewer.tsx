import { Suspense, lazy, type ReactNode } from 'react';
import type { GlbViewerProps } from './GlbViewer';
import './media.css';

// three.js is only fetched when a model is first shown: bundlers put GlbViewer (and three) in a chunk of their own.
const GlbViewer = lazy(() => import('./GlbViewer'));

export interface LazyGlbViewerProps extends GlbViewerProps {
  /** Shown while the viewer code loads. Default: the viewer's own spinner. */
  fallback?: ReactNode;
}

/** The GLB viewer behind `React.lazy`, so importing `@moonpie/ui/media` does not pull three.js into a bundle. */
export function LazyGlbViewer({ fallback, ...props }: LazyGlbViewerProps) {
  const height = props.height ?? 360;
  return (
    <Suspense
      fallback={
        fallback ?? (
          <div className="mp-glb" style={{ height }} data-status="loading">
            <div className="mp-glb-state"><span className="mp-glb-spinner" aria-hidden /><span>Loading the 3D viewer…</span></div>
          </div>
        )
      }
    >
      <GlbViewer {...props} />
    </Suspense>
  );
}
