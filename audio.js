/* audio.js — 마이크, MediaRecorder 녹음, 입력 레벨, 컨테이너 검증 */
(function (root) {
  'use strict';
  const KC = (root.KC = root.KC || {});

  const BITRATE = 64000;
  const TIMESLICE_MS = 10000; // 약 10초마다 조각 요청(정확한 주기는 보장되지 않음)

  const CANDIDATES = [
    { mimeType: 'audio/webm;codecs=opus', ext: 'webm', base: 'audio/webm' },
    { mimeType: 'audio/webm', ext: 'webm', base: 'audio/webm' },
    { mimeType: 'audio/mp4;codecs=mp4a.40.2', ext: 'm4a', base: 'audio/mp4' },
    { mimeType: 'audio/mp4', ext: 'm4a', base: 'audio/mp4' },
    { mimeType: 'audio/ogg;codecs=opus', ext: 'ogg', base: 'audio/ogg' },
  ];

  const audio = {
    BITRATE,

    // 이 브라우저가 실제로 지원하는 녹음 형식을 고른다. 없으면 null.
    pickFormat() {
      if (typeof MediaRecorder === 'undefined') return null;
      for (const c of CANDIDATES) {
        try {
          if (MediaRecorder.isTypeSupported(c.mimeType)) return c;
        } catch (e) { /* 다음 후보 */ }
      }
      return null;
    },

    // 운영체제 기본 마이크. 반드시 사용자의 시작 조작 이후에만 호출한다.
    openMic() {
      // 음성 레벨 자동 조정(AGC)과 소음 억제를 요청한다. ideal이므로 지원하지 않는 기기에서도 실패하지 않는다.
      return navigator.mediaDevices.getUserMedia({
        audio: {
          autoGainControl: { ideal: true },
          noiseSuppression: { ideal: true },
          echoCancellation: { ideal: false },
          channelCount: { ideal: 1 },
        },
      }).catch((err) => {
        if (err && (err.name === 'OverconstrainedError' || err.name === 'TypeError')) {
          return navigator.mediaDevices.getUserMedia({ audio: true });
        }
        throw err;
      });
    },

    // 라인인: 외부 입력의 소리를 보정(자동 음량·소음 억제·울림 제거) 없이 그대로 받는다.
    openLineIn() {
      return navigator.mediaDevices.getUserMedia({
        audio: {
          autoGainControl: { ideal: false },
          noiseSuppression: { ideal: false },
          echoCancellation: { ideal: false },
        },
      }).catch((err) => {
        if (err && (err.name === 'OverconstrainedError' || err.name === 'TypeError')) {
          return navigator.mediaDevices.getUserMedia({ audio: true });
        }
        throw err;
      });
    },

    // 라인인(PC): 사용자가 고른 탭·화면에서 재생되는 소리를 받는다. 화면 영상은 쓰지 않는다.
    canCapture() {
      return !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
    },
    openCapture() {
      return navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: { autoGainControl: false, noiseSuppression: false, echoCancellation: false },
        systemAudio: 'include',
      });
    },

    // 음성 레벨 자동 조정이 실제로 적용됐는지. 알 수 없으면 null.
    autoGainState(stream) {
      try {
        const settings = stream.getAudioTracks()[0].getSettings();
        return typeof settings.autoGainControl === 'boolean' ? settings.autoGainControl : null;
      } catch (e) {
        return null;
      }
    },

    stopStream(stream) {
      if (!stream) return;
      stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) { /* 무시 */ } });
    },

    createRecorder(stream, format, handlers) {
      // 화면 공유로 받은 스트림에는 영상 트랙도 있으므로 소리만 녹음한다.
      if (stream.getVideoTracks().length) stream = new MediaStream(stream.getAudioTracks());
      const rec = new MediaRecorder(stream, { mimeType: format.mimeType, audioBitsPerSecond: BITRATE });
      let resolveStopped;
      const stopped = new Promise((r) => { resolveStopped = r; });
      rec.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) handlers.onChunk(e.data);
      };
      rec.onerror = (e) => { if (handlers.onError) handlers.onError(e.error || new Error('녹음 오류')); };
      rec.onstop = () => resolveStopped();
      return {
        start() { rec.start(TIMESLICE_MS); },
        // 마지막 dataavailable → stop 이벤트까지 기다린다.
        stop() {
          if (rec.state !== 'inactive') {
            try { rec.stop(); } catch (e) { resolveStopped(); }
          } else {
            resolveStopped();
          }
          return stopped;
        },
        get state() { return rec.state; },
      };
    },

    // 입력 레벨과 음성 탐지 결과를 주기적으로 콜백한다. 사용할 수 없으면 null을 전달한다.
    //   { level: 표시용 0~1(자동 스케일), raw: 실제 RMS, voiced: 지금 말소리, speech: 말소리 구간(짧은 끊김 포함) }
    // 음성 탐지: 주변 소음 수준을 계속 추정하고(적응형 임계값), 음성 대역(300~3400Hz) 에너지 비율을 함께 본다.
    createMeter(stream, onLevel) {
      const Ctx = root.AudioContext || root.webkitAudioContext;
      if (!Ctx) { onLevel(null); return { close() {} }; }
      let ctx, timer;
      try {
        ctx = new Ctx();
        const source = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.3;
        source.connect(analyser);
        const time = new Uint8Array(analyser.fftSize);
        const freq = new Uint8Array(analyser.frequencyBinCount);
        const binHz = ctx.sampleRate / analyser.fftSize;
        const lo = Math.floor(300 / binHz);
        const hi = Math.ceil(3400 / binHz);
        let floor = null; // 추정 소음 수준
        let hang = 0;     // 말 사이 짧은 끊김을 이어 주는 유지 시간
        let peak = 0.05;  // 표시용 자동 스케일 기준
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        timer = setInterval(() => {
          if (ctx.state !== 'running') {
            ctx.resume().catch(() => {});
            onLevel(null);
            return;
          }
          analyser.getByteTimeDomainData(time);
          let sum = 0;
          for (let i = 0; i < time.length; i++) {
            const v = (time[i] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.sqrt(sum / time.length);
          analyser.getByteFrequencyData(freq);
          let band = 0;
          let total = 0;
          for (let i = 1; i < freq.length; i++) {
            const e = freq[i] * freq[i];
            total += e;
            if (i >= lo && i <= hi) band += e;
          }
          const ratio = total ? band / total : 0;
          // 소음 수준은 조용해지면 빨리 내려가고, 시끄러워지면 천천히 올라간다.
          floor = floor == null ? rms : rms < floor ? floor * 0.7 + rms * 0.3 : floor * 0.995 + rms * 0.005;
          const voiced = rms > Math.max(floor * 3, 0.01) && ratio > 0.5;
          if (voiced) hang = 5; else if (hang > 0) hang--;
          peak = Math.max(rms, peak * 0.995, 0.02);
          onLevel({ level: Math.min(1, rms / peak), raw: rms, voiced, speech: voiced || hang > 0 });
        }, 120);
      } catch (e) {
        onLevel(null);
      }
      return {
        close() {
          clearInterval(timer);
          if (ctx) ctx.close().catch(() => {});
        },
      };
    },

    // 첫 조각의 컨테이너 헤더 검사. true/false, 판단 불가면 null.
    async validateHeader(blob, mimeType) {
      try {
        const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
        if (bytes.length < 8) return false;
        const type = String(mimeType || '');
        if (type.indexOf('webm') >= 0) {
          return bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
        }
        if (type.indexOf('mp4') >= 0) {
          return String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]) === 'ftyp';
        }
        if (type.indexOf('ogg') >= 0) {
          return String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === 'OggS';
        }
        return null;
      } catch (e) {
        return null;
      }
    },
  };

  KC.audio = audio;
})(typeof window !== 'undefined' ? window : globalThis);
