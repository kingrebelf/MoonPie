/**
 * `@moonpie/ui/avatar-studio`: the Avatar studio (profiles from a person's footage, guided recording, quality checks,
 * lip-sync training, talking videos), shared by the web Studio and the desktop Studio. Each host passes an
 * `AvatarStudioHost` adapter.
 */
export { AvatarStudio, type AvatarStudioProps, type AvatarStudioTab } from './AvatarStudio';
export { AVATAR_CONSENT_LABEL, ConsentCheck, type ConsentCheckProps } from './ConsentCheck';
export { Recorder, recorderMime, type RecorderProps } from './Recorder';
export * from './model';
export * from './scripts';
export { ScriptPrompter, ScriptParagraph, prompterPrefsStore, usePrompterPrefs, type ScriptPrompterProps } from './ScriptPrompter';
export { AUTO_STOP_SLACK_S, startTake, type RecordedTake, type TakeHandle, type TakeRecorderOptions } from './take-recorder';
