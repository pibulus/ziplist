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
const RECORDER_CHUNK_INTERVAL_MS = 1000;
const SILENCE_ENERGY_THRESHOLD = 14;
const SILENCE_AFTER_SPEECH_MS = 3500;
const DEAD_AIR_TIMEOUT_MS = 7000;

export const recorderUiState = writable({
  isStartingRecording: false,
  hasRetryBlob: false,
  isRetrying: false,
});

function landedNothing(result) {
  const count = (key) =>
    Array.isArray(result?.[key]) ? result[key].length : 0;
  return (
    count("items") === 0 && count("complete") === 0 && count("commands") === 0
  );
}

function announceItemsLanded() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("ziplist-items-landed"));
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
    this.holdReleasedWhilePending = false;
    this.holdPendingExpiry = null;
    this.discardingCurrentTake = false;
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
    });
  }

  setHooks({ onItemsLanded = null } = {}) {
    this.onItemsLandedCallback = onItemsLanded;
  }

  setRetryAudioBlob(blob) {
    this.retryAudioBlob = blob || null;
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

      if (context.state === "suspended") {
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
      let lastSpeechTimestamp = Date.now();
      const recordingStartTimestamp = lastSpeechTimestamp;

      const updateWaveform = () => {
        if (!this.visualizerAnalyser) return;

        this.visualizerAnalyser.getByteFrequencyData(dataArray);
        audioActions.setWaveformData(dataArray);

        // Intelligent silence / voice completion detection
        let sum = 0;
        for (let i = 0; i < dataArray.length; i += 1) {
          sum += dataArray[i];
        }
        const avg = sum / dataArray.length;
        const now = Date.now();

        if (avg > SILENCE_ENERGY_THRESHOLD) {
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
            !hasSpoken &&
            now - recordingStartTimestamp > DEAD_AIR_TIMEOUT_MS;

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
        this.holdReleasedWhilePending = false;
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
      this.syncUiState();
      const sessionToken = ++this.sessionToken;
      uiActions.clearErrorMessage();
      uiActions.setPermissionError(false);
      this.audioChunks = [];

      let stream = null;

      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          console.error("getUserMedia not supported on this browser!");
          this.isStartingRecording = false;
          this.syncUiState();
          soundService.error({ force: true });
          audioActions.updateState(
            AudioStates.ERROR,
            "getUserMedia is not supported.",
          );
          uiActions.setErrorMessage(
            "Voice recording needs a browser with microphone support.",
          );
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
            this.stopActiveRecording();
          }
        };

        recorder.ondataavailable = (event) => {
          if (event.data.size > 0) {
            this.audioChunks.push(event.data);
          }
        };

        recorder.onstop = async () => {
          if (this.discardingCurrentTake) {
            this.discardingCurrentTake = false;
            this.audioChunks = [];
            this.resetRecordingSession();
            audioActions.updateState(AudioStates.IDLE);
            uiActions.setScreenReaderMessage("Recording discarded.");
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
              uiActions.setErrorMessage(
                "That take came through empty. Check the mic and give it another go.",
              );
              return;
            }

            const transcriptionResult =
              await transcriptionService.transcribeAudio(audioBlob);
            this.playTranscriptionCue(transcriptionResult);

            if (landedNothing(transcriptionResult)) {
              // Hold the audio so "Try again" can re-run the same take.
              this.setRetryAudioBlob(audioBlob);
            } else {
              this.setRetryAudioBlob(null);
              announceItemsLanded();
              this.onItemsLandedCallback?.();
            }
          } catch (transcriptionError) {
            console.error(
              "Transcription failed in onstop:",
              transcriptionError,
            );
            soundService.error({ force: true });
            this.setRetryAudioBlob(audioBlob);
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
          uiActions.setErrorMessage(`Recording error: ${event.error.name}`);
          this.resetRecordingSession();
        };

        recorder.start(RECORDER_CHUNK_INTERVAL_MS);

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
        this.isStartingRecording = false;
        this.isStoppingRecording = false;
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
          uiActions.setErrorMessage(
            "Microphone access needs a quick settings change before recording.",
          );
        } else if (
          err.name === "NotFoundError" ||
          err.name === "DevicesNotFoundError"
        ) {
          audioActions.updateState(AudioStates.NO_INPUT_DETECTED);
          uiActions.setPermissionError(false);
          uiActions.setErrorMessage("ZipList needs a microphone before recording.");
        } else {
          audioActions.updateState(AudioStates.ERROR, err.message);
          uiActions.setPermissionError(false);
          uiActions.setErrorMessage(
            err.message || "Recording needs one more try.",
          );
        }
      }
    }
  }

  async retryLastTranscription() {
    if (!this.retryAudioBlob || this.isRetrying || get(isTranscribing)) return;

    this.isRetrying = true;
    const blob = this.retryAudioBlob;
    this.retryAudioBlob = null;
    this.syncUiState();
    soundService.select();

    try {
      const result = await transcriptionService.transcribeAudio(blob);
      this.playTranscriptionCue(result);
      if (landedNothing(result)) {
        this.retryAudioBlob = blob;
      } else {
        announceItemsLanded();
        this.onItemsLandedCallback?.();
      }
    } catch (error) {
      console.error("Retry transcription failed:", error);
      this.retryAudioBlob = blob;
      soundService.error({ force: true });
    } finally {
      this.isRetrying = false;
      this.syncUiState();
      if (get(audioState).state === AudioStates.PROCESSING) {
        audioActions.updateState(AudioStates.IDLE);
      }
    }
  }

  dismissRetry() {
    this.setRetryAudioBlob(null);
    soundService.close();
  }

  playTranscriptionCue(result) {
    const addedCount = Array.isArray(result?.items) ? result.items.length : 0;
    const completedCount = Array.isArray(result?.complete)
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
