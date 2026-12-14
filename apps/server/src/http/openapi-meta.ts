import type { z } from 'zod';
import {
  ActiveModelSchema, AdminPasswordResetSchema, ApiKeyCreateSchema, ApiKeySchema, ApiKeyUpdateSchema, ApiKeyWithSecretSchema, BackupCodesRegenerateSchema,
  BackupCodesSchema, BatchCreateSchema, BatchSchema, CHANNEL_ROUTES, ChannelConnectorCreateSchema, ChannelConnectorPatchSchema, ChannelIdentityPatchSchema,
  ChannelLinkCodeCreateSchema, ChannelNotifySchema, ChannelTestSchema, ChannelVerifySchema, DecisionsRequestSchema, DownloadsResponseSchema, EmailCodeSentSchema,
  EmailRemoveSchema, EmailSetSchema, EmailVerifySchema, FileWriteSchema, FitRequestSchema, FitResultSchema, FleetCreateSchema, HardwareProfileSchema, HealthSchema,
  HubSearchResponseSchema, LlmModelSchema, LlmStatusSchema, LoginRequestSchema, MailPasswordSchema, MailStatusSchema, MailTestResultSchema, MailTestSchema,
  ModelDownloadRequestSchema, ModelLibrarySchema, ModelPatchSchema, ModelUploadCreateSchema, NetworkReportSchema, PasswordChangeSchema, PermissionAnswerSchema,
  ProjectCreateSchema, ProjectUpdateSchema, QuestionAnswerSchema, RecoverAcceptedSchema, RecoverCompleteSchema, RecoverRequestSchema, RegisterModelRequestSchema,
  ROUTES, ScheduleCreateSchema, ScheduleNotificationsReadSchema, SchedulePreviewSchema, ScheduleUpdateSchema, WebhookCreateSchema, WebhookRotateSchema, WebhookTestSchema, WebhookUpdateSchema, SessionCreateSchema, SessionInfoSchema,
  SessionMessageSchema, SessionPatchSchema, SetupOwnerSchema, SetupStatusSchema, SystemInfoSchema, TotpSetupSchema, TunnelStatusSchema, UpdateCheckSchema,
  UserCreateSchema, UserDeleteSchema, UserImpactSchema, UserListSchema, UserPreferencesSchema, UserSchema, UserUpdateSchema, WhoAmISchema,
} from '@moonpie/shared';
import type { CapabilityKind } from '@moonpie/shared';

/**
 * What the route tables do not say about a route, for the OpenAPI document (openapi.ts): the zod schema of its
 * request body and of its answer, where the shared package has one. Keys are `METHOD path` exactly as registered.
 * Kept apart from the route tables so a route file never has to change to be described; the test checks that every
 * key here names a registered route.
 */
export interface RouteMeta {
  /** Overrides the summary taken from docs/API.md. */
  summary?: string;
  body?: z.ZodType;
  /** The 200 answer (or `status`). */
  response?: z.ZodType;
  /** Success status when it is not 200. */
  status?: number;
}

