// ==UserScript==
// @name         Bunpro Pitch & Spectrogram Shadowing Tool
// @namespace    http://tampermonkey.net/
// @version      4.1
// @description  Real-time pYIN pitch contour & Magma spectrogram comparison for Bunpro native audio and raw mic shadowing.
// @author       Gemini
// @match        https://bunpro.jp/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      *
// ==/UserScript==

(function () {
    'use strict';

    const pageWin = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
    const ANALYSIS_VERSION = 2;

    // ==========================================
    // 1. BUNPRO NATIVE AUDIO INTERCEPTOR
    // ==========================================
    let currentNativeUrl = null;
    let hasCapturedInitialForCard = false;
    const nativeAnalysisCache = new Map();
    let onNativeAudioDetected = null;

    function isLikelyAudioUrl(url) {
        if (!url || typeof url !== 'string') return false;
        if (url.startsWith('blob:') || url.startsWith('data:')) return false;
        return /\.(mp3|m4a|ogg|wav|opus|aac|webm)(\?|$)/i.test(url) ||
               url.includes('bunpro.jp') ||
               url.includes('cloudfront.net');
    }

    function handleCapturedUrl(rawUrl, isExplicitPlay) {
        if (!rawUrl) return;
        let resolvedUrl;
        try {
            resolvedUrl = new URL(rawUrl, location.href).href;
        } catch (_) {
            return;
        }
        if (!isLikelyAudioUrl(resolvedUrl)) return;

        if (!hasCapturedInitialForCard || isExplicitPlay) {
            hasCapturedInitialForCard = true;
            if (resolvedUrl !== currentNativeUrl) {
                currentNativeUrl = resolvedUrl;
                if (typeof onNativeAudioDetected === 'function') {
                    onNativeAudioDetected(resolvedUrl);
                }
            }
        }
    }

    try {
        const OrigAudio = pageWin.Audio;
        if (OrigAudio) {
            pageWin.Audio = new Proxy(OrigAudio, {
                construct(target, args) {
                    const instance = new target(...args);
                    if (args[0]) {
                        handleCapturedUrl(args[0], false);
                    }
                    return instance;
                }
            });
        }

        const proto = pageWin.HTMLAudioElement && pageWin.HTMLAudioElement.prototype;
        if (proto) {
            const srcDesc = Object.getOwnPropertyDescriptor(proto, 'src') ||
                            Object.getOwnPropertyDescriptor(pageWin.HTMLMediaElement.prototype, 'src');
            if (srcDesc && srcDesc.set) {
                Object.defineProperty(proto, 'src', {
                    configurable: true,
                    enumerable: srcDesc.enumerable,
                    get: srcDesc.get,
                    set(val) {
                        if (!this._bpShadowOwn) {
                            handleCapturedUrl(val, false);
                        }
                        return srcDesc.set.call(this, val);
                    }
                });
            }

            const origPlay = proto.play;
            proto.play = function (...args) {
                if (!this._bpShadowOwn) {
                    const src = this.currentSrc || this.src;
                    if (src) handleCapturedUrl(src, true);
                }
                return origPlay.apply(this, args);
            };
        }
    } catch (e) {
        console.warn('[Bunpro Spectrogram] Audio hook warning:', e);
    }

    function fetchAudioBlob(url) {
        return new Promise((resolve, reject) => {
            if (typeof GM_xmlhttpRequest === 'function') {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url: url,
                    responseType: 'blob',
                    onload: (res) => {
                        if (res.status >= 200 && res.status < 300 && res.response) {
                            resolve(res.response);
                        } else {
                            reject(new Error(`HTTP ${res.status}`));
                        }
                    },
                    onerror: () => {
                        fetch(url).then(r => r.blob()).then(resolve).catch(reject);
                    }
                });
            } else {
                fetch(url).then(r => r.blob()).then(resolve).catch(reject);
            }
        });
    }

    // ==========================================
    // 2. CLIENT-SIDE DSP: pYIN + VITERBI HMM & SPECTROGRAM
    // ==========================================
    const MAGMA_STOPS = [
        [0.00, [20, 20, 25]],
        [0.13, [28, 16, 68]],
        [0.25, [79, 18, 123]],
        [0.38, [129, 37, 129]],
        [0.50, [181, 54, 122]],
        [0.63, [229, 80, 100]],
        [0.75, [251, 135, 97]],
        [0.88, [254, 194, 135]],
        [1.00, [252, 253, 191]]
    ];

    const MAGMA_LUT = (() => {
        const lut = new Uint8Array(256 * 3);
        for (let i = 0; i < 256; i++) {
            const t = i / 255;
            let s0 = MAGMA_STOPS[0];
            let s1 = MAGMA_STOPS[MAGMA_STOPS.length - 1];
            for (let j = 0; j < MAGMA_STOPS.length - 1; j++) {
                if (t >= MAGMA_STOPS[j][0] && t <= MAGMA_STOPS[j + 1][0]) {
                    s0 = MAGMA_STOPS[j];
                    s1 = MAGMA_STOPS[j + 1];
                    break;
                }
            }
            const span = s1[0] - s0[0] || 1;
            const frac = (t - s0[0]) / span;
            lut[i * 3]     = Math.round(s0[1][0] + frac * (s1[1][0] - s0[1][0]));
            lut[i * 3 + 1] = Math.round(s0[1][1] + frac * (s1[1][1] - s0[1][1]));
            lut[i * 3 + 2] = Math.round(s0[1][2] + frac * (s1[1][2] - s0[1][2]));
        }
        return lut;
    })();

    const fftCache = new Map();
    function getFFT(size) {
        if (fftCache.has(size)) return fftCache.get(size);

        const bits = Math.log2(size);
        const rev = new Uint32Array(size);
        for (let i = 0; i < size; i++) {
            let r = 0;
            for (let j = 0; j < bits; j++) {
                r = (r << 1) | ((i >> j) & 1);
            }
            rev[i] = r;
        }

        const cosTable = new Float32Array(size / 2);
        const sinTable = new Float32Array(size / 2);
        for (let i = 0; i < size / 2; i++) {
            const angle = (-2 * Math.PI * i) / size;
            cosTable[i] = Math.cos(angle);
            sinTable[i] = Math.sin(angle);
        }

        const hann = new Float32Array(size);
        for (let i = 0; i < size; i++) {
            hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (size - 1)));
        }

        const fn = {
            hann,
            transform(real, imag) {
                for (let i = 0; i < size; i++) {
                    const j = rev[i];
                    if (i < j) {
                        const tr = real[i]; real[i] = real[j]; real[j] = tr;
                        const ti = imag[i]; imag[i] = imag[j]; imag[j] = ti;
                    }
                }
                for (let len = 2; len <= size; len <<= 1) {
                    const half = len >> 1;
                    const step = size / len;
                    for (let i = 0; i < size; i += len) {
                        for (let k = 0; k < half; k++) {
                            const idx = k * step;
                            const cos = cosTable[idx];
                            const sin = sinTable[idx];
                            const evenIdx = i + k;
                            const oddIdx = evenIdx + half;

                            const tRe = real[oddIdx] * cos - imag[oddIdx] * sin;
                            const tIm = real[oddIdx] * sin + imag[oddIdx] * cos;

                            real[oddIdx] = real[evenIdx] - tRe;
                            imag[oddIdx] = imag[evenIdx] - tIm;
                            real[evenIdx] += tRe;
                            imag[evenIdx] += tIm;
                        }
                    }
                }
            }
        };

        fftCache.set(size, fn);
        return fn;
    }

    function getMonoSamples(audioBuffer) {
        const numChannels = audioBuffer.numberOfChannels;
        const length = audioBuffer.length;
        if (numChannels === 1) {
            return audioBuffer.getChannelData(0);
        }
        const mono = new Float32Array(length);
        for (let c = 0; c < numChannels; c++) {
            const ch = audioBuffer.getChannelData(c);
            for (let i = 0; i < length; i++) {
                mono[i] += ch[i] / numChannels;
            }
        }
        return mono;
    }

    function zeroPhaseBiquad(input, sr, freq, type) {
        const w0 = (2 * Math.PI * freq) / sr;
        const cosW0 = Math.cos(w0);
        const sinW0 = Math.sin(w0);
        const alpha = sinW0 / Math.SQRT2;

        let b0, b1, b2;
        if (type === 'lowpass') {
            b0 = (1 - cosW0) / 2;
            b1 = 1 - cosW0;
            b2 = (1 - cosW0) / 2;
        } else {
            b0 = (1 + cosW0) / 2;
            b1 = -(1 + cosW0);
            b2 = (1 + cosW0) / 2;
        }
        const a0 = 1 + alpha;
        const a1 = -2 * cosW0;
        const a2 = 1 - alpha;

        const nb0 = b0 / a0, nb1 = b1 / a0, nb2 = b2 / a0;
        const na1 = a1 / a0, na2 = a2 / a0;

        const n = input.length;
        const fwd = new Float32Array(n);
        let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
        for (let i = 0; i < n; i++) {
            const x0 = input[i];
            const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
            fwd[i] = y0;
            x2 = x1; x1 = x0;
            y2 = y1; y1 = y0;
        }

        const out = new Float32Array(n);
        x1 = 0; x2 = 0; y1 = 0; y2 = 0;
        for (let i = n - 1; i >= 0; i--) {
            const x0 = fwd[i];
            const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
            out[i] = y0;
            x2 = x1; x1 = x0;
            y2 = y1; y1 = y0;
        }
        return out;
    }

    function extractPitchContour(rawSamples, sr) {
        const fmin = 75.0;
        const fmax = 500.0;

        const hp = zeroPhaseBiquad(rawSamples, sr, 65.0, 'highpass');
        const samples = zeroPhaseBiquad(hp, sr, 950.0, 'lowpass');

        const winLen = Math.max(512, Math.round(sr * 0.0464));
        const hopLen = Math.max(128, Math.round(sr * 0.0058));
        const halfWin = winLen >> 1;

        let fftSize = 1024;
        while (fftSize < winLen * 2) fftSize <<= 1;
        const fft = getFFT(fftSize);

        const minTau = Math.max(2, Math.floor(sr / fmax));
        const maxTau = Math.min(winLen - 4, Math.floor(sr / fmin));
        const numFrames = Math.max(1, Math.ceil(samples.length / hopLen));

        const frameRms = new Float32Array(numFrames);
        let maxRms = 0;
        for (let m = 0; m < numFrames; m++) {
            const center = m * hopLen;
            const start = center - halfWin;
            let sumSq = 0;
            for (let i = 0; i < winLen; i++) {
                const idx = start + i;
                const v = (idx >= 0 && idx < samples.length) ? samples[idx] : 0;
                sumSq += v * v;
            }
            const rms = Math.sqrt(sumSq / winLen);
            frameRms[m] = rms;
            if (rms > maxRms) maxRms = rms;
        }

        const sortedRms = Float32Array.from(frameRms).sort();
        const p15 = sortedRms[Math.floor(numFrames * 0.15)] || 0;
        const noiseFloor = Math.min(Math.max(p15, 1e-5), maxRms * 0.12);
        const energyGate = Math.max(noiseFloor * 2.0, maxRms * 0.012);

        const binsPerSemitone = 5;
        const totalSemitones = 12 * Math.log2(fmax / fmin);
        const numPitchStates = Math.ceil(totalSemitones * binsPerSemitone) + 1;
        const unvoicedState = numPitchStates;
        const totalStates = numPitchStates + 1;

        const hzToBin = (hz) => {
            const semi = 12 * Math.log2(hz / fmin);
            return Math.max(0, Math.min(numPitchStates - 1, Math.round(semi * binsPerSemitone)));
        };
        const binToHz = (bin) => fmin * Math.pow(2, bin / (12 * binsPerSemitone));

        const real = new Float32Array(fftSize);
        const imag = new Float32Array(fftSize);
        const prefixSq = new Float32Array(winLen + 1);
        const diff = new Float32Array(maxTau + 1);
        const cmndf = new Float32Array(maxTau + 1);

        const frameCandidates = new Array(numFrames);
        const frameVoicedWeight = new Float32Array(numFrames);

        for (let m = 0; m < numFrames; m++) {
            if (frameRms[m] < energyGate) {
                frameCandidates[m] = [];
                frameVoicedWeight[m] = 0;
                continue;
            }

            const center = m * hopLen;
            const start = center - halfWin;

            prefixSq[0] = 0;
            for (let i = 0; i < winLen; i++) {
                const idx = start + i;
                const v = (idx >= 0 && idx < samples.length) ? samples[idx] : 0;
                real[i] = v;
                imag[i] = 0;
                prefixSq[i + 1] = prefixSq[i] + v * v;
            }
            for (let i = winLen; i < fftSize; i++) {
                real[i] = 0;
                imag[i] = 0;
            }

            fft.transform(real, imag);
            for (let k = 0; k < fftSize; k++) {
                real[k] = real[k] * real[k] + imag[k] * imag[k];
                imag[k] = 0;
            }
            fft.transform(real, imag);

            const invN = 1.0 / fftSize;
            const totalE = prefixSq[winLen];
            diff[0] = 0;
            for (let tau = 1; tau <= maxTau; tau++) {
                const e1 = prefixSq[winLen - tau];
                const e2 = totalE - prefixSq[tau];
                const r = real[tau] * invN;
                const d = e1 + e2 - 2.0 * r;
                diff[tau] = d > 0 ? d : 0;
            }

            cmndf[0] = 1.0;
            let runSum = 0;
            for (let tau = 1; tau <= maxTau; tau++) {
                runSum += diff[tau];
                cmndf[tau] = runSum > 0 ? (diff[tau] * tau) / runSum : 1.0;
            }

            const cands = [];
            let bestMinVal = 1.0;

            for (let tau = minTau; tau <= maxTau; tau++) {
                const v = cmndf[tau];
                if (v < bestMinVal) bestMinVal = v;

                if (v < 0.45 && v < cmndf[tau - 1] && v <= cmndf[tau + 1]) {
                    let refinedTau = tau;
                    const y0 = cmndf[tau - 1];
                    const y1 = v;
                    const y2 = cmndf[tau + 1];
                    const denom = 2.0 * (y0 - 2.0 * y1 + y2);
                    if (Math.abs(denom) > 1e-12) {
                        const delta = (y0 - y2) / denom;
                        if (Math.abs(delta) < 1.0) refinedTau = tau + delta;
                    }

                    const hz = sr / refinedTau;
                    if (hz >= fmin && hz <= fmax) {
                        const clarity = Math.max(0.001, 1.0 - v / 0.48);
                        const weight = Math.pow(clarity, 2.5);
                        cands.push({ hz, bin: hzToBin(hz), weight, dip: v });
                    }
                }
            }

            if (cands.length === 0 || bestMinVal > 0.44) {
                frameCandidates[m] = [];
                frameVoicedWeight[m] = 0;
            } else {
                let sumW = 0;
                for (const c of cands) sumW += c.weight;
                for (const c of cands) c.prob = c.weight / sumW;

                const periodicity = Math.max(0, Math.min(1, (0.48 - bestMinVal) / 0.36));
                const voicedProb = Math.min(0.98, 0.15 + 0.83 * periodicity);
                frameCandidates[m] = cands;
                frameVoicedWeight[m] = voicedProb;
            }
        }

        const backptr = new Int16Array(numFrames * totalStates);
        let prevLogProb = new Float32Array(totalStates);
        let currLogProb = new Float32Array(totalStates);

        const logSwitchToUnvoiced = Math.log(0.025);
        const logSwitchToVoiced = Math.log(0.02);
        const logStayUnvoiced = Math.log(0.975);
        const logStayVoicedBase = Math.log(0.98);

        for (let s = 0; s < totalStates; s++) prevLogProb[s] = -1e9;
        prevLogProb[unvoicedState] = Math.log(0.5);
        if (frameVoicedWeight[0] > 0) {
            for (const c of frameCandidates[0]) {
                prevLogProb[c.bin] = Math.log(frameVoicedWeight[0] * c.prob + 1e-12);
            }
        }

        const maxStepBins = Math.round(4.5 * binsPerSemitone);

        for (let m = 1; m < numFrames; m++) {
            const vp = frameVoicedWeight[m];
            const up = 1.0 - vp;

            let bestUnvoicedScore = prevLogProb[unvoicedState] + logStayUnvoiced;
            let bestUnvoicedPrev = unvoicedState;
            for (let s = 0; s < numPitchStates; s++) {
                const sc = prevLogProb[s] + logSwitchToUnvoiced;
                if (sc > bestUnvoicedScore) {
                    bestUnvoicedScore = sc;
                    bestUnvoicedPrev = s;
                }
            }
            currLogProb[unvoicedState] = bestUnvoicedScore + Math.log(Math.max(up, 1e-6));
            backptr[m * totalStates + unvoicedState] = bestUnvoicedPrev;

            for (let s = 0; s < numPitchStates; s++) {
                currLogProb[s] = -1e9;
                backptr[m * totalStates + s] = unvoicedState;
            }

            if (vp > 0) {
                const obsLog = new Float32Array(numPitchStates).fill(-1e9);
                for (const c of frameCandidates[m]) {
                    const base = Math.log(vp * c.prob + 1e-12);
                    if (base > obsLog[c.bin]) obsLog[c.bin] = base;
                    if (c.bin > 0 && base - 0.6 > obsLog[c.bin - 1]) obsLog[c.bin - 1] = base - 0.6;
                    if (c.bin + 1 < numPitchStates && base - 0.6 > obsLog[c.bin + 1]) obsLog[c.bin + 1] = base - 0.6;
                }

                const fromUnvoicedBase = prevLogProb[unvoicedState] + logSwitchToVoiced;

                for (let s = 0; s < numPitchStates; s++) {
                    if (obsLog[s] <= -1e8) continue;

                    let bestScore = fromUnvoicedBase;
                    let bestPrev = unvoicedState;

                    const lo = Math.max(0, s - maxStepBins);
                    const hi = Math.min(numPitchStates - 1, s + maxStepBins);
                    for (let ps = lo; ps <= hi; ps++) {
                        if (prevLogProb[ps] <= -1e8) continue;
                        const dSemi = Math.abs(s - ps) / binsPerSemitone;
                        const trans = logStayVoicedBase - 0.85 * dSemi;
                        const sc = prevLogProb[ps] + trans;
                        if (sc > bestScore) {
                            bestScore = sc;
                            bestPrev = ps;
                        }
                    }

                    currLogProb[s] = bestScore + obsLog[s];
                    backptr[m * totalStates + s] = bestPrev;
                }
            }

            const tmp = prevLogProb;
            prevLogProb = currLogProb;
            currLogProb = tmp;
        }

        let bestFinalState = unvoicedState;
        let bestFinalScore = prevLogProb[unvoicedState];
        for (let s = 0; s < numPitchStates; s++) {
            if (prevLogProb[s] > bestFinalScore) {
                bestFinalScore = prevLogProb[s];
                bestFinalState = s;
            }
        }

        const states = new Int16Array(numFrames);
        states[numFrames - 1] = bestFinalState;
        for (let m = numFrames - 1; m > 0; m--) {
            states[m - 1] = backptr[m * totalStates + states[m]];
        }

        const points = [];
        for (let m = 0; m < numFrames; m++) {
            const st = states[m];
            let hz = null;
            if (st !== unvoicedState && frameCandidates[m].length > 0) {
                const targetHz = binToHz(st);
                let bestCand = frameCandidates[m][0];
                let bestDist = Math.abs(Math.log2(bestCand.hz / targetHz));
                for (let i = 1; i < frameCandidates[m].length; i++) {
                    const dist = Math.abs(Math.log2(frameCandidates[m][i].hz / targetHz));
                    if (dist < bestDist) {
                        bestDist = dist;
                        bestCand = frameCandidates[m][i];
                    }
                }
                hz = bestDist < 0.25 ? bestCand.hz : targetHz;
            }

            points.push({
                t: Number(((m * hopLen) / sr).toFixed(3)),
                hz: hz !== null ? Number(hz.toFixed(1)) : null
            });
        }

        return points;
    }

    function generateSpectrogramDataUrl(samples, sr) {
        const fftSize = sr > 32000 ? 4096 : 2048;
        const hopSize = fftSize >> 2;
        const halfFft = fftSize >> 1;
        const { hann, transform } = getFFT(fftSize);

        const maxFreq = 8000;
        const numBins = Math.min(halfFft, Math.max(16, Math.floor((maxFreq * fftSize) / sr)));
        const numFrames = Math.max(1, Math.ceil(samples.length / hopSize));

        const magnitudes = new Float32Array(numFrames * numBins);
        const real = new Float32Array(fftSize);
        const imag = new Float32Array(fftSize);
        let maxMag = 1e-12;

        for (let m = 0; m < numFrames; m++) {
            const center = m * hopSize;
            const start = center - halfFft;
            for (let i = 0; i < fftSize; i++) {
                const idx = start + i;
                const sample = (idx >= 0 && idx < samples.length) ? samples[idx] : 0;
                real[i] = sample * hann[i];
                imag[i] = 0;
            }

            transform(real, imag);

            const offset = m * numBins;
            for (let k = 0; k < numBins; k++) {
                const re = real[k];
                const im = imag[k];
                const mag = Math.sqrt(re * re + im * im);
                magnitudes[offset + k] = mag;
                if (mag > maxMag) maxMag = mag;
            }
        }

        const offCanvas = document.createElement('canvas');
        offCanvas.width = numFrames;
        offCanvas.height = numBins;
        const ctx = offCanvas.getContext('2d');
        const imgData = ctx.createImageData(numFrames, numBins);
        const pixels = imgData.data;

        const topDb = 80.0;
        const invMaxMag = 1.0 / maxMag;

        for (let m = 0; m < numFrames; m++) {
            const frameOffset = m * numBins;
            for (let k = 0; k < numBins; k++) {
                const ratio = Math.max(magnitudes[frameOffset + k] * invMaxMag, 1e-4);
                const db = 20.0 * Math.log10(ratio);
                const norm = Math.max(0, Math.min(1, (db + topDb) / topDb));
                const lutIdx = Math.round(norm * 255) * 3;

                const y = numBins - 1 - k;
                const pIdx = (y * numFrames + m) * 4;
                pixels[pIdx]     = MAGMA_LUT[lutIdx];
                pixels[pIdx + 1] = MAGMA_LUT[lutIdx + 1];
                pixels[pIdx + 2] = MAGMA_LUT[lutIdx + 2];
                pixels[pIdx + 3] = 255;
            }
        }

        ctx.putImageData(imgData, 0, 0);
        return offCanvas.toDataURL('image/png');
    }

    let sharedAudioCtx = null;
    async function getAudioContext() {
        if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            sharedAudioCtx = new AudioCtx();
        }
        if (sharedAudioCtx.state === 'suspended') {
            await sharedAudioCtx.resume();
        }
        return sharedAudioCtx;
    }

    async function analyzeAudioBlob(blob) {
        const arrayBuffer = await blob.arrayBuffer();
        const audioCtx = await getAudioContext();
        const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
        const samples = getMonoSamples(audioBuffer);
        const sr = audioBuffer.sampleRate;

        const contour = extractPitchContour(samples, sr);
        const spectrogram = generateSpectrogramDataUrl(samples, sr);
        return {
            version: ANALYSIS_VERSION,
            contour,
            spectrogram,
            duration: audioBuffer.duration
        };
    }

    // ==========================================
    // 3. BUNPRO-STYLED UI & INTERACTION
    // ==========================================
    function injectStyles() {
        if (document.getElementById('bp-shadowing-styles')) return;
        const style = document.createElement('style');
        style.id = 'bp-shadowing-styles';
        style.textContent = `
            #bunpro-voice-recorder {
                font-family: system-ui, -apple-system, sans-serif;
                width: 100%;
                max-width: 620px;
                margin: 0 auto 16px;
                background: rgb(30, 34, 38);
                padding: 12px 14px;
                border-radius: 8px;
                box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
                border: 1px solid rgb(62, 102, 70);
                box-sizing: border-box;
                color: #f3f4f6;
            }
            #bunpro-voice-recorder * {
                box-sizing: border-box;
            }
            #bunpro-voice-recorder .bp-top-bar {
                display: flex;
                justify-content: space-between;
                align-items: center;
                gap: 10px;
                margin-bottom: 10px;
                flex-wrap: wrap;
            }
            #bunpro-voice-recorder .bp-speed-controls {
                display: flex;
                gap: 6px;
            }
            #bunpro-voice-recorder .bp-speed-btn {
                padding: 4px 9px;
                font-size: 12px;
                background: rgb(42, 47, 53);
                color: #cbd5e1;
                border: 1px solid rgb(64, 70, 78);
                border-radius: 5px;
                cursor: pointer;
                font-weight: 700;
                transition: background 0.15s, border-color 0.15s;
            }
            #bunpro-voice-recorder .bp-speed-btn:hover {
                background: rgb(52, 58, 65);
            }
            #bunpro-voice-recorder .bp-speed-btn.active {
                background: rgb(84, 149, 97);
                color: #ffffff;
                border-color: rgb(84, 149, 97);
            }
            #bunpro-voice-recorder .bp-hint {
                font-size: 11px;
                color: #9ca3af;
                font-style: italic;
            }
            #bunpro-voice-recorder .bp-panel-row {
                display: flex;
                align-items: center;
                gap: 12px;
                margin-bottom: 12px;
            }
            #bunpro-voice-recorder .bp-panel-row:last-of-type {
                margin-bottom: 0;
            }
            #bunpro-voice-recorder .bp-btn-col {
                display: flex;
                flex-direction: column;
                gap: 6px;
                width: 96px;
                flex-shrink: 0;
            }
            #bunpro-voice-recorder .bp-sub-btns {
                display: flex;
                gap: 6px;
                width: 100%;
            }
            #bunpro-voice-recorder .bp-action-btn {
                padding: 8px 10px;
                background: rgb(84, 149, 97);
                color: #ffffff;
                border: none;
                border-radius: 6px;
                cursor: pointer;
                font-weight: 700;
                font-size: 13px;
                width: 100%;
                outline: none;
                transition: background 0.15s, opacity 0.15s;
                display: flex;
                align-items: center;
                justify-content: center;
                gap: 5px;
            }
            #bunpro-voice-recorder .bp-action-btn:hover:not(:disabled) {
                filter: brightness(1.08);
            }
            #bunpro-voice-recorder .bp-action-btn:disabled {
                background: rgb(52, 56, 62);
                color: #9ca3af;
                cursor: not-allowed;
            }
            #bunpro-voice-recorder .bp-action-btn.recording {
                background: #ef4444;
            }
            #bunpro-voice-recorder .bp-mini-btn {
                padding: 6px 8px;
                border: none;
                border-radius: 6px;
                cursor: pointer;
                font-weight: 700;
                font-size: 12px;
                color: #ffffff;
                display: flex;
                align-items: center;
                justify-content: center;
                transition: filter 0.15s;
            }
            #bunpro-voice-recorder .bp-mini-btn:hover {
                filter: brightness(1.1);
            }
            #bunpro-voice-recorder .bp-play-user {
                background: rgb(60, 64, 70);
                flex: 1;
            }
            #bunpro-voice-recorder .bp-del-user {
                background: #f59e0b;
                padding: 6px 9px;
            }
            #bunpro-voice-recorder .bp-canvas-wrapper {
                flex: 1;
                min-width: 0;
                overflow-x: auto;
                border-radius: 6px;
                background: rgb(20, 20, 25);
                border: 1px solid rgb(48, 54, 60);
            }
            #bunpro-voice-recorder .bp-canvas-wrapper::-webkit-scrollbar {
                height: 7px;
            }
            #bunpro-voice-recorder .bp-canvas-wrapper::-webkit-scrollbar-track {
                background: rgb(25, 28, 32);
                border-radius: 4px;
            }
            #bunpro-voice-recorder .bp-canvas-wrapper::-webkit-scrollbar-thumb {
                background: rgb(70, 76, 84);
                border-radius: 4px;
            }
            #bunpro-voice-recorder .bp-canvas-wrapper::-webkit-scrollbar-thumb:hover {
                background: rgb(95, 102, 112);
            }
            #bunpro-voice-recorder canvas {
                display: block;
                cursor: crosshair;
            }
        `;
        document.head.appendChild(style);
    }

    const playSVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="15" height="15"><path fill="currentColor" d="M8 6.82v10.36c0 .79.87 1.27 1.54.84l8.14-5.18a1 1 0 0 0 0-1.69L9.54 5.98A.998.998 0 0 0 8 6.82"/></svg>`;
    const pauseSVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="15" height="15"><path fill="currentColor" d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>`;

    const container = document.createElement('div');
    container.id = 'bunpro-voice-recorder';
    container.innerHTML = `
        <div class="bp-top-bar">
            <div class="bp-speed-controls">
                <button type="button" class="bp-speed-btn active" data-speed="1.0">1x</button>
                <button type="button" class="bp-speed-btn" data-speed="0.5">0.5x</button>
                <button type="button" class="bp-speed-btn" data-speed="0.25">0.25x</button>
            </div>
            <div class="bp-hint" id="bpStatusHint">Scroll = Zoom • Shift+Scroll = Pan • Click Graph = Play</div>
        </div>

        <div class="bp-panel-row">
            <div class="bp-btn-col">
                <button type="button" id="bpPlayNativeBtn" class="bp-action-btn" disabled>▶ Native</button>
            </div>
            <div class="bp-canvas-wrapper" id="bpNativeWrapper">
                <canvas id="bpNativeCanvas" width="470" height="150"></canvas>
            </div>
        </div>

        <div class="bp-panel-row">
            <div class="bp-btn-col">
                <button type="button" id="bpRecordBtn" class="bp-action-btn">🎙️ Record</button>
                <div class="bp-sub-btns" id="bpUserSubBtns" style="display:none;">
                    <button type="button" id="bpPlayUserBtn" class="bp-mini-btn bp-play-user" title="Play/Pause">${playSVG}</button>
                    <button type="button" id="bpDelUserBtn" class="bp-mini-btn bp-del-user" title="Delete Recording">✕</button>
                </div>
            </div>
            <div class="bp-canvas-wrapper" id="bpUserWrapper">
                <canvas id="bpUserCanvas" width="470" height="150"></canvas>
            </div>
        </div>
    `;

    const nativePlayer = document.createElement('audio');
    nativePlayer._bpShadowOwn = true;
    nativePlayer.style.display = 'none';

    const userPlayer = document.createElement('audio');
    userPlayer._bpShadowOwn = true;
    userPlayer.style.display = 'none';

    container.appendChild(nativePlayer);
    container.appendChild(userPlayer);

    // State
    let isRecording = false;
    let mediaRecorder = null;
    let activeStream = null;
    let keepAliveSource = null;
    let keepAliveGain = null;
    let streamIdleTimer = null;
    let audioChunks = [];

    // Active recording Web Audio graph nodes
    let recNodes = null;
    let liveRafId = null;

    let pixelsPerSecond = 120;
    let currentPlaybackRate = 1.0;
    let currentNativeData = null;
    let currentUserData = null;
    let nativeObjectUrl = null;
    let userObjectUrl = null;
    let currentQuestionKey = '';
    const spectrogramImgCache = new Map();

    const playNativeBtn = container.querySelector('#bpPlayNativeBtn');
    const recordBtn = container.querySelector('#bpRecordBtn');
    const userSubBtns = container.querySelector('#bpUserSubBtns');
    const playUserBtn = container.querySelector('#bpPlayUserBtn');
    const delUserBtn = container.querySelector('#bpDelUserBtn');
    const statusHint = container.querySelector('#bpStatusHint');
    const nativeCanvas = container.querySelector('#bpNativeCanvas');
    const userCanvas = container.querySelector('#bpUserCanvas');
    const nativeWrapper = container.querySelector('#bpNativeWrapper');
    const userWrapper = container.querySelector('#bpUserWrapper');

    function clearCanvas(canvas, placeholderText = '') {
        const wrapper = canvas.parentElement;
        const baseW = (wrapper && wrapper.clientWidth > 100) ? wrapper.clientWidth : 470;
        canvas.width = baseW;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = 'rgb(20, 20, 25)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        if (placeholderText) {
            ctx.fillStyle = 'rgba(156, 163, 175, 0.55)';
            ctx.font = '12px system-ui, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(placeholderText, canvas.width / 2, canvas.height / 2);
        }
    }

    function drawContour(canvas, data, playheadTime = null) {
        if (!data) return;

        const ctx = canvas.getContext('2d');
        const points = data.contour;
        const validHz = points.map(p => p.hz).filter(h => h !== null);
        const maxT = (points.length ? points[points.length - 1].t : data.duration || 1.0) || 1.0;

        const wrapper = canvas.parentElement;
        const minW = (wrapper && wrapper.clientWidth > 100) ? wrapper.clientWidth : 470;
        const exactAudioWidth = maxT * pixelsPerSecond;
        canvas.width = Math.max(minW, exactAudioWidth + 20);

        ctx.fillStyle = 'rgb(20, 20, 25)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        function drawOverlays() {
            if (validHz.length) {
                let minHz = Math.min(...validHz) * 0.9;
                let maxHz = Math.max(...validHz) * 1.1;
                if (maxHz - minHz < 30) {
                    const mid = (minHz + maxHz) / 2;
                    minHz = mid - 15;
                    maxHz = mid + 15;
                }

                ctx.save();
                ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
                ctx.shadowBlur = 4;
                ctx.shadowOffsetY = 1.5;

                ctx.strokeStyle = '#ffffff';
                ctx.lineWidth = 1.9;
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';
                ctx.beginPath();

                let drawing = false;
                points.forEach(p => {
                    if (p.hz === null) {
                        drawing = false;
                        return;
                    }
                    const x = (p.t * pixelsPerSecond) + 10;
                    const y = canvas.height - ((p.hz - minHz) / (maxHz - minHz) * (canvas.height - 26) + 13);

                    if (!drawing) {
                        ctx.moveTo(x, y);
                        drawing = true;
                    } else {
                        ctx.lineTo(x, y);
                    }
                });
                ctx.stroke();
                ctx.restore();
            }

            if (playheadTime !== null && playheadTime >= 0) {
                const px = (playheadTime * pixelsPerSecond) + 10;
                ctx.save();
                ctx.strokeStyle = 'rgba(84, 149, 97, 0.95)';
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.moveTo(px, 0);
                ctx.lineTo(px, canvas.height);
                ctx.stroke();
                ctx.restore();
            }
        }

        if (data.spectrogram) {
            const cachedImg = spectrogramImgCache.get(data.spectrogram);
            if (cachedImg && cachedImg.complete) {
                ctx.drawImage(cachedImg, 10, 0, exactAudioWidth, canvas.height);
                drawOverlays();
            } else {
                const img = new Image();
                img.onload = () => {
                    spectrogramImgCache.set(data.spectrogram, img);
                    ctx.drawImage(img, 10, 0, exactAudioWidth, canvas.height);
                    drawOverlays();
                };
                img.src = data.spectrogram;
            }
        } else {
            drawOverlays();
        }
    }

    let playheadRaf = null;
    function startPlayheadLoop() {
        if (playheadRaf) return;
        const tick = () => {
            const nativePlaying = !nativePlayer.paused && !nativePlayer.ended;
            const userPlaying = !userPlayer.paused && !userPlayer.ended;

            if (nativePlaying && currentNativeData) {
                drawContour(nativeCanvas, currentNativeData, nativePlayer.currentTime);
            }
            if (userPlaying && currentUserData && !isRecording) {
                drawContour(userCanvas, currentUserData, userPlayer.currentTime);
            }

            if (nativePlaying || userPlaying) {
                playheadRaf = requestAnimationFrame(tick);
            } else {
                playheadRaf = null;
            }
        };
        playheadRaf = requestAnimationFrame(tick);
    }

    async function loadNativeAudioFromUrl(url) {
        if (!url) return;
        playNativeBtn.disabled = true;
        playNativeBtn.textContent = '⏳ Native';
        statusHint.textContent = 'Analyzing native audio...';

        try {
            if (nativeObjectUrl) {
                URL.revokeObjectURL(nativeObjectUrl);
                nativeObjectUrl = null;
            }

            const blob = await fetchAudioBlob(url);
            if (url !== currentNativeUrl) return;

            nativeObjectUrl = URL.createObjectURL(blob);
            nativePlayer.src = nativeObjectUrl;
            nativePlayer.playbackRate = currentPlaybackRate;

            let analyzed = nativeAnalysisCache.get(url);
            if (!analyzed || analyzed.version !== ANALYSIS_VERSION) {
                analyzed = await analyzeAudioBlob(blob);
                if (nativeAnalysisCache.size >= 30) {
                    const firstKey = nativeAnalysisCache.keys().next().value;
                    nativeAnalysisCache.delete(firstKey);
                }
                nativeAnalysisCache.set(url, analyzed);
            }

            if (url !== currentNativeUrl) return;

            currentNativeData = analyzed;
            const wrapperW = (nativeWrapper.clientWidth > 100) ? nativeWrapper.clientWidth : 470;
            const dur = analyzed.duration || 2.0;
            pixelsPerSecond = Math.max(60, Math.min(220, (wrapperW - 24) / dur));

            drawContour(nativeCanvas, currentNativeData);
            if (currentUserData) {
                drawContour(userCanvas, currentUserData);
            }

            playNativeBtn.disabled = false;
            playNativeBtn.textContent = '▶ Native';
            statusHint.textContent = 'Scroll = Zoom • Shift+Scroll = Pan • Click Graph = Play';
        } catch (err) {
            console.warn('[Bunpro Spectrogram] Failed to load native audio:', err);
            playNativeBtn.disabled = true;
            playNativeBtn.textContent = '▶ Native';
            clearCanvas(nativeCanvas, 'Native audio unavailable');
            statusHint.textContent = 'Scroll = Zoom • Shift+Scroll = Pan • Click Graph = Play';
        }
    }

    onNativeAudioDetected = (url) => {
        loadNativeAudioFromUrl(url);
    };

    container.querySelectorAll('.bp-speed-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            container.querySelectorAll('.bp-speed-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');

            currentPlaybackRate = parseFloat(btn.dataset.speed);
            nativePlayer.playbackRate = currentPlaybackRate;
            userPlayer.playbackRate = currentPlaybackRate;
        });
    });

    [nativeWrapper, userWrapper].forEach(wrapper => {
        wrapper.addEventListener('wheel', (e) => {
            e.preventDefault();
            const delta = e.deltaY || e.deltaX;

            if (e.shiftKey) {
                wrapper.scrollLeft += delta;
            } else {
                if (delta < 0) {
                    pixelsPerSecond *= 1.2;
                } else if (delta > 0) {
                    pixelsPerSecond /= 1.2;
                }
                pixelsPerSecond = Math.max(30, Math.min(pixelsPerSecond, 800));

                if (currentNativeData) drawContour(nativeCanvas, currentNativeData);
                if (currentUserData && !isRecording) drawContour(userCanvas, currentUserData);
            }
        }, { passive: false });
    });

    function handleCanvasClick(e, playerElem) {
        if (!playerElem.getAttribute('src')) return;
        const rect = e.target.getBoundingClientRect();
        const clickX = e.clientX - rect.left;
        const targetTime = Math.max(0, (clickX - 10) / pixelsPerSecond);

        playerElem.currentTime = targetTime;
        playerElem.play();
    }

    nativeCanvas.addEventListener('click', (e) => handleCanvasClick(e, nativePlayer));
    userCanvas.addEventListener('click', (e) => {
        if (!isRecording) handleCanvasClick(e, userPlayer);
    });

    playNativeBtn.addEventListener('click', (e) => {
        e.preventDefault();
        if (!nativePlayer.getAttribute('src')) return;
        if (nativePlayer.paused) {
            userPlayer.pause();
            nativePlayer.play();
        } else {
            nativePlayer.pause();
        }
    });

    nativePlayer.addEventListener('play', () => {
        playNativeBtn.textContent = '⏸ Native';
        startPlayheadLoop();
    });
    nativePlayer.addEventListener('pause', () => {
        playNativeBtn.textContent = '▶ Native';
        if (currentNativeData) drawContour(nativeCanvas, currentNativeData, nativePlayer.currentTime);
    });
    nativePlayer.addEventListener('ended', () => {
        playNativeBtn.textContent = '▶ Native';
        nativePlayer.currentTime = 0;
        if (currentNativeData) drawContour(nativeCanvas, currentNativeData, null);
    });

    playUserBtn.addEventListener('click', (e) => {
        e.preventDefault();
        if (!userPlayer.getAttribute('src')) return;
        if (userPlayer.paused) {
            nativePlayer.pause();
            userPlayer.play();
        } else {
            userPlayer.pause();
        }
    });

    userPlayer.addEventListener('play', () => {
        playUserBtn.innerHTML = pauseSVG;
        startPlayheadLoop();
    });
    userPlayer.addEventListener('pause', () => {
        playUserBtn.innerHTML = playSVG;
        if (currentUserData && !isRecording) drawContour(userCanvas, currentUserData, userPlayer.currentTime);
    });
    userPlayer.addEventListener('ended', () => {
        playUserBtn.innerHTML = playSVG;
        userPlayer.currentTime = 0;
        if (currentUserData && !isRecording) drawContour(userCanvas, currentUserData, null);
    });

    delUserBtn.addEventListener('click', (e) => {
        e.preventDefault();
        resetUserRecording();
    });

    // ==========================================
    // 4. WARM MIC STREAM, DC-BLOCKED RECORDING & LIVE WAVEFORM
    // ==========================================
    function scheduleStreamIdleRelease() {
        if (streamIdleTimer) clearTimeout(streamIdleTimer);
        // Release hardware mic automatically after 2 minutes of inactivity
        streamIdleTimer = setTimeout(() => {
            if (!isRecording) releaseMicStream();
        }, 120000);
    }

    function releaseMicStream() {
        if (streamIdleTimer) {
            clearTimeout(streamIdleTimer);
            streamIdleTimer = null;
        }
        if (keepAliveSource) {
            try { keepAliveSource.disconnect(); } catch (_) {}
            keepAliveSource = null;
        }
        if (keepAliveGain) {
            try { keepAliveGain.disconnect(); } catch (_) {}
            keepAliveGain = null;
        }
        if (activeStream) {
            activeStream.getTracks().forEach(track => track.stop());
            activeStream = null;
        }
    }

    async function ensureWarmMicStream() {
        if (activeStream && activeStream.active &&
            activeStream.getAudioTracks().every(t => t.readyState === 'live')) {
            scheduleStreamIdleRelease();
            return activeStream;
        }

        releaseMicStream();

        activeStream = await navigator.mediaDevices.getUserMedia({
            audio: {
                autoGainControl: false,
                echoCancellation: false,
                noiseSuppression: false,
                googAutoGainControl: false,
                googAutoGainControl2: false,
                googEchoCancellation: false,
                googNoiseSuppression: false,
                googHighpassFilter: false,
                channelCount: 1
            }
        });

        // Keep-alive silent sink prevents OS/PipeWire from suspending the hardware clock between cards
        const audioCtx = await getAudioContext();
        keepAliveSource = audioCtx.createMediaStreamSource(activeStream);
        keepAliveGain = audioCtx.createGain();
        keepAliveGain.gain.value = 0;
        keepAliveSource.connect(keepAliveGain);
        keepAliveGain.connect(audioCtx.destination);

        scheduleStreamIdleRelease();
        return activeStream;
    }

    // Waits until the audio hardware delivers real non-empty PCM frames (max 900ms cap)
    function waitForLiveFrames(analyser, maxWaitMs = 900) {
        return new Promise((resolve) => {
            const buf = new Uint8Array(analyser.fftSize);
            const start = performance.now();
            function check() {
                analyser.getByteTimeDomainData(buf);
                let hasSignal = false;
                for (let i = 0; i < buf.length; i++) {
                    if (buf[i] !== 128 && buf[i] !== 0) {
                        hasSignal = true;
                        break;
                    }
                }
                if (hasSignal || (performance.now() - start) >= maxWaitMs) {
                    resolve();
                } else {
                    requestAnimationFrame(check);
                }
            }
            requestAnimationFrame(check);
        });
    }

    function drawLiveRecordingWaveform() {
        if (!isRecording || !recNodes || !recNodes.analyser) return;
        liveRafId = requestAnimationFrame(drawLiveRecordingWaveform);

        const ctx = userCanvas.getContext('2d');
        const bufferLength = recNodes.analyser.frequencyBinCount;
        const dataArray = new Uint8Array(bufferLength);
        recNodes.analyser.getByteTimeDomainData(dataArray);

        ctx.fillStyle = 'rgb(20, 20, 25)';
        ctx.fillRect(0, 0, userCanvas.width, userCanvas.height);

        ctx.lineWidth = 3;
        ctx.strokeStyle = '#ef4444';
        ctx.beginPath();

        const sliceWidth = userCanvas.width / bufferLength;
        let x = 0;
        for (let i = 0; i < bufferLength; i++) {
            const v = dataArray[i] / 128.0;
            const y = v * (userCanvas.height / 2);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
            x += sliceWidth;
        }
        ctx.lineTo(userCanvas.width, userCanvas.height / 2);
        ctx.stroke();
    }

    function cleanupRecNodes() {
        if (!recNodes) return;
        try { recNodes.source.disconnect(); } catch (_) {}
        try { recNodes.hpFilter.disconnect(); } catch (_) {}
        try { recNodes.fadeGain.disconnect(); } catch (_) {}
        try { recNodes.analyser.disconnect(); } catch (_) {}
        try { recNodes.dest.disconnect(); } catch (_) {}
        recNodes = null;
    }

    async function startRecording() {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            alert('Microphone access is not supported or blocked.');
            return;
        }

        recordBtn.disabled = true;
        recordBtn.textContent = '⏳ Ready...';

        try {
            nativePlayer.pause();
            userPlayer.pause();

            const stream = await ensureWarmMicStream();
            const audioCtx = await getAudioContext();

            // Route through 70Hz DC-blocking high-pass filter & 25ms soft fade-in
            // to eliminate hardware wake-up bumps and sub-sonic boom
            const source = audioCtx.createMediaStreamSource(stream);
            const hpFilter = audioCtx.createBiquadFilter();
            hpFilter.type = 'highpass';
            hpFilter.frequency.value = 70;
            hpFilter.Q.value = 0.707;

            const fadeGain = audioCtx.createGain();
            const now = audioCtx.currentTime;
            fadeGain.gain.setValueAtTime(0.001, now);
            fadeGain.gain.linearRampToValueAtTime(1.0, now + 0.025);

            const analyser = audioCtx.createAnalyser();
            analyser.fftSize = 256;

            const dest = audioCtx.createMediaStreamDestination();

            source.connect(hpFilter);
            hpFilter.connect(analyser);
            hpFilter.connect(fadeGain);
            fadeGain.connect(dest);

            recNodes = { source, hpFilter, fadeGain, analyser, dest };

            // Ensure hardware driver is actively streaming samples before starting recorder
            await waitForLiveFrames(analyser, 900);

            mediaRecorder = new MediaRecorder(dest.stream);
            audioChunks = [];
            mediaRecorder.ondataavailable = (e) => {
                if (e.data.size > 0) audioChunks.push(e.data);
            };

            mediaRecorder.onstop = async () => {
                cleanupRecNodes();
                scheduleStreamIdleRelease();

                const mimeType = mediaRecorder.mimeType || 'audio/webm';
                const audioBlob = new Blob(audioChunks, { type: mimeType });

                if (userObjectUrl) {
                    URL.revokeObjectURL(userObjectUrl);
                }
                userObjectUrl = URL.createObjectURL(audioBlob);
                userPlayer.src = userObjectUrl;
                userPlayer.playbackRate = currentPlaybackRate;

                userSubBtns.style.display = 'flex';
                userPlayer.play();

                statusHint.textContent = 'Analyzing your pitch & spectrogram...';
                try {
                    currentUserData = await analyzeAudioBlob(audioBlob);
                    drawContour(userCanvas, currentUserData);
                } catch (err) {
                    console.error('[Bunpro Spectrogram] User audio decode failed:', err);
                    clearCanvas(userCanvas, 'Recording decode error');
                }
                statusHint.textContent = 'Scroll = Zoom • Shift+Scroll = Pan • Click Graph = Play';
            };

            mediaRecorder.start();
            isRecording = true;
            recordBtn.disabled = false;
            recordBtn.textContent = '⏹️ Stop';
            recordBtn.classList.add('recording');
            userSubBtns.style.display = 'none';

            clearCanvas(userCanvas);
            drawLiveRecordingWaveform();
        } catch (err) {
            cleanupRecNodes();
            releaseMicStream();
            recordBtn.disabled = false;
            recordBtn.textContent = '🎙️ Record';
            console.error('[Bunpro Spectrogram] Microphone setup failed:', err);
            alert('Microphone permission denied.');
        }
    }

    function stopRecording() {
        isRecording = false;
        recordBtn.disabled = false;
        recordBtn.textContent = '🎙️ Record';
        recordBtn.classList.remove('recording');

        if (liveRafId) {
            cancelAnimationFrame(liveRafId);
            liveRafId = null;
        }
        if (mediaRecorder && mediaRecorder.state !== 'inactive') {
            mediaRecorder.stop();
        } else {
            cleanupRecNodes();
            scheduleStreamIdleRelease();
        }
    }

    function resetUserRecording() {
        if (isRecording) stopRecording();
        userPlayer.pause();
        if (userObjectUrl) {
            URL.revokeObjectURL(userObjectUrl);
            userObjectUrl = null;
        }
        userPlayer.removeAttribute('src');
        userPlayer.load();
        currentUserData = null;
        userSubBtns.style.display = 'none';
        playUserBtn.innerHTML = playSVG;
        clearCanvas(userCanvas, 'Press Record to shadow');
    }

    function resetNativeAudio() {
        nativePlayer.pause();
        if (nativeObjectUrl) {
            URL.revokeObjectURL(nativeObjectUrl);
            nativeObjectUrl = null;
        }
        nativePlayer.removeAttribute('src');
        nativePlayer.load();
        currentNativeData = null;
        currentNativeUrl = null;
        hasCapturedInitialForCard = false;
        playNativeBtn.disabled = true;
        playNativeBtn.textContent = '▶ Native';
        clearCanvas(nativeCanvas, 'Waiting for Bunpro sentence audio...');
    }

    recordBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        if (!isRecording) {
            await startRecording();
        } else {
            stopRecording();
        }
    });

    // ==========================================
    // 5. PAGE INJECTION & AUTO-RESET ON NEXT ITEM
    // ==========================================
    function findQuestionContainer() {
        const questionEl = document.querySelector('.bp-quiz-question');
        if (questionEl && questionEl.parentElement) {
            return questionEl.parentElement;
        }
        return document.getElementById('js-tour-quiz-question') ||
               document.querySelector('#js-quiz article section');
    }

    setInterval(() => {
        if (!document.head || !document.body) return;
        injectStyles();

        const questionSection = findQuestionContainer();
        const exists = document.getElementById('bunpro-voice-recorder');

        const metaEl = document.getElementById('quiz-metadata-element');
        const questionTextEl = document.querySelector('.bp-quiz-question');

        if (metaEl || questionTextEl) {
            const metaInfo = metaEl ? metaEl.getAttribute('data-meta-info') : '';
            const remaining = metaEl ? metaEl.getAttribute('data-meta-remaining-count') : '';
            const qText = questionTextEl ? questionTextEl.textContent.trim() : '';
            const newKey = `${metaInfo}|${remaining}|${qText}`;

            if (currentQuestionKey !== '' && currentQuestionKey !== newKey) {
                resetUserRecording();
                resetNativeAudio();
                if (activeStream) scheduleStreamIdleRelease();
            }
            currentQuestionKey = newKey;
        }

        if (questionSection && !exists) {
            questionSection.appendChild(container);
            if (!currentNativeData && !currentNativeUrl) {
                clearCanvas(nativeCanvas, 'Waiting for Bunpro sentence audio...');
            }
            if (!currentUserData && !isRecording) {
                clearCanvas(userCanvas, 'Press Record to shadow');
            }
            if (currentNativeUrl && !currentNativeData) {
                loadNativeAudioFromUrl(currentNativeUrl);
            }
        } else if (!questionSection && exists) {
            exists.remove();
            resetUserRecording();
            resetNativeAudio();
            releaseMicStream();
            currentQuestionKey = '';
        }
    }, 300);

})();