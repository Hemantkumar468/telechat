/**
 * Synthesizes clean, dependency-free WhatsApp-style ringback & incoming ringtones
 * using real looping WAV Audio elements + a persistent unlocked AudioContext fallback.
 * Using <audio loop> avoids Chrome's background-tab setInterval throttling so
 * incoming and outgoing call rings stay steady even when another tab is focused.
 */

const SAMPLE_RATE = 22050;

const writeAscii = (view, offset, text) => {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
};

const encodeMonoWavBlobUrl = (samples) => {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }

  const blob = new Blob([buffer], { type: 'audio/wav' });
  return URL.createObjectURL(blob);
};

const addDualToneSegment = (samples, startSec, durationSec, f1, f2, gain = 0.24) => {
  const startIdx = Math.floor(startSec * SAMPLE_RATE);
  const len = Math.floor(durationSec * SAMPLE_RATE);
  const rampSamples = Math.min(Math.floor(0.02 * SAMPLE_RATE), Math.floor(len / 4));

  for (let i = 0; i < len && startIdx + i < samples.length; i += 1) {
    const t = i / SAMPLE_RATE;
    let env = 1;
    if (i < rampSamples) env = i / rampSamples;
    else if (i > len - rampSamples) env = (len - i) / rampSamples;

    const wave =
      0.5 * Math.sin(2 * Math.PI * f1 * t) + 0.5 * Math.sin(2 * Math.PI * f2 * t);
    samples[startIdx + i] += wave * gain * env;
  }
};

const addMarimbaNote = (samples, startSec, freq, gain = 0.36, durSec = 0.26) => {
  const startIdx = Math.floor(startSec * SAMPLE_RATE);
  const len = Math.floor(durSec * SAMPLE_RATE);
  const attackSamples = Math.floor(0.006 * SAMPLE_RATE);

  for (let i = 0; i < len && startIdx + i < samples.length; i += 1) {
    const t = i / SAMPLE_RATE;
    const attack = i < attackSamples ? i / attackSamples : 1;
    const decay = Math.exp(-t * 9.5);
    const wave =
      0.72 * Math.sin(2 * Math.PI * freq * t) +
      0.22 * Math.sin(2 * Math.PI * freq * 2 * t) +
      0.06 * Math.sin(2 * Math.PI * freq * 3 * t);
    samples[startIdx + i] += wave * gain * attack * decay;
  }
};

// Soft calling tone (played while searching/waiting before callee socket rings)
const buildCallingWavUrl = () => {
  const samples = new Float32Array(Math.floor(3.0 * SAMPLE_RATE));
  addDualToneSegment(samples, 0.05, 0.45, 425, 450, 0.14);
  return encodeMonoWavBlobUrl(samples);
};

// Classic WhatsApp-style double-pulse ringback (tuuut-tuuut ... tuuut-tuuut)
const buildOutgoingWavUrl = () => {
  const samples = new Float32Array(Math.floor(3.1 * SAMPLE_RATE));
  addDualToneSegment(samples, 0.05, 0.42, 440, 480, 0.24);
  addDualToneSegment(samples, 0.65, 0.42, 440, 480, 0.24);
  return encodeMonoWavBlobUrl(samples);
};

// Pleasant polyphonic incoming phone ringtone (E5 - G#5 - B5 - E6 - B5 - E6 chime)
const buildIncomingWavUrl = () => {
  const samples = new Float32Array(Math.floor(2.6 * SAMPLE_RATE));
  addMarimbaNote(samples, 0.04, 659.25, 0.36, 0.24); // E5
  addMarimbaNote(samples, 0.20, 830.61, 0.36, 0.24); // G#5
  addMarimbaNote(samples, 0.36, 987.77, 0.38, 0.24); // B5
  addMarimbaNote(samples, 0.52, 1318.51, 0.4, 0.3); // E6
  addMarimbaNote(samples, 0.78, 987.77, 0.34, 0.22); // B5
  addMarimbaNote(samples, 0.96, 1318.51, 0.4, 0.36); // E6
  return encodeMonoWavBlobUrl(samples);
};

