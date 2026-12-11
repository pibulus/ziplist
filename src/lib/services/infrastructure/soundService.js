import { Weightless } from "./weightless";

/**
 * Ziplist Specific Voice Presets
 */
const ZIPLIST_VOICES = {
  tap: {
    type: "triangle",
    lowpass: 2800,
    attack: 0.006,
    partials: [{ ratio: 2.01, gain: 0.2, type: "sine" }],
  },
  bloom: {
    type: "sine",
    lowpass: 3800,
    attack: 0.01,
    partials: [{ ratio: 1.5, gain: 0.12, type: "triangle" }],
  },
  knock: {
    type: "sine",
    lowpass: 1400,
    attack: 0.005,
    bendCents: -60,
  },
  sparkle: {
    type: "sine",
    lowpass: 4300,
    attack: 0.004,
    partials: [{ ratio: 2, gain: 0.15, type: "sine" }],
  },
  warm: {
    type: "triangle",
    lowpass: 2200,
    attack: 0.008,
    partials: [{ ratio: 0.5, gain: 0.18, type: "sine" }],
  },
  warn: {
    type: "sine",
    lowpass: 1200,
    attack: 0.007,
    bendCents: -45,
  },
};

/**
 * Ziplist Specific Sound Cues
 */
const ZIPLIST_CUES = {
  select: {
    cooldownMs: 45,
    detuneCents: 7,
    gainJitter: 0.1,
    variants: [
      [{ frequency: 620, duration: 0.046, gain: 0.022, voice: "tap" }],
      [{ frequency: 700, duration: 0.04, gain: 0.019, voice: "bloom" }],
    ],
  },
  // Pointer-down anticipation compression click before state release
  press: {
    cooldownMs: 35,
    detuneCents: 5,
    variants: [
      [{ frequency: 148, duration: 0.032, gain: 0.022, voice: "knock" }],
    ],
  },
  // Lifting an item card to reorder — a buoyant two-note pickup
  pickup: {
    cooldownMs: 70,
    detuneCents: 6,
    variants: [
      [
        { frequency: 340, duration: 0.038, gain: 0.022, voice: "knock" },
        {
          frequency: 510,
          offset: 0.026,
          duration: 0.052,
          gain: 0.02,
          voice: "tap",
        },
      ],
    ],
  },
  add: {
    cooldownMs: 90,
    detuneCents: 8,
    gainJitter: 0.1,
    variants: [
      [
        { frequency: 430, duration: 0.045, gain: 0.02, voice: "tap" },
        {
          frequency: 645,
          offset: 0.04,
          duration: 0.064,
          gain: 0.02,
          voice: "bloom",
        },
      ],
      [
        { frequency: 480, duration: 0.04, gain: 0.019, voice: "tap" },
        {
          frequency: 720,
          offset: 0.036,
          duration: 0.06,
          gain: 0.018,
          voice: "bloom",
        },
      ],
    ],
  },
  check: {
    cooldownMs: 70,
    detuneCents: 9,
    gainJitter: 0.12,
    variants: [
      [
        { frequency: 740, duration: 0.036, gain: 0.021, voice: "sparkle" },
        {
          frequency: 990,
          offset: 0.034,
          duration: 0.046,
          gain: 0.018,
          voice: "bloom",
        },
      ],
      [
        { frequency: 830, duration: 0.034, gain: 0.02, voice: "sparkle" },
        {
          frequency: 1100,
          offset: 0.032,
          duration: 0.044,
          gain: 0.018,
          voice: "bloom",
        },
      ],
    ],
  },
  uncheck: {
    cooldownMs: 80,
    detuneCents: 5,
    variants: [
      [
        { frequency: 460, duration: 0.04, gain: 0.019, voice: "tap" },
        {
          frequency: 310,
          offset: 0.034,
          duration: 0.055,
          gain: 0.016,
          voice: "knock",
        },
      ],
    ],
  },
  // Full-clear fanfare — a rising five-note run for finishing a 5+ item
  // list. Deliberately bigger than `complete` (which stays the modest
  // chime for small lists).
  fanfare: {
    cooldownMs: 900,
    detuneCents: 6,
    variants: [
      [
        { frequency: 523, duration: 0.06, gain: 0.024, voice: "tap" },
        {
          frequency: 659,
          offset: 0.07,
          duration: 0.06,
          gain: 0.024,
          voice: "bloom",
        },
        {
          frequency: 784,
          offset: 0.14,
          duration: 0.07,
          gain: 0.024,
          voice: "sparkle",
        },
        {
          frequency: 1046,
          offset: 0.22,
          duration: 0.13,
          gain: 0.026,
          voice: "sparkle",
        },
        {
          frequency: 1568,
          offset: 0.31,
          duration: 0.18,
          gain: 0.014,
          voice: "bloom",
        },
      ],
    ],
  },
  complete: {
    cooldownMs: 260,
    detuneCents: 8,
    variants: [
      [
        { frequency: 520, duration: 0.045, gain: 0.022, voice: "tap" },
        {
          frequency: 780,
          offset: 0.045,
          duration: 0.055,
          gain: 0.02,
          voice: "bloom",
        },
        {
          frequency: 1170,
          offset: 0.094,
          duration: 0.075,
          gain: 0.018,
          voice: "sparkle",
        },
      ],
    ],
  },
  delete: {
    cooldownMs: 100,
    variants: [
      [
        { frequency: 330, duration: 0.045, gain: 0.018, voice: "knock" },
        {
          frequency: 240,
          offset: 0.038,
          duration: 0.06,
          gain: 0.014,
          voice: "warm",
        },
      ],
    ],
  },
  start: {
    cooldownMs: 120,
    variants: [
      [
        { frequency: 392, duration: 0.058, gain: 0.027, voice: "tap" },
        {
          frequency: 588,
          offset: 0.052,
          duration: 0.074,
          gain: 0.023,
          voice: "bloom",
        },
      ],
    ],
  },
  stop: {
    cooldownMs: 120,
    variants: [
      [
        { frequency: 620, duration: 0.046, gain: 0.024, voice: "tap" },
        {
          frequency: 370,
          offset: 0.044,
          duration: 0.08,
          gain: 0.022,
          voice: "knock",
        },
      ],
    ],
  },
  copy: {
    cooldownMs: 140,
    variants: [
      [
        { frequency: 740, duration: 0.038, gain: 0.021, voice: "sparkle" },
        {
          frequency: 932,
          offset: 0.038,
          duration: 0.044,
          gain: 0.019,
          voice: "bloom",
        },
      ],
    ],
  },
  locked: {
    cooldownMs: 120,
    variants: [
      [{ frequency: 260, duration: 0.072, gain: 0.022, voice: "knock" }],
    ],
  },
  error: {
    cooldownMs: 160,
    variants: [
      [
        { frequency: 250, duration: 0.06, gain: 0.02, voice: "warn" },
        {
          frequency: 210,
          offset: 0.058,
          duration: 0.09,
          gain: 0.018,
          voice: "warn",
        },
      ],
    ],
  },
  // Drag-reorder landing — a real thunk instead of the generic select
  // fallback (play() falls back to 'select' for unknown cues, so drops
  // used to sound like taps).
  drop: {
    cooldownMs: 90,
    detuneCents: 6,
    variants: [
      [
        { frequency: 300, duration: 0.05, gain: 0.024, voice: "knock" },
        {
          frequency: 210,
          offset: 0.04,
          duration: 0.07,
          gain: 0.018,
          voice: "warm",
        },
      ],
    ],
  },
  // Spin-mode ratchet — one soft tick per card flying past, the audio
  // half of the slot-machine haptic. Quiet and quick so a full-revolution
  // spin clicks like a bike wheel, never clatters.
  ratchet: {
    cooldownMs: 30,
    detuneCents: 14,
    gainJitter: 0.2,
    variants: [
      [{ frequency: 880, duration: 0.018, gain: 0.011, voice: "tap" }],
      [{ frequency: 830, duration: 0.02, gain: 0.01, voice: "sparkle" }],
    ],
  },
  // Row hover. Deliberately the quietest cue in the app — it fires on every
  // pointer pass over a list, so it has to read as texture, not as an event.
  // The frequency here is only a fallback: playAt() overrides it with the
  // row's position on the scale, which is the whole point of the gesture.
  hover: {
    cooldownMs: 55,
    detuneCents: 5,
    gainJitter: 0.15,
    variants: [
      [{ frequency: 880, duration: 0.026, gain: 0.007, voice: "sparkle" }],
      [{ frequency: 930, duration: 0.024, gain: 0.006, voice: "bloom" }],
    ],
  },
  open: {
    variants: [[{ frequency: 520, duration: 0.05, gain: 0.022, voice: "tap" }]],
  },
  close: {
    variants: [
      [{ frequency: 430, duration: 0.06, gain: 0.02, voice: "knock" }],
    ],
  },
  // Move / plop item across lists — a buoyant wooden pop into a new pocket
  plop: {
    cooldownMs: 80,
    detuneCents: 8,
    gainJitter: 0.1,
    variants: [
      [
        { frequency: 460, duration: 0.04, gain: 0.024, voice: "knock" },
        {
          frequency: 690,
          offset: 0.03,
          duration: 0.065,
          gain: 0.022,
          voice: "bloom",
        },
      ],
      [
        { frequency: 500, duration: 0.04, gain: 0.022, voice: "knock" },
        {
          frequency: 750,
          offset: 0.028,
          duration: 0.06,
          gain: 0.02,
          voice: "bloom",
        },
      ],
    ],
  },
  // Reset completed items back to checklist — a crisp double-chime rewind
  reset: {
    cooldownMs: 120,
    detuneCents: 6,
    variants: [
      [
        { frequency: 440, duration: 0.032, gain: 0.02, voice: "tap" },
        {
          frequency: 587,
          offset: 0.035,
          duration: 0.036,
          gain: 0.022,
          voice: "tap",
        },
        {
          frequency: 880,
          offset: 0.075,
          duration: 0.07,
          gain: 0.019,
          voice: "bloom",
        },
      ],
    ],
  },
  // Warm two-note bloom for Passport card shuffles and avatar updates
  bloom: {
    cooldownMs: 85,
    detuneCents: 8,
    gainJitter: 0.1,
    variants: [
      [
        { frequency: 523.25, duration: 0.042, gain: 0.02, voice: "bloom" },
        {
          frequency: 659.25,
          offset: 0.034,
          duration: 0.056,
          gain: 0.019,
          voice: "sparkle",
        },
      ],
    ],
  },
  // Crisp high shimmer for tag merge & tag rename
  sparkle: {
    cooldownMs: 90,
    detuneCents: 8,
    gainJitter: 0.1,
    variants: [
      [
        { frequency: 784, duration: 0.036, gain: 0.02, voice: "sparkle" },
        {
          frequency: 1046.5,
          offset: 0.032,
          duration: 0.052,
          gain: 0.019,
          voice: "bloom",
        },
      ],
    ],
  },
};

