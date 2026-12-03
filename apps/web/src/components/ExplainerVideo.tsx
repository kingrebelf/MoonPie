import { useState } from 'react';
import { Play } from 'lucide-react';
import { Button, Dialog } from '@moonpie/ui';

/** A narrated explainer video in a dialog (the app's pages and the workflows share it). */
export function ExplainerDialog({ title, tagline, video, poster, open, onClose }: { title: string; tagline?: string; video: string; poster?: string; open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onClose={onClose} width={900} title={title} description={tagline}>
      <video className="explainer-video" src={video} poster={poster} controls autoPlay playsInline preload="metadata" data-testid="explainer-video" />
    </Dialog>
  );
}

/** "How it works": opens the explainer video. */
export function ExplainerButton({ title, tagline, video, poster, label = 'How it works' }: { title: string; tagline?: string; video: string; poster?: string; label?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="ghost" icon={<Play size={14} />} onClick={() => setOpen(true)} data-testid="explainer-button">{label}</Button>
      {open && <ExplainerDialog title={title} tagline={tagline} video={video} poster={poster} open={open} onClose={() => setOpen(false)} />}
    </>
  );
}
