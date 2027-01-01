import { get, writable } from "svelte/store";
import {
  audioState,
  audioActions,
  isRecording,
  isTranscribing,
  uiActions,
} from "../infrastructure/stores";
import { soundService } from "../infrastructure/soundService";
import { hapticService } from "../infrastructure/hapticService";
import { wakeLockService } from "../pwa/wakeLockService";
import { transcriptionService } from "../transcription/transcriptionService";
import { AudioStates } from "./audioStates";
import { listsStore } from "../lists/listsStore";
import * as liveListsService from "../realtime/liveListsService";

const AUDIO_CAPTURE_CONSTRAINTS = {
  audio: {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  },
};
const MIN_RETRYABLE_AUDIO_BYTES = 1000;
// Speech energy lives mostly between ~350Hz and ~5.2kHz (bins 1..14 of a 64-bin
// FFT at 48kHz). Averaging all 64 bins diluted voice energy by ~5x with silent
// ultrasonic air, causing false dead-air cutoffs on quiet mics.
const SPEECH_BIN_START = 1;
const SPEECH_BIN_END = 15;
const SILENCE_ENERGY_THRESHOLD = 16;
const SILENCE_AFTER_SPEECH_MS = 3800;
const DEAD_AIR_TIMEOUT_MS = 8500;
const EMPTY_TAKE_MESSAGE = "Nothing came out of that one. Another listen?";
const QUICK_TAP_MESSAGE = "Quick tap. Hold a beat longer so the words land.";

export const recorderUiState = writable({
  isStartingRecording: false,
  hasRetryBlob: false,
  isRetrying: false,
  statusMessage: "",
  isError: false,
});

function measureSpeechBandEnergy(dataArray) {
  if (!dataArray || dataArray.length === 0) return 0;
  const start = Math.min(SPEECH_BIN_START, dataArray.length - 1);
  const end = Math.min(SPEECH_BIN_END, dataArray.length);
  if (end <= start) return 0;
  let sum = 0;
  for (let i = start; i < end; i += 1) {
    sum += dataArray[i];
  }
  return sum / (end - start);
}

function didListChange(result) {
  const applied = result?.applied;
  if (applied) {
    return (
      (applied.addedCount || 0) > 0 ||
      (applied.reopenedCount || 0) > 0 ||
      (applied.completedCount || 0) > 0 ||
      (applied.commandsApplied || 0) > 0 ||
      Boolean(applied.createdList)
    );
  }
  const count = (key) =>
    Array.isArray(result?.[key]) ? result[key].length : 0;
  return count("items") > 0 || count("complete") > 0 || count("commands") > 0;
}

function wasAllAlreadyOnList(result) {
  const applied = result?.applied;
  return Boolean(applied && !didListChange(result) && applied.skippedCount > 0);
}

function announceItemsLanded(detail = {}) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("ziplist-items-landed", { detail }));
}

class AudioRecorderService {
  constructor() {
    this.mediaRecorder = null;
    this.activeStream = null;
    this.audioChunks = [];
    this.isStartingRecording = false;
    this.isStoppingRecording = false;
    this.visualizerSource = null;
    this.visualizerAnalyser = null;
    this.visualizerFrameId = null;
    this.visualizerContextRetained = false;
    this.sessionToken = 0;
    this.recordingLiveListId = null;
    this.retryAudioBlob = null;
    this.isRetrying = false;
    this.statusMessage = "";
    this.statusIsError = false;
    this.holdReleasedWhilePending = false;
    this.holdPendingExpiry = null;
    this.discardingCurrentTake = false;
    this.quickTapAborted = false;
    this.recordingStartedAt = 0;
    this.isHolding = false;
    this.onItemsLandedCallback = null;

    audioState.subscribe((state) => {
      if (
        state?.timeLimit &&
        this.mediaRecorder &&
        this.mediaRecorder.state === "recording"
      ) {
        this.stopActiveRecording();
      }
    });
  }

