import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../../app/App';
import { SparseTapeMedium } from '../../cassette/Cassette';
import { getCassettePhysicalLengthMeters, TASCAM_244_CASSETTE_FORMAT } from '../../cassette/CassetteFormat';
import {
  getDefaultParamsForRoute,
  getMonoInsertCatalog,
  getStereoMasterCatalog,
  isProcessorCompatibleWithFormat,
  UniversalDspProcessorInstance,
} from '../../dsp/effects/UniversalProcessorCatalog';
import { createIdleStageMeterTelemetry } from '../../dsp/metering/ChannelMeter';
import { Tascam244DspKernel } from '../../dsp/tape/TapeCoreKernel';
import { AudioEngine } from '../../engine/AudioEngine';
import { renderKernelOffline } from '../../engine/OfflineRenderer';
import { TransportEngine } from '../../engine/TransportEngine';
import { TASCAM_244_CAPABILITIES } from '../../machines/tascam244/Tascam244Config';
import { TEAC_144_CAPABILITIES } from '../../machines/teac144/Teac144Profile';
import { TEAC_144_HARDWARE_CONFIG } from '../../machines/teac144/Teac144Config';
import { TASCAM_244_HARDWARE_CONFIG } from '../../machines/tascam244/Tascam244Config';
import { createDefaultUniversalRoutingConfig } from '../../routing/UniversalRoutingEngine';
import { ChannelMixerState, createInitialSessionForMachine } from '../../session/Session';
import {
  exportPortableSessionPackage,
  parsePortableSessionPackage,
} from '../../session/SessionPersistence';
import { ChannelStrip244 } from '../../ui/mixer/ChannelStrip244';
import { MasterCuePanel244 } from '../../ui/mixer/MasterCuePanel244';
import { ProcessorEditModal } from '../../ui/routing/ProcessorEditModal';
import { UniversalFxDock } from '../../ui/routing/UniversalFxDock';

function makeSineCassette(sr: number, freqs: [number, number, number, number]): SparseTapeMedium {
  const totalLen = getCassettePhysicalLengthMeters('C-60');
  const cassette = new SparseTapeMedium(
    totalLen,
    TASCAM_244_CASSETTE_FORMAT.nominalSpeedMetersPerSec,
    sr
  );
  const len = sr * 2;
  for (let tr = 0; tr < 4; tr++) {
    const f = freqs[tr];
    if (f <= 0) continue;
    const buf = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      buf[i] = 0.22 * Math.sin((2 * Math.PI * f * i) / sr);
    }
    cassette.writeBlock(tr, 0, buf);
  }
  return cassette;
}

function makeChannel(
  id: 1 | 2 | 3 | 4,
  overrides: Partial<ChannelMixerState> = {}
): ChannelMixerState {
  return {
    id,
    inputSelect: 'tape',
    trimDb: 0,
    eqLowMidFreqHz: 100,
    eqLowMidGainDb: 0,
    eqMidHighFreqHz: 10000,
    eqMidHighGainDb: 0,
    auxMode: 'off',
    auxGain: 0,
    auxPan: 0,
    pan: 0,
    fader: 0.7,
    tapeCueGain: 0,
    tapeCuePan: 0,
    busLAssign: 'off',
    busRAssign: 'off',
    ...overrides,
  };
}

function rmsSlice(buf: Float32Array, start: number, end: number): number {
  let sum = 0;
  const count = Math.max(1, end - start);
  for (let i = start; i < end; i++) {
    sum += buf[i] * buf[i];
  }
  return Math.sqrt(sum / count);
}

