export type ChatId = number | string;

export interface ModelOption { id: string; label: string; maxContextWindow?: number }
export interface TelegramUser { id: number }
export interface TelegramChat { id: number; type?: string }
export interface TelegramPhotoSize { file_id: string; file_unique_id: string; width: number; height: number; file_size?: number }
export interface TelegramDocument { file_id: string; file_name?: string; mime_type?: string; file_size?: number }
export interface TelegramVoice { file_id: string; duration: number; mime_type?: string; file_size?: number }
export interface TelegramAudio { file_id: string; duration: number; performer?: string; title?: string; file_name?: string; mime_type?: string; file_size?: number }
export interface TelegramVideo { file_id: string; width: number; height: number; duration: number; file_name?: string; mime_type?: string; file_size?: number }
export interface TelegramVideoNote { file_id: string; length: number; duration: number; file_size?: number }
export interface TelegramAnimation { file_id: string; width: number; height: number; duration: number; file_name?: string; mime_type?: string; file_size?: number }
export interface TelegramLocation { latitude: number; longitude: number; horizontal_accuracy?: number }
export interface TelegramVenue { location: TelegramLocation; title: string; address: string; foursquare_id?: string; foursquare_type?: string }
export interface TelegramContact { phone_number: string; first_name: string; last_name?: string; user_id?: number; vcard?: string }
export interface TelegramTextQuote {
  text: string;
  position?: number;
  is_manual?: boolean;
}
export interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  media_group_id?: string;
  is_topic_message?: boolean;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  voice?: TelegramVoice;
  audio?: TelegramAudio;
  video?: TelegramVideo;
  video_note?: TelegramVideoNote;
  animation?: TelegramAnimation;
  location?: TelegramLocation;
  venue?: TelegramVenue;
  contact?: TelegramContact;
  reply_to_message?: TelegramMessage;
  quote?: TelegramTextQuote;
}
export interface TelegramCallbackQuery { id: string; from: TelegramUser; data?: string; message?: TelegramMessage }
export interface TelegramUpdate { update_id: number; message?: TelegramMessage; callback_query?: TelegramCallbackQuery }
export interface InlineButton { text: string; callback_data: string }
export interface InlineKeyboardMarkup { inline_keyboard: InlineButton[][] }
export interface ReplyKeyboardMarkup {
  keyboard: string[][];
  resize_keyboard?: boolean;
  is_persistent?: boolean;
  input_field_placeholder?: string;
}
export type ReplyMarkup = InlineKeyboardMarkup | ReplyKeyboardMarkup;

export type MenuProfile = "daily" | "dev" | "mixed";
export type TelemetryPostPromptMode = "inline" | "message" | "separate" | "progress" | "off";

export interface SessionSettings {
  model: string | null;
  effort: "low" | "medium" | "high";
  orchestratorPlanner?: string | null;
  orchestratorExecutor?: string | null;
  mode: "plan" | "accept-edits";
  sandbox: boolean;
  menuProfile?: MenuProfile;
  telemetryPostPrompt?: TelemetryPostPromptMode;
  agent?: string | null;
  project?: string | null;
  addDirs?: string[];
  continueSession?: boolean;
  newProject?: boolean;
  disableSlashCommands?: boolean;
  jsonSchema?: string | null;
  logFile?: string | null;
  outputFormat?: "text" | "json" | "stream-json";
  printTimeout?: string | null;
  verbose?: "silent" | "compact" | "detailed";
  workspace?: string | null;
  sttProvider?: "agy" | "whisper-local" | "gemini" | "none";
  sttWhisperModel?: string;
  sttAgyModel?: string;
  sttGeminiModel?: string;
  sttLang?: string;
  ttsMode?: "off" | "voice-only" | "voice-and-text" | "auto";
  ttsVoice?: string;
  autoTopicRename?: boolean;
  autoCompact?: boolean;
  autoCompactThresholdPct?: number;
  autoCompactIdleMinutes?: number;
  autoCompactIdleMinPct?: number;
}

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export interface RunStats {
  model: string | null;
  usage: Usage | null;
  durationMs: number | null;
  numTurns: number | null;
  toolCalls: number;
  status: string;
  completedAt: string;
}

export interface SessionState {
  conversationId?: string;
  conversationTitle?: string;
  conversationStepCount?: number;
  conversationLastModifiedAt?: number | string;
  settings?: Partial<SessionSettings>;
  lastRun?: RunStats;
  usageTotals?: Usage | null;
  contextTokens?: string;
  contextPercentage?: number;
  lastMenuMessageId?: number;
  activeMenuScreen?: string;
  updatedAt?: string;
  pendingSubagentPoll?: PendingSubagentPoll | null;
  hasAutoRenamedTopic?: boolean;
  lastAutoCompactedAt?: number;
  lastAutoCompactFailedAt?: number;
  lastAutoCompactConvId?: string;
  turnsSinceLastAutoCompact?: number;
  consecutiveAutoCompactFailures?: number;
  autoCompactFailureNotifiedAt?: number;
}

export interface PendingSubagentPoll {
  conversationId: string;
  subagentRole?: string | null;
  subagentName?: string | null;
  startedAt: number;
  lastPollAt: number;
  attempts: number;
  statusMessageId?: number;
}

export interface ConversationSummary {
  conversation_id: string;
  display_title: string;
  step_count: number;
  last_modified_time: number | string;
  project_id?: string;
}

