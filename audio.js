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
      return navigator.mediaDevices.getUserMedia({ audio: true });
    },

    stopStream(stream) {
      if (!stream) return;
      stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) { /* 무시 */ } });
    },

    createRecorder(stream, format, handlers) {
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

    // 입력 레벨(0~1)을 주기적으로 콜백한다. 사용할 수 없으면 콜백에 null을 한 번 전달한다.
    createMeter(stream, onLevel) {
      const Ctx = root.AudioContext || root.webkitAudioContext;
      if (!Ctx) { onLevel(null); return { close() {} }; }
      let ctx, timer;
      try {
        ctx = new Ctx();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        const buf = new Uint8Array(analyser.fftSize);
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        timer = setInterval(() => {
          if (ctx.state !== 'running') { onLevel(null); return; }
          analyser.getByteTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) {
            const v = (buf[i] - 128) / 128;
            sum += v * v;
          }
          onLevel(Math.min(1, Math.sqrt(sum / buf.length) * 4));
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
