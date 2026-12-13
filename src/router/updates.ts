import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AppContext } from "../context.js";
import { controllerKey } from "../context.js";
import { parseCommandArgs } from "../agy-runner.js";
import { createMainKeyboard } from "../keyboards.js";
import { effectiveWorkspaceFor, settingsFor } from "../domain/settings.js";
import { sessionInfoHtml } from "../ui/messages.js";
import { modelKeyboard } from "../ui/inline-keyboards.js";
import { reply, replyWithHtml } from "../ui/reply.js";
import { showMain, showResumeMenu } from "../ui/screens.js";
import { enqueueJob } from "../usecases/enqueue.js";
import { refreshModels } from "../usecases/model-selection.js";
import { runCustomAgy } from "../usecases/custom-agy.js";
import { cleanupSessionTempFiles } from "../usecases/session-cleanup.js";
import { defaultSubagentPoller } from "../usecases/subagent-poller.js";
import { resetForumTopicNameIfAutoRenamed } from "../usecases/topic-reset.js";
import { authorizedMessage } from "./auth.js";
import { handleCallback } from "./callbacks.js";
import { handleCommand } from "./commands.js";
import { createSttService, isWhisperInstalled } from "../stt/stt-service.js";
import { escapeHtml } from "../telegram.js";
import type { SessionSettings, TelegramMessage, TelegramUpdate } from "../types.js";

export function sessionKeyForMessage(message: TelegramMessage): string {
  return message.message_thread_id ? `${message.chat.id}:${message.message_thread_id}` : String(message.chat.id);
}

/** Native AGY prompt directives allowed to pass directly to the runner. */
export const PROMPT_DIRECTIVES = new Set([
  "plan",
  "boost",
  "goal",
  "grill-me",
]);

interface MediaGroupItem {
  context: AppContext;
  sessionKey: string;
  imagePath?: string;
  documentPath?: string;
  documentName?: string;
  mediaPath?: string;
  mediaType?: string;
  caption?: string;
  extraContext?: string;
}

interface MediaGroupBuffer {
  items: MediaGroupItem[];
  timeout: NodeJS.Timeout;
}

const mediaGroupBuffers = new Map<string, MediaGroupBuffer>();

