/* stt.js — Web Speech API 기반 실시간 자막(한국어·중국어·영어) */
(function (root) {
  'use strict';
  const KC = (root.KC = root.KC || {});

  const Recognition = root.SpeechRecognition || root.webkitSpeechRecognition || null;

  // 안드로이드 Chrome은 연속 인식에서 '지금까지 말한 전체'를 조금씩 늘려 가며 되풀이해 보내고,
  // 확정 여부 표시도 믿을 수 없다. 이 환경에서는 결과 목록을 이어 붙여 세션 전체 문장을 만들고(누적 방식),
  // 문장이 끝난 것부터 차례로 저장한다. 연속 인식을 유지해 인식이 끊기는 횟수를 줄인다.
  // 안드로이드 앱(네이티브 음성 인식)은 문장마다 확정 결과를 따로 보내므로 누적 방식을 쓰지 않는다.
  const CUMULATIVE_MODE = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || '') && !root.KCNativeBridge;

  // 문장이 끝나는 어미 뒤에서 문장을 나눈다(인식 결과에는 문장부호가 거의 없다).
  const SENTENCE_BREAK = /(습니다|입니다|합니다|됩니다|습니까|입니까|합니까|됩니까|했어요|었어요|았어요|해요|에요|예요|세요|네요|군요|거든요|까요|겠죠|이죠|하죠|[.?!。？！])(\s+)(?=[가-힣A-Za-z0-9])/g;
  // 문장부호만으로 나누는 언어(중국어·영어)
  const PUNCT_BREAK = /([.?!。？！])\s*(?=\S)/g;
  const CUT = '\u200b'; // 문장 끝이 아니라 길이 때문에 자른 조각의 표시

  // 문장 끝 표시 없이 길게 이어지는 말을 일정 길이에서 자른다. 앞에서부터 차례로 자르므로
  // 뒤에 말이 더 붙어도 이미 자른 앞부분은 바뀌지 않는다.
  function chunkLong(piece, lang) {
    const zh = lang.indexOf('zh') === 0;
    const max = zh ? 36 : lang.indexOf('en') === 0 ? 110 : 70;
    const target = zh ? 28 : lang.indexOf('en') === 0 ? 90 : 50;
    const out = [];
    let rest = piece;
    while (rest.length > max) {
      const head = rest.slice(0, target);
      let at = Math.max(head.lastIndexOf(' '), head.lastIndexOf('，'), head.lastIndexOf(','));
      if (at < target / 2) at = zh ? target - 1 : rest.indexOf(' ', target);
      if (at < 0) break;
      out.push(rest.slice(0, at + 1).trim() + CUT);
      rest = rest.slice(at + 1).trim();
    }
    if (rest) out.push(rest);
    return out;
  }

  // lang: 인식 언어. forceChunk: 쉬지 않고 이어지는 소리(라인인)라 한국어도 길이로 자른다.
  function splitSentences(text, lang, forceChunk) {
    const korean = !lang || lang.indexOf('ko') === 0;
    const pieces = String(text || '').replace(korean ? SENTENCE_BREAK : PUNCT_BREAK, '$1\n').split('\n').map((t) => t.trim()).filter(Boolean);
    if (korean && !forceChunk) return pieces;
    return pieces.reduce((all, piece) => all.concat(chunkLong(piece, lang || 'ko-KR')), []);
  }

  // 자동 재시도하면 안 되는 오류
  const FATAL = ['not-allowed', 'service-not-allowed', 'language-not-supported', 'capture-denied', 'capture-ended', 'capture-failed', 'capture-unsupported'];
  const STALL_MS = 60000; // 이 시간 동안 인식기가 아무 반응이 없으면 멈춘 것으로 보고 다시 시작

  const ERROR_TEXT = {
    'not-allowed': '음성 인식 권한이 거부되었습니다.',
    'service-not-allowed': '이 브라우저 또는 기기에서 음성 인식 서비스를 사용할 수 없습니다.',
    'language-not-supported': '이 브라우저의 음성 인식이 선택한 언어를 지원하지 않습니다.',
    'network': '네트워크 문제로 음성 인식 서비스에 연결하지 못했습니다.',
    'audio-capture': '음성 인식이 마이크를 사용할 수 없습니다. 녹음과 인식의 마이크 동시 사용을 지원하지 않는 기기일 수 있습니다.',
    'aborted': '음성 인식이 다른 동작에 의해 중단되었습니다.',
    'start-failed': '음성 인식을 시작하지 못했습니다.',
    'capture-denied': '폰에서 재생 중인 소리를 받도록 허용하지 않았습니다. 다시 연결한 뒤 화면 공유 창에서 허용하십시오.',
    'capture-ended': '폰에서 재생 중인 소리 받기가 끝났습니다.',
    'capture-failed': '폰에서 재생 중인 소리를 받지 못했습니다.',
    'capture-unsupported': '폰에서 재생 중인 소리의 자막은 안드로이드 13 이상에서 지원합니다.',
    'repeated-end': '음성 인식이 반복해서 바로 종료되었습니다.',
  };

  /**
   * handlers:
   *   now()                 현재 녹음 경과 시간(ms)
   *   onInterim(text)       임시 자막(빈 문자열이면 지움)
   *   onFinal({text,startMs,endMs,replacesPrevious})
   *   onState(state,detail) 'listening' | 'connecting' | 'stopped' | 'idle'
   * options:
   *   lang      인식 언어(기본 ko-KR)
   *   track     마이크 대신 인식할 오디오 트랙(탭·화면 소리). 지원하는 브라우저에서만 쓴다.
   *   lineIn    쉬지 않고 이어지는 소리 입력. 긴 문장을 길이로 잘라 저장한다.
   */
  function create(handlers, options) {
    const opts = options || {};
    const lang = opts.lang || 'ko-KR';
    let rec = null;
    let wanted = false;
    let fails = 0;
    let retryTimer = null;
    let lastError = null;
    let sessionId = 0;
    let sessionStartedAt = 0;
    let gotResult = false;
    let emitted = new Map();   // 이 인식 세션에서 인덱스별로 이미 전달한 확정문
    let pendingIndex = null;   // 임시 자막의 결과 인덱스
    let provisionalIndex = null; // 임시 자막을 확정문으로 먼저 저장해 둔 인덱스
    let interimStartMs = null; // 현재 발화의 추정 시작 시간
    let lastFinal = null;      // { text, at, sessionId }
    let stopResolve = null;
    let committed = 0;         // 누적 방식: 이 세션에서 이미 저장한 문장 수
    const diag = [];           // 진단용 인식 이벤트 기록
    let lastEventAt = 0;       // 인식기의 마지막 반응 시각
    let selfAbort = false;     // 멈춤 감지로 직접 중단한 경우(실패로 세지 않음)
    let stallTimer = null;
    let pendingInterim = '';   // 아직 확정되지 않은 임시 자막
    let lastEndMs = 0;         // 직전 확정문의 종료 시간(추정 시작 시간이 겹치지 않게 한다)

    function setState(state, detail) {
      handlers.onState(state, detail || {});
    }

    // 확정문 하나를 앱에 전달한다. replaces: 직전 확정문을 고쳐 쓰는 경우.
    function emitFinal(text, replaces, index) {
      const cut = text.slice(-1) === CUT; // 길이 때문에 자른 조각: 문장 끝이 아니다
      if (cut) text = text.slice(0, -1);
      const now = handlers.now();
      const estimatedStart = Math.max(0, now - Math.min(8000, 1000 + text.length * 150));
      handlers.onFinal({
        text,
        startMs: Math.min(now, Math.max(lastEndMs, interimStartMs != null ? interimStartMs : estimatedStart)),
        endMs: now,
        replacesPrevious: replaces,
        cut,
      });
      lastFinal = { text, at: now, sessionId, index };
      if (index != null) emitted.set(index, text);
      lastEndMs = now;
      interimStartMs = null;
      pendingInterim = '';
    }

    // 두 문장이 같은 발화를 고쳐 쓴 것인지(앞부분이 절반 이상 같은지)
    function sameUtterance(a, b) {
      const n = Math.min(a.length, b.length);
      let k = 0;
      while (k < n && a[k] === b[k]) k++;
      return n > 0 && k >= Math.ceil(n / 2);
    }

    // 사라지는 임시 자막을 버리지 않고 확정문으로 저장한다.
    function flushPending() {
      const text = pendingInterim;
      pendingInterim = '';
      if (!text || (!CUMULATIVE_MODE && lastFinal && lastFinal.sessionId === sessionId && lastFinal.text === text)) return;
      emitFinal(text, false, pendingIndex);
      provisionalIndex = pendingIndex;
    }

    // 누적 방식: 결과 목록에서 이 세션에서 말한 전체 문장을 만든다.
    // 뒤 조각이 앞 조각을 늘리거나 고쳐 쓴 것이면 앞 조각을 버리고, 새 발화면 이어 붙인다.
    function assemble(results) {
      const parts = [];
      for (let i = 0; i < results.length; i++) {
        if (!results[i] || !results[i][0]) continue;
        const t = String(results[i][0].transcript || '').replace(/\s+/g, ' ').trim();
        if (!t) continue;
        const last = parts[parts.length - 1];
        if (last != null && (t.indexOf(last) === 0 || last.indexOf(t) === 0 || sameUtterance(last, t))) {
          if (t.length >= last.length || !sameUtterance(last, t) || last.indexOf(t) !== 0) parts[parts.length - 1] = t.length >= last.length ? t : last;
        } else {
          parts.push(t);
        }
      }
      return parts.join(' ');
    }

    function note(ev, extra) {
      if (diag.length >= 600) diag.shift();
      diag.push(Object.assign({ t: Math.round(handlers.now() / 100) / 10, ev }, extra || {}));
    }

    function onResult(e) {
      lastEventAt = Date.now();
      gotResult = true;
      fails = 0;
      try {
        const lr = e.results[e.results.length - 1];
        note('result', { idx: e.resultIndex, n: e.results.length, fin: !!(lr && lr.isFinal), conf: lr && lr[0] ? Math.round((lr[0].confidence || 0) * 100) / 100 : null, text: lr && lr[0] ? String(lr[0].transcript || '').slice(-40) : '' });
      } catch (err) { /* 진단 기록 실패는 무시 */ }
      if (CUMULATIVE_MODE) {
        const full = assemble(e.results);
        if (!full) { handlers.onInterim(pendingInterim); return; }
        const sentences = splitSentences(full, lang, !!opts.lineIn);
        // 다음 문장이 시작됐으면 앞 문장은 끝난 것으로 보고 바로 저장한다.
        while (committed < sentences.length - 1) {
          emitFinal(sentences[committed], false, null);
          committed += 1;
        }
        const rest = sentences.slice(committed).join(' ').split(CUT).join('');
        if (rest && interimStartMs == null) interimStartMs = handlers.now();
        pendingInterim = rest;
        pendingIndex = null;
        handlers.onInterim(rest);
        return;
      }
      let interim = '';
      let interimIndex = null;
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const result = e.results[i];
        if (!result || !result[0]) continue;
        const text = String(result[0].transcript || '').replace(/\s+/g, ' ').trim();
        if (!result.isFinal) {
          if (text) {
            interim += (interim ? ' ' : '') + text;
            if (interimIndex == null) interimIndex = i;
          }
          continue;
        }
        if (!text) continue;
        // 같은 내용의 재수신만 걸러 낸다. 일부 모바일 브라우저는 새 발화에도 같은 인덱스를 다시 쓰므로
        // 인덱스만으로 중복을 판단하면 새 문장이 버려진다.
        const prev = emitted.get(i);
        if (prev === text) continue;
        if (lastFinal && lastFinal.text === text && (lastFinal.sessionId === sessionId || handlers.now() - lastFinal.at < 3000)) {
          emitted.set(i, text);
          continue;
        }
        const last = lastFinal && lastFinal.sessionId === sessionId ? lastFinal : null;
        // 직전 확정문을 고쳐 쓰는 경우: 같은 발화의 누적·수정 결과이거나, 임시로 저장해 둔 문장의 정식 결과
        const replaces = !!last && (
          (text.length > last.text.length && text.indexOf(last.text) === 0) ||
          (last.index === i && (provisionalIndex === i || sameUtterance(last.text, text)))
        );
        emitFinal(text, replaces, i);
        provisionalIndex = null;
      }
      if (interim) {
        if (interimStartMs == null) interimStartMs = handlers.now();
        pendingInterim = interim;
        pendingIndex = interimIndex;
      } else if (pendingInterim) {
        // 확정 결과 없이 임시 자막만 사라졌다 → 취소되지 않게 저장
        flushPending();
      }
      handlers.onInterim(interim);
    }

    function scheduleRetry(error) {
      // 권한 거부 같은 복구 불가 오류가 아니면 포기하지 않고 계속 다시 연결한다.
      setState('connecting', { error });
      // 정상 종료(무음, 발화 끝)는 말을 놓치지 않도록 기다리지 않고 바로 다시 시작한다.
      const delay = fails ? Math.min(300 * Math.pow(2, Math.min(fails, 6) - 1), 5000) : 0;
      retryTimer = setTimeout(begin, delay);
    }

    function onEnd() {
      rec = null;
      note('end', { pending: pendingInterim ? pendingInterim.slice(-40) : '' });
      // 확정되지 못하고 인식이 끝난 임시 자막은 버리지 않고 확정문으로 저장한다.
      flushPending();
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
      // 오류로 끝났더라도 결과를 냈거나 5초 넘게 동작한 세션은 정상으로 보고 실패 횟수를 지운다.
      const lived = Date.now() - sessionStartedAt;
      const quickEnd = !gotResult && lived < 2000;
      selfAbort = false;
      if (gotResult || lived > 5000) fails = 0;
      else if (error === 'network' || error === 'audio-capture' || error === 'aborted' || quickEnd) fails++;
      scheduleRetry(error);
    }

    function begin() {
      retryTimer = null;
      if (!wanted || !Recognition) return;
      sessionId++;
      sessionStartedAt = Date.now();
      lastEventAt = Date.now();
      gotResult = false;
      committed = 0;
      emitted = new Map();
      pendingIndex = null;
      provisionalIndex = null;
      lastError = null;
      try {
        rec = new Recognition();
        rec.lang = lang;
        rec.continuous = true;
        rec.interimResults = true;
        rec.maxAlternatives = 1;
        rec.onstart = () => { lastEventAt = Date.now(); note('start'); setState('listening'); };
        rec.onspeechstart = () => { lastEventAt = Date.now(); };
        rec.onsoundstart = () => { lastEventAt = Date.now(); };
        rec.onresult = onResult;
        rec.onerror = (e) => { lastEventAt = Date.now(); lastError = (e && e.error) || 'unknown'; note('error', { code: lastError }); };
        rec.onend = onEnd;
        if (opts.track && opts.track.readyState === 'live') rec.start(opts.track);
        else rec.start();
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
        clearInterval(stallTimer);
        stallTimer = setInterval(() => {
          if (!wanted) return;
          if (rec && Date.now() - lastEventAt > STALL_MS) {
            selfAbort = true;
            lastEventAt = Date.now();
            try { rec.abort(); } catch (e) { /* onend에서 다시 시작 */ }
          } else if (!rec && !retryTimer) {
            begin(); // 화면 복귀 등으로 인식기가 사라진 채 남은 경우
          }
        }, 5000);
      },
      getLog() { return diag.slice(); },
      // 화면으로 돌아왔을 때 등: 인식기가 꺼져 있으면 즉시 다시 시작한다.
      kick() {
        if (wanted && !rec && !retryTimer) begin();
      },
      // 인식을 끝내고 마지막 결과가 전달될 때까지(최대 2초) 기다린다.
      stop() {
        wanted = false;
        clearInterval(stallTimer);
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
    // 오디오 트랙을 직접 인식할 수 있는 브라우저인지. 확인할 방법이 따로 없어,
    // 같은 시기에 추가된 기능(기기 내 인식 설정)이 있는지로 판단한다. 아니면 마이크 인식만 쓴다.
    trackInput: !!Recognition && (typeof Recognition.available === 'function' || 'processLocally' in Recognition.prototype),
    splitSentences,
    create,
    errorText(code) { return ERROR_TEXT[code] || '음성 인식 오류가 발생했습니다.'; },
  };
})(typeof window !== 'undefined' ? window : globalThis);
