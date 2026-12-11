import type { PreampHardwareConfig } from '../../machines/MachineHardwareConfig';
import { TASCAM_244_CONFIG } from '../../machines/tascam244/Tascam244Config';

/**
 * Reference scaling:
 *   0 VU nominal internal level (0.3 V LINE nominal) = 0.1 linear units (-20 dBFS internal headroom).
 *   +22 dB Overload LED threshold = 0.1 * 10^(22/20) ≈ 1.2589.
 *   5.6 V max input/circuit ceiling (+25.42 dB above 0.3 V) = 0.1 * (5.6 / 0.3) ≈ 1.8667.
 */
export const NOMINAL_0VU_INTERNAL = 0.1;

export class TascamPreamp {
  private readonly sampleRate: number;
  private trimLinear = 1.0;
  private targetTrimLinear = 1.0;
  private lastSample = 0; // For 2x oversampling linear interpolation
  private overloadHoldSamples = 0;
  private overloadActive = false;

  private readonly overloadThreshold: number;
  private readonly railLimit: number;
  private readonly trimRangeDb: number;
  private readonly harmonicColor: number;
  private readonly electronicNoiseInternal: number;
  private noiseSeed = 1979144;

  constructor(sampleRate: number, preampConfig: PreampHardwareConfig = TASCAM_244_CONFIG.preamp) {
    this.sampleRate = sampleRate;
    this.trimRangeDb = preampConfig.trimRangeDb.value;
    this.overloadThreshold =
      NOMINAL_0VU_INTERNAL * Math.pow(10, preampConfig.overloadLedAboveNominalDb.value / 20);
    this.railLimit =
      NOMINAL_0VU_INTERNAL * (preampConfig.maxInputVolts.value / preampConfig.lineNominalVolts.value);
    this.harmonicColor = preampConfig.harmonicColor?.value ?? 0;
    this.electronicNoiseInternal = preampConfig.electronicNoiseInternal?.value ?? 0;
  }

  /**
   * Trim spans ~50 dB (Spec 8.2). trimDb = 0..50 maps LINE (0 dB) to MIC (+50 dB).
   */
  public setTrimDb(trimDb: number, immediate = false): void {
    const clampedDb = Math.max(0, Math.min(this.trimRangeDb, trimDb));
    this.targetTrimLinear = Math.pow(10, clampedDb / 20);
    if (immediate) {
      this.trimLinear = this.targetTrimLinear;
    }
  }

  public isOverloadLedLit(): boolean {
    return this.overloadActive;
  }

  public reset(): void {
    this.lastSample = 0;
    this.overloadHoldSamples = 0;
    this.overloadActive = false;
  }

  private shapeStage(v: number): number {
    // Linear well past +22 dB Overload LED, smoothly compressing only near 5.6 V rail ceiling
    const absV = Math.abs(v);
    const knee = this.railLimit * 0.78;
    if (absV <= knee) return v;
    const excess = (absV - knee) / (this.railLimit - knee);
    const compressed = knee + (this.railLimit - knee) * Math.tanh(excess);
    return Math.sign(v) * compressed;
  }

  public processSample(inputSample: number, applyTrim = true): number {
    if (this.trimLinear !== this.targetTrimLinear) {
      const diff = this.targetTrimLinear - this.trimLinear;
      if (Math.abs(diff) < 1e-13) {
        this.trimLinear = this.targetTrimLinear;
      } else {
        this.trimLinear += diff * 0.015;
      }
    }
    let noise = 0;
    if (this.electronicNoiseInternal > 0) {
      this.noiseSeed = (this.noiseSeed * 1664525 + 1013904223) >>> 0;
      const white = (this.noiseSeed / 0xffffffff) * 2 - 1;
      const trimNoiseScale = applyTrim ? 1 + (this.trimLinear - 1) * 0.08 : 1;
      noise = white * this.electronicNoiseInternal * trimNoiseScale;
    }

    let gained = (applyTrim ? inputSample * this.trimLinear : inputSample) + noise;
    if (this.harmonicColor > 0 && gained !== 0) {
      const norm = gained / this.railLimit;
      gained += this.harmonicColor * norm * norm * this.railLimit * 0.35;
    }

    // Overload LED fires at +22 dB above 0 VU (before hard rail clipping!)
    if (Math.abs(gained) >= this.overloadThreshold) {
      this.overloadHoldSamples = Math.floor(this.sampleRate * 0.25);
      this.overloadActive = true;
    } else if (this.overloadHoldSamples > 0) {
      this.overloadHoldSamples--;
      if (this.overloadHoldSamples === 0) {
        this.overloadActive = false;
      }
    }

    // Selective 2x oversampling check when approaching circuit headroom limits (Spec 18)
    let out: number;
    if (Math.abs(gained) > this.railLimit * 0.65 || Math.abs(this.lastSample) > this.railLimit * 0.65) {
      const mid = 0.5 * (this.lastSample + gained);
      const y0 = this.shapeStage(mid);
      const y1 = this.shapeStage(gained);
      // Use midpoint soft-saturation blend only when actively clipping past knee so linear +22dB OL zone remains exact
      out = Math.abs(gained) > this.railLimit * 0.78 ? 0.5 * (y0 + y1) : y1;
    } else {
      out = gained;
    }

    this.lastSample = gained;
    return out;
  }
}
