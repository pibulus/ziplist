import { geminiService } from "./geminiService";
import { listParser } from "./listParser.js"; // Import the listParser
import { listsService } from "../lists/listsService"; // Import the listsService
import { listsStore } from "../lists/listsStore";
import { get } from "svelte/store";
import {
  transcriptionState,
  transcriptionActions,
  uiActions,
} from "../infrastructure/stores";
import { soundService } from "../infrastructure/soundService";
import { notePwaMoment } from "../pwa/installMoments.js";
import { COPY_MESSAGES, ATTRIBUTION, getRandomFromArray } from "$lib/constants";

export const TranscriptionEvents = {
  TRANSCRIPTION_STARTED: "transcription:started",
  TRANSCRIPTION_PROGRESS: "transcription:progress",
  TRANSCRIPTION_COMPLETED: "transcription:completed",
  TRANSCRIPTION_ERROR: "transcription:error",
  TRANSCRIPTION_COPIED: "transcription:copied",
  TRANSCRIPTION_SHARED: "transcription:shared",
};

export class TranscriptionService {
  constructor() {
    this.browser = typeof window !== "undefined";
    this.lastTranscriptionTimestamp = null;
    this.progressTimer = null;
  }

  stopProgressAnimation() {
    if (this.progressTimer) {
      clearTimeout(this.progressTimer);
      this.progressTimer = null;
    }
  }

  async transcribeAudio(audioBlob) {
    try {
      if (!audioBlob || !(audioBlob instanceof Blob)) {
        throw new Error("Invalid audio data provided");
      }

      // Update transcription state to show in-progress
      transcriptionActions.startTranscribing();
      this.lastTranscriptionTimestamp = Date.now();

      // Start progress animation
      this.startProgressAnimation();

      // Collect unchecked user items from the active list to give Gemini
      // context (exclude starter-* tutorial items so a fresh list reads empty).
      const storeState = get(listsStore);
      const activeList = storeState.lists.find(
        (l) => l.id === storeState.activeListId,
      );
      const targetListId = activeList?.id || storeState.activeListId;
      const existingItems = activeList
        ? activeList.items
            .filter(
              (item) =>
                !item.checked && !String(item.id || "").startsWith("starter-"),
            )
            .map((item) => item.text)
        : [];

      // Gemini takes the audio directly and returns BOTH the transcript and the
      // parsed items/completions in one pass — it isn't transcribe-then-think.
      // That's why the offline Whisper path was dropped (2026-07-31): Whisper
      // only produces text, leaving listParser's regex to guess at item
      // boundaries and losing completion detection entirely. A 117MB download
      // for a visibly worse list wasn't worth its weight.
      const existingTags = listsStore.getAllTags();
      const transcriptResult = await geminiService.transcribeAudio(
        audioBlob,
        existingItems,
        existingTags,
      );
      const normalizedTranscript =
        typeof transcriptResult === "string"
          ? { text: transcriptResult, complete: [] }
          : transcriptResult || {};
      const transcriptText = normalizedTranscript.text || "";
      const aiComplete = normalizedTranscript.complete || [];
      const suggestedTitle = normalizedTranscript.title || "";
      const hasStructuredResult = normalizedTranscript.structured === true;
      // Unstructured model output can only ever add/tick items — never run
      // destructive commands (CLEAR_LIST / REMOVE_LAST_ITEM / CREATE_LIST).
      // Prose like "don't clear list" used to match listParser's substring
      // keywords and wipe the list; the voice schema never asks for commands.
      const parsedResult = hasStructuredResult
        ? {
            items: Array.isArray(normalizedTranscript.items)
              ? normalizedTranscript.items
              : [],
            commands: [],
          }
        : { ...listParser.parse(transcriptText), commands: [] };

      // Stop progress loop before completing so no stale timer overwrites 100.
      this.stopProgressAnimation();

      // Update transcription state with completed text and parsed data
      transcriptionActions.completeTranscription({
        rawText: transcriptText,
        items: parsedResult.items,
        commands: parsedResult.commands,
      });

      // Send parsed result to listsService — include AI-identified completions
      const applied = listsService.processTranscription({
        ...parsedResult,
        complete: aiComplete,
        suggestedTitle,
        existingItems,
        targetListId,
      });

      // One useful take counts once, regardless of whether it came from the
      // home recorder, a shared list, or a retry. Silence and commands do not.
      if (
        (applied?.addedCount || 0) > 0 ||
        (applied?.reopenedCount || 0) > 0 ||
        (applied?.completedCount || 0) > 0
      ) {
        notePwaMoment();
      }

      return {
        rawText: transcriptText,
        ...parsedResult,
        complete: aiComplete,
        applied,
      };
    } catch (error) {
      this.stopProgressAnimation();
      console.error("Transcription error:", error);

      // Update state to show error
      transcriptionActions.setTranscriptionError(
        error.message || "Unknown transcription error",
      );

      throw error;
    }
  }