export const createRingtoneController = () => {
  let activeMode = null;
  let pendingRetryMode = null;
  let audioCtx = null;
  let webAudioInterval = null;
  let urls = null;
  const elements = {};
  let unlocked = false;

  const ensureResources = () => {
    if (typeof window === 'undefined' || typeof Audio === 'undefined') return false;
    if (!urls) {
      urls = {
        calling: buildCallingWavUrl(),
        outgoing: buildOutgoingWavUrl(),
        incoming: buildIncomingWavUrl(),
      };

      ['calling', 'outgoing', 'incoming'].forEach((mode) => {
        const el = new Audio(urls[mode]);
        el.loop = true;
        el.preload = 'auto';
        el.volume = mode === 'incoming' ? 0.9 : 0.75;
        elements[mode] = el;
      });
    }
    return true;
  };

  const playWebAudioBurst = (mode) => {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!audioCtx || audioCtx.state === 'closed') {
        audioCtx = new AudioCtx();
      }
      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }

      const notes =
        mode === 'incoming'
          ? [
              [659.25, 0.0, 0.16, 0.24],
              [830.61, 0.16, 0.16, 0.24],
              [987.77, 0.32, 0.16, 0.26],
              [1318.51, 0.48, 0.24, 0.28],
            ]
          : mode === 'outgoing'
          ? [
              [440, 0.0, 0.4, 0.16],
              [480, 0.0, 0.4, 0.16],
              [440, 0.58, 0.4, 0.16],
              [480, 0.58, 0.4, 0.16],
            ]
          : [
              [425, 0.0, 0.42, 0.1],
              [450, 0.0, 0.42, 0.1],
            ];

      const base = audioCtx.currentTime;
      notes.forEach(([freq, delay, dur, vol]) => {
        const gain = audioCtx.createGain();
        gain.gain.setValueAtTime(0.001, base + delay);
        gain.gain.exponentialRampToValueAtTime(vol, base + delay + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, base + delay + dur);
        gain.connect(audioCtx.destination);

        const osc = audioCtx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, base + delay);
        osc.connect(gain);
        osc.start(base + delay);
        osc.stop(base + delay + dur + 0.02);
      });
    } catch {
      // Autoplay fallback failed cleanly
    }
  };

  const stopAudioElements = () => {
    Object.values(elements).forEach((el) => {
      try {
        el.pause();
        el.currentTime = 0;
      } catch {
        // Ignore
      }
    });
  };

  const stopWebAudioLoop = () => {
    if (webAudioInterval) {
      clearInterval(webAudioInterval);
      webAudioInterval = null;
    }
  };

  const unlock = () => {
    if (typeof window === 'undefined') return;
    ensureResources();

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        if (!audioCtx || audioCtx.state === 'closed') {
          audioCtx = new AudioCtx();
        }
        if (audioCtx.state === 'suspended') {
          audioCtx.resume().catch(() => {});
        }
      }
    } catch {
      // Ignore AudioContext unlock errors
    }

    if (!unlocked) {
      unlocked = true;
      Object.values(elements).forEach((el) => {
        try {
          if (!el.paused) return;
          const prevVolume = el.volume;
          el.muted = true;
          const playPromise = el.play();
          if (playPromise && typeof playPromise.then === 'function') {
            playPromise
              .then(() => {
                if (activeMode && elements[activeMode] === el) {
                  el.muted = false;
                  return;
                }
                el.pause();
                el.currentTime = 0;
                el.muted = false;
                el.volume = prevVolume;
              })
              .catch(() => {
                el.muted = false;
                el.volume = prevVolume;
                unlocked = false;
              });
          } else {
            el.pause();
            el.currentTime = 0;
            el.muted = false;
            el.volume = prevVolume;
          }
        } catch {
          el.muted = false;
        }
      });
    }

    // If an incoming ring was deferred by browser autoplay policy, play now on user interaction
    if (pendingRetryMode && activeMode === pendingRetryMode) {
      const modeToResume = pendingRetryMode;
      pendingRetryMode = null;
      start(modeToResume);
    }
  };

  const stop = () => {
    activeMode = null;
    pendingRetryMode = null;
    stopWebAudioLoop();
    stopAudioElements();
  };

  const start = (mode) => {
    if (!mode || !['calling', 'outgoing', 'incoming'].includes(mode)) return;
    if (activeMode === mode && elements[mode] && !elements[mode].paused) {
      return;
    }

    stopWebAudioLoop();
    stopAudioElements();
    activeMode = mode;

    if (!ensureResources()) {
      playWebAudioBurst(mode);
      webAudioInterval = setInterval(
        () => playWebAudioBurst(mode),
        mode === 'incoming' ? 2600 : 3000
      );
      return;
    }

    const targetEl = elements[mode];
    if (!targetEl) return;

    try {
      targetEl.muted = false;
      targetEl.volume = mode === 'incoming' ? 0.92 : mode === 'outgoing' ? 0.78 : 0.6;
      targetEl.currentTime = 0;
      const playPromise = targetEl.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          // If blocked by autoplay policy, try WebAudio and queue retry on next tap/focus
          pendingRetryMode = mode;
          playWebAudioBurst(mode);
          if (!webAudioInterval && activeMode === mode) {
            webAudioInterval = setInterval(
              () => playWebAudioBurst(mode),
              mode === 'incoming' ? 2600 : 3000
            );
          }
        });
      }
    } catch {
      pendingRetryMode = mode;
      playWebAudioBurst(mode);
    }
  };

  const dispose = () => {
    stop();
    if (urls) {
      Object.values(urls).forEach((u) => {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // Ignore
        }
      });
      urls = null;
    }
    if (audioCtx && audioCtx.state !== 'closed') {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
  };

  return { start, stop, unlock, dispose };
};