/**
 * The Ziplist Sound Service
 * Powered by 🪶 Weightless
 */
class ZiplistSoundService extends Weightless {
  constructor() {
    super({
      cues: ZIPLIST_CUES,
      voices: ZIPLIST_VOICES,
      // Sound is part of the feel now, not a preference — the toggle is gone.
      // Deliberately ignores any legacy "ziplist-sound-cues" or "softstack:sound"
      // value so someone who switched it off long ago isn't left permanently silent.
      enabled: true,
      sharedState: false,
    });
    this.checkStreak = 0;
    this.lastCheckTime = 0;
    this.activeContextUsers = 0;
    this._idleSuspendTimer = null;

    // On iOS Safari, screen-lock or switching apps transitions AudioContext to
    // "interrupted". Re-arming a one-shot gesture warm on visibility return
    // restores frame-0 audio synchronously on the very next tap.
    if (typeof document !== "undefined" && typeof window !== "undefined") {
      const primeOnGesture = () => {
        this.warmContext();
      };
      document.addEventListener("visibilitychange", () => {
        if (
          document.visibilityState === "visible" &&
          this.context &&
          (this.context.state === "suspended" ||
            this.context.state === "interrupted")
        ) {
          window.addEventListener("pointerdown", primeOnGesture, {
            once: true,
            passive: true,
          });
          window.addEventListener("keydown", primeOnGesture, {
            once: true,
            passive: true,
          });
        }
      });
    }
  }