/** Named schemas: each appears once in `components.schemas` and is referenced from the operations. */
export const NAMED_SCHEMAS: Record<string, z.ZodType> = {
  LoginRequest: LoginRequestSchema,
  SessionInfo: SessionInfoSchema,
  PasswordChange: PasswordChangeSchema,
  BackupCodesRegenerate: BackupCodesRegenerateSchema,
  BackupCodes: BackupCodesSchema,
  TotpSetup: TotpSetupSchema,
  EmailSet: EmailSetSchema,
  EmailCodeSent: EmailCodeSentSchema,
  EmailVerify: EmailVerifySchema,
  EmailRemove: EmailRemoveSchema,
  RecoverRequest: RecoverRequestSchema,
  RecoverAccepted: RecoverAcceptedSchema,
  RecoverComplete: RecoverCompleteSchema,
  UserPreferences: UserPreferencesSchema,
  User: UserSchema,
  UserCreate: UserCreateSchema,
  AdminPasswordReset: AdminPasswordResetSchema,
  WhoAmI: WhoAmISchema,
  ApiKey: ApiKeySchema,
  ApiKeyCreate: ApiKeyCreateSchema,
  ApiKeyUpdate: ApiKeyUpdateSchema,
  ApiKeyWithSecret: ApiKeyWithSecretSchema,
  MailStatus: MailStatusSchema,
  MailPassword: MailPasswordSchema,
  MailTest: MailTestSchema,
  MailTestResult: MailTestResultSchema,
  Health: HealthSchema,
  ActiveModel: ActiveModelSchema,
  SystemInfo: SystemInfoSchema,
  SetupStatus: SetupStatusSchema,
  SetupOwner: SetupOwnerSchema,
  UpdateCheck: UpdateCheckSchema,
  Downloads: DownloadsResponseSchema,
  TunnelStatus: TunnelStatusSchema,
  NetworkReport: NetworkReportSchema,
  LlmStatus: LlmStatusSchema,
  LlmModel: LlmModelSchema,
  ModelDownloadRequest: ModelDownloadRequestSchema,
  ModelLibrary: ModelLibrarySchema,
  HardwareProfile: HardwareProfileSchema,
  FitRequest: FitRequestSchema,
  FitResult: FitResultSchema,
  HubSearchResponse: HubSearchResponseSchema,
  ModelUploadCreate: ModelUploadCreateSchema,
  RegisterModelRequest: RegisterModelRequestSchema,
  ModelPatch: ModelPatchSchema,
  BatchCreate: BatchCreateSchema,
  Batch: BatchSchema,
  DecisionsRequest: DecisionsRequestSchema,
  ProjectCreate: ProjectCreateSchema,
  ProjectUpdate: ProjectUpdateSchema,
  FileWrite: FileWriteSchema,
  SessionCreate: SessionCreateSchema,
  SessionPatch: SessionPatchSchema,
  SessionMessage: SessionMessageSchema,
  PermissionAnswer: PermissionAnswerSchema,
  QuestionAnswer: QuestionAnswerSchema,
  FleetCreate: FleetCreateSchema,
  ScheduleCreate: ScheduleCreateSchema,
  ScheduleUpdate: ScheduleUpdateSchema,
  SchedulePreview: SchedulePreviewSchema,
  ScheduleNotificationsRead: ScheduleNotificationsReadSchema,
  WebhookCreate: WebhookCreateSchema,
  WebhookUpdate: WebhookUpdateSchema,
  WebhookRotate: WebhookRotateSchema,
  WebhookTest: WebhookTestSchema,
  ChannelVerify: ChannelVerifySchema,
  ChannelConnectorCreate: ChannelConnectorCreateSchema,
  ChannelConnectorPatch: ChannelConnectorPatchSchema,
  ChannelTest: ChannelTestSchema,
  ChannelLinkCodeCreate: ChannelLinkCodeCreateSchema,
  ChannelIdentityPatch: ChannelIdentityPatchSchema,
  ChannelNotify: ChannelNotifySchema,
};

const R = ROUTES;
const C = CHANNEL_ROUTES;

