import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowUp, FlaskConical, Globe, ImageOff, ImagePlus, Paperclip, SlidersHorizontal, Sparkles, Square } from 'lucide-react';
import { IconThinking, Kbd, Tooltip, useDraft, useToast } from '@moonpie/ui';
import { AttachmentChip } from './Transcript';
import { DictateButton } from './ChatVoice';
import { joinDictation } from './lib/voice';
import { IMAGE_FILE_LIMIT, TEXT_FILE_LIMIT, newId, type ChatAttachment } from './lib/model';
import { IMAGE_TOKEN_HINT, classifyFile, estimateTokens } from './lib/request';
import { attachmentDrafts, chatDraftKey, chatSlot, memoryDraftStorage } from './lib/drafts';

export interface ComposerHandle {
  setText: (text: string) => void;
  focus: () => void;
  addFiles: (files: readonly File[]) => void;
}

export interface ComposerProps {
  /** Why sending is off, or null when it is possible. */
  blocked: string | null;
  /** Shown after `blocked` (a link to where it can be fixed). */
  blockedAction?: ReactNode;
  running: boolean;
  vision: boolean;
  modelLabel: string;
  thinking: boolean;
  onToggleThinking: () => void;
  /** Web tools for this chat. `available`: the credential may use them (the chip is hidden otherwise). `reason`: why they cannot be turned on. */
  tools?: { available: boolean; on: boolean; reason: string | null } | undefined;
  onToggleTools?: (() => void) | undefined;
  /** Media tools for this chat (generators of `GET /v1/capabilities`). `available`: at least one may be used (the chip is hidden otherwise). */
  media?: { available: boolean; on: boolean; kinds: string[] } | undefined;
  onToggleMedia?: (() => void) | undefined;
  onOpenSampling: () => void;
  /** Taste Test (the workflow): send what is typed to several models at once, names hidden. Absent: no chip. */
  onTasteTest?: ((text: string) => void) | undefined;
  /** Dictation (the mic button). `available`: the voice worker and a recording browser are there; `reason`: why not. */
  dictation?: { available: boolean; reason: string | null } | undefined;
  onSend: (text: string, attachments: ChatAttachment[]) => void;
  onStop: () => void;
  placeholder?: string;
  /** The conversation this draft belongs to (null: the chat not started yet). Render with `key` = this id. */
  conversationId?: string | null;
  /** Incognito: the draft is kept in memory only, never in sessionStorage. */
  incognito?: boolean;
}

const MAX_ATTACHMENTS = 8;
const MAX_IMAGE_EDGE = 1568;

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error('read failed'));
    r.readAsDataURL(blob);
  });
}