  syncUiState() {
    recorderUiState.set({
      isStartingRecording: this.isStartingRecording,
      hasRetryBlob: Boolean(this.retryAudioBlob),
      isRetrying: this.isRetrying,
      statusMessage: this.statusMessage,
      isError: this.statusIsError,
    });
  }

  setHooks({ onItemsLanded = null } = {}) {
    this.onItemsLandedCallback = onItemsLanded;
  }

  setRetryAudioBlob(blob) {
    this.retryAudioBlob =
      blob instanceof Blob && blob.size >= MIN_RETRYABLE_AUDIO_BYTES
        ? blob
        : null;
    this.syncUiState();
  }

  setVoiceStatus({ blob = null, message = "", isError = false } = {}) {
    this.retryAudioBlob =
      blob instanceof Blob && blob.size >= MIN_RETRYABLE_AUDIO_BYTES
        ? blob
        : null;
    this.statusMessage = message || "";
    this.statusIsError = Boolean(isError);
    this.syncUiState();
  }

  clearVoiceStatus() {
    this.retryAudioBlob = null;
    this.statusMessage = "";
    this.statusIsError = false;
    this.syncUiState();
  }

  isStartableAudioState(state) {
    return [
      AudioStates.IDLE,
      AudioStates.ERROR,
      AudioStates.PERMISSION_DENIED,
      AudioStates.NO_INPUT_DETECTED,
    ].includes(state);
  }

  getActiveLiveListId() {
    const activeListId = get(listsStore).activeListId;
    return activeListId && liveListsService.isLive(activeListId)
      ? activeListId
      : null;
  }

  broadcastLiveVoiceActivity(data) {
    if (!this.recordingLiveListId) return;
    liveListsService.broadcastVoiceActivity(this.recordingLiveListId, data);
  }

  clearLiveVoiceActivity() {
    if (!this.recordingLiveListId) return;
    liveListsService.broadcastVoiceActivity(this.recordingLiveListId, {
      active: false,
    });
    this.recordingLiveListId = null;
  }

  stopStream(stream) {
    stream?.getTracks().forEach((track) => track.stop());
  }

  stopWaveformMonitoring() {
    if (this.visualizerFrameId) {
      cancelAnimationFrame(this.visualizerFrameId);
      this.visualizerFrameId = null;
    }
    if (this.visualizerSource) {
      try {
        this.visualizerSource.disconnect();
      } catch {
        // Ignore already-disconnected source nodes.
      }
      this.visualizerSource = null;
    }
    if (this.visualizerAnalyser) {
      try {
        this.visualizerAnalyser.disconnect();
      } catch {
        // Ignore already-disconnected analyser nodes.
      }
      this.visualizerAnalyser = null;
    }
    audioActions.setWaveformData(null);

    if (this.visualizerContextRetained) {
      this.visualizerContextRetained = false;
      soundService.releaseContext();
    }
  }

  async startWaveformMonitoring(stream, sessionToken) {
    this.stopWaveformMonitoring();

    const context = soundService.getSharedContext();
    if (!context) return;

    try {
      soundService.retainContext();
      this.visualizerContextRetained = true;

      if (context.state === "suspended" || context.state === "interrupted") {
        // Never block recording start on iOS AudioContext.resume().
        context.resume?.().catch(() => {});
      }

      if (sessionToken !== this.sessionToken) {
        this.stopWaveformMonitoring();
        return;
      }

      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.8;
      source.connect(analyser);
      this.visualizerSource = source;
      this.visualizerAnalyser = analyser;

      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      let hasSpoken = false;
      let contextRunningSince = context.state === "running" ? Date.now() : 0;
      let lastSpeechTimestamp = contextRunningSince || Date.now();

      const updateWaveform = () => {
        if (!this.visualizerAnalyser) return;

        // If the AudioContext is still suspended/interrupted (e.g. iOS Safari
        // right after lock), analyser output is all zeros — never treat that
        // as dead air and chop off someone mid-sentence.
        if (context.state !== "running") {
          this.visualizerFrameId = requestAnimationFrame(updateWaveform);
          return;
        }

        const now = Date.now();
        if (!contextRunningSince) {
          contextRunningSince = now;
          lastSpeechTimestamp = now;
        }

        this.visualizerAnalyser.getByteFrequencyData(dataArray);
        audioActions.setWaveformData(dataArray);

        const speechAvg = measureSpeechBandEnergy(dataArray);

        if (speechAvg > SILENCE_ENERGY_THRESHOLD) {
          hasSpoken = true;
          lastSpeechTimestamp = now;
        }

        // Only auto-stop if not physically held down in walkie-talkie mode
        if (
          !this.isHolding &&
          this.mediaRecorder &&
          this.mediaRecorder.state === "recording"
        ) {
          const silenceAfterSpeech =
            hasSpoken && now - lastSpeechTimestamp > SILENCE_AFTER_SPEECH_MS;
          const deadAirTimeout =
            !hasSpoken && now - contextRunningSince > DEAD_AIR_TIMEOUT_MS;

          if (silenceAfterSpeech || deadAirTimeout) {
            this.stopActiveRecording();
            return;
          }
        }

        this.visualizerFrameId = requestAnimationFrame(updateWaveform);
      };

      updateWaveform();
    } catch (err) {
      console.warn("Waveform audio visualizer setup failed:", err);
      this.stopWaveformMonitoring();
    }
  }