export const ROUTE_META: Record<string, RouteMeta> = {
  [`GET ${R.health}`]: { response: HealthSchema },
  [`GET ${R.apiHealth}`]: { response: HealthSchema },
  [`GET ${R.activeModel}`]: { response: ActiveModelSchema },

  [`POST ${R.authLogin}`]: { body: LoginRequestSchema, response: SessionInfoSchema },
  [`GET ${R.authMe}`]: { response: SessionInfoSchema },
  [`GET ${R.authWhoami}`]: { response: WhoAmISchema },
  [`POST ${R.authPassword}`]: { body: PasswordChangeSchema, status: 204 },
  [`POST ${R.authTotpSetup}`]: { response: TotpSetupSchema },
  [`POST ${R.authBackupCodes}`]: { body: BackupCodesRegenerateSchema, response: BackupCodesSchema },
  [`POST ${R.authEmail}`]: { body: EmailSetSchema, response: EmailCodeSentSchema },
  [`POST ${R.authEmailVerify}`]: { body: EmailVerifySchema, response: SessionInfoSchema },
  [`DELETE ${R.authEmail}`]: { body: EmailRemoveSchema },
  [`POST ${R.authRecover}`]: { body: RecoverRequestSchema, response: RecoverAcceptedSchema, status: 202 },
  [`POST ${R.authRecoverComplete}`]: { body: RecoverCompleteSchema, status: 204 },
  [`PUT ${R.authPreferences}`]: { body: UserPreferencesSchema },
  [`POST ${R.users}`]: { body: UserCreateSchema, response: UserSchema },
  [`POST ${R.userPassword}`]: { body: AdminPasswordResetSchema },
  [`GET ${R.users}`]: { response: UserListSchema },
  [`PATCH ${R.user}`]: { body: UserUpdateSchema, response: UserSchema },
  [`GET ${R.userImpact}`]: { response: UserImpactSchema },
  [`DELETE ${R.user}`]: { body: UserDeleteSchema },

  [`GET ${R.mail}`]: { response: MailStatusSchema },
  [`PUT ${R.mailPassword}`]: { body: MailPasswordSchema },
  [`POST ${R.mailTest}`]: { body: MailTestSchema, response: MailTestResultSchema },

  [`POST ${R.keys}`]: { body: ApiKeyCreateSchema, response: ApiKeyWithSecretSchema, status: 201 },
  [`PATCH ${R.key}`]: { body: ApiKeyUpdateSchema, response: ApiKeySchema },

  [`GET ${R.system}`]: { response: SystemInfoSchema },
  [`GET ${R.systemUpdateCheck}`]: { response: UpdateCheckSchema },
  [`GET ${R.systemDownloads}`]: { response: DownloadsResponseSchema },
  [`GET ${R.tunnel}`]: { response: TunnelStatusSchema },
  [`GET ${R.systemNetwork}`]: { response: NetworkReportSchema },
  [`GET ${R.setupStatus}`]: { response: SetupStatusSchema },
  [`POST ${R.setupOwner}`]: { body: SetupOwnerSchema },
  [`GET ${R.llmStatus}`]: { response: LlmStatusSchema },
  [`PUT ${R.modelRegistryEntry}`]: { body: LlmModelSchema },

  [`POST ${R.modelDownloads}`]: { body: ModelDownloadRequestSchema },
  [`GET ${R.modelLibrary}`]: { response: ModelLibrarySchema },
  [`GET ${R.modelHardware}`]: { response: HardwareProfileSchema },
  [`POST ${R.modelFit}`]: { body: FitRequestSchema, response: FitResultSchema },
  [`GET ${R.modelHubSearch}`]: { response: HubSearchResponseSchema },
  [`POST ${R.modelUploads}`]: { body: ModelUploadCreateSchema },
  [`POST ${R.modelLlm}`]: { body: RegisterModelRequestSchema },
  [`PATCH ${R.modelLlmEntry}`]: { body: ModelPatchSchema },

  [`POST ${R.batches}`]: { body: BatchCreateSchema, response: BatchSchema },
  [`GET ${R.batch}`]: { response: BatchSchema },
  [`POST ${R.decisions}`]: { body: DecisionsRequestSchema },

  [`POST ${R.projects}`]: { body: ProjectCreateSchema },
  [`PATCH ${R.project}`]: { body: ProjectUpdateSchema },
  [`PUT ${R.projectFiles}`]: { body: FileWriteSchema },
  [`POST ${R.projectSessions}`]: { body: SessionCreateSchema },
  [`PATCH ${R.agentSession}`]: { body: SessionPatchSchema },
  [`POST ${R.agentSessionMessages}`]: { body: SessionMessageSchema },
  [`POST ${R.agentSessionPermission}`]: { body: PermissionAnswerSchema },
  [`POST ${R.agentSessionQuestion}`]: { body: QuestionAnswerSchema },
  [`POST ${R.fleets}`]: { body: FleetCreateSchema },

  [`POST ${R.schedules}`]: { body: ScheduleCreateSchema },
  [`PATCH ${R.schedule}`]: { body: ScheduleUpdateSchema },
  [`POST ${R.schedulePreview}`]: { body: SchedulePreviewSchema },
  [`POST ${R.scheduleNotificationsRead}`]: { body: ScheduleNotificationsReadSchema },
  [`POST ${R.webhooks}`]: { body: WebhookCreateSchema },
  [`PATCH ${R.webhook}`]: { body: WebhookUpdateSchema },
  [`POST ${R.webhookRotate}`]: { body: WebhookRotateSchema },
  [`POST ${R.webhookTest}`]: { body: WebhookTestSchema },

  [`POST ${C.verify}`]: { body: ChannelVerifySchema },
  [`POST ${C.connectors}`]: { body: ChannelConnectorCreateSchema },
  [`PATCH ${C.connector}`]: { body: ChannelConnectorPatchSchema },
  [`POST ${C.connectorTest}`]: { body: ChannelTestSchema },
  [`POST ${C.linkCodes}`]: { body: ChannelLinkCodeCreateSchema },
  [`PATCH ${C.identity}`]: { body: ChannelIdentityPatchSchema },
  [`POST ${C.notify}`]: { body: ChannelNotifySchema },
};

/**
 * The create route of each generator kind: its request body is the `job_schema` `GET /v1/capabilities` publishes
 * for the installed model, so the document matches what this server validates against.
 */
