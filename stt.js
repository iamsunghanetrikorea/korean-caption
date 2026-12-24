/* stt.js — Web Speech API 기반 한국어(ko-KR) 실시간 자막 */
(function (root) {
  'use strict';
  const KC = (root.KC = root.KC || {});

  const Recognition = root.SpeechRecognition || root.webkitSpeechRecognition || null;

  // 자동 재시도하면 안 되는 오류
  const FATAL = ['not-allowed', 'service-not-allowed', 'language-not-supported'];
  const MAX_FAILS = 5;

  const ERROR_TEXT = {
    'not-allowed': '음성 인식 권한이 거부되었습니다.',
    'service-not-allowed': '이 브라우저 또는 기기에서 음성 인식 서비스를 사용할 수 없습니다.',
    'language-not-supported': '이 브라우저의 음성 인식이 한국어를 지원하지 않습니다.',
    'network': '네트워크 문제로 음성 인식 서비스에 연결하지 못했습니다.',
    'audio-capture': '음성 인식이 마이크를 사용할 수 없습니다. 녹음과 인식의 마이크 동시 사용을 지원하지 않는 기기일 수 있습니다.',
    'aborted': '음성 인식이 다른 동작에 의해 중단되었습니다.',
    'start-failed': '음성 인식을 시작하지 못했습니다.',
    'repeated-end': '음성 인식이 반복해서 바로 종료되었습니다.',
  };

  /**
   * handlers:
   *   now()                 현재 녹음 경과 시간(ms)
   *   onInterim(text)       임시 자막(빈 문자열이면 지움)
   *   onFinal({text,startMs,endMs,replacesPrevious})
   *   onState(state,detail) 'listening' | 'connecting' | 'stopped' | 'idle'
   */
  function create(handlers) {
    let rec = null;
    let wanted = false;
    let fails = 0;
    let retryTimer = null;
    let lastError = null;
    let sessionId = 0;
    let sessionStartedAt = 0;
    let gotResult = false;
    let finalIndex = -1;      // 이 인식 세션에서 이미 처리한 최종 결과 인덱스
    let interimStartMs = null; // 현재 발화의 추정 시작 시간
    let lastFinal = null;      // { text, at, sessionId }
    let stopResolve = null;
    let pendingInterim = '';   // 아직 확정되지 않은 임시 자막
    let lastEndMs = 0;         // 직전 확정문의 종료 시간(추정 시작 시간이 겹치지 않게 한다)

    function setState(state, detail) {
      handlers.onState(state, detail || {});
    }

    function onResult(e) {
      gotResult = true;
      fails = 0;
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const result = e.results[i];
        const text = String(result[0].transcript || '').replace(/\s+/g, ' ').trim();
        if (!result.isFinal) {
          interim += (interim && text ? ' ' : '') + text;
          continue;
        }
        if (i <= finalIndex) continue; // 이벤트 재수신으로 인한 중복 방지
        finalIndex = i;
        if (!text) continue;
        const now = handlers.now();
        if (lastFinal && lastFinal.text === text && (lastFinal.sessionId === sessionId || now - lastFinal.at < 3000)) continue;
        // 일부 모바일 브라우저는 같은 발화를 누적된 최종 결과로 다시 보낸다 → 앞 문장을 갱신한다.
        const extendsPrevious = !!lastFinal && lastFinal.sessionId === sessionId &&
          text.length > lastFinal.text.length && text.indexOf(lastFinal.text) === 0;
        const estimatedStart = Math.max(0, now - Math.min(8000, 1000 + text.length * 150));
        handlers.onFinal({
          text,
          startMs: Math.min(now, Math.max(lastEndMs, interimStartMs != null ? interimStartMs : estimatedStart)),
          endMs: now,
          replacesPrevious: extendsPrevious,
        });
        lastFinal = { text, at: now, sessionId };
        lastEndMs = now;
        interimStartMs = null;
      }
      if (interim && interimStartMs == null) interimStartMs = handlers.now();
      pendingInterim = interim;
      handlers.onInterim(interim);
    }

    function scheduleRetry(error) {
      if (fails >= MAX_FAILS) {
        wanted = false;
        setState('stopped', { error: error || 'repeated-end', message: ERROR_TEXT[error] || ERROR_TEXT['repeated-end'] });
        return;
      }
      setState('connecting', { error });
      const delay = fails ? Math.min(500 * Math.pow(2, fails), 8000) : 250;
      retryTimer = setTimeout(begin, delay);
    }

    function onEnd() {
      rec = null;
      // 확정되지 못하고 인식이 끝난 임시 자막은 버리지 않고 확정문으로 저장한다.
      if (pendingInterim && !(lastFinal && lastFinal.text === pendingInterim)) {
        const now = handlers.now();
        handlers.onFinal({
          text: pendingInterim,
          startMs: Math.min(now, Math.max(lastEndMs, interimStartMs != null ? interimStartMs : now - 3000)),
          endMs: now,
          replacesPrevious: false,
        });
        lastFinal = { text: pendingInterim, at: now, sessionId };
        lastEndMs = now;
      }
      pendingInterim = '';
      interimStartMs = null;
      handlers.onInterim('');
      const error = lastError;
      lastError = null;
      if (!wanted) {
        setState('idle');
        if (stopResolve) { stopResolve(); stopResolve = null; }
        return;
      }
      if (FATAL.indexOf(error) >= 0) {
        wanted = false;
        setState('stopped', { error, fatal: true, message: ERROR_TEXT[error] });
        return;
      }
      // 무음으로 인한 정상 종료(no-speech 포함)는 실패로 세지 않고 다시 시작한다.
      const quickEnd = !gotResult && Date.now() - sessionStartedAt < 2000;
      if (error === 'network' || error === 'audio-capture' || error === 'aborted' || quickEnd) fails++;
      scheduleRetry(error);
    }

    function begin() {
      retryTimer = null;
      if (!wanted || !Recognition) return;
      sessionId++;
      sessionStartedAt = Date.now();
      gotResult = false;
      finalIndex = -1;
      lastError = null;
      try {
        rec = new Recognition();
        rec.lang = 'ko-KR';
        rec.continuous = true;
        rec.interimResults = true;
        rec.maxAlternatives = 1;
        rec.onstart = () => setState('listening');
        rec.onresult = onResult;
        rec.onerror = (e) => { lastError = e.error || 'unknown'; };
        rec.onend = onEnd;
        rec.start();
      } catch (e) {
        rec = null;
        fails++;
        scheduleRetry('start-failed');
      }
    }

    return {
      start() {
        if (!Recognition || wanted) return;
        wanted = true;
        fails = 0;
        lastFinal = null;
        setState('connecting');
        begin();
      },
      // 인식을 끝내고 마지막 결과가 전달될 때까지(최대 2초) 기다린다.
      stop() {
        wanted = false;
        clearTimeout(retryTimer);
        retryTimer = null;
        if (!rec) {
          setState('idle');
          return Promise.resolve();
        }
        return new Promise((resolve) => {
          const timer = setTimeout(() => {
            stopResolve = null;
            if (rec) { try { rec.abort(); } catch (e) { /* 무시 */ } }
            resolve();
          }, 2000);
          stopResolve = () => { clearTimeout(timer); resolve(); };
          try { rec.stop(); } catch (e) { stopResolve(); stopResolve = null; }
        });
      },
    };
  }

  KC.stt = {
    supported: !!Recognition,
    create,
    errorText(code) { return ERROR_TEXT[code] || '음성 인식 오류가 발생했습니다.'; },
  };
})(typeof window !== 'undefined' ? window : globalThis);