  /**
   * Override Weightless.getContext() to recover from iOS Safari's "interrupted"
   * AudioContext state (entered on screen lock, phone calls, or app switching)
   * in addition to standard "suspended".
   */
  async getContext() {
    const ctx = this.getSharedContext();
    if (!ctx) return null;
    if (ctx.state === "suspended" || ctx.state === "interrupted") {
      try {
        await ctx.resume();
      } catch {
        return null;
      }
    }
    return ctx.state === "running" ? ctx : null;
  }

  /**
   * Synchronously ensure and return the single shared Web Audio context
   * (used by cues, typewriter clicks, and the recording waveform analyser).
   */
  getSharedContext() {
    if (typeof window === "undefined") return null;
    if (!this.context || this.context.state === "closed") {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextCtor) return null;
      this.context = new AudioContextCtor();
      this.masterGain = null;
    }
    return this.context;
  }

  /**
   * Pre-warm and resume the shared AudioContext inside an early user gesture
   * so the very first tap sounds on frame 0 instead of paying cold-start latency
   * — and recovers immediately after iOS Safari screen lock ("interrupted").
   */
  warmContext() {
    const ctx = this.getSharedContext();
    if (ctx && (ctx.state === "suspended" || ctx.state === "interrupted")) {
      ctx.resume?.().catch(() => {});
    }
    return ctx;
  }

  retainContext() {
    this.activeContextUsers += 1;
    if (this._idleSuspendTimer) {
      clearTimeout(this._idleSuspendTimer);
      this._idleSuspendTimer = null;
    }
  }

  releaseContext() {
    this.activeContextUsers = Math.max(0, this.activeContextUsers - 1);
    if (this.activeContextUsers === 0) {
      if (this._idleSuspendTimer) clearTimeout(this._idleSuspendTimer);
      this._idleSuspendTimer = setTimeout(() => {
        this._idleSuspendTimer = null;
        if (this.activeContextUsers === 0 && this.context?.state === "running") {
          this.context.suspend?.().catch(() => {});
        }
      }, 4000);
    }
  }

  canSuspendContext() {
    return this.activeContextUsers === 0;
  }

  /**
   * Dual-layer 'Shotgun' checkbox strike:
   * 1. Low-end kinetic body thump (155Hz knock)
   * 2. Ascending pentatonic two-note sparkle chime that climbs the scale
   *    when multiple items are checked within 3.5 seconds.
   */
  check(opts = {}) {
    if (!this.enabled) return false;
    const now = Date.now();
    const elapsed = now - this.lastCheckTime;
    if (elapsed < 35 && !opts.force) {
      return false;
    }
    if (elapsed > 3500) {
      this.checkStreak = 0;
    } else if (elapsed >= 45) {
      this.checkStreak = Math.min(
        this.checkStreak + 1,
        (this.scale?.length || 10) - 2,
      );
    }
    this.lastCheckTime = now;

    const rootFreq = this.noteAt(this.checkStreak) || 523.25;
    const topFreq = this.noteAt(this.checkStreak + 2) || rootFreq * 1.25;

    // Layer 1: Low-frequency mechanical body
    this.play("press", { frequency: 155, gain: 0.024, force: true, ...opts });
    // Layer 2: Ascending pentatonic two-note pop
    this.play("select", {
      frequency: rootFreq,
      delay: 0.008,
      gain: 0.022,
      force: true,
      ...opts,
    });
    return this.play("select", {
      frequency: topFreq,
      delay: 0.038,
      gain: 0.02,
      force: true,
      ...opts,
    });
  }

  /**
   * Cascading ascending arpeggio sweep when clearing completed items.
   */
  clearSweep(itemCount = 4) {
    if (!this.enabled) return false;
    const count = Math.min(Math.max(itemCount, 3), 7);
    const notes = [];
    for (let i = 0; i < count; i += 1) {
      notes.push({
        frequency: this.noteAt(i + 2) || 523.25,
        gain: 0.02,
      });
    }
    return this.sequence(notes, 0.042, "select");
  }

  press(opts) {
    return this.play("press", opts);
  }
  pickup(opts) {
    return this.play("pickup", opts);
  }
  bloom(opts) {
    return this.play("bloom", opts);
  }
  sparkle(opts) {
    return this.play("sparkle", opts);
  }
  // Handle aliases not covered by Proxy automatically if needed
  // (Proxy handles them if the cue name exists, but we want .success() to play 'copy')
  success(opts) {
    return this.play("copy", opts);
  }
  copySuccess(opts) {
    return this.play("copy", opts);
  }
  startRecording(opts) {
    return this.play("start", opts);
  }
  stopRecording(opts) {
    return this.play("stop", opts);
  }
  plop(opts) {
    return this.play("plop", opts);
  }
  reset(opts) {
    return this.play("reset", opts);
  }

  // Runtime only — deliberately does NOT persist. Sound stopped being a
  // preference on 2026-07-31, so writing a "sound cues" key would imply a
  // setting the app no longer has, and nothing reads it back.
  setEnabled(enabled) {
    this.enabled = enabled;
    if (!enabled && this.context) {
      this.context.suspend().catch(() => {});
    } else if (enabled && this.context?.state === "suspended") {
      this.context.resume().catch(() => {});
    }
  }

  enable() {
    this.setEnabled(true);
  }
  disable() {
    this.setEnabled(false);
  }
  isEnabled() {
    return this.enabled;
  }
}

export const soundService = new ZiplistSoundService();
