import type { AlertSide } from '../types/market';

let audioCtx: AudioContext | null = null;

function getCtx(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) audioCtx = new Ctx();
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

export function playAlertChime(side: AlertSide) {
  const ctx = getCtx();
  if (!ctx) return;

  const now = ctx.currentTime;
  const freqs = side === 'BUY' ? [587.33, 880.0] : [523.25, 349.23];

  freqs.forEach((freq, idx) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, now + idx * 0.11);

    gain.gain.setValueAtTime(0.0001, now + idx * 0.11);
    gain.gain.exponentialRampToValueAtTime(0.16, now + idx * 0.11 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.11 + 0.24);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now + idx * 0.11);
    osc.stop(now + idx * 0.11 + 0.26);
  });
}
