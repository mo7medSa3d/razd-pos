// Lightweight Web Audio API feedback (zero external audio files)

const MUTE_KEY = 'razd.soundMuted';

let audioCtx: AudioContext | null = null;

function getAudioCtx(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) {
    try {
      audioCtx = new Ctx();
    } catch {
      return null;
    }
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

export function isSoundMuted(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(MUTE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setSoundMuted(muted: boolean): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(MUTE_KEY, muted ? '1' : '0');
    }
  } catch {
    // Ignore storage failures
  }
}

function playTone(freq: number, durationMs: number, type: OscillatorType = 'sine', gainVal = 0.06, delayMs = 0): void {
  if (isSoundMuted()) return;
  const ctx = getAudioCtx();
  if (!ctx) return;
  try {
    const now = ctx.currentTime + delayMs / 1000;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(gainVal, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationMs / 1000);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + durationMs / 1000 + 0.02);
  } catch {
    // Ignore audio context errors
  }
}

export function playScanBeep(): void {
  playTone(1320, 65, 'sine', 0.05);
}

export function playCheckoutChime(): void {
  playTone(660, 90, 'triangle', 0.06, 0);
  playTone(880, 140, 'triangle', 0.06, 85);
}

export function playKdsAlert(): void {
  playTone(784, 110, 'sine', 0.07, 0);
  playTone(1046.5, 180, 'sine', 0.07, 115);
}