  startProgressAnimation() {
    this.stopProgressAnimation();
    let progress = 0;
    const animate = () => {
      if (!get(transcriptionState).inProgress) {
        this.progressTimer = null;
        return;
      }

      progress = Math.min(95, progress + 1);

      // Update store with current progress
      transcriptionActions.updateProgress(progress);

      if (progress < 95) {
        this.progressTimer = setTimeout(animate, 50);
      } else {
        this.progressTimer = null;
      }
    };

    // Start animation loop
    animate();
  }

  async copyToClipboard(text) {
    if (!text) {
      text = get(transcriptionState).text;
    }

    if (!text || text.trim() === "") {
      uiActions.setErrorMessage("No text available to copy");
      soundService.locked();
      return false;
    }

    try {
      // Add attribution
      const textWithAttribution = `${text}\n\n${ATTRIBUTION.SIMPLE_TAG}`;

      // Try the modern clipboard API first
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(textWithAttribution);
        uiActions.showClipboardSuccess();
        uiActions.setScreenReaderMessage("Transcript copied to clipboard");
        soundService.copySuccess({ force: true });
        return true;
      }

      // Fallback: Use document.execCommand (legacy method)
      const textArea = document.createElement("textarea");
      textArea.value = textWithAttribution;
      textArea.style.position = "fixed";
      textArea.style.opacity = "0";
      document.body.appendChild(textArea);
      textArea.focus();
      textArea.select();

      const success = document.execCommand("copy");
      document.body.removeChild(textArea);

      if (success) {
        uiActions.showClipboardSuccess();
        uiActions.setScreenReaderMessage("Transcript copied to clipboard");
        soundService.copySuccess({ force: true });
      } else {
        uiActions.setScreenReaderMessage(
          "Unable to copy. Please try clicking in the window first.",
        );
        soundService.locked({ force: true });
      }

      return success;
    } catch (error) {
      console.error("Clipboard copy error:", error);

      uiActions.setErrorMessage(
        `Copy failed: ${error.message || "Unknown error"}`,
      );
      uiActions.setScreenReaderMessage(
        "Unable to copy. Please try clicking in the window first.",
      );
      soundService.error({ force: true });

      return false;
    }
  }

  async shareTranscript(text) {
    if (!text) {
      text = get(transcriptionState).text;
    }

    if (!text || text.trim() === "") {
      uiActions.setErrorMessage("No text available to share");
      soundService.locked();
      return false;
    }

    try {
      // Check if Web Share API is available
      if (!navigator.share) {
        throw new Error("Web Share API not supported");
      }

      // Add attribution
      const textWithAttribution = `${text}${ATTRIBUTION.SHARE_POSTFIX}`;

      // Share using Web Share API
      await navigator.share({
        title: "ZipList Transcription",
        text: textWithAttribution,
      });

      uiActions.showClipboardSuccess();
      uiActions.setScreenReaderMessage("Transcript shared successfully");
      soundService.copySuccess({ force: true });
      return true;
    } catch (error) {
      // Don't treat user cancellation as an error
      if (error.name === "AbortError") {
        return false;
      }

      console.error("Share error:", error);

      // Try fallback to clipboard if sharing fails
      if (error.message === "Web Share API not supported") {
        return this.copyToClipboard(text);
      }

      uiActions.setErrorMessage(
        `Share failed: ${error.message || "Unknown error"}`,
      );
      soundService.error({ force: true });
      return false;
    }
  }

  isTranscribing() {
    return get(transcriptionState).inProgress;
  }

  getCurrentTranscript() {
    return get(transcriptionState).text;
  }

  clearTranscript() {
    // Pass an empty structure to clear all relevant fields in the store
    transcriptionActions.completeTranscription({
      rawText: "",
      items: [],
      commands: [],
    });
  }

  getRandomCopyMessage() {
    return getRandomFromArray(COPY_MESSAGES);
  }

  isShareSupported() {
    return (
      this.browser &&
      typeof navigator !== "undefined" &&
      navigator.share &&
      typeof navigator.share === "function"
    );
  }
}

export const transcriptionService = new TranscriptionService();