export interface InFlightJob {
  prompt?: string;
  kind?: "prompt" | "usage" | "credits" | "context" | "compact" | "btw" | "subagent_poll";
  imagePath?: string;
  imagePaths?: string[];
  documentPath?: string;
  documentPaths?: string[];
  documentName?: string;
  mediaPath?: string;
  mediaPaths?: string[];
  mediaType?: string;
  startedAt: number;
  subagentRole?: string | null;
  conversationId?: string | null;
}

export interface TopicDefaults {
  model?: string | null;
  effort?: "low" | "medium" | "high";
  orchestratorPlanner?: string | null;
  orchestratorExecutor?: string | null;
  mode?: "plan" | "accept-edits";
  verbose?: "silent" | "compact" | "detailed";
  telemetryPostPrompt?: TelemetryPostPromptMode;
  autoCompact?: boolean;
  autoCompactThresholdPct?: number;
  autoCompactIdleMinutes?: number;
  autoCompactIdleMinPct?: number;
}

export type SettingSource = "global" | "topic" | "session";

export interface ResolvedSettingSources {
  model: SettingSource;
  effort: SettingSource;
  orchestratorPlanner: SettingSource;
  orchestratorExecutor: SettingSource;
  mode: SettingSource;
  verbose: SettingSource;
  telemetryPostPrompt: SettingSource;
  autoCompact: SettingSource;
}

export interface PersistedState {
  updateOffset: number;
  sessions: Record<string, SessionState>;
  topicDefaults?: Record<string, TopicDefaults>;
  inFlight?: Record<string, InFlightJob>;
}

export interface AgyConfig {
  bin: string;
  workspace: string;
  project: string;
  mode: "plan" | "accept-edits";
  sandbox: boolean;
  allowSandboxDisable: boolean;
  model: string;
  effort: "low" | "medium" | "high";
  orchestratorPlanner?: string;
  orchestratorExecutor?: string;
  allowedModels: string[];
  allowedModelsExplicit?: boolean;
  timeoutMs: number;
  maxOutputBytes: number;
  agent?: string;
  allowDangerouslySkipPermissions: boolean;
  dbPath: string;
  projectsRoot: string;
}

export interface CronConfig {
  enabled: boolean;
  storeFile: string;
  timezone?: string;
  model?: string;
  minIntervalMs: number;
  maxJobsPerChat: number;
  maxJobsGlobal: number;
  jobTimeoutMs: number;
  maxConcurrent: number;
  maxQueueSize: number;
}

export interface AppConfig {
  telegram: {
    token: string;
    allowedUserIds: string[];
    allowedChatIds: string[];
    privateOnly: boolean;
    maxMessageChars: number;
    progressMode: "full" | "compact" | "delete";
    verbose: "silent" | "compact" | "detailed";
    menuProfile: MenuProfile;
    allowBotUpdate: boolean;
    autoInterrupt: boolean;
    telemetryPostPrompt: TelemetryPostPromptMode;
    autoTopicRename: boolean;
    autoTopicModel?: string;
    topicResetPrefix?: string;
    enableTopics: boolean;
    autoCompactDefault: boolean;
    autoCompactThresholdPct: number;
    autoCompactIdleMinutes: number;
    autoCompactIdleMinPct: number;
    autoCompactSweepIntervalMin: number;
  };
  agy: AgyConfig;
  stt: {
    provider: "agy" | "whisper-local" | "gemini" | "none";
    agyModel: string;
    whisperModel: string;
    whisperBin: string;
    geminiApiKey?: string;
    geminiModel?: string;
    language: string;
    timeoutMs: number;
    showTranscript: boolean;
  };
  tts?: {
    mode: "off" | "voice-only" | "voice-and-text" | "auto";
    voice: string;
    bin: string;
    timeoutMs: number;
  };
  queue: { maxSize: number };
  cron?: CronConfig;
  stateFile: string;
  tempDir: string;
  logLevel: string;
  envFile?: string;
}

export interface StreamEvent extends Record<string, unknown> {
  event?: string;
  conversation_id?: string;
  init?: Record<string, unknown>;
  step_update?: Record<string, unknown>;
  result?: Record<string, unknown>;
}

export interface SubagentPendingState {
  hasInvokedSubagent: boolean;
  subagentName?: string | null;
  subagentRole?: string | null;
  isWaitingTurn: boolean;
}

export interface AgyResult {
  text: string;
  intermediateText?: string | null;
  parsed: StreamEvent | Record<string, unknown> | null;
  events: StreamEvent[];
  conversationId: string | null;
  model: string | null;
  usage: Usage | null;
  activeInputTokens?: number | null;
  durationMs: number | null;
  sessionDurationMs?: number | null;
  numTurns: number | null;
  toolCalls: number;
  status: string | null;
  subagentState?: SubagentPendingState;
}

export interface RunnerOptions {
  signal?: AbortSignal;
  onEvent?: (event: StreamEvent) => void;
  model?: string | null;
  effort?: "low" | "medium" | "high";
  orchestratorPlanner?: string | null;
  orchestratorExecutor?: string | null;
  mode?: "plan" | "accept-edits";
  sandbox?: boolean;
  project?: string | null;
  outputFormat?: string;
  printTimeout?: string | null;
  agent?: string | null;
  addDirs?: string[];
  continueSession?: boolean;
  newProject?: boolean;
  disableSlashCommands?: boolean;
  jsonSchema?: string | null;
  logFile?: string | null;
  dangerouslySkipPermissions?: boolean;
  imagePath?: string;
  imagePaths?: string[];
  documentPath?: string;
  documentPaths?: string[];
  documentName?: string;
  mediaPath?: string;
  mediaPaths?: string[];
  mediaType?: string;
}