  getRecorderOptions() {
    if (
      typeof MediaRecorder === "undefined" ||
      !MediaRecorder.isTypeSupported
    ) {
      return {};
    }

    const supportedMimeType = [
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/mp4",
    ].find((mimeType) => MediaRecorder.isTypeSupported(mimeType));

    return supportedMimeType ? { mimeType: supportedMimeType } : {};
  }

  resetRecordingSession() {
    this.clearLiveVoiceActivity();
    this.stopWaveformMonitoring();
    wakeLockService.release();
    this.stopStream(this.activeStream);
    this.activeStream = null;
    this.mediaRecorder = null;
    this.audioChunks = [];
    this.isStartingRecording = false;
    this.isStoppingRecording = false;
    this.syncUiState();
  }

  /**
   * Silent teardown for route/component unmount: cancels pending getUserMedia,
   * detaches recorder callbacks so no stale transcription runs, stops mic tracks,
   * and releases wake lock without playing UI close chimes.
   */
  teardown() {
    this.sessionToken += 1;
    this.isHolding = false;
    this.holdReleasedWhilePending = false;
    if (this.holdPendingExpiry) {
      clearTimeout(this.holdPendingExpiry);
      this.holdPendingExpiry = null;
    }

    if (this.mediaRecorder) {
      this.mediaRecorder.onstart = null;
      this.mediaRecorder.ondataavailable = null;
      this.mediaRecorder.onstop = null;
      this.mediaRecorder.onerror = null;

      if (this.mediaRecorder.state !== "inactive") {
        try {
          this.mediaRecorder.stop();
        } catch (error) {
          console.warn("Error stopping recorder during teardown:", error);
        }
      }
    }

    this.discardingCurrentTake = false;
    this.quickTapAborted = false;
    this.isRetrying = false;
    this.clearVoiceStatus();
    this.resetRecordingSession();
    const state = get(audioState).state;
    if (
      state === AudioStates.RECORDING ||
      state === AudioStates.REQUESTING_PERMISSIONS ||
      state === AudioStates.STOPPING
    ) {
      audioActions.updateState(AudioStates.IDLE);
    }
  }

  handleHoldStart() {
    this.isHolding = true;
    hapticService.impact("medium");
    if (!get(isRecording)) this.toggleRecording();
  }

  handleHoldEnd() {
    this.isHolding = false;
    if (get(isRecording)) {
      this.stopActiveRecording();
      return;
    }
    if (this.isStartingRecording) {
      this.holdReleasedWhilePending = true;
      if (this.holdPendingExpiry) clearTimeout(this.holdPendingExpiry);
      this.holdPendingExpiry = setTimeout(() => {
        this.holdPendingExpiry = null;
        // A slow first-run permission prompt must not swallow the release —
        // only forget it once nothing is starting any more.
        if (!this.isStartingRecording) this.holdReleasedWhilePending = false;
      }, 1200);
    }
  }