export async function handleUpdate(context: AppContext, update: TelegramUpdate): Promise<void> {
  try {
    if (update.callback_query) { await handleCallback(context, update.callback_query); return; }
    const message = update.message;
    if (!message || !authorizedMessage(context.config, message)) return;

    const sessionKey = sessionKeyForMessage(message);

    let imagePath: string | undefined;
    let documentPath: string | undefined;
    let documentName: string | undefined;
    let mediaPath: string | undefined;
    let mediaType: string | undefined;
    let fileId: string | undefined;
    let fileExt = ".jpg";
    let isImage = false;
    let isDoc = false;
    let isVoice = false;
    let isAudio = false;
    let isVideo = false;
    let isVideoNote = false;
    let isAnimation = false;
    let attachmentMeta: string | undefined;

    if (message.photo && message.photo.length > 0) {
      fileId = message.photo[message.photo.length - 1].file_id;
      fileExt = ".jpg";
      isImage = true;
    } else if (message.voice) {
      fileId = message.voice.file_id;
      fileExt = ".ogg";
      isVoice = true;
      mediaType = "Voice message";
      const dur = message.voice.duration ? ` | Duration: ${message.voice.duration}s` : "";
      attachmentMeta = `[Voice message attached: %PATH%${dur}]`;
    } else if (message.audio) {
      fileId = message.audio.file_id;
      fileExt = path.extname(message.audio.file_name || "") || ".mp3";
      isAudio = true;
      mediaType = "Audio";
      const parts: string[] = [];
      if (message.audio.title) parts.push(`Title: ${message.audio.title}`);
      if (message.audio.performer) parts.push(`Artist: ${message.audio.performer}`);
      if (message.audio.duration) parts.push(`Duration: ${message.audio.duration}s`);
      const meta = parts.length > 0 ? ` | ${parts.join(" | ")}` : "";
      attachmentMeta = `[Audio attached: %PATH%${meta}]`;
    } else if (message.video) {
      fileId = message.video.file_id;
      fileExt = path.extname(message.video.file_name || "") || ".mp4";
      isVideo = true;
      mediaType = "Video";
      const parts: string[] = [];
      if (message.video.width && message.video.height) parts.push(`Resolution: ${message.video.width}x${message.video.height}`);
      if (message.video.duration) parts.push(`Duration: ${message.video.duration}s`);
      const meta = parts.length > 0 ? ` | ${parts.join(" | ")}` : "";
      attachmentMeta = `[Video attached: %PATH%${meta}]`;
    } else if (message.video_note) {
      fileId = message.video_note.file_id;
      fileExt = ".mp4";
      isVideoNote = true;
      mediaType = "Video note";
      const dur = message.video_note.duration ? ` | Duration: ${message.video_note.duration}s` : "";
      attachmentMeta = `[Video note attached: %PATH%${dur}]`;
    } else if (message.animation) {
      fileId = message.animation.file_id;
      fileExt = path.extname(message.animation.file_name || "") || ".mp4";
      isAnimation = true;
      mediaType = "Animation";
      const parts: string[] = [];
      if (message.animation.width && message.animation.height) parts.push(`Resolution: ${message.animation.width}x${message.animation.height}`);
      if (message.animation.duration) parts.push(`Duration: ${message.animation.duration}s`);
      const meta = parts.length > 0 ? ` | ${parts.join(" | ")}` : "";
      attachmentMeta = `[Animation attached: %PATH%${meta}]`;
    } else if (message.document) {
      fileId = message.document.file_id;
      const docName = message.document.file_name || "";
      const mimeType = message.document.mime_type || "";
      const isImageMime = mimeType.startsWith("image/");
      const isImageExt = /\.(png|jpe?g|webp|gif|bmp)$/i.test(docName);
      if (isImageMime || isImageExt) {
        isImage = true;
        fileExt = path.extname(docName) || (mimeType === "image/png" ? ".png" : mimeType === "image/webp" ? ".webp" : ".jpg");
      } else {
        isDoc = true;
      }
    }

    if (fileId) {
      try {
        await context.telegram.sendChatAction(sessionKey, isImage ? "upload_photo" : "typing");
        const fileInfo = await context.telegram.getFile(fileId);
        if (fileInfo.file_path) {
          const destDir = path.join(context.config.tempDir, `chat_${sessionKey}`);
          if (isImage) {
            const dest = path.join(destDir, `photo_${Date.now()}_${fileId.slice(-8)}${fileExt}`);
            imagePath = await context.telegram.downloadFile(fileInfo.file_path, dest);
          } else if (isVoice) {
            const dest = path.join(destDir, `voice_${Date.now()}_${fileId.slice(-8)}${fileExt}`);
            mediaPath = await context.telegram.downloadFile(fileInfo.file_path, dest);
          } else if (isVideoNote) {
            const dest = path.join(destDir, `vnote_${Date.now()}_${fileId.slice(-8)}${fileExt}`);
            mediaPath = await context.telegram.downloadFile(fileInfo.file_path, dest);
          } else if (isAnimation) {
            const dest = path.join(destDir, `anim_${Date.now()}_${fileId.slice(-8)}${fileExt}`);
            mediaPath = await context.telegram.downloadFile(fileInfo.file_path, dest);
          }
          const effectiveWorkspace = effectiveWorkspaceFor(context, sessionKey);
          const uploadsDir = path.join(effectiveWorkspace, "uploads");
          if (isAudio) {
            const rawName = message.audio?.file_name || `audio_${Date.now()}_${fileId.slice(-8)}${fileExt}`;
            const cleanName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, "_");
            const dest = path.join(uploadsDir, cleanName);
            mediaPath = await context.telegram.downloadFile(fileInfo.file_path, dest);
            documentName = cleanName;
          } else if (isVideo) {
            const rawName = message.video?.file_name || `video_${Date.now()}_${fileId.slice(-8)}${fileExt}`;
            const cleanName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, "_");
            const dest = path.join(uploadsDir, cleanName);
            mediaPath = await context.telegram.downloadFile(fileInfo.file_path, dest);
            documentName = cleanName;
          } else if (isDoc && message.document) {
            const rawName = message.document.file_name || `doc_${Date.now()}.bin`;
            const cleanName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, "_");
            const dest = path.join(uploadsDir, cleanName);
            documentPath = await context.telegram.downloadFile(fileInfo.file_path, dest);
            documentName = cleanName;
          }
        } else {
          throw new Error("Telegram API did not provide a valid file path.");
        }
      } catch (err) {
        await reply(context, sessionKey, `Failed to download attachment: ${(err as Error).message}`, createMainKeyboard(settingsFor(context, sessionKey)));
        return;
      }
    }

    let extraContext: string | undefined;

    if (message.venue) {
      const v = message.venue;
      const title = v.title ? `"${v.title}"` : "";
      const addr = v.address ? `, ${v.address}` : "";
      extraContext = `[Location shared: ${title}${addr} (Coordinates: ${v.location.latitude}, ${v.location.longitude})]`;
    } else if (message.location) {
      const loc = message.location;
      const acc = loc.horizontal_accuracy ? ` | Accuracy: ${loc.horizontal_accuracy}m` : "";
      extraContext = `[Location shared: Coordinates ${loc.latitude}, ${loc.longitude}${acc}]`;
    } else if (message.contact) {
      const c = message.contact;
      const fullName = [c.first_name, c.last_name].filter(Boolean).join(" ");
      let vcardInfo = "";
      if (c.vcard) {
        try {
          const vcardName = `contact_${Date.now()}_${c.first_name.replace(/[^a-zA-Z0-9]/g, "_")}.vcf`;
          const vcardPath = path.join(context.config.tempDir, vcardName);
          await fs.writeFile(vcardPath, c.vcard, "utf-8");
          vcardInfo = ` | vCard saved: ${vcardPath}`;
        } catch {
          // ignore vcard write failure
        }
      }
      extraContext = `[Contact shared: ${fullName} (${c.phone_number})${vcardInfo}]`;
    }

    // Extract quote / replied-to message context if user replies to or quotes an earlier message
    const quotedSnippet = message.quote?.text?.trim();
    const replyMsg = message.reply_to_message;
    const repliedText = (replyMsg?.text || replyMsg?.caption || "").trim();

    if (quotedSnippet) {
      const quoteBlock = `[Quoted message / context]:\n"${quotedSnippet}"`;
      extraContext = extraContext ? `${extraContext}\n\n${quoteBlock}` : quoteBlock;
    } else if (repliedText) {
      const quoteBlock = `[Replied message / context]:\n"${repliedText}"`;
      extraContext = extraContext ? `${extraContext}\n\n${quoteBlock}` : quoteBlock;
    }

    if (message.media_group_id) {
      const mgId = `${sessionKey}:${message.media_group_id}`;
      const flushMediaGroup = () => {
        mediaGroupBuffers.delete(mgId);
        const collected = group?.items || [];
        if (collected.length === 0) return;

        const allImagePaths: string[] = [];
        const allDocPaths: string[] = [];
        const allMediaPaths: string[] = [];
        const captions: string[] = [];
        let repContext: AppContext | undefined;
        let repSessionKey = "";
        let groupExtraContext: string | undefined;
        const firstMedia = collected[0];

        for (const item of collected) {
          repContext = item.context;
          repSessionKey = item.sessionKey;
          if (item.imagePath) allImagePaths.push(item.imagePath);
          if (item.documentPath) allDocPaths.push(item.documentPath);
          if (item.mediaPath) allMediaPaths.push(item.mediaPath);
          if (item.caption && !captions.includes(item.caption)) {
            captions.push(item.caption);
          }
          if (item.extraContext && !groupExtraContext) {
            groupExtraContext = item.extraContext;
          }
        }

        if (!repContext) return;
        const combinedCaption = captions.join("\n\n");
        let finalPrompt = combinedCaption;
        if (groupExtraContext) {
          finalPrompt = combinedCaption ? `${groupExtraContext}\n\n${combinedCaption}` : groupExtraContext;
        }

        void repContext.telegram.sendChatAction(repSessionKey, "typing").catch(() => undefined);
        enqueueJob(repContext, repSessionKey, {
          prompt: finalPrompt,
          kind: "prompt",
          imagePath: allImagePaths[0],
          imagePaths: allImagePaths,
          documentPath: allDocPaths[0],
          documentPaths: allDocPaths,
          documentName: firstMedia.documentName,
          mediaPath: allMediaPaths[0],
          mediaPaths: allMediaPaths,
          mediaType: firstMedia.mediaType,
          wasVoiceInput: false,
        });
      };

      let group = mediaGroupBuffers.get(mgId);
      if (!group) {
        group = {
          items: [],
          timeout: setTimeout(flushMediaGroup, 1500),
        };
        mediaGroupBuffers.set(mgId, group);
      } else {
        clearTimeout(group.timeout);
        group.timeout = setTimeout(flushMediaGroup, 1500);
      }

      group.items.push({
        context,
        sessionKey,
        imagePath,
        documentPath,
        documentName,
        mediaPath,
        mediaType,
        caption: (message.caption || message.text || "").trim(),
        extraContext,
      });
      return;
    }

    let transcribedText = "";
    if (isVoice && mediaPath) {
      const settings = settingsFor(context, sessionKey);
      const provider = settings.sttProvider || context.config.stt.provider;
      const whisperBin = context.config.stt.whisperBin || "whisper";

      if (provider === "whisper-local" && !isWhisperInstalled(whisperBin)) {
        await replyWithHtml(
          context,
          sessionKey,
          `⚠️ <b>Whisper nicht verfügbar:</b> Das Binary <code>${escapeHtml(whisperBin)}</code> ist auf dem Server nicht installiert oder nicht im PATH.\n\nBitte wechsle den Provider mit <code>/stt provider gemini</code> oder <code>/stt provider agy</code>.`
        );
      } else {
        const sttService = createSttService(context.config, settings);
        if (sttService && sttService.isAvailable()) {
          try {
            await context.telegram.sendChatAction(sessionKey, "record_voice");
            const result = await sttService.transcribe(mediaPath);
            if (result.text) {
              transcribedText = result.text;
              const showTranscript = context.config.stt.showTranscript && settings.verbose === "detailed";
              if (showTranscript) {
                await replyWithHtml(context, sessionKey, `🎙️ <i>«${escapeHtml(result.text)}»</i>`);
              }
            }
          } catch (sttErr) {
            console.error("STT transcription error:", (sttErr as Error).message);
            const errMsg = (sttErr as Error).message;
            if (provider === "whisper-local" && /ENOENT|not found/i.test(errMsg)) {
              await replyWithHtml(
                context,
                sessionKey,
                `⚠️ <b>Whisper nicht gefunden:</b> Das Binary <code>${escapeHtml(whisperBin)}</code> konnte nicht ausgeführt werden.`
              );
            }
          }
        }
      }
    }

    const rawText = (transcribedText || message.text || message.caption || "").trim();

    // 1. Fast-path check: Keyboard buttons and slash commands MUST be handled strictly
    // without appending any quoted context or replied messages.
    const parts = rawText.split(/\s+/);
    const command = parts[0] ? parts[0].toLowerCase().split("@")[0].replace(/_/g, "-") : "";
    if (command === "/agy") { try { void runCustomAgy(context, sessionKey, parseCommandArgs(rawText.slice(parts[0].length))); } catch (error) { await reply(context, sessionKey, `Invalid /agy command: ${(error as Error).message}`, createMainKeyboard(settingsFor(context, sessionKey))); } return; }
    if (command.startsWith("/") && await handleCommand(context, message, command, parts.slice(1))) return;

    const buttonText = rawText;
    if (buttonText === "✨ New session" || buttonText === "✨ New") {
      context.queue?.cancelForChat(sessionKey);
      defaultSubagentPoller.cancelPolling(sessionKey);
      context.controllers?.get(controllerKey("subagent_poller", sessionKey))?.abort();
      await cleanupSessionTempFiles(context.config.tempDir, sessionKey);
      await resetForumTopicNameIfAutoRenamed(context, sessionKey);
      const isTopic = Boolean(message?.message_thread_id) || String(sessionKey).includes(":");
      await context.state.resetSession(sessionKey, true, isTopic);
      await replyWithHtml(context, sessionKey, sessionInfoHtml(context, sessionKey), createMainKeyboard(settingsFor(context, sessionKey)));
      return;
    }
    if (buttonText === "🛑 Stop" || buttonText === "🛑 Cancel" || buttonText === "Stop" || buttonText === "Cancel") {
      context.pendingDangerousCommands?.delete(String(sessionKey));
      context.pendingCronConfirmations?.delete(String(sessionKey));
      context.controllers?.get(controllerKey("prompt", sessionKey))?.abort();
      context.controllers?.get(controllerKey("custom", sessionKey))?.abort();
      context.controllers?.get(controllerKey("subagent_poller", sessionKey))?.abort();
      defaultSubagentPoller.cancelPolling(sessionKey);
      const result = context.queue?.cancelForChat(sessionKey);
      await reply(context, sessionKey, `⛔ Cancelled: ${result?.removed || 0} queued job(s) removed, active AGY process terminated.`, createMainKeyboard(settingsFor(context, sessionKey)));
      return;
    }
    if (buttonText === "🤖 Model") {
      await refreshModels(context);
      await reply(context, sessionKey, "Select a model:", modelKeyboard(context, sessionKey));
      return;
    }
    if (buttonText === "📋 Menu" || buttonText === "Menu") {
      await showMain(context, sessionKey);
      return;
    }
    if (buttonText === "📊 Quota" || buttonText === "📊 Usage / Quota" || buttonText === "📊 Usage") {
      enqueueJob(context, sessionKey, { kind: "usage" });
      return;
    }

    // 2. Reject unrecognized slash commands
    let directive: string | undefined;
    if (command.startsWith("/")) {
      const candidate = command.slice(1);
      if (PROMPT_DIRECTIVES.has(candidate)) {
        directive = candidate;
      } else {
        await reply(context, sessionKey, "Unknown command. Use /menu.", createMainKeyboard(settingsFor(context, sessionKey)));
        return;
      }
    }

    // 3. Guard against contentless updates (e.g. stickers, reactions, unsupported updates)
    const hasUserContent = Boolean(
      rawText ||
      imagePath ||
      documentPath ||
      mediaPath ||
      message.location ||
      message.venue ||
      message.contact
    );
    if (!hasUserContent) return;

    let promptPrefix = "";
    if (attachmentMeta && mediaPath && !transcribedText) {
      promptPrefix = attachmentMeta.replace("%PATH%", mediaPath);
    }
    if (extraContext) {
      promptPrefix = promptPrefix ? `${promptPrefix}\n${extraContext}` : extraContext;
    }

    let text = rawText;
    if (directive) {
      const restText = rawText.slice(parts[0].length).trim();
      if (promptPrefix) {
        text = restText ? `/${directive} ${promptPrefix}\n\n${restText}` : `/${directive} ${promptPrefix}`;
      } else {
        text = rawText;
      }
    } else if (promptPrefix) {
      text = rawText ? `${promptPrefix}\n\n${rawText}` : promptPrefix;
    }

    void context.telegram.sendChatAction(sessionKey, "typing").catch(() => undefined);
    enqueueJob(context, sessionKey, {
      prompt: text,
      kind: "prompt",
      imagePath,
      documentPath,
      documentName,
      mediaPath,
      mediaType,
      wasVoiceInput: Boolean(isVoice && transcribedText),
    });
  } catch (error) {
    console.error("handleUpdate error:", error);
  }
}
