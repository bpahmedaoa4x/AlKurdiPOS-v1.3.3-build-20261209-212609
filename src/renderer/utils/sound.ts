class SoundEngine {
  private ctx: AudioContext | null = null;
  private muted = false;

  public setMuted(m: boolean) {
    this.muted = m;
  }

  public isMuted(): boolean {
    return this.muted;
  }

  private ensureContext(): AudioContext | null {
    if (this.muted) return null;
    if (!this.ctx && typeof window !== 'undefined') {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (AudioCtx) this.ctx = new AudioCtx();
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private playTone(freq: number, durationMs: number, type: OscillatorType = 'sine', volume = 0.08, delayMs = 0) {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const start = ctx.currentTime + delayMs / 1000;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, start);
    gain.gain.setValueAtTime(volume, start);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + durationMs / 1000);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(start);
    osc.stop(start + durationMs / 1000);
  }

  public playClick() {
    this.playTone(620, 45, 'triangle', 0.05);
  }

  public playBarcodeBeep() {
    this.playTone(1480, 85, 'sine', 0.1);
  }

  public playSuccess() {
    this.playTone(587.33, 90, 'sine', 0.09, 0);
    this.playTone(880, 160, 'sine', 0.1, 80);
  }

  public playWelcome() {
    this.playTone(523.25, 100, 'triangle', 0.08, 0);
    this.playTone(659.25, 100, 'triangle', 0.08, 90);
    this.playTone(783.99, 180, 'triangle', 0.1, 180);
  }

  public playError() {
    this.playTone(240, 140, 'sawtooth', 0.09, 0);
    this.playTone(180, 180, 'sawtooth', 0.09, 120);
  }
}

export const sound = new SoundEngine();