  discardActiveRecording() {
    if (
      !this.mediaRecorder &&
      !this.activeStream &&
      !this.isStartingRecording
    ) {
      return;
    }
    if (this.isStoppingRecording) return;
    this.discardingCurrentTake = true;
    this.isStoppingRecording = true;
    this.sessionToken += 1;
    this.isHolding = false;
    this.holdReleasedWhilePending = false;
    if (this.holdPendingExpiry) {
      clearTimeout(this.holdPendingExpiry);
      this.holdPendingExpiry = null;
    }
    soundService.close({ force: true });
    hapticService.impact("light");

    if (this.mediaRecorder && this.mediaRecorder.state !== "inactive") {
      audioActions.updateState(AudioStates.STOPPING);
      try {
        this.mediaRecorder.stop();
      } catch {
        this.discardingCurrentTake = false;
        this.resetRecordingSession();
        audioActions.updateState(AudioStates.IDLE);
      }
      wakeLockService.release();
      return;
    }

    this.discardingCurrentTake = false;
    this.quickTapAborted = false;
    this.isRetrying = false;
    this.clearVoiceStatus();
    this.resetRecordingSession();
    audioActions.updateState(AudioStates.IDLE);
  }

  stopActiveRecording() {
    if (this.isStoppingRecording) return;
    this.isStoppingRecording = true;
    this.sessionToken += 1;
    soundService.stopRecording({ force: true });

    if (this.mediaRecorder && this.mediaRecorder.state === "recording") {
      audioActions.updateState(AudioStates.STOPPING);
      this.mediaRecorder.stop();
      wakeLockService.release();
      return;
    }

    this.resetRecordingSession();
    audioActions.updateState(AudioStates.IDLE);
  }

