import fs from "node:fs/promises";
import path from "node:path";
import type { ChatId, InFlightJob, PersistedState, SessionSettings, SessionState, TopicDefaults } from "./types.js";

export class StateStore {
  private data: PersistedState = { updateOffset: 0, sessions: {} };
  private writeChain: Promise<void> = Promise.resolve();

  public constructor(private readonly file: string) {}

  public async load(): Promise<void> {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(this.file, "utf8"));
      if (!parsed || typeof parsed !== "object") return;
      const value = parsed as Partial<PersistedState>;
      this.data = {
        updateOffset: Number.isSafeInteger(value.updateOffset) ? value.updateOffset as number : 0,
        sessions: value.sessions && typeof value.sessions === "object" ? value.sessions as Record<string, SessionState> : {},
        topicDefaults: value.topicDefaults && typeof value.topicDefaults === "object"
          ? value.topicDefaults as Record<string, TopicDefaults>
          : undefined,
        inFlight: value.inFlight && typeof value.inFlight === "object" ? value.inFlight : {},
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  public topicDefaults(chatId: ChatId): TopicDefaults | null {
    return this.data.topicDefaults?.[String(chatId)] || null;
  }

  public async setTopicDefaults(chatId: ChatId, patch: Partial<TopicDefaults>): Promise<TopicDefaults | null> {
    const key = String(chatId);
    const next: TopicDefaults = { ...(this.data.topicDefaults?.[key] || {}) };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) {
        delete next[k as keyof TopicDefaults];
      } else {
        (next as Record<string, unknown>)[k] = v;
      }
    }
    if (Object.keys(next).length === 0) {
      if (this.data.topicDefaults && Object.prototype.hasOwnProperty.call(this.data.topicDefaults, key)) {
        delete this.data.topicDefaults[key];
        if (Object.keys(this.data.topicDefaults).length === 0) {
          delete this.data.topicDefaults;
        }
        await this.save();
      }
      return null;
    }
    if (!this.data.topicDefaults) this.data.topicDefaults = {};
    this.data.topicDefaults[key] = next;
    await this.save();
    return next;
  }

  public async clearTopicDefaults(chatId: ChatId): Promise<boolean> {
    const key = String(chatId);
    if (!this.data.topicDefaults || !Object.prototype.hasOwnProperty.call(this.data.topicDefaults, key)) {
      return false;
    }
    delete this.data.topicDefaults[key];
    if (Object.keys(this.data.topicDefaults).length === 0) {
      delete this.data.topicDefaults;
    }
    await this.save();
    return true;
  }

  public allSessions(): Array<[string, SessionState]> { return Object.entries(this.data.sessions); }
  public session(chatId: ChatId): SessionState | null { return this.data.sessions[String(chatId)] || null; }
  public async resetSession(chatId: ChatId, preserveSettings = true, preserveWorkspace?: boolean): Promise<void> {
    const existing = this.data.sessions[String(chatId)];
    const isTopic = String(chatId).includes(":");
    // In 1:1 DMs, preserveWorkspace defaults to false (revert to default workspace).
    // In forum topics, preserveWorkspace defaults to true (preserve workspace bound to topic).
    const keepWorkspace = preserveWorkspace !== undefined ? preserveWorkspace : isTopic;
    if (preserveSettings && existing?.settings) {
      const {
        continueSession,
        newProject,
        model,
        effort,
        orchestratorPlanner,
        orchestratorExecutor,
        mode,
        verbose,
        telemetryPostPrompt,
        autoCompact,
        autoCompactThresholdPct,
        autoCompactIdleMinutes,
        autoCompactIdleMinPct,
        ...restSettings
      } = existing.settings;
      const nextRest: Partial<SessionSettings> = { ...restSettings };
      const hasTopicDefaults = Boolean(this.data.topicDefaults?.[String(chatId)]);
      if (!isTopic && !hasTopicDefaults) {
        if (autoCompact !== undefined) nextRest.autoCompact = autoCompact;
        if (autoCompactThresholdPct !== undefined) nextRest.autoCompactThresholdPct = autoCompactThresholdPct;
        if (autoCompactIdleMinutes !== undefined) nextRest.autoCompactIdleMinutes = autoCompactIdleMinutes;
        if (autoCompactIdleMinPct !== undefined) nextRest.autoCompactIdleMinPct = autoCompactIdleMinPct;
      }
      if (!keepWorkspace) {
        nextRest.workspace = null;
      }
      const hasCustomSettings = Object.values(nextRest).some((val) => val !== undefined && val !== null);
      if (hasCustomSettings) {
        this.data.sessions[String(chatId)] = {
          settings: {
            ...nextRest,
            continueSession: false,
            newProject: false,
          },
        };
        await this.save();
        return;
      }
    }
    delete this.data.sessions[String(chatId)];
    await this.save();
  }
  public async setSession(chatId: ChatId, session: SessionState): Promise<void> {
    this.data.sessions[String(chatId)] = { ...this.data.sessions[String(chatId)], ...session };
    await this.save();
  }
  public async setOffset(offset: number): Promise<void> { this.data.updateOffset = offset; await this.save(); }
  public get offset(): number { return this.data.updateOffset; }

  public get inFlight(): Record<string, InFlightJob> { return this.data.inFlight || {}; }
  public async setInFlight(chatId: ChatId, job: InFlightJob): Promise<void> {
    if (!this.data.inFlight) this.data.inFlight = {};
    this.data.inFlight[String(chatId)] = job;
    await this.save();
  }
  public async clearInFlight(chatId: ChatId): Promise<void> {
    if (this.data.inFlight && this.data.inFlight[String(chatId)]) {
      delete this.data.inFlight[String(chatId)];
      await this.save();
    }
  }
  public async clearAllInFlight(): Promise<void> {
    this.data.inFlight = {};
    await this.save();
  }

  private async save(): Promise<void> {
    this.writeChain = this.writeChain.catch(() => undefined).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temporary = `${this.file}.${process.pid}.tmp`;
      await fs.writeFile(temporary, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(temporary, this.file);
      await fs.chmod(this.file, 0o600);
    });
    return this.writeChain;
  }
}