describe('Reorganización de INSERTS mono, FX Sends A/B Pre-Fader, Master FX A/B estéreo y Rack FX', () => {
  it('1. Catálogo INSERT ofrece exclusivamente procesadores mono compatibles y reemplaza variantes estéreo por mono reales', () => {
    const monoList = getMonoInsertCatalog();
    const monoTypes = new Set(monoList.map((d) => d.type));

    // Incluye reemplazos mono equivalentes y efectos mono-compatibles
    expect(monoTypes.has('mono-chorus')).toBe(true);
    expect(monoTypes.has('mono-tremolo')).toBe(true);
    expect(monoList.find((d) => d.type === 'mono-chorus')?.name).toBe(
      'Boss CE-2 Chorus (Mono)'
    );
    expect(monoTypes.has('analog-flanger')).toBe(true);
    expect(monoTypes.has('optical-phaser')).toBe(true);
    expect(monoTypes.has('bbd-delay')).toBe(true);
    expect(monoTypes.has('console-3band-eq')).toBe(true);

    // Excluye estrictamente procesadores exclusivamente estéreo
    const forbiddenStereoOnMono: string[] = [
      'stereo-chorus',
      'tremolo-vibrato',
      'digital-pingpong-delay',
      'spring-reverb',
      'studio-plate-reverb',
      'reverse-reverb',
      'stereo-imager',
      'haas-spatializer',
      'parametric-bus-eq',
    ];
    for (const st of forbiddenStereoOnMono) {
      expect(monoTypes.has(st)).toBe(false);
      expect(isProcessorCompatibleWithFormat(st, 'mono')).toBe(false);
      expect(isProcessorCompatibleWithFormat(st, 'stereo')).toBe(true);
    }

    // Catálogo estéreo del Master conserva todos los efectos estéreo
    const stereoTypes = new Set(getStereoMasterCatalog().map((d) => d.type));
    for (const st of forbiddenStereoOnMono) {
      expect(stereoTypes.has(st)).toBe(true);
    }
    expect(stereoTypes.has('mono-chorus')).toBe(false);
    expect(stereoTypes.has('mono-tremolo')).toBe(false);
  });

  it('2. Procesamiento mono verdadero sin mezclas L+R artificiales y cadena multi-INSERT independiente en canal', () => {
    const sr = 48000;
    const [monoChorus, monoTremolo] = [
      new UniversalDspProcessorInstance(sr, 'mono-chorus', {
        rateHz: 1.5,
        depthMs: 4.5,
        mix: 0.7,
      }),
      new UniversalDspProcessorInstance(sr, 'mono-tremolo', {
        rateHz: 6.0,
        tremDepth: 0.85,
        vibDepthMs: 1.2,
        mix: 1.0,
      }),
    ];
    const chorus = monoChorus;
    const tremolo = monoTremolo;

    // Verifica procesamiento mono directo en processMono
    let modulated = 0;
    for (let i = 0; i < 4096; i++) {
      const s = 0.25 * Math.sin((2 * Math.PI * 220 * i) / sr);
      const y1 = chorus.processMono(s);
      const y2 = tremolo.processMono(y1);
      expect(Number.isFinite(y2)).toBe(true);
      if (i > 1024) modulated += Math.abs(y2 - s);
    }
    expect(modulated).toBeGreaterThan(10);

    // Verifica que las cadenas INSERT por canal sean independientes y el orden altere el resultado
    const cassette = makeSineCassette(sr, [110, 440, 0, 0]);
    const renderOrder = (order: ['hpf-80hz', 'analog-distortion'] | ['analog-distortion', 'hpf-80hz']) => {
      const tr = new TransportEngine(getCassettePhysicalLengthMeters('C-60'));
      const kernel = new Tascam244DspKernel(sr, cassette, tr, TASCAM_244_HARDWARE_CONFIG);
      kernel.setChannelState(0, makeChannel(1, { fader: 0.8, pan: -1 }), true);
      kernel.setChannelState(1, makeChannel(2, { fader: 0.8, pan: 1 }), true);
      const cfg = createDefaultUniversalRoutingConfig(TASCAM_244_CAPABILITIES);
      cfg.processorSlots.push(
        {
          id: 'ins-hpf',
          label: 'HPF',
          processorType: 'hpf-80hz',
          bypassed: false,
          params: { cutoffHz: 260, mix: 1 },
        },
        {
          id: 'ins-dist',
          label: 'Dist',
          processorType: 'analog-distortion',
          bypassed: false,
          params: { drive: 12, toneHz: 3500, outputDb: 0, mix: 1 },
        }
      );
      const ch1Conn = cfg.connections.find(
        (c) => c.type === 'insert' && c.sourceNodeId === 'ch-1:post-preamp'
      )!;
      ch1Conn.processorSlotIds =
        order[0] === 'hpf-80hz' ? ['ins-hpf', 'ins-dist'] : ['ins-dist', 'ins-hpf'];
      kernel.setUniversalRoutingConfig(cfg, true);
      tr.pressPlay();
      return renderKernelOffline({ kernel, totalSamples: 12000, blockSize: 256 });
    };

    const hpfFirst = renderOrder(['hpf-80hz', 'analog-distortion']);
    const distFirst = renderOrder(['analog-distortion', 'hpf-80hz']);

    // CH2 (R) permanece completamente intacto e idéntico entre corridas
    let rightDiff = 0;
    let leftDiff = 0;
    for (let i = 4000; i < 12000; i++) {
      rightDiff += Math.abs(hpfFirst.right[i] - distFirst.right[i]);
      leftDiff += Math.abs(hpfFirst.left[i] - distFirst.left[i]);
    }
    expect(rightDiff).toBeLessThan(1e-6);
    expect(leftDiff).toBeGreaterThan(0.5);
  });

  it('3. Envíos FX A y FX B Pre-Fader: suman canales, operan con fader=0 y distinguen PRE FX vs POST FX simultáneamente', () => {
    const sr = 48000;
    const cassette = makeSineCassette(sr, [80, 1000, 0, 0]);
    const totalSamples = 16000;

    const runScenario = (opts: {
      ch1Fader: number;
      ch1TapA: 'pre-insert' | 'post-insert';
      ch1TapB: 'pre-insert' | 'post-insert';
      ch1SendA: number;
      ch1SendB: number;
      ch2SendA: number;
      ch2SendB: number;
    }) => {
      const tr = new TransportEngine(getCassettePhysicalLengthMeters('C-60'));
      const kernel = new Tascam244DspKernel(sr, cassette, tr, TASCAM_244_HARDWARE_CONFIG);
      kernel.setChannelState(0, makeChannel(1, { fader: opts.ch1Fader }), true);
      kernel.setChannelState(1, makeChannel(2, { fader: 0 }), true);

      const cfg = createDefaultUniversalRoutingConfig(TASCAM_244_CAPABILITIES);
      // HPF agresivo (320 Hz) como INSERT de CH1 para atenuar el tono de 80 Hz solo en POST FX
      cfg.processorSlots.push({
        id: 'ins-ch1-hpf320',
        label: 'HPF 320Hz',
        processorType: 'hpf-80hz',
        bypassed: false,
        params: { cutoffHz: 320, mix: 1 },
      });
      cfg.connections.find((c) => c.type === 'insert' && c.sourceNodeId === 'ch-1:post-preamp')!.processorSlotIds = [
        'ins-ch1-hpf320',
      ];

      // FX A y FX B en paso plano (mix=1, bypass=false) en los buses Master fx-bus-1 / fx-bus-2
      const fx1 = cfg.processorSlots.find((s) => s.id === 'slot-fx1-reverb')!;
      fx1.processorType = 'bypass';
      fx1.bypassed = false;
      const fx2 = cfg.processorSlots.find((s) => s.id === 'slot-fx2-delay')!;
      fx2.processorType = 'bypass';
      fx2.bypassed = false;

      // Retornos FX A -> Master L/R o aislados con return volumes
      const r1 = cfg.returns.find((r) => r.id === 'return-1')!;
      const r2 = cfg.returns.find((r) => r.id === 'return-2')!;
      r1.volume = opts.ch1SendA > 0 || opts.ch2SendA > 0 ? 1.0 : 0;
      r2.volume = opts.ch1SendB > 0 || opts.ch2SendB > 0 ? 1.0 : 0;

      cfg.connections.push(
        {
          id: 'send-ch1-fxa',
          type: 'send',
          sourceNodeId: 'ch-1',
          destinationNodeId: 'fx-bus-1',
          signalType: 'aux-feed',
          channelFormat: 'stereo',
          conversionMode: 'mono-to-stereo-pan',
          enabled: opts.ch1SendA > 0,
          virtualExternal: true,
          params: { gain: opts.ch1SendA, pan: 0, preFader: true, insertTap: opts.ch1TapA },
        },
        {
          id: 'send-ch1-fxb',
          type: 'send',
          sourceNodeId: 'ch-1',
          destinationNodeId: 'fx-bus-2',
          signalType: 'aux-feed',
          channelFormat: 'stereo',
          conversionMode: 'mono-to-stereo-pan',
          enabled: opts.ch1SendB > 0,
          virtualExternal: true,
          params: { gain: opts.ch1SendB, pan: 0, preFader: true, insertTap: opts.ch1TapB },
        },
        {
          id: 'send-ch2-fxa',
          type: 'send',
          sourceNodeId: 'ch-2',
          destinationNodeId: 'fx-bus-1',
          signalType: 'aux-feed',
          channelFormat: 'stereo',
          conversionMode: 'mono-to-stereo-pan',
          enabled: opts.ch2SendA > 0,
          virtualExternal: true,
          params: { gain: opts.ch2SendA, pan: 0, preFader: true, insertTap: 'post-insert' },
        },
        {
          id: 'send-ch2-fxb',
          type: 'send',
          sourceNodeId: 'ch-2',
          destinationNodeId: 'fx-bus-2',
          signalType: 'aux-feed',
          channelFormat: 'stereo',
          conversionMode: 'mono-to-stereo-pan',
          enabled: opts.ch2SendB > 0,
          virtualExternal: true,
          params: { gain: opts.ch2SendB, pan: 0, preFader: true, insertTap: 'post-insert' },
        }
      );

      kernel.setUniversalRoutingConfig(cfg, true);
      tr.pressPlay();
      return renderKernelOffline({ kernel, totalSamples, blockSize: 256 });
    };

    // Fader CH1=0: FX A en PRE FX debe transmitir 80 Hz completo, FX B en POST FX recibe señal filtrada (<25%)
    const fxaPreFader0 = runScenario({
      ch1Fader: 0,
      ch1TapA: 'pre-insert',
      ch1TapB: 'post-insert',
      ch1SendA: 1.0,
      ch1SendB: 0,
      ch2SendA: 0,
      ch2SendB: 0,
    });
    const fxbPostFader0 = runScenario({
      ch1Fader: 0,
      ch1TapA: 'pre-insert',
      ch1TapB: 'post-insert',
      ch1SendA: 0,
      ch1SendB: 1.0,
      ch2SendA: 0,
      ch2SendB: 0,
    });

    const rmsPre = rmsSlice(fxaPreFader0.left, 4000, totalSamples);
    const rmsPost = rmsSlice(fxbPostFader0.left, 4000, totalSamples);
    expect(rmsPre).toBeGreaterThan(0.025);
    expect(rmsPost).toBeLessThan(rmsPre * 0.25);

    // Suma múltiple de canales hacia FX A (CH1 + CH2 conserva energía ortogonal sqrt(rms1² + rms2²))
    const sumCh1AndCh2 = runScenario({
      ch1Fader: 0,
      ch1TapA: 'pre-insert',
      ch1TapB: 'pre-insert',
      ch1SendA: 0.25,
      ch1SendB: 0,
      ch2SendA: 0.25,
      ch2SendB: 0,
    });
    const onlyCh1 = runScenario({
      ch1Fader: 0,
      ch1TapA: 'pre-insert',
      ch1TapB: 'pre-insert',
      ch1SendA: 0.25,
      ch1SendB: 0,
      ch2SendA: 0,
      ch2SendB: 0,
    });
    const onlyCh2 = runScenario({
      ch1Fader: 0,
      ch1TapA: 'pre-insert',
      ch1TapB: 'pre-insert',
      ch1SendA: 0,
      ch1SendB: 0,
      ch2SendA: 0.25,
      ch2SendB: 0,
    });
    const rms1 = rmsSlice(onlyCh1.left, 4000, totalSamples);
    const rms2 = rmsSlice(onlyCh2.left, 4000, totalSamples);
    const rmsSum = rmsSlice(sumCh1AndCh2.left, 4000, totalSamples);
    expect(rms1).toBeGreaterThan(0.05);
    expect(rms2).toBeGreaterThan(0.05);
    expect(rmsSum).toBeGreaterThan(Math.max(rms1, rms2) * 1.15);
    expect(rmsSum).toBeCloseTo(Math.hypot(rms1, rms2), 2);
  });

  it('4. Master FX A/B estéreo preservan estéreo, son independientes entre sí y nunca duplican señal seca', () => {
    const sr = 48000;
    const cassette = makeSineCassette(sr, [440, 0, 0, 0]);
    const totalSamples = 24000;

    // 4a. Paralelo Wet-Only: cuando el efecto tiene mix < 1 o se pone en BYPASS, return NO filtra señal seca con fader=0
    const renderParallelLeakCheck = (opts: { mix: number; bypassed: boolean; sendGain?: number }) => {
      const tr = new TransportEngine(getCassettePhysicalLengthMeters('C-60'));
      const kernel = new Tascam244DspKernel(sr, cassette, tr, TASCAM_244_HARDWARE_CONFIG);
      kernel.setChannelState(0, makeChannel(1, { fader: 0 }), true);
      const cfg = createDefaultUniversalRoutingConfig(TASCAM_244_CAPABILITIES);
      const fx1 = cfg.processorSlots.find((s) => s.id === 'slot-fx1-reverb')!;
      fx1.processorType = 'parametric-bus-eq';
      fx1.bypassed = opts.bypassed;
      fx1.params = { lowFreqHz: 100, lowGainDb: 0, highFreqHz: 5000, highGainDb: 0, mix: opts.mix };

      // Return 1 abierto a 1.0, envío pre-fader de CH1 -> FX A activo
      cfg.returns.find((r) => r.id === 'return-1')!.volume = 1.0;
      cfg.returns.find((r) => r.id === 'return-2')!.volume = 0;
      cfg.connections.push({
        id: 'send-dry-check',
        type: 'send',
        sourceNodeId: 'ch-1',
        destinationNodeId: 'fx-bus-1',
        signalType: 'aux-feed',
        channelFormat: 'stereo',
        conversionMode: 'mono-to-stereo-pan',
        enabled: (opts.sendGain ?? 1.0) > 0,
        virtualExternal: true,
        params: { gain: opts.sendGain ?? 1.0, pan: 0, preFader: true, insertTap: 'pre-insert' },
      });

      kernel.setUniversalRoutingConfig(cfg, true);
      tr.pressPlay();
      return renderKernelOffline({ kernel, totalSamples, blockSize: 256 });
    };

    const baselineNoSendOut = renderParallelLeakCheck({ mix: 1.0, bypassed: false, sendGain: 0 });
    const baselineNoiseL = rmsSlice(baselineNoSendOut.left, 2000, totalSamples);
    const baselineNoiseR = rmsSlice(baselineNoSendOut.right, 2000, totalSamples);

    // Bypass en paralelo -> únicamente piso de ruido analógico (0% fuga de señal seca)
    const bypassedOut = renderParallelLeakCheck({ mix: 1.0, bypassed: true });
    expect(rmsSlice(bypassedOut.left, 2000, totalSamples)).toBeLessThan(1e-4);
    expect(rmsSlice(bypassedOut.right, 2000, totalSamples)).toBeLessThan(1e-4);
    expect(Math.abs(rmsSlice(bypassedOut.left, 2000, totalSamples) - baselineNoiseL)).toBeLessThan(2e-6);
    expect(Math.abs(rmsSlice(bypassedOut.right, 2000, totalSamples) - baselineNoiseR)).toBeLessThan(2e-6);

    // Mix = 0.0 en paralelo -> cachedDryMix = 0 -> únicamente piso de ruido analógico (cero duplicación seca)
    const wetZeroMixOut = renderParallelLeakCheck({ mix: 0.0, bypassed: false });
    expect(rmsSlice(wetZeroMixOut.left, 2000, totalSamples)).toBeLessThan(1e-4);
    expect(Math.abs(rmsSlice(wetZeroMixOut.left, 2000, totalSamples) - baselineNoiseL)).toBeLessThan(2e-6);

    // Mix = 0.5 vs Mix = 1.0 en paralelo -> exactamente mitad de amplitud húmeda (sin suma constante de señal seca)
    const wetHalf = renderParallelLeakCheck({ mix: 0.5, bypassed: false });
    const wetFull = renderParallelLeakCheck({ mix: 1.0, bypassed: false });
    const ratio =
      rmsSlice(wetHalf.left, 4000, totalSamples) /
      Math.max(1e-9, rmsSlice(wetFull.left, 4000, totalSamples));
    expect(ratio).toBeCloseTo(0.5, 2);

    // 4b. Procesamiento estéreo verdadero en Master FX B (Ping-Pong Delay paneado L->R diferencia L y R)
    const trStereo = new TransportEngine(getCassettePhysicalLengthMeters('C-60'));
    const kStereo = new Tascam244DspKernel(sr, cassette, trStereo, TEAC_144_HARDWARE_CONFIG);
    kStereo.setChannelState(0, makeChannel(1, { fader: 0 }), true);
    const cfgStereo = createDefaultUniversalRoutingConfig(TEAC_144_CAPABILITIES);
    cfgStereo.returns.find((r) => r.id === 'return-1')!.volume = 0;
    cfgStereo.returns.find((r) => r.id === 'return-2')!.volume = 1.0;
    const fxBSlot = cfgStereo.processorSlots.find((s) => s.id === 'slot-fx2-delay')!;
    fxBSlot.processorType = 'digital-pingpong-delay';
    fxBSlot.bypassed = false;
    fxBSlot.params = {
      ...getDefaultParamsForRoute('digital-pingpong-delay', 'parallel-fx'),
      timeMs: 40,
      feedback: 0.48,
      spread: 0.95,
      mix: 1.0,
    };
    cfgStereo.connections.push({
      id: 'send-ch1-fxb-stereo',
      type: 'send',
      sourceNodeId: 'ch-1',
      destinationNodeId: 'fx-bus-2',
      signalType: 'aux-feed',
      channelFormat: 'stereo',
      conversionMode: 'mono-to-stereo-pan',
      enabled: true,
      virtualExternal: true,
      params: { gain: 1.0, pan: -0.9, preFader: true, insertTap: 'pre-insert' },
    });
    kStereo.setUniversalRoutingConfig(cfgStereo, true);
    trStereo.pressPlay();
    const pingPongOut = renderKernelOffline({ kernel: kStereo, totalSamples, blockSize: 256 });
    let stereoSpread = 0;
    for (let i = 4000; i < totalSamples; i++) {
      stereoSpread += Math.abs(pingPongOut.left[i] - pingPongOut.right[i]);
    }
    expect(stereoSpread).toBeGreaterThan(20);
  });

  it('5. Persistencia completa de sesión (INSERTs mono, FX Sends A/B y Master FX A/B) en CATE 144 y CATSAM 244', () => {
    for (const machineId of ['teac-144', 'tascam-244'] as const) {
      const eng = new AudioEngine(undefined, { machineId });
      const snap = eng.getSnapshot();
      const routing = structuredClone(snap.universalRouting);

      routing.processorSlots.push({
        id: 'persist-mono-chorus',
        label: 'Boss CE-2 Chorus (Mono)',
        processorType: 'mono-chorus',
        bypassed: false,
        params: { rateHz: 2.1, depthMs: 5.5, mix: 0.65 },
      });
      const ch2Ins = routing.connections.find(
        (c) => c.type === 'insert' && c.sourceNodeId === 'ch-2:post-preamp'
      )!;
      ch2Ins.processorSlotIds = ['persist-mono-chorus'];

      routing.connections.push(
        {
          id: 'persist-ch1-fxa',
          type: 'send',
          sourceNodeId: 'ch-1',
          destinationNodeId: 'fx-bus-1',
          signalType: 'aux-feed',
          channelFormat: 'stereo',
          conversionMode: 'mono-to-stereo-pan',
          enabled: true,
          virtualExternal: true,
          params: { gain: 0.62, pan: 0, preFader: true, insertTap: 'pre-insert' },
        },
        {
          id: 'persist-ch1-fxb',
          type: 'send',
          sourceNodeId: 'ch-1',
          destinationNodeId: 'fx-bus-2',
          signalType: 'aux-feed',
          channelFormat: 'stereo',
          conversionMode: 'mono-to-stereo-pan',
          enabled: true,
          virtualExternal: true,
          params: { gain: 0.44, pan: 0, preFader: true, insertTap: 'post-insert' },
        }
      );

      const masterA = routing.processorSlots.find((s) => s.id === 'slot-fx1-reverb')!;
      masterA.processorType = 'studio-plate-reverb';
      masterA.bypassed = false;
      masterA.params = { ...getDefaultParamsForRoute('studio-plate-reverb', 'parallel-fx'), decay: 0.72 };

      eng.updateUniversalRouting(routing);

      const exportedJson = exportPortableSessionPackage(
        eng.getSnapshot().session,
        eng.getCassetteBundle()
      );
      const parsed = parsePortableSessionPackage(exportedJson);

      const reloaded = new AudioEngine(undefined, { machineId });
      reloaded.loadFullSession(parsed.session, parsed.cassette);
      const rSnap = reloaded.getSnapshot().universalRouting;

      const rCh2Ins = rSnap.connections.find(
        (c) => c.type === 'insert' && c.sourceNodeId === 'ch-2:post-preamp'
      )!;
      expect(rCh2Ins.processorSlotIds).toContain('persist-mono-chorus');
      expect(rSnap.processorSlots.find((s) => s.id === 'persist-mono-chorus')?.params.mix).toBeCloseTo(
        0.65,
        2
      );

      const rFxa = rSnap.connections.find(
        (c) => c.type === 'send' && c.sourceNodeId === 'ch-1' && c.destinationNodeId === 'fx-bus-1'
      )!;
      const rFxb = rSnap.connections.find(
        (c) => c.type === 'send' && c.sourceNodeId === 'ch-1' && c.destinationNodeId === 'fx-bus-2'
      )!;
      expect(rFxa.params.preFader).toBe(true);
      expect(rFxa.params.insertTap).toBe('pre-insert');
      expect(rFxa.params.gain).toBeCloseTo(0.62, 2);
      expect(rFxb.params.preFader).toBe(true);
      expect(rFxb.params.insertTap).toBe('post-insert');
      expect(rFxb.params.gain).toBeCloseTo(0.44, 2);

      const rMasterA = rSnap.processorSlots.find((s) => s.id === 'slot-fx1-reverb')!;
      expect(rMasterA.processorType).toBe('studio-plate-reverb');
      expect(rMasterA.params.decay).toBeCloseTo(0.72, 2);

      eng.dispose();
      reloaded.dispose();
    }
  });

  it('6. UI integrada: ChannelStrip244 (solo mono + FX A/B PRE/POST FX), MasterCuePanel244 (FX A/B estéreo), Rack FX compacto y ProcessorEditModal', () => {
    const appHtml = renderToStaticMarkup(React.createElement(App));
    expect(appHtml).toContain('data-testid="channel-1-insert-select"');
    expect(appHtml).toContain('data-testid="channel-1-fxa-tap-btn"');
    expect(appHtml).toContain('data-testid="channel-1-fxb-tap-btn"');
    expect(appHtml).toContain('data-testid="master-fxa-select"');
    expect(appHtml).toContain('data-testid="master-fxb-select"');
    expect(appHtml).toContain('data-testid="master-fxa-edit-btn"');
    expect(appHtml).toContain('data-testid="master-fxb-edit-btn"');
    expect(appHtml).toContain('data-testid="rack-fx-toggle-btn"');
    expect(appHtml).toContain('ENVÍOS FX (PRE-FADER)');

    // ChannelStrip244 ofrece Boss CE-2 Chorus (Mono) y excluye efectos estéreo
    const sess = createInitialSessionForMachine({
      id: 'ui-test',
      cassetteId: 'cas-test',
      machineId: 'teac-144',
    });
    const stripHtml = renderToStaticMarkup(
      React.createElement(ChannelStrip244, {
        channelIndex: 0,
        state: sess.mixer.channels[0],
        allChannels: sess.mixer.channels,
        recordingMode: sess.recordingMode,
        availablePhysicalInputs: 2,
        inputMeter: createIdleStageMeterTelemetry(),
        accessInsert: 'bypass',
        insertSlots: [
          {
            id: 'slot-ui-ce2',
            label: 'Boss CE-2 Chorus (Mono)',
            processorType: 'mono-chorus',
            bypassed: false,
            params: getDefaultParamsForRoute('mono-chorus', 'insert'),
          },
        ],
        fxSendA: { gain: 0.5, insertTap: 'pre-insert' },
        fxSendB: { gain: 0.3, insertTap: 'post-insert' },
        overloadLedLit: false,
        isArmedForRec: false,
        isActivelyRecording: false,
        hasRecordedAudio: false,
        hardwareConfig: TEAC_144_HARDWARE_CONFIG,
        onAddInsert: vi.fn(),
        onToggleInsertBypass: vi.fn(),
        onRemoveInsert: vi.fn(),
        onEditInsertSlot: vi.fn(),
        onFxSendChange: vi.fn(),
        onChange: vi.fn(),
        onAccessInsertChange: vi.fn(),
        onImportAudioFile: vi.fn(),
      })
    );
    expect(stripHtml).toContain('Boss CE-2 Chorus (Mono)');
    expect(stripHtml).toContain('Tremolo &amp; Vibrato Mono');
    expect(stripHtml).not.toContain('Boss CH-1 Stereo Chorus');
    expect(stripHtml).not.toContain('Ping-Pong');
    expect(stripHtml).toContain('PRE FX');
    expect(stripHtml).toContain('POST FX');
    expect(stripHtml).toContain('data-testid="channel-1-insert-edit-0"');

    // MasterCuePanel244 incluye estéreo y excluye variantes mono
    const masterHtml = renderToStaticMarkup(
      React.createElement(MasterCuePanel244, {
        monitoringMode: 'remix',
        masterFader: 0.7,
        auxReturnGain: 0,
        auxLoopback: false,
        phonesLevel: 0.5,
        hardwareConfig: TASCAM_244_HARDWARE_CONFIG,
        masterFxA: {
          id: 'slot-fx1-reverb',
          label: 'Spring Reverb',
          processorType: 'spring-reverb',
          bypassed: false,
          params: getDefaultParamsForRoute('spring-reverb', 'parallel-fx'),
        },
        masterFxB: {
          id: 'slot-fx2-delay',
          label: 'Ping-Pong Delay',
          processorType: 'digital-pingpong-delay',
          bypassed: false,
          params: getDefaultParamsForRoute('digital-pingpong-delay', 'parallel-fx'),
        },
        onChangeMasterFxProcessor: vi.fn(),
        onToggleMasterFxBypass: vi.fn(),
        onEditMasterFx: vi.fn(),
        onChangeMonitoringMode: vi.fn(),
        onChangeMasterFader: vi.fn(),
        onChangeAuxReturnGain: vi.fn(),
        onToggleAuxLoopback: vi.fn(),
        onChangePhonesLevel: vi.fn(),
      })
    );
    expect(masterHtml).toContain('FX A (ESTÉREO)');
    expect(masterHtml).toContain('FX B (ESTÉREO)');
    expect(masterHtml).toContain('Chorus Estéreo BBD');
    expect(masterHtml).not.toContain('Boss CE-2 Chorus (Mono)');

    // ProcessorEditModal muestra título, bypass, WET/DRY y controles específicos
    const modalHtml = renderToStaticMarkup(
      React.createElement(ProcessorEditModal, {
        open: true,
        slot: {
          id: 'slot-ui-ce2',
          label: 'Boss CE-2 Chorus (Mono)',
          processorType: 'mono-chorus',
          bypassed: false,
          params: { rateHz: 1.4, depthMs: 4.5, mix: 0.6 },
        },
        target: {
          slotId: 'slot-ui-ce2',
          routeLabel: 'CANAL 1 · INSERT MONO',
          routeKind: 'insert',
        },
        onUpdateSlotParams: vi.fn(),
        onClose: vi.fn(),
      })
    );
    expect(modalHtml).toContain('data-testid="processor-edit-modal"');
    expect(modalHtml).toContain('Boss CE-2 Chorus (Mono)');
    expect(modalHtml).toContain('BALANCE WET / DRY');
    expect(modalHtml).toContain('data-testid="fx-editor-wetdry-slider"');
    expect(modalHtml).toContain('data-testid="fx-editor-bypass-btn"');

    // UniversalFxDock (RACK FX) compacto sin pestañas redundantes CH 1..4
    const routing = createDefaultUniversalRoutingConfig(TASCAM_244_CAPABILITIES);
    const dockHtml = renderToStaticMarkup(
      React.createElement(UniversalFxDock, {
        routing,
        machineProfile: TASCAM_244_CAPABILITIES,
        selectedTarget: 'sends',
        onSelectTarget: vi.fn(),
        onChangeRouting: vi.fn(),
        onUpdateSlotParams: vi.fn(),
        onUpdateConnectionParams: vi.fn(),
        onUpdateReturnState: vi.fn(),
        onEditSlot: vi.fn(),
        onOpenAdvancedMatrix: vi.fn(),
      })
    );
    expect(dockHtml).toContain('RACK FX');
    expect(dockHtml).toContain('Expandir Rack FX');
    expect(dockHtml).not.toContain('CH 1');
  });
});