  async toggleRecording() {
    if (get(isRecording)) {
      this.stopActiveRecording();
    } else {
      const state = get(audioState).state;
      if (
        this.isStartingRecording ||
        get(isTranscribing) ||
        !this.isStartableAudioState(state)
      ) {
        soundService.locked();
        return;
      }

      this.isStartingRecording = true;
      this.clearVoiceStatus();
      const sessionToken = ++this.sessionToken;
      uiActions.clearErrorMessage();
      uiActions.setPermissionError(false);
      this.audioChunks = [];
      this.quickTapAborted = false;
      this.holdReleasedWhilePending = false;
      if (this.holdPendingExpiry) {
        clearTimeout(this.holdPendingExpiry);
        this.holdPendingExpiry = null;
      }

      let stream = null;

      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          console.error("getUserMedia not supported on this browser!");
          this.isStartingRecording = false;
          soundService.error({ force: true });
          audioActions.updateState(
            AudioStates.ERROR,
            "getUserMedia is not supported.",
          );
          this.setVoiceStatus({
            message: "Voice recording needs a browser with microphone support.",
            isError: true,
          });
          return;
        }

        soundService.startRecording({ force: true });
        audioActions.updateState(AudioStates.REQUESTING_PERMISSIONS);
        stream = await navigator.mediaDevices.getUserMedia(
          AUDIO_CAPTURE_CONSTRAINTS,
        );

        // Route teardown or discard landed while getUserMedia was pending:
        // release the mic stream immediately so no recorder is orphaned.
        if (sessionToken !== this.sessionToken) {
          this.stopStream(stream);
          this.isStartingRecording = false;
          this.syncUiState();
          return;
        }

        this.activeStream = stream;

        const recorderOptions = this.getRecorderOptions();
        const recorder = new MediaRecorder(stream, recorderOptions);
        this.mediaRecorder = recorder;

        recorder.onstart = () => {
          this.isStartingRecording = false;
          this.isStoppingRecording = false;
          this.recordingStartedAt = Date.now();
          this.syncUiState();
          audioActions.updateState(AudioStates.RECORDING);
          this.recordingLiveListId = this.getActiveLiveListId();
          this.broadcastLiveVoiceActivity({
            active: true,
            stage: "recording",
          });

          if (this.holdReleasedWhilePending) {
            this.holdReleasedWhilePending = false;
            if (this.holdPendingExpiry) clearTimeout(this.holdPendingExpiry);
            // User released the hold before the mic even opened — skip the
            // wasted empty-blob upload and show a gentle hold hint instead.
            this.quickTapAborted = true;
            this.stopActiveRecording();
          }
        };

        recorder.ondataavailable = (event) => {
          if (event.data.size > 0) {
            this.audioChunks.push(event.data);
          }
        };

        recorder.onstop = async () => {
          // A stale onstop (teardown / a newer session took over) must never
          // reset or transcribe over the current recorder's state.
          if (this.mediaRecorder !== recorder) return;
          if (this.discardingCurrentTake) {
            this.discardingCurrentTake = false;
            this.audioChunks = [];
            this.resetRecordingSession();
            audioActions.updateState(AudioStates.IDLE);
            uiActions.setScreenReaderMessage("Recording discarded.");
            return;
          }

          if (this.quickTapAborted) {
            this.quickTapAborted = false;
            this.audioChunks = [];
            this.resetRecordingSession();
            audioActions.updateState(AudioStates.IDLE);
            soundService.locked({ force: true });
            this.setVoiceStatus({
              message: QUICK_TAP_MESSAGE,
              isError: false,
            });
            return;
          }

          audioActions.updateState(AudioStates.PROCESSING);
          this.broadcastLiveVoiceActivity({
            active: true,
            stage: "transcribing",
          });
          this.isStoppingRecording = false;
          this.stopWaveformMonitoring();
          wakeLockService.release();
          this.stopStream(stream);
          if (this.activeStream === stream) {
            this.activeStream = null;
          }

          const audioBlob = new Blob(this.audioChunks, {
            type: recorder.mimeType || recorderOptions.mimeType || "audio/webm",
          });
          this.audioChunks = [];

          try {
            if (audioBlob.size === 0) {
              audioActions.updateState(AudioStates.IDLE);
              soundService.locked({ force: true });
              this.setVoiceStatus({
                message:
                  "That take came through empty. Check the mic and give it another go.",
                isError: true,
              });
              return;
            }

            const transcriptionResult =
              await transcriptionService.transcribeAudio(audioBlob);
            this.handleTranscriptionOutcome(transcriptionResult, audioBlob);
          } catch (transcriptionError) {
            console.error(
              "Transcription failed in onstop:",
              transcriptionError,
            );
            soundService.error({ force: true });
            const canRetry =
              transcriptionError?.retryable !== false &&
              audioBlob.size >= MIN_RETRYABLE_AUDIO_BYTES;
            this.setVoiceStatus({
              blob: canRetry ? audioBlob : null,
              message:
                transcriptionError?.message ||
                "That pass didn't come through. Give it one more try.",
              isError: true,
            });
          } finally {
            this.resetRecordingSession();
            if (get(audioState).state === AudioStates.PROCESSING) {
              audioActions.updateState(AudioStates.IDLE);
            }
          }
        };

        recorder.onerror = (event) => {
          this.isStartingRecording = false;
          this.isStoppingRecording = false;
          console.error("MediaRecorder error:", event.error);
          soundService.error({ force: true });
          audioActions.updateState(
            AudioStates.ERROR,
            event.error.message || "MediaRecorder error",
          );
          this.setVoiceStatus({
            message: "Recording hit a snag. Give it one more go.",
            isError: true,
          });
          this.resetRecordingSession();
        };

        // Start without a timeslice so Safari (audio/mp4) and Chrome
        // (audio/webm) flush one cleanly-muxed container on stop instead of
        // fragmented 1s chunks.
        recorder.start();

        // Start visualizer and wake lock after recorder.start() and non-blocking,
        // so an iOS suspended AudioContext cannot stall start and a wake lock
        // cannot outlive a cancelled session.
        void this.startWaveformMonitoring(stream, sessionToken);
        wakeLockService
          .request()
          .then(() => {
            if (
              sessionToken !== this.sessionToken ||
              !this.mediaRecorder ||
              this.mediaRecorder.state === "inactive"
            ) {
              wakeLockService.release();
            }
          })
          .catch(() => {});
      } catch (err) {
        // Route teardown or a newer session landed while getUserMedia was
        // pending: release this stream only, never clobber the live session.
        if (sessionToken !== this.sessionToken) {
          this.stopStream(stream);
          return;
        }
        this.isStartingRecording = false;
        this.isStoppingRecording = false;
        this.holdReleasedWhilePending = false;
        this.stopStream(stream);
        this.resetRecordingSession();
        console.error(
          "Error starting recording (getUserMedia or MediaRecorder setup):",
          err,
        );
        soundService.error({ force: true });

        if (
          err.name === "NotAllowedError" ||
          err.name === "PermissionDeniedError"
        ) {
          audioActions.updateState(AudioStates.PERMISSION_DENIED);
          uiActions.setPermissionError(true);
          this.clearVoiceStatus();
        } else if (
          err.name === "NotFoundError" ||
          err.name === "DevicesNotFoundError"
        ) {
          audioActions.updateState(AudioStates.NO_INPUT_DETECTED);
          uiActions.setPermissionError(false);
          this.setVoiceStatus({
            message: "ZipList needs a microphone before recording.",
            isError: true,
          });
        } else {
          audioActions.updateState(AudioStates.ERROR, err.message);
          uiActions.setPermissionError(false);
          this.setVoiceStatus({
            message: err.message || "Recording needs one more try.",
            isError: true,
          });
        }
      }
    }
  }

  handleTranscriptionOutcome(result, audioBlob) {
    if (didListChange(result)) {
      this.playTranscriptionCue(result);
      this.clearVoiceStatus();
      announceItemsLanded(result?.applied || {});
      this.onItemsLandedCallback?.();
      return;
    }

    if (wasAllAlreadyOnList(result)) {
      soundService.select();
      this.clearVoiceStatus();
      return;
    }

    soundService.select();
    this.setVoiceStatus({
      blob: audioBlob,
      message: EMPTY_TAKE_MESSAGE,
      isError: false,
    });
  }

  async retryLastTranscription() {
    if (!this.retryAudioBlob || this.isRetrying || get(isTranscribing)) return;

    this.isRetrying = true;
    const blob = this.retryAudioBlob;
    this.retryAudioBlob = null;
    this.statusMessage = "";
    this.statusIsError = false;
    this.syncUiState();
    uiActions.clearErrorMessage();
    soundService.select();

    try {
      const result = await transcriptionService.transcribeAudio(blob);
      this.handleTranscriptionOutcome(result, blob);
    } catch (error) {
      console.error("Retry transcription failed:", error);
      soundService.error({ force: true });
      const canRetry =
        error?.retryable !== false && blob.size >= MIN_RETRYABLE_AUDIO_BYTES;
      this.setVoiceStatus({
        blob: canRetry ? blob : null,
        message:
          error?.message ||
          "That pass didn't come through. Give it one more try.",
        isError: true,
      });
    } finally {
      this.isRetrying = false;
      this.syncUiState();
      if (get(audioState).state === AudioStates.PROCESSING) {
        audioActions.updateState(AudioStates.IDLE);
      }
    }
  }

  dismissRetry() {
    this.clearVoiceStatus();
    uiActions.clearErrorMessage();
    soundService.close();
  }

  playTranscriptionCue(result) {
    const applied = result?.applied;
    const addedCount = applied
      ? (applied.addedCount || 0) + (applied.reopenedCount || 0)
      : Array.isArray(result?.items)
        ? result.items.length
        : 0;
    const completedCount = applied
      ? applied.completedCount || 0
      : Array.isArray(result?.complete)
        ? result.complete.length
        : 0;

    if (addedCount > 0 && completedCount > 0) {
      soundService.complete({ force: true });
    } else if (completedCount > 0) {
      soundService.check({ force: true });
    } else if (addedCount > 0) {
      soundService.add({ force: true });
    } else {
      soundService.select();
    }
  }
}

export const audioRecorderService = new AudioRecorderService();