export const KIND_CREATE_ROUTES: Partial<Record<CapabilityKind, string>> = {
  image: 'POST /v1/images/generations',
  cutout: 'POST /v1/images/cutout',
  upscale: 'POST /v1/images/upscale',
  '3d': 'POST /v1/assets',
  sound: 'POST /v1/sounds',
  music: 'POST /v1/music',
  video: 'POST /v1/videos',
  voice: 'POST /v1/audio/speech',
};

/** Tag of a route (the sections of the explorer), by path prefix; the first match wins. */
export const TAG_RULES: [RegExp, string][] = [
  [/^\/(health|api\/health|v1\/active-model|v1\/openapi\.json)$/, 'Health'],
  [/^\/v1\/(models|chat|completions|embeddings|responses|messages)(\/|$)/, 'LLM'],
  [/^\/api\/llm(\/|$)/, 'LLM'],
  [/^\/v1\/(decide|systemone|decisions)(\/|$)/, 'Decisions'],
  [/^\/v1\/batches(\/|$)/, 'Batches'],
  [/^\/v1\/tools\//, 'Web tools'],
  [/^\/v1\/audio\//, 'Voice'],
  [/^\/(v1\/avatars|avatar)(\/|$)/, 'Avatar'],
  [/^\/v1\/(music)(\/|$)/, 'Music'],
  [/^\/v1\/(capabilities|jobs|images|assets|engines|exports|sounds|videos)(\/|$)/, 'Generators'],
  [/^\/api\/studio\//, 'Studio page'],
  [/^\/api\/auth\/users(\/|$)/, 'Users'],
  [/^\/api\/auth\//, 'Auth'],
  [/^\/api\/keys(\/|$)/, 'Keys'],
  [/^\/api\/models(\/|$)/, 'Models'],
  [/^\/api\/pool(\/|$)/, 'Pool'],
  [/^\/api\/oven(\/|$)/, 'Pool'],
  [/^\/api\/preload(\/|$)/, 'Preload'],
  [/^\/api\/thermal(\/|$)/, 'Thermals'],
  [/^\/(api\/monitor(\/|$)|metrics$)/, 'Monitor'],
  [/^\/api\/(projects|sessions|fleets|agents)(\/|$)/, 'Agents'],
  [/^\/api\/schedules(\/|$)/, 'Schedules'],
  [/^\/(api\/webhooks|hooks\/in)(\/|$)/, 'Webhooks'],
  [/^\/api\/channels(\/|$)/, 'Channels'],
  [/^\/api\/incognito(\/|$)/, 'Incognito'],
  [/^\/api\/(mail)(\/|$)/, 'Mail'],
  [/^\/api\/setup(\/|$)/, 'Setup'],
  [/^\/(api\/(system|services|tunnel|audit|settings)|downloads)(\/|$)/, 'System'],
];

/** One line per tag, shown under the section heading. */
export const TAG_DESCRIPTIONS: Record<string, string> = {
  Health: 'Is the server up, and this document.',
  LLM: 'Chat, completions, embeddings and the language models (OpenAI and Anthropic shapes).',
  Decisions: 'Fast structured decisions by the decision models.',
  Batches: 'Many chat requests in one go, run in the background.',
  'Web tools': 'Search the web and fetch pages for a model.',
  Voice: 'Text to speech and the voice library.',
  Avatar: 'The talking avatar.',
  Music: 'Songs and instrumentals.',
  Generators: 'Images, 3D, sound and video: create jobs, follow them, fetch the results.',
  'Studio page': 'The job routes a single-studio page uses.',
  Users: 'Accounts on this server (admin).',
  Auth: 'Sign-in, two-factor, recovery and your own account.',
  Keys: 'API keys and their usage.',
  Models: 'The model registry, downloads and the model library.',
  Pool: 'The GPU pool: what is loaded where.',
  Preload: 'Keeping model files in memory.',
  Thermals: 'GPU temperature profiles and quiet hours.',
  Monitor: 'Live numbers, history, usage and the request log.',
  Agents: 'Projects, agent sessions, fleets and workspaces.',
  Schedules: 'Agent tasks that run on a timetable.',
  Webhooks: 'Secret URLs an outside system calls to start an agent run or a job set up in advance.',
  Channels: 'Chat with your agents from Telegram, Discord, Slack or Matrix.',
  Incognito: 'Requests that leave no trace.',
  Mail: 'Outgoing mail.',
  Setup: 'First-run setup.',
  System: 'Settings, services, the tunnel, backups and downloads.',
};