/** Read an image; large ones are scaled to 1568 px on the long edge and re-encoded, which is what the vision model sees anyway. */
async function readImage(file: File): Promise<{ dataUrl: string; mime: string }> {
  const keep = file.size <= 600_000 || file.type === 'image/gif';
  if (!keep && typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file);
      const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bmp.width, bmp.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bmp.width * scale));
      canvas.height = Math.max(1, Math.round(bmp.height * scale));
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
        bmp.close();
        const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/jpeg', 0.86));
        if (blob && blob.size < file.size) return { dataUrl: await readAsDataUrl(blob), mime: 'image/jpeg' };
      }
    } catch {
      /* fall through to the original bytes */
    }
  }
  return { dataUrl: await readAsDataUrl(file), mime: file.type };
}

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(
  { blocked, blockedAction, running, vision, modelLabel, thinking, onToggleThinking, tools, onToggleTools, media, onToggleMedia, onOpenSampling, onTasteTest, dictation, onSend, onStop, placeholder, conversationId = null, incognito = false },
  ref,
) {
  const slot = `${incognito ? 'incognito:' : ''}${chatSlot(conversationId)}`;
  const [text, setText, clearText] = useDraft(chatDraftKey(conversationId), '', incognito ? { storage: memoryDraftStorage } : {});
  const [atts, setAtts] = useState<ChatAttachment[]>(() => attachmentDrafts.get(slot));
  useEffect(() => attachmentDrafts.set(slot, atts), [slot, atts]);
  const [reading, setReading] = useState(0);
  /** Names of images that were pasted, dropped or picked while the model cannot read images. */
  const [refused, setRefused] = useState<string[]>([]);
  const ta = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const imagePicker = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const visionRef = useRef(vision);
  visionRef.current = vision;
  const attsRef = useRef(atts);
  attsRef.current = atts;

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, Math.max(160, Math.round(window.innerHeight * 0.34)))}px`;
  }, [text]);

  const addFiles = useCallback((files: readonly File[]) => {
    if (files.length === 0) return;
    const problems: string[] = [];
    const room = MAX_ATTACHMENTS - attsRef.current.length;
    const accepted: File[] = [];
    const noVision: string[] = [];
    for (const f of files) {
      const kind = classifyFile(f.name, f.type);
      if (kind === null) problems.push(`${f.name}: only images and text files can be attached.`);
      // An image for a model without vision is not attached at all: the notice above the box says why.
      else if (kind === 'image' && !visionRef.current) noVision.push(f.name || 'pasted image');
      else if (kind === 'image' && f.size > IMAGE_FILE_LIMIT) problems.push(`${f.name}: images can be up to 20 MB.`);
      else if (kind === 'text' && f.size > TEXT_FILE_LIMIT) problems.push(`${f.name}: text files can be up to 512 KB.`);
      else accepted.push(f);
    }
    if (accepted.length > room) {
      problems.push(`Up to ${MAX_ATTACHMENTS} attachments per message.`);
      accepted.length = Math.max(0, room);
    }
    if (noVision.length) setRefused((cur) => [...cur, ...noVision].slice(-4));
    if (problems.length) toast.toast({ tone: 'warn', title: problems.length === 1 ? 'Not attached' : `${problems.length} files not attached`, description: problems.slice(0, 3).join(' ') });
    if (accepted.length === 0) return;
    setReading((n) => n + accepted.length);
    for (const f of accepted) {
      const kind = classifyFile(f.name, f.type);
      const work = kind === 'image'
        ? readImage(f).then(({ dataUrl, mime }): ChatAttachment => ({ id: newId('a'), kind: 'image', name: f.name || 'pasted image', size: f.size, mime, dataUrl }))
        : f.text().then((t): ChatAttachment => ({ id: newId('a'), kind: 'text', name: f.name, size: f.size, mime: f.type || 'text/plain', text: t }));
      work
        .then((a) => setAtts((cur) => (cur.length >= MAX_ATTACHMENTS ? cur : [...cur, a])))
        .catch(() => toast.toast({ tone: 'danger', title: `Could not read ${f.name}` }))
        .finally(() => setReading((n) => n - 1));
    }
  }, [toast]);

  useImperativeHandle(ref, () => ({
    setText: (t) => {
      setText(t);
      requestAnimationFrame(() => {
        const el = ta.current;
        el?.focus();
        el?.setSelectionRange(t.length, t.length);
      });
    },
    focus: () => ta.current?.focus(),
    addFiles,
  }), [addFiles]);

  // Images attached while a vision model was chosen, then the model was switched: sending is held until they go.
  const strandedImages = !vision && atts.some((a) => a.kind === 'image');
  // The notice about refused images goes away once the model can read them.
  useEffect(() => {
    if (vision) setRefused([]);
  }, [vision]);
  const empty = text.trim() === '' && atts.length === 0;
  const canSend = !running && !blocked && !empty && reading === 0 && !strandedImages;
  const send = () => {
    if (!canSend) return;
    onSend(text.trim(), atts);
    clearText();
    setAtts([]);
    setRefused([]);
  };

  const tokens = estimateTokens(text) + atts.reduce((n, a) => n + (a.kind === 'image' ? IMAGE_TOKEN_HINT : estimateTokens(a.text ?? '')), 0);
  const hint = blocked ?? (strandedImages ? 'Remove the image to send this message.' : null);
  const imageNotice = strandedImages
    ? `${modelLabel} cannot read images on this server. Remove the image or pick a model with vision.`
    : refused.length > 0
      ? `${refused.length === 1 ? `${refused[0]} was` : `${refused.length} images were`} not attached: ${modelLabel} cannot read images on this server. Pick a model with vision to send pictures.`
      : null;
  const removeImages = () => {
    setAtts((cur) => cur.filter((a) => a.kind !== 'image'));
    setRefused([]);
  };

  return (
    <div className={clsx('chat-dock', running && 'chat-dock--running')}>
      <div className="chat-dock__glow" aria-hidden />
      <div className="chat-dock__box">
        <AnimatePresence initial={false}>
          {imageNotice && (
            <motion.div key="novision" className="chat-dock__noticewrap" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.18 }}>
              <div className="chat-dock__notice" role="status" data-testid="chat-image-notice">
                <ImageOff size={16} aria-hidden />
                <span>{imageNotice}</span>
                <button type="button" onClick={removeImages}>{strandedImages ? 'Remove images' : 'Dismiss'}</button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
        <AnimatePresence initial={false}>
          {(atts.length > 0 || reading > 0) && (
            <motion.div key="atts" className="chat-dock__atts" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.18 }}>
              <div className="chat-dock__attrow">
                <AnimatePresence initial={false}>
                  {atts.map((a) => (
                    <motion.span key={a.id} layout initial={{ scale: 0.7, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.7, opacity: 0 }} transition={{ type: 'spring', stiffness: 480, damping: 30 }}>
                      <AttachmentChip a={a} onRemove={() => setAtts((cur) => cur.filter((x) => x.id !== a.id))} />
                    </motion.span>
                  ))}
                </AnimatePresence>
                {reading > 0 && <span className="chat-att chat-att--reading chat-shimmer">Reading…</span>}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
        <textarea
          ref={ta} data-testid="chat-input" className="chat-dock__ta" rows={1} value={text} placeholder={placeholder ?? 'Ask anything'} aria-label="Message"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length) {
              e.preventDefault();
              addFiles(files);
            }
          }}
        />
        <div className="chat-dock__bar">
          <input
            ref={picker} type="file" multiple hidden tabIndex={-1} aria-hidden
            accept={`${vision ? 'image/png,image/jpeg,image/webp,image/gif,' : ''}text/*,.md,.json,.yaml,.yml,.toml,.csv,.log,.ts,.tsx,.js,.jsx,.py,.go,.rs,.java,.c,.h,.cpp,.cs,.rb,.php,.sh,.sql,.xml,.html,.css`}
            onChange={(e) => { addFiles([...(e.target.files ?? [])]); e.target.value = ''; }}
          />
          <Tooltip content={vision ? 'Attach images or text files' : `Attach text files. ${modelLabel} cannot read images on this server.`}>
            <button type="button" className="chat-dock__btn" aria-label={vision ? 'Attach images or text files' : 'Attach text files'} onClick={() => picker.current?.click()}>
              <Paperclip size={17} />
            </button>
          </Tooltip>
          <Tooltip content={vision ? 'This model reads images: attach, paste or drop one' : `${modelLabel} cannot read images on this server. Pick a model with vision to send pictures.`}>
            <button
              type="button" data-testid="chat-attach-image" className="chat-dock__btn" aria-label="Attach an image" aria-disabled={!vision}
              onClick={() => { if (vision) imagePicker.current?.click(); }}
            >
              {vision ? <ImagePlus size={17} /> : <ImageOff size={17} />}
            </button>
          </Tooltip>
          <input ref={imagePicker} type="file" multiple hidden tabIndex={-1} aria-hidden accept="image/png,image/jpeg,image/webp,image/gif" onChange={(e) => { addFiles([...(e.target.files ?? [])]); e.target.value = ''; }} />
          <Tooltip content={thinking ? 'Thinking is on. Click to turn it off.' : 'Thinking is off. Click to turn it on.'}>
            <button type="button" data-testid="chat-thinking-toggle" className={clsx('chat-dock__chip', thinking && 'chat-dock__chip--on')} aria-pressed={thinking} onClick={onToggleThinking}>
              <IconThinking size={16} /> <span className="chat-dock__chiplabel">Thinking</span> <b>{thinking ? 'On' : 'Off'}</b>
            </button>
          </Tooltip>
          {tools?.available && (
            <Tooltip content={tools.reason ?? (tools.on ? 'Web tools are on for this chat: the model may search the web and read pages through this server. Click to turn them off.' : 'Web tools are off. Turn them on to let the model search the web and read pages through this server.')}>
              <button
                type="button" data-testid="chat-tools-toggle" className={clsx('chat-dock__chip', tools.on && 'chat-dock__chip--on')} aria-pressed={tools.on}
                aria-disabled={tools.reason !== null && !tools.on} aria-label={`Web tools ${tools.on ? 'on' : 'off'}`}
                onClick={() => { if (tools.reason === null || tools.on) onToggleTools?.(); }}
              >
                <Globe size={15} aria-hidden /> <span className="chat-dock__chiplabel">Tools</span> <b>{tools.on ? 'On' : 'Off'}</b>
              </button>
            </Tooltip>
          )}
          {media?.available && (
            <Tooltip content={media.on ? `Media tools are on for this chat: the model may make ${media.kinds.join(', ')} on this server. Click to turn them off.` : `Media tools are off. Turn them on to let the model make ${media.kinds.join(', ')}.`}>
              <button
                type="button" data-testid="chat-media-toggle" className={clsx('chat-dock__chip', media.on && 'chat-dock__chip--on')} aria-pressed={media.on}
                aria-label={`Media tools ${media.on ? 'on' : 'off'}`} onClick={() => onToggleMedia?.()}
              >
                <Sparkles size={15} aria-hidden /> <span className="chat-dock__chiplabel">Media</span> <b>{media.on ? 'On' : 'Off'}</b>
              </button>
            </Tooltip>
          )}
          {onTasteTest && (
            <Tooltip content="Taste test: several models answer this with their names hidden, and you pick the one you like">
              <button type="button" data-testid="chat-taste-test" className="chat-dock__chip" aria-label="Taste test: ask several models at once" onClick={() => onTasteTest(text.trim())}>
                <FlaskConical size={15} aria-hidden /> <span className="chat-dock__chiplabel">Taste test</span>
              </button>
            </Tooltip>
          )}
          {dictation && (
            <DictateButton
              available={dictation.available} reason={dictation.reason}
              onText={(heard) => {
                setText((cur) => joinDictation(cur, heard));
                requestAnimationFrame(() => ta.current?.focus());
              }}
            />
          )}
          <Tooltip content="Sampling: temperature, limits, system prompt">
            <button type="button" className="chat-dock__btn" aria-label="Sampling settings" onClick={onOpenSampling}>
              <SlidersHorizontal size={16} />
            </button>
          </Tooltip>
          <span className="chat-dock__grow" />
          <span className={clsx('chat-dock__count mp-num', empty && 'chat-dock__count--idle')} aria-live="off">
            {empty ? <><Kbd>Enter</Kbd> to send · <Kbd>?</Kbd> shortcuts</> : <>{text.length.toLocaleString('en-US')} chars · ~{tokens.toLocaleString('en-US')} tokens</>}
          </span>
          {running ? (
            <Tooltip content="Stop the answer">
              <button type="button" data-testid="chat-stop" className="chat-send chat-send--stop" aria-label="Stop the answer" onClick={onStop}>
                <span className="chat-send__ring" aria-hidden />
                <Square size={13} fill="currentColor" />
              </button>
            </Tooltip>
          ) : (
            <Tooltip content={hint ?? 'Send'}>
              <button type="button" data-testid="chat-send" className="chat-send" aria-label="Send message" aria-disabled={!canSend} data-off={!canSend || undefined} onClick={send}>
                <ArrowUp size={18} strokeWidth={2.6} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>
      <AnimatePresence>
        {hint && (
          <motion.p key={hint} className="chat-dock__hint" role="status" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
            {hint}
            {blocked && blockedAction ? <> {blockedAction}</> : null}
          </motion.p>
        )}
      </AnimatePresence>
    </div>
  );
});
