// ==UserScript==
// @name         Bunpro Voice Recorder & Shadowing Tool (Pro UI)
// @namespace    http://tampermonkey.net/
// @version      3.3
// @description  Record, auto-play, custom waveform visualizer. Auto-clears seamlessly on next item.
// @author       Gemini
// @match        https://bunpro.jp/*
// @grant        none
// ==/UserScript==

(function() {
    'use strict';

    // State machine: IDLE -> RECORDING -> PLAYBACK
    let state = 'IDLE';
    let mediaRecorder;
    let audioChunks = [];

    // Web Audio API & Visualizer State
    let audioContext, analyser, microphone;
    let drawVisual;
    let waveformPeaks = [];
    let audioDuration = 1;

    // Tracks the current item ID to detect when you ACTUALLY move to the next question
    let currentQuestionId = '';

    // SVG Icons
    const playSVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="20px" height="20px" style="display: block; margin: auto;"><path fill="currentColor" d="M8 6.82v10.36c0 .79.87 1.27 1.54.84l8.14-5.18a1 1 0 0 0 0-1.69L9.54 5.98A.998.998 0 0 0 8 6.82"></path></svg>`;
    const pauseSVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="20px" height="20px" style="display: block; margin: auto;"><path fill="currentColor" d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"></path></svg>`;

    // 1. Create the UI Container (40% wider)
    const container = document.createElement('div');
    container.id = 'bunpro-voice-recorder';
    container.style.cssText = 'display: flex; gap: 12px; align-items: center; width: 100%; max-width: 560px; margin: 16px auto; background: rgb(30, 34, 38); padding: 10px 16px; border-radius: 8px; box-shadow: 0 4px 12px rgba(0,0,0,0.3); border: 1px solid rgb(62, 102, 70); transition: all 0.2s; height: 64px; box-sizing: border-box;';

    // 2. Control Buttons Area
    const controlsDiv = document.createElement('div');
    controlsDiv.style.cssText = 'display: flex; gap: 8px; flex-shrink: 0; align-items: center;';

    // Main Action Button (Record / Stop / Delete)
    const mainBtn = document.createElement('button');
    mainBtn.innerText = '🎙️ Record';
    mainBtn.style.cssText = 'padding: 8px; background: rgb(84, 149, 97); color: white; border: none; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 14px; width: 100px; outline: none; transition: background 0.2s;';

    // Play/Pause Button (Replay)
    const playBtn = document.createElement('button');
    playBtn.innerHTML = playSVG;
    playBtn.style.cssText = 'padding: 8px; background: rgb(60, 64, 70); color: white; border: none; border-radius: 6px; cursor: pointer; font-size: 14px; width: 40px; outline: none; transition: background 0.2s; display: none; align-items: center; justify-content: center;';

    controlsDiv.appendChild(mainBtn);
    controlsDiv.appendChild(playBtn);

    // 3. Create the Canvas Waveform Area
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 120;
    canvas.style.cssText = 'flex-grow: 1; height: 100%; width: 100%; border-radius: 4px; background: rgb(20, 20, 25); cursor: pointer;';

    // 4. Hidden Audio Element
    const audioEl = document.createElement('audio');
    audioEl.style.display = 'none';

    container.appendChild(controlsDiv);
    container.appendChild(canvas);
    container.appendChild(audioEl);

    // --- BUTTON EVENT LISTENERS ---

    mainBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        if (state === 'IDLE') {
            await startRecording();
        } else if (state === 'RECORDING') {
            stopRecording();
        } else if (state === 'PLAYBACK') {
            deleteRecording();
        }
    });

    playBtn.addEventListener('click', (e) => {
        e.preventDefault();
        if (audioEl.paused) {
            audioEl.play();
        } else {
            audioEl.pause();
        }
    });

    // Update Play/Pause button icons based on audio state
    audioEl.addEventListener('play', () => playBtn.innerHTML = pauseSVG);
    audioEl.addEventListener('pause', () => playBtn.innerHTML = playSVG);
    audioEl.addEventListener('ended', () => {
        playBtn.innerHTML = playSVG;
        audioEl.currentTime = 0;
    });

    // Seek by clicking on the custom waveform
    canvas.addEventListener('click', (e) => {
        if (state !== 'PLAYBACK') return;
        const rect = canvas.getBoundingClientRect();
        const clickX = e.clientX - rect.left;
        const percent = clickX / rect.width;

        const duration = (audioEl.duration && audioEl.duration !== Infinity) ? audioEl.duration : audioDuration;

        audioEl.currentTime = percent * duration;
        audioEl.play();
    });

    // --- RECORDING LOGIC ---

    async function startRecording() {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            alert('Microphone access is not supported or blocked.');
            return;
        }

        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });

            if (!audioContext) audioContext = new (window.AudioContext || window.webkitAudioContext)();
            if (audioContext.state === 'suspended') audioContext.resume();

            mediaRecorder = new MediaRecorder(stream);
            audioChunks = [];
            mediaRecorder.ondataavailable = e => audioChunks.push(e.data);

            mediaRecorder.onstop = async () => {
                const audioBlob = new Blob(audioChunks, { type: 'audio/webm' });
                audioEl.src = URL.createObjectURL(audioBlob);

                await extractAudioPeaks(audioBlob);

                state = 'PLAYBACK';
                mainBtn.innerText = 'Delete';
                mainBtn.style.background = '#f59e0b';
                playBtn.style.display = 'flex';

                audioEl.play();
                drawPlaybackWaveform();
            };

            analyser = audioContext.createAnalyser();
            microphone = audioContext.createMediaStreamSource(stream);
            microphone.connect(analyser);
            analyser.fftSize = 256;

            mediaRecorder.start();

            state = 'RECORDING';
            mainBtn.innerText = '⏹️ Stop';
            mainBtn.style.background = '#ef4444';
            playBtn.style.display = 'none';

            drawRecordingWaveform();

        } catch (err) {
            console.error("Microphone setup failed:", err);
            alert('Microphone permission denied.');
        }
    }

    function stopRecording() {
        if (mediaRecorder && mediaRecorder.state !== 'inactive') {
            mediaRecorder.stop();
        }
        if (microphone) microphone.disconnect();
        cancelAnimationFrame(drawVisual);
    }

    function deleteRecording() {
        audioEl.pause();
        audioEl.src = '';
        cancelAnimationFrame(drawVisual);

        state = 'IDLE';
        mainBtn.innerText = '🎙️ Record';
        mainBtn.style.background = 'rgb(84, 149, 97)';
        playBtn.style.display = 'none';

        const ctx = canvas.getContext('2d');
        ctx.fillStyle = 'rgb(20, 20, 25)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    // --- WAVEFORM DRAWING LOGIC ---

    function drawRecordingWaveform() {
        if (state !== 'RECORDING') return;
        drawVisual = requestAnimationFrame(drawRecordingWaveform);

        const ctx = canvas.getContext('2d');
        const bufferLength = analyser.frequencyBinCount;
        const dataArray = new Uint8Array(bufferLength);
        analyser.getByteTimeDomainData(dataArray);

        ctx.fillStyle = 'rgb(20, 20, 25)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        ctx.lineWidth = 4;
        ctx.strokeStyle = '#ef4444';
        ctx.beginPath();

        const sliceWidth = canvas.width * 1.0 / bufferLength;
        let x = 0;

        for (let i = 0; i < bufferLength; i++) {
            const v = dataArray[i] / 128.0;
            const y = v * (canvas.height / 2);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
            x += sliceWidth;
        }

        ctx.lineTo(canvas.width, canvas.height / 2);
        ctx.stroke();
    }

    async function extractAudioPeaks(blob) {
        const arrayBuffer = await blob.arrayBuffer();
        const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
        audioDuration = audioBuffer.duration;
        const rawData = audioBuffer.getChannelData(0);

        const barWidth = 6;
        const gap = 4;
        const totalBars = Math.floor(canvas.width / (barWidth + gap));
        const blockSize = Math.floor(rawData.length / totalBars);

        waveformPeaks = [];
        for (let i = 0; i < totalBars; i++) {
            let sum = 0;
            let start = i * blockSize;
            for (let j = 0; j < blockSize; j++) {
                sum += Math.abs(rawData[start + j]);
            }
            waveformPeaks.push(sum / blockSize);
        }

        const max = Math.max(...waveformPeaks);
        if (max > 0) waveformPeaks = waveformPeaks.map(p => p / max);
    }

    function drawPlaybackWaveform() {
        if (state !== 'PLAYBACK') return;
        drawVisual = requestAnimationFrame(drawPlaybackWaveform);

        const ctx = canvas.getContext('2d');
        ctx.fillStyle = 'rgb(20, 20, 25)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        const barWidth = 6;
        const gap = 4;

        const duration = (audioEl.duration && audioEl.duration !== Infinity) ? audioEl.duration : audioDuration;
        const progress = (duration > 0) ? audioEl.currentTime / duration : 0;
        const activeBars = Math.floor(progress * waveformPeaks.length);

        for (let i = 0; i < waveformPeaks.length; i++) {
            const x = i * (barWidth + gap);
            const barHeight = Math.max(4, waveformPeaks[i] * (canvas.height - 20));
            const y = (canvas.height - barHeight) / 2;

            ctx.fillStyle = i <= activeBars ? 'rgb(84, 149, 97)' : 'rgb(80, 84, 90)';

            ctx.beginPath();
            if (ctx.roundRect) {
                ctx.roundRect(x, y, barWidth, barHeight, 4);
            } else {
                ctx.rect(x, y, barWidth, barHeight);
            }
            ctx.fill();
        }
    }

    // --- PAGE INJECTION & AUTO-RESET LOGIC ---

    const initialCtx = canvas.getContext('2d');
    initialCtx.fillStyle = 'rgb(20, 20, 25)';
    initialCtx.fillRect(0, 0, canvas.width, canvas.height);

    setInterval(() => {
        const questionSection = document.getElementById('js-tour-quiz-question');
        const exists = document.getElementById('bunpro-voice-recorder');

        // Auto-Delete Logic: Check the hidden metadata ID, not the visible text
        const metaEl = document.getElementById('quiz-metadata-element');
        if (metaEl) {
            const metaInfo = metaEl.getAttribute('data-meta-info');
            if (currentQuestionId !== '' && currentQuestionId !== metaInfo) {
                // The underlying ID changed, meaning we definitively moved to a new question
                if (state !== 'IDLE') {
                    deleteRecording();
                }
            }
            currentQuestionId = metaInfo;
        }

        // DOM Injection Logic
        if (questionSection && !exists) {
            questionSection.appendChild(container);
        } else if (!questionSection && exists) {
            exists.remove();
            if (state !== 'IDLE') deleteRecording();
        }
    }, 500);

})();