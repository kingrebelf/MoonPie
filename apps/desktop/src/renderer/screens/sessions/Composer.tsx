import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowUp, AtSign, ChevronDown, FileText, Gauge, Image as ImageIcon, MousePointerClick, Paperclip, Slash, Square, X } from 'lucide-react';
import { Menu, Tooltip } from '@moonpie/ui';
import { ContextMeter, type ContextView } from '@moonpie/ui/context-meter';
import { modeLabel, modelLabel, type Attachment, type EnvSpec, type PermissionMode } from '../../../shared/types';
import { composerDrafts } from './drafts';
import { call } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { BypassConfirm, MODE_ICONS, envIcon, modeMenuItems, modelMenuItems, modelName, modeTone, useModels } from '../../components/common';
import { EnvPicker } from '../../components/EnvPicker';
import { MediaChipRow } from './MediaCards';
import { handleMediaDrop, useComposerInserts } from '../studio/bus';
import { DictateButton } from '../../components/VoiceIo';
import { insertDictation } from '../../../shared/voice-io';

export interface SlashCommand {
  name: string;
  /** Shown after the name, e.g. `<title>`. */
  args?: string;
  description: string;
  /** Return false to keep the text in the box (e.g. the argument was not understood). */
  run(arg: string): boolean | void | Promise<boolean | void>;
}

export interface ComposerProps {
  env: EnvSpec | null;
  envText: string;
  model: string;
  mode: PermissionMode;
  serverId: string | null;
  /** The open session (dictation goes to its server, incognito when it is); null for a new one. */
  sessionId?: string | null;
  computerUse: boolean;
  running: boolean;
  /** The context meter (null: nothing known yet). Clicking it opens the info panel on Context. */
  context: ContextView | null;
  onContext: () => void;
  tokensPerSec: number | null;
  /** Environment can only change between runs. */
  locked: boolean;
  remote?: boolean;
  commands: SlashCommand[];
  placeholder?: string;
  focusKey: string;
  onEnv(env: EnvSpec): void;
  onModel(model: string): void;
  onMode(mode: PermissionMode, confirmed: boolean): void;
  onComputer(enabled: boolean): void;
  onSend(text: string, attachments: Attachment[]): Promise<boolean>;
  onStop(): void;
}

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const MAX_IMAGE_BYTES = 11 * 1024 * 1024;

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.readAsDataURL(file);
  });
}

type Popup = { kind: 'slash'; query: string } | { kind: 'mention'; query: string; start: number } | null;

export function Composer(props: ComposerProps) {
  const { env, running, commands } = props;
  const toast = useApp((s) => s.toast);
  // The draft of this session (the composer is keyed by session: another session has its own).
  const [text, setText] = useState(() => composerDrafts.get(props.focusKey).text);
  const [attachments, setAttachments] = useState<Attachment[]>(() => composerDrafts.get(props.focusKey).attachments);
  useEffect(() => composerDrafts.set(props.focusKey, { text, attachments }), [props.focusKey, text, attachments]);
  const [sending, setSending] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const models = useModels(props.serverId);
  const [envOpen, setEnvOpen] = useState(false);
  const [confirmBypass, setConfirmBypass] = useState(false);
  const [popup, setPopup] = useState<Popup>(null);
  const [index, setIndex] = useState(0);
  const [files, setFiles] = useState<string[]>([]);
  const area = useRef<HTMLTextAreaElement>(null);
  // Studio results sent to this session ("Send to session", a dropped gallery item) land in the box.
  useComposerInserts(props.focusKey, (insert) => setText((cur) => (cur.trim() ? `${cur.replace(/\s*$/, ' ')}${insert}` : insert)));
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    area.current?.focus();
  }, [props.focusKey]);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(280, Math.max(44, el.scrollHeight))}px`;
  }, [text]);

  /* ---------------------------------------------------- popups */

  const refreshPopup = useCallback((value: string, caret: number) => {
    if (/^\/[\w-]*$/.test(value)) {
      setPopup({ kind: 'slash', query: value.slice(1).toLowerCase() });
      setIndex(0);
      return;
    }
    const before = value.slice(0, caret);
    const m = /(^|\s)@([^\s@]*)$/.exec(before);
    if (m) {
      setPopup({ kind: 'mention', query: m[2]!, start: caret - m[2]!.length - 1 });
      setIndex(0);
      return;
    }
    setPopup(null);
  }, []);

  const mentionQuery = popup?.kind === 'mention' ? popup.query : null;
  useEffect(() => {
    if (mentionQuery === null || !env) return;
    let live = true;
    const timer = setTimeout(() => {
      call('env.searchFiles', { env, query: mentionQuery, limit: 12 }).then(
        (res) => live && setFiles(res.files),
        () => live && setFiles([]),
      );
    }, 90);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mentionQuery, env && JSON.stringify(env)]);

  const slashMatches = popup?.kind === 'slash' ? commands.filter((c) => c.name.startsWith(popup.query)) : [];
  const popupItems = popup?.kind === 'slash' ? slashMatches.length : popup?.kind === 'mention' ? files.length : 0;

  const pickMention = (file: string) => {
    if (popup?.kind !== 'mention') return;
    const el = area.current;
    const caret = el?.selectionStart ?? text.length;
    const insert = /\s/.test(file) ? `@"${file}" ` : `@${file} `;
    const next = text.slice(0, popup.start) + insert + text.slice(caret);
    setText(next);
    setPopup(null);
    requestAnimationFrame(() => {
      const pos = popup.start + insert.length;
      el?.focus();
      el?.setSelectionRange(pos, pos);
    });
  };

  const runCommand = async (cmd: SlashCommand, arg: string) => {
    setPopup(null);
    const keep = await cmd.run(arg.trim());
    if (keep !== false) setText('');
  };

  /* ------------------------------------------------ attachments */

  const addFiles = useCallback(
    async (list: File[]) => {
      const next: Attachment[] = [];
      for (const file of list.slice(0, 10)) {
        const path = window.moonpie.pathForFile(file);
        if (IMAGE_TYPES.includes(file.type)) {
          if (file.size > MAX_IMAGE_BYTES) {
            toast('warn', 'Image too large', `${file.name} is over 11 MB.`);
            continue;
          }
          next.push({ kind: 'image', name: file.name || 'pasted image', mimeType: file.type as 'image/png', dataBase64: await readBase64(file) });
        } else if (path) next.push({ kind: 'file', name: file.name, path });
        else if (file.size <= 300_000) next.push({ kind: 'text', name: file.name || 'pasted text', text: await file.text() });
        else toast('warn', 'File not attached', `${file.name} has no path on this computer and is too large to paste.`);
      }
      if (next.length) setAttachments((cur) => [...cur, ...next].slice(0, 20));
    },
    [toast],
  );

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = [...e.clipboardData.files];
    if (pasted.length) {
      e.preventDefault();
      void addFiles(pasted);
    }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (handleMediaDrop(e, props.focusKey)) return;
    const dropped = [...e.dataTransfer.files];
    if (dropped.length) void addFiles(dropped);
  };

  /* ------------------------------------------------------- send */

  const submit = async () => {
    const value = text.trim();
    if (sending) return;
    const slash = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(value);
    if (slash) {
      const cmd = commands.find((c) => c.name === slash[1]!.toLowerCase());
      if (cmd) return void runCommand(cmd, slash[2] ?? '');
      toast('warn', `Unknown command /${slash[1]}`, 'Type / to see the commands.');
      return;
    }
    if (!value && attachments.length === 0) return;
    setSending(true);
    // Sending a new session's first message opens the session, which swaps this composer out before the answer:
    // the draft goes now, and comes back if the send fails.
    const key = props.focusKey;
    composerDrafts.clear(key);
    try {
      if (await props.onSend(value, attachments)) {
        setText('');
        setAttachments([]);
      } else composerDrafts.set(key, { text, attachments });
    } catch (e) {
      composerDrafts.set(key, { text, attachments });
      throw e;
    } finally {
      setSending(false);
      area.current?.focus();
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (popup && popupItems > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + popupItems) % popupItems);
        return;
      }
      // The Enter that confirms an input-method composition (Japanese, Chinese…) must not pick from the popup.
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing)) {
        e.preventDefault();
        if (popup.kind === 'slash') {
          const cmd = slashMatches[index]!;
          if (cmd.args && e.key === 'Tab') {
            setText(`/${cmd.name} `);
            setPopup(null);
          } else void runCommand(cmd, '');
        } else pickMention(files[index]!);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPopup(null);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };


  const chipButton = (opts: { icon: ReactNode; label: string; tone?: string | undefined; onClick?: () => void; testId: string; disabled?: boolean; caret?: boolean }) => (
    <button type="button" className="cchip" data-tone={opts.tone} onClick={opts.onClick} disabled={opts.disabled} data-testid={opts.testId}>
      {opts.icon}
      <span className="truncate">{opts.label}</span>
      {opts.caret !== false && <ChevronDown size={12} className="cchip__caret" />}
    </button>
  );
  const chip = (opts: { icon: ReactNode; label: string; tone?: string; onClick: () => void; testId: string; title: string; disabled?: boolean; caret?: boolean }) => (
    <Tooltip content={opts.title}>{chipButton(opts)}</Tooltip>
  );

  return (
    <div className="composer" data-drag={dragOver || undefined} onDragOver={(e) => (e.preventDefault(), setDragOver(true))} onDragLeave={() => setDragOver(false)} onDrop={onDrop} data-testid="composer">
      {popup && popupItems > 0 && (
        <div className="composer__popup" role="listbox">
          {popup.kind === 'slash'
            ? slashMatches.map((c, i) => (
                <button key={c.name} type="button" role="option" aria-selected={i === index} className="popover__item" data-active={i === index} onMouseEnter={() => setIndex(i)} onClick={() => (c.args ? (setText(`/${c.name} `), setPopup(null), area.current?.focus()) : void runCommand(c, ''))} data-testid={`slash-${c.name}`}>
                  <Slash size={14} className="muted" />
                  <span className="mono">
                    {c.name}
                    {c.args ? <span className="muted"> {c.args}</span> : null}
                  </span>
                  <span className="muted small grow truncate" style={{ textAlign: 'right' }}>
                    {c.description}
                  </span>
                </button>
              ))
            : files.map((f, i) => (
                <button key={f} type="button" role="option" aria-selected={i === index} className="popover__item" data-active={i === index} onMouseEnter={() => setIndex(i)} onClick={() => pickMention(f)} data-testid="mention-option">
                  <FileText size={14} className="muted" />
                  <span className="mono truncate">{f}</span>
                </button>
              ))}
        </div>
      )}
      {popup?.kind === 'mention' && files.length === 0 && env && (
        <div className="composer__popup">
          <div className="popover__item muted small">
            <AtSign size={14} /> No file matches "{popup.query}" in {props.envText}
          </div>
        </div>
      )}

      {attachments.length > 0 && (
        <div className="composer__attachments">
          {attachments.map((a, i) => (
            <span key={i} className="attach" data-testid="attachment">
              {a.kind === 'image' ? <img src={`data:${a.mimeType};base64,${a.dataBase64}`} alt="" /> : <FileText size={14} />}
              <span className="truncate">{a.name}</span>
              <button type="button" aria-label={`Remove ${a.name}`} onClick={() => setAttachments((cur) => cur.filter((_, j) => j !== i))}>
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}

      <textarea
        ref={area}
        className="composer__input"
        value={text}
        rows={1}
        placeholder={props.placeholder ?? (running ? 'Steer the agent while it works…' : 'Ask for something, / for commands, @ to mention a file')}
        onChange={(e) => {
          setText(e.target.value);
          refreshPopup(e.target.value, e.target.selectionStart);
        }}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onBlur={() => setTimeout(() => setPopup(null), 150)}
        spellCheck
        data-testid="composer-input"
      />

      <MediaChipRow serverId={props.serverId} hidden={props.remote} />
      <div className="composer__bar">
        <div className="composer__chips">
          {chip({ icon: env ? envIcon(env, 14) : <FileText size={14} />, label: env ? props.envText : 'Choose a folder', onClick: () => setEnvOpen(true), testId: 'composer-env', title: props.locked ? 'The environment can change once the agent is idle' : 'Where the agent works', disabled: props.locked || props.remote, tone: env ? undefined : 'warn' })}
          <Menu
            label="Model"
            align="start"
            tooltip={running ? 'The model can change once the agent is idle' : 'Model for this session'}
            items={modelMenuItems(models, props.model, props.onModel, props.serverId)}
            trigger={chipButton({ icon: null, label: modelName(models, props.model), testId: 'composer-model', disabled: running || props.remote })}
          />
          <Menu
            label="Permission mode"
            align="start"
            className="composer__modemenu"
            tooltip="Permission mode for this session"
            items={modeMenuItems(props.mode, (m) => {
              if (m === 'bypass' && props.mode !== 'bypass') setConfirmBypass(true);
              else props.onMode(m, false);
            })}
            trigger={chipButton({ icon: MODE_ICONS[props.mode](14), label: modeLabel(props.mode), tone: modeTone(props.mode), testId: 'composer-mode', disabled: props.remote })}
          />
          {!props.remote && (
            <Tooltip content={props.computerUse ? 'Computer control is on for this session: the agent may see the screen and use the mouse and keyboard.' : 'Let the agent see the screen and use the mouse and keyboard (off)'}>
              <button type="button" className="cchip" data-tone={props.computerUse ? 'gold' : undefined} aria-pressed={props.computerUse} disabled={running} onClick={() => props.onComputer(!props.computerUse)} data-testid="composer-computer">
                <MousePointerClick size={14} />
                {props.computerUse && <span>Computer</span>}
              </button>
            </Tooltip>
          )}
        </div>
        <div className="composer__right">
          {props.tokensPerSec !== null && props.tokensPerSec > 0 && (
            <Tooltip content="Output speed of the last response">
              <span className="composer__speed mp-num" data-testid="tokens-per-sec">
                <Gauge size={13} /> {props.tokensPerSec.toFixed(props.tokensPerSec < 10 ? 1 : 0)} tok/s
              </span>
            </Tooltip>
          )}
          {props.context && <ContextMeter view={props.context} onClick={props.onContext} className="composer__ctx" data-testid="context-meter" />}
          <input ref={fileInput} type="file" multiple hidden onChange={(e) => (void addFiles([...(e.target.files ?? [])]), (e.target.value = ''))} data-testid="composer-file" />
          <DictateButton
            target={props.sessionId ? { sessionId: props.sessionId } : { serverId: props.serverId }}
            onText={(spoken) => {
              setText((cur) => insertDictation(cur, spoken));
              requestAnimationFrame(() => {
                const el = area.current;
                el?.focus();
                el?.setSelectionRange(el.value.length, el.value.length);
              });
            }}
            testId="composer-dictate"
          />
          <Tooltip content="Attach images or files (you can also paste or drop them)">
            <button type="button" className="mp-btn mp-btn--ghost mp-btn--sm mp-btn--icon" aria-label="Attach" onClick={() => fileInput.current?.click()}>
              <Paperclip size={16} />
            </button>
          </Tooltip>
          {running && (
            <Tooltip content="Interrupt (Esc)">
              <button type="button" className="composer__send composer__send--stop" aria-label="Interrupt" onClick={props.onStop} data-testid="composer-stop">
                <Square size={13} fill="currentColor" />
              </button>
            </Tooltip>
          )}
          <Tooltip content={running ? 'Send to the running agent (Enter)' : 'Send (Enter)'}>
            <button type="button" className="composer__send" aria-label="Send" disabled={sending || (!text.trim() && attachments.length === 0) || !env} onClick={() => void submit()} data-testid="composer-send">
              <ArrowUp size={17} strokeWidth={2.6} />
            </button>
          </Tooltip>
        </div>
      </div>
      {dragOver && (
        <div className="composer__drop">
          <ImageIcon size={20} /> Drop to attach
        </div>
      )}
      <EnvPicker open={envOpen} onClose={() => setEnvOpen(false)} value={env} onPick={props.onEnv} />
      <BypassConfirm
        open={confirmBypass}
        onClose={() => setConfirmBypass(false)}
        onConfirm={() => {
          setConfirmBypass(false);
          props.onMode('bypass', true);
        }}
      />
    </div>
  );
}
