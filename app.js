/* app.js — 녹음·인식 상태와 화면 제어 */
(function () {
  'use strict';
  const { storage, audio, stt, minutes, util } = window.KC;
  const $ = (id) => document.getElementById(id);
  const fmt = util.formatTime;

  const GAP_MIN_MS = 5000;          // 이보다 긴 자막 중단만 누락 구간으로 기록
  const CHUNK_STALE_MS = 30000;     // 이 시간 동안 조각이 없으면 녹음 상태 경고
  const BYTES_PER_HOUR = 28.8e6;    // 64kbps 기준 오디오 데이터

  // 안드로이드 Chrome은 녹음(getUserMedia)이 켜져 있으면 음성 인식이 마이크 소리를 받지 못한다.
  // 이런 기기에서는 마이크를 녹음에 쓰지 않고 자막만 기록한다(음성 파일 없음).
  const CAPTION_ONLY = stt.supported && /Android/i.test(navigator.userAgent);
  const VERSION = '2026-12-24.16';
  const NATIVE_APP = !!window.KCNativeBridge; // 안드로이드 앱(네이티브 음성 인식, 내부 소리 캡처)
  const IDLE_TEXT = CAPTION_ONLY ? '자막 대기' : '녹음 대기';

  // 설정: 자막 언어와 입력 모드. 이 브라우저에 기억한다. 기본은 한국어, 마이크.
  const LANGS = { 'ko-KR': '한국어', 'zh-CN': '중국어', 'en-US': '영어' };
  const INPUTS = { mic: '마이크', line: '라인인' };
  const prefs = { lang: 'ko-KR', input: 'mic' };
  try {
    const lang = localStorage.getItem('kc-lang');
    const input = localStorage.getItem('kc-input');
    if (LANGS[lang]) prefs.lang = lang;
    if (INPUTS[input]) prefs.input = input;
  } catch (e) { /* 저장소를 못 쓰면 기본값 */ }
  // 라인인에서 탭·화면 소리를 직접 받아 인식할 수 있는 환경(PC 브라우저)
  const CAN_CAPTURE = !CAPTION_ONLY && stt.trackInput && audio.canCapture();
  function idleHint() {
    return (CAPTION_ONLY ? '자막을 시작하면 ' : '녹음을 시작하면 ') + LANGS[prefs.lang] + ' 자막이 여기에 나타납니다.';
  }

  function durationOf(m) { return m.totalMs || (m.audio && m.audio.durationMs) || 0; }

  let session = null;  // 진행 중인 녹음
  let current = null;  // 완료 화면에 열린 회의 { meeting, segments, audioBlob, audioUrl }
  let lastView = 'record';

  /* ---------- 공통 UI ---------- */

  function show(view) {
    ['record', 'done', 'history'].forEach((v) => { $('view-' + v).hidden = v !== view; });
    document.body.dataset.view = view;
    if (view !== 'history') lastView = view;
    if (view === 'record') refreshKnownMeetings();
    $('app-title').textContent = view === 'done' && current ? current.meeting.title
      : view === 'history' ? '설정' : '한국어자막';
    window.scrollTo(0, 0);
    document.querySelector('main').scrollTop = 0;
  }

  let noticeTimer = null;
  function notice(text, sticky) {
    clearTimeout(noticeTimer);
    const el = $('notice');
    el.textContent = text || '';
    el.hidden = !text;
    if (text && !sticky) noticeTimer = setTimeout(() => { el.hidden = true; }, 8000);
  }

  // 버튼 선택형 안내창. 선택한 버튼의 value로 resolve한다.
  function ask(title, lines, buttons) {
    return new Promise((resolve) => {
      $('modal-title').textContent = title;
      const body = $('modal-body');
      body.textContent = '';
      lines.filter(Boolean).forEach((line) => {
        const p = document.createElement('p');
        p.textContent = line;
        body.appendChild(p);
      });
      const actions = $('modal-actions');
      actions.textContent = '';
      buttons.forEach((b) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn' + (b.primary ? ' primary' : '') + (b.danger ? ' danger' : '');
        btn.textContent = b.label;
        btn.addEventListener('click', () => { $('modal').hidden = true; resolve(b.value); });
        actions.appendChild(btn);
      });
      $('modal').hidden = false;
    });
  }

  function setChip(el, text, kind) {
    el.textContent = text;
    el.className = 'chip' + (kind ? ' ' + kind : '');
  }

  // 화면 표시용: 문장이 끝나는 곳마다 줄을 바꾼다(저장 내용과 자막 파일은 그대로).
  function byLine(text) {
    return String(text || '').replace(/([.?!。？！])\s+/g, '$1\n');
  }

  // 한 문장씩 표시: 문장이 끝나는 말(…습니다, …어요 등) 뒤에 종료점을 넣고, 맨 끝에도 붙인다.
  // 음성 인식 결과에는 문장부호가 거의 없어 어미로 문장 경계를 추정한다.
  const QUESTION_END = /(습니까|입니까|합니까|됩니까|[가-힣]까요|[가-힣]나요|인가요|는가요|을까|할까|될까)$/;
  const SENTENCE_BREAK = /(습니다|입니다|합니다|됩니다|습니까|입니까|합니까|됩니까|했어요|었어요|았어요|해요|에요|예요|세요|네요|군요|거든요|까요|겠죠|이죠|하죠)(\s+)(?=[가-힣A-Za-z0-9])/g;
  function endSentence(text, lang) {
    let t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return t;
    if (lang && lang.indexOf('ko') !== 0) {
      // 중국어·영어: 어미로 문장을 나누지 않고 끝에 종료점만 붙인다.
      if (/[.?!。？！…,，;:]$/.test(t)) return t;
      return t + (lang.indexOf('zh') === 0 ? '。' : '.');
    }
    t = t.replace(SENTENCE_BREAK, (m, ending) => ending + (QUESTION_END.test(ending) ? '? ' : '. '));
    if (/[.?!。？！…]$/.test(t)) return t;
    return t + (QUESTION_END.test(t) ? '?' : '.');
  }

  function segmentText(seg) {
    return seg.editedText != null ? seg.editedText : seg.rawText;
  }

  // showTime: 1분 단위로 바뀔 때만 시간(HH:MM)을 표시한다.
  function renderSegment(seg, editable, showTime) {
    const div = document.createElement('div');
    if (seg.kind === 'gap') {
      div.className = 'seg gap';
      div.textContent = '자막 누락 구간 ' + fmt(seg.startMs) + ' ~ ' + fmt(seg.endMs);
      return div;
    }
    div.className = 'seg' + (editable ? ' editable' : '') + (seg.editedText != null ? ' edited' : '');
    if (showTime) {
      const time = document.createElement('span');
      time.className = 'seg-time';
      time.textContent = fmt(seg.startMs).slice(0, 5);
      div.appendChild(time);
    }
    const text = document.createElement('span');
    text.className = 'seg-text';
    text.textContent = byLine(segmentText(seg)) || '(삭제된 문장)';
    div.appendChild(text);
    if (editable) {
      text.tabIndex = 0;
      text.setAttribute('role', 'button');
      const edit = () => editSegment(seg, div, text);
      text.addEventListener('click', edit);
      text.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); edit(); } });
    }
    return div;
  }

  /* ---------- 파일명 ---------- */

  function sanitize(title) {
    return title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().replace(/\s+/g, '_').slice(0, 40) || '회의';
  }

  function makeNames(date, userTitle, ext, meetings) {
    const p = util.pad;
    const day = date.getFullYear() + p(date.getMonth() + 1) + p(date.getDate());
    const prefix = userTitle ? day + '_' + sanitize(userTitle) : day; // 제목이 없으면 날짜만 사용
    const used = new Set(meetings.map((m) => (m.files && m.files.base) || (m.audio && m.audio.filename ? m.audio.filename.replace(/\.[^.]+$/, '') : '')));
    let n = 1;
    while (used.has(prefix + '_rec' + p(n))) n++;
    const base = n === 1 ? prefix : prefix + '_rec' + p(n);
    return {
      base: prefix + '_rec' + p(n),
      audio: prefix + '_rec' + p(n) + '.' + ext,
      captions: base + '_자막.txt',
      minutes: base + '_회의록.md',
    };
  }

  function uuid() {
    if (window.crypto && crypto.randomUUID) return 'meeting-' + crypto.randomUUID();
    return 'meeting-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  /* ---------- 녹음 시작 ---------- */

  function micErrorText(err) {
    const name = err && err.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') return '마이크 권한이 거부되었습니다. 브라우저 또는 기기 설정에서 이 사이트의 마이크 사용을 허용한 뒤 다시 시도하십시오.';
    if (name === 'NotFoundError') return '사용할 수 있는 마이크를 찾지 못했습니다.';
    if (name === 'NotReadableError') return '마이크를 다른 앱이 사용 중이거나 기기에서 열 수 없습니다.';
    return '마이크를 열지 못했습니다. (' + (name || '알 수 없는 오류') + ')';
  }

  // 파일명 충돌 확인용 목록. 시작 버튼을 누른 순간 기다리지 않도록 미리 읽어 둔다.
  let knownMeetings = [];
  function refreshKnownMeetings() {
    return storage.listMeetings().then((list) => { knownMeetings = list; }, () => {});
  }

  const okButton = [{ label: '확인', value: true, primary: true }];

  async function onStart() {
    if (session) return;
    const btn = $('btn-start');
    btn.disabled = true;
    try {
      if (!window.isSecureContext || (!CAPTION_ONLY && (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia))) {
        await ask('녹음을 시작할 수 없습니다', [
          '마이크는 HTTPS 주소(또는 개발용 localhost)에서만 사용할 수 있습니다.',
          '현재 주소 또는 브라우저가 마이크 사용을 지원하지 않습니다.',
        ], okButton);
        return;
      }
      const format = CAPTION_ONLY ? null : audio.pickFormat();
      if (!CAPTION_ONLY && !format) {
        await ask('녹음을 시작할 수 없습니다', ['이 브라우저는 음성 녹음(MediaRecorder)을 지원하지 않습니다.'], okButton);
        return;
      }

      const limitMin = Number($('limit').value);
      const lineIn = prefs.input === 'line';
      // 라인인(PC): 공유할 탭·화면을 고르게 하고 그 소리를 자막 인식과 녹음에 쓴다.
      let captured = null;
      if (lineIn && CAN_CAPTURE) {
        try {
          captured = await audio.openCapture();
        } catch (err) {
          notice('라인인 입력을 고르지 않아 시작하지 않았습니다. 다시 시작해 소리를 받을 탭이나 화면을 선택하십시오.');
          return;
        }
        if (!captured.getAudioTracks().length) {
          audio.stopStream(captured);
          await ask('소리가 공유되지 않았습니다', [
            '선택한 화면에서 소리를 받지 못했습니다.',
            '다시 시작한 뒤 영상이 재생되는 탭을 고르고 "탭 오디오도 공유"를 켜십시오.',
          ], okButton);
          return;
        }
      }
      // 확인 창 없이 바로 시작한다. 용량 부족은 녹음을 막지 않고 안내만 한다.
      storage.estimate().then((est) => {
        const need = limitMin ? (limitMin / 60) * BYTES_PER_HOUR * 1.3 : 0;
        if (!CAPTION_ONLY && est && need && est.available < need) {
          notice('저장 가능 용량(약 ' + util.formatBytes(est.available) + ')이 선택한 녹음 시간에 필요한 약 ' + util.formatBytes(need) + '보다 부족할 수 있습니다.', true);
        }
      });

      // 자막 인식을 버튼을 누른 동작 안에서 가장 먼저 시작한다.
      // (모바일은 먼저 시작한 쪽이 마이크 소리를 받고, iOS는 사용자 동작 안에서만 인식을 시작할 수 있다.)
      const s = createSession(format, limitMin, captured ? captured.getAudioTracks()[0] : null);
      if (CAPTION_ONLY) { requestWakeLock(s); return; } // 자막만 기록: 마이크는 음성 인식만 사용

      let stream;
      try {
        stream = captured || await (lineIn ? audio.openLineIn() : audio.openMic());
      } catch (err) {
        await abortSession(s);
        await ask('마이크를 사용할 수 없습니다', [micErrorText(err)], okButton);
        return;
      }
      if (session !== s || s.stopping) { audio.stopStream(stream); return; }
      try {
        attachRecording(s, stream, format);
      } catch (err) {
        audio.stopStream(stream);
        await abortSession(s);
        await ask('녹음을 시작하지 못했습니다', [String((err && err.message) || err)], okButton);
      }
    } finally {
      if (!session) btn.disabled = false;
    }
  }

  // 기다림 없이(동기) 회의 기록과 화면을 만들고 자막 인식을 시작한다.
  function createSession(format, limitMin, sttTrack) {
    const now = new Date();
    const p = util.pad;
    const userTitle = $('title').value.trim();
    const title = userTitle || now.getFullYear() + p(now.getMonth() + 1) + p(now.getDate()); // 미입력 시 오늘 날짜(예: 20261226)
    const names = makeNames(now, userTitle, format ? format.ext : '', knownMeetings);

    const meeting = {
      id: uuid(),
      title,
      language: prefs.lang,
      inputMode: prefs.input,
      startedAt: now.toISOString(),
      durationLimitMinutes: limitMin,
      status: 'recording',
      audio: { filename: format ? names.audio : '', mimeType: format ? format.base : '', durationMs: 0, bytes: 0, chunks: 0, gaps: [], incomplete: false, captionOnly: !format },
      files: { base: names.base, captions: names.captions, minutes: names.minutes },
      segmentCount: 0,
      minutes: { content: '', status: 'not-generated' },
    };

    const s = {
      meeting,
      stream: null,
      recorder: null,
      meter: null,
      startAt: Date.now(),
      recStartedAt: 0,
      chunkSeq: 0,
      segSeq: 0,
      lastChunkAt: Date.now(),
      gapStart: 0,           // 자막이 인식되지 않는 구간의 시작(ms). 인식 중이면 null
      lastFinal: null,       // { seg, el }
      lastMinute: -1,        // 자막 시간 표시는 1분 단위
      minuteGroup: null,
      autoScroll: true,
      stopping: false,
      saveFailed: false,
      sttPrompt: false,
      sttState: 'idle',
      captionOnly: !format,  // 자막만 기록(녹음 없음)
      // 음성 탐지와 자막 감시
      gotSttResult: false,
      speechSinceResult: 0,  // 자막 결과 없이 말소리가 감지된 누적 시간(ms)
      deafStrikes: 0,
      conflictHandled: false,
      inputPeak: 0,
      meterOk: false,
      silentWarned: false,
      wakeLock: null,
    };
    s.elapsed = () => Date.now() - s.startAt;
    s.writeChain = storage.saveMeeting(meeting).catch(() => {});
    s.segChain = s.writeChain;
    session = s;

    // 화면 전환
    $('setup').hidden = true;
    $('rec-title').hidden = false;
    $('rec-title').textContent = title;
    $('live-info').hidden = false;
    $('filename').textContent = format ? names.audio : names.captions;
    $('rec-status').textContent = format ? '마이크 준비 중…' : '● 자막 기록 중';
    $('rec-status').classList.toggle('recording', !format);
    $('meter-box').hidden = !format;
    $('btn-start').hidden = true;
    $('btn-stop').hidden = false;
    $('btn-stop').disabled = false;
    $('btn-history').disabled = true;
    $('caption-list').textContent = '';
    $('caption-empty').hidden = false;
    $('caption-empty').textContent = stt.supported ? '말소리가 인식되면 ' + LANGS[prefs.lang] + ' 자막이 여기에 나타납니다.' : '이 브라우저는 실시간 자막을 지원하지 않아 녹음만 진행 중입니다.';
    setChip($('save-status'), '자동 저장 대기', '');
    $('meter-note').hidden = true;

    if (stt.supported) {
      s.stt = stt.create({
        now: s.elapsed,
        onInterim: (text) => onInterim(s, text),
        onFinal: (result) => onFinal(s, result),
        onState: (state, detail) => onSttState(s, state, detail),
      }, { lang: prefs.lang, track: sttTrack, lineIn: prefs.input === 'line' });
      s.stt.start();
    } else {
      setChip($('stt-status'), '자막 미지원', 'bad');
    }

    s.timer = setInterval(() => tick(s), 500);
    tick(s);
    return s;
  }

  // 마이크 스트림을 받아 녹음, 입력 레벨, 음성 탐지를 붙인다.
  function attachRecording(s, stream, format) {
    s.stream = stream;
    s.recorder = audio.createRecorder(stream, format, {
      onChunk: (blob) => onChunk(s, blob),
      onError: () => stopRecording('녹음 중 오류가 발생해 녹음을 종료했습니다.'),
    });
    stream.getAudioTracks().forEach((track) => {
      track.addEventListener('ended', () => { if (!s.captionOnly) stopRecording((s.meeting.inputMode === 'line' ? '입력 소리 연결' : '마이크 연결') + '이 끊겨 녹음을 종료했습니다.'); });
    });
    s.recorder.start();
    if (s.segSeq === 0) s.startAt = Date.now(); // 권한 대기 시간은 녹음 시간에서 뺀다
    s.recStartedAt = Date.now();
    s.lastChunkAt = Date.now();
    $('rec-status').textContent = '● 녹음 중';
    $('rec-status').classList.add('recording');

    s.meter = audio.createMeter(stream, (info) => {
      if (session !== s || s.captionOnly) return;
      if (info == null) { $('meter-note').hidden = false; return; }
      s.meterOk = true;
      $('meter-note').hidden = true;
      $('meter-fill').style.width = Math.round(info.level * 100) + '%';
      s.inputPeak = Math.max(s.inputPeak, info.raw);
      if (info.voiced && s.sttState === 'listening') s.speechSinceResult += 120;
    });
    requestWakeLock(s);
  }

  // 시작 도중 실패: 만든 기록을 지우고 첫 화면으로 돌아간다.
  async function abortSession(s) {
    s.stopping = true;
    clearInterval(s.timer);
    try {
      if (s.stt) await s.stt.stop();
      await s.segChain;
      await storage.deleteMeeting(s.meeting.id);
    } catch (e) { /* 남은 기록은 다음 실행 때 정리된다 */ }
    if (session === s) session = null;
    resetRecordView();
  }

  async function restartStt(s) {
    await s.stt.stop();
    if (session === s && !s.stopping) s.stt.start();
  }

  // 말소리는 들어오는데 자막이 없으면 묻지 않고 인식을 다시 시작한다(최대 3회).
  // 자막은 나오는데 녹음에 소리가 없으면 안내만 한다.
  function watchdog(s) {
    if (!s.stt || !s.recorder || !s.meterOk) return;
    if (!s.silentWarned && s.gotSttResult && Date.now() - s.recStartedAt > 10000 && s.inputPeak < 0.002) {
      s.silentWarned = true;
      s.meeting.audio.silentSuspected = true;
      notice('자막은 인식되지만 녹음에는 소리가 들어오지 않고 있습니다. 이 기기는 자막과 녹음이 마이크를 동시에 쓰지 못하는 것으로 보입니다. 자막은 계속 저장됩니다.', true);
    }
    if (s.sttPrompt || s.speechSinceResult < 8000 || s.deafStrikes >= 3) return;
    s.speechSinceResult = 0;
    s.deafStrikes += 1;
    restartStt(s);
  }

  async function requestWakeLock(s) {
    try {
      if (navigator.wakeLock && document.visibilityState === 'visible') {
        s.wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch (e) { /* 지원하지 않거나 거부됨: 안내문으로 대체 */ }
  }

  /* ---------- 녹음 중 ---------- */

  function tick(s) {
    if (session !== s || s.stopping) return;
    const elapsed = s.elapsed();
    $('timer').textContent = fmt(elapsed);
    syncCompactBar();
    const limit = s.meeting.durationLimitMinutes * 60000;
    if (limit && elapsed >= limit) {
      stopRecording('설정한 녹음 시간(' + $('limit').selectedOptions[0].textContent + ')에 도달해 녹음을 종료하고 저장했습니다.');
      return;
    }
    // 화면 표시가 아니라 실제 녹음기 상태와 대조한다.
    if (!s.recorder || s.captionOnly) return;
    if (s.recorder.state === 'inactive') {
      stopRecording('녹음이 예기치 않게 중단되어 저장된 부분까지 정리했습니다.');
      return;
    }
    watchdog(s);
    if (Date.now() - s.lastChunkAt > CHUNK_STALE_MS) {
      setChip($('save-status'), '오디오 수신 없음 · 녹음 상태 확인 필요', 'bad');
    }
  }

  function onChunk(s, blob) {
    const seq = s.chunkSeq++;
    const t = s.elapsed();
    const m = s.meeting;
    const silentFor = Date.now() - s.lastChunkAt;
    if (silentFor > CHUNK_STALE_MS) {
      m.audio.gaps.push({ fromMs: Math.max(0, t - silentFor), toMs: t, reason: '오디오 조각 미수신' });
    }
    s.lastChunkAt = Date.now();
    s.writeChain = s.writeChain
      .then(() => storage.putChunk({ meetingId: m.id, seq, t, bytes: blob.size, blob }))
      .then(() => {
        m.audio.bytes += blob.size;
        m.audio.chunks += 1;
        m.audio.durationMs = t;
        return storage.saveMeeting(m);
      })
      .then(() => {
        if (session === s && !s.saveFailed) setChip($('save-status'), '자동 저장 완료', 'ok');
      }, () => {
        m.audio.gaps.push({ seq, atMs: t, reason: '오디오 조각 저장 실패' });
        if (session === s) setChip($('save-status'), '저장 실패', 'bad');
        if (!s.saveFailed) {
          s.saveFailed = true;
          stopRecording('저장 공간 부족 또는 저장 오류로 오디오를 저장하지 못해 녹음을 종료했습니다. 저장된 부분까지만 남아 있습니다.');
        }
      });
  }

  function scrollToLatest(s) {
    $('captions').scrollTop = 0;
    if (s) s.autoScroll = true;
    $('btn-latest').hidden = true;
  }

  function onInterim(s, text) {
    if (session !== s) return;
    if (text) { s.gotSttResult = true; s.speechSinceResult = 0; s.deafStrikes = 0; }
    const el = $('interim');
    el.textContent = text;
    el.hidden = !text;
    if (text) $('caption-empty').hidden = true;
    if (s.autoScroll) scrollToLatest(s);
  }

  function saveSegment(s, seg) {
    s.segChain = s.segChain.then(() => storage.putSegment(seg)).then(() => {
      if (session === s && !s.saveFailed) setChip($('save-status'), '자동 저장 완료', 'ok');
    }, () => {
      if (session === s) setChip($('save-status'), '자막 저장 실패', 'bad');
    });
  }

  function addSegment(s, fields) {
    s.segSeq += 1;
    const seg = Object.assign({
      meetingId: s.meeting.id,
      seq: s.segSeq,
      id: 'seg-' + util.pad(s.segSeq, 3),
      kind: 'final',
      rawText: '',
      editedText: null,
      timestampSource: 'estimated',
    }, fields);
    // 실시간 화면은 최신 자막이 위, 이전 자막이 아래. 시간은 1분 묶음마다 한 번 표시한다.
    const list = $('caption-list');
    const el = renderSegment(seg, false, false);
    if (seg.kind === 'gap') {
      list.prepend(el);
      s.lastMinute = -1;
      s.minuteGroup = null;
    } else {
      const minute = Math.floor((seg.startMs || 0) / 60000);
      if (minute !== s.lastMinute || !s.minuteGroup) {
        const group = document.createElement('div');
        group.className = 'minute-group';
        const time = document.createElement('span');
        time.className = 'seg-time';
        time.textContent = fmt(seg.startMs).slice(0, 5);
        group.appendChild(time);
        list.prepend(group);
        s.minuteGroup = group;
        s.lastMinute = minute;
      }
      s.minuteGroup.firstChild.after(el);
    }
    $('caption-empty').hidden = true;
    saveSegment(s, seg);
    if (s.autoScroll) scrollToLatest(s); else $('btn-latest').hidden = false;
    return { seg, el };
  }

  function onFinal(s, result) {
    if (session !== s) return;
    s.gotSttResult = true;
    s.speechSinceResult = 0;
    s.deafStrikes = 0;
    // 같은 발화의 누적 재전송이면 새 문장을 추가하지 않고 직전 문장을 갱신한다.
    if (result.replacesPrevious && s.lastFinal) {
      const { seg, el } = s.lastFinal;
      seg.rawText = result.cut ? result.text : endSentence(result.text, s.meeting.language);
      seg.endMs = result.endMs;
      el.querySelector('.seg-text').textContent = byLine(seg.rawText);
      saveSegment(s, seg);
      if (s.autoScroll) scrollToLatest(s);
      return;
    }
    s.lastFinal = addSegment(s, { startMs: result.startMs, endMs: result.endMs, rawText: result.cut ? result.text : endSentence(result.text, s.meeting.language) });
    s.meeting.segmentCount += 1;
  }

  function closeGap(s, atMs) {
    if (s.gapStart == null) return;
    if (atMs - s.gapStart >= GAP_MIN_MS) {
      addSegment(s, { kind: 'gap', startMs: s.gapStart, endMs: atMs });
      s.lastFinal = null;
    }
    s.gapStart = null;
  }

  function onSttState(s, state, detail) {
    if (session !== s) return;
    s.sttState = state;
    const chip = $('stt-status');
    if (state === 'listening') {
      closeGap(s, s.elapsed());
      setChip(chip, '자막 인식 중', 'ok');
      return;
    }
    if (s.gapStart == null) s.gapStart = s.elapsed();
    if (state === 'connecting') {
      // 원인 파악을 돕도록 오류 코드를 함께 보여 준다(무음 종료는 정상이라 제외).
      setChip(chip, '자막 연결 중' + (detail.error && detail.error !== 'no-speech' ? ' · ' + detail.error : ''), 'wait');
    } else if (state === 'stopped') {
      setChip(chip, '자막 중단', 'bad');
      if (!s.stopping) promptSttStopped(s, detail);
    } else if (state === 'idle' && !s.stopping) {
      setChip(chip, '자막 중단', 'bad');
    }
  }

  async function promptSttStopped(s, detail) {
    if (s.sttPrompt) return;
    s.sttPrompt = true;
    const buttons = [];
    if (!s.captionOnly) buttons.push({ label: '자막 없이 녹음 계속', value: 'continue', primary: true });
    if (!detail.fatal || s.captionOnly) buttons.push({ label: '자막 다시 연결', value: 'retry', primary: s.captionOnly });
    buttons.push({ label: s.captionOnly ? '중지' : '녹음 중지', value: 'stop', danger: true });
    const choice = await ask('자막이 중단되었습니다', [
      detail.message || stt.errorText(detail.error),
      s.captionOnly ? '자막 인식이 멈춰 지금은 아무것도 기록되지 않고 있습니다.'
        : '녹음은 계속되고 있습니다. 자막 없이 녹음을 계속하면 이후 구간은 자막과 회의록에 포함되지 않습니다.',
    ], buttons);
    s.sttPrompt = false;
    if (session !== s || s.stopping) return;
    if (choice === 'retry') s.stt.start();
    else if (choice === 'stop') stopRecording();
  }

  /* ---------- 녹음 종료 ---------- */

  async function stopRecording(reason) {
    const s = session;
    if (!s || s.stopping) return;
    s.stopping = true;
    clearInterval(s.timer);
    $('btn-stop').disabled = true;
    syncCompactBar();
    $('rec-status').textContent = '저장 중…';
    $('rec-status').classList.remove('recording');
    $('modal').hidden = true;
    const m = s.meeting;
    try {
      if (s.stt) await s.stt.stop();        // 마지막 인식 결과까지 받는다
      if (s.recorder) await s.recorder.stop(); // 마지막 dataavailable → stop
      const endMs = s.elapsed();
      closeGap(s, endMs);
      await s.writeChain;
      await s.segChain;
      if (!s.captionOnly) m.audio.durationMs = endMs;
      m.totalMs = endMs;
      if (s.stt) m.diag = { version: VERSION, ua: navigator.userAgent, log: s.stt.getLog() };
      m.status = 'completed';
      m.endedAt = new Date().toISOString();
      await storage.saveMeeting(m);
    } catch (err) {
      reason = (reason ? reason + '\n' : '') + '정리 중 오류가 발생했습니다: ' + ((err && err.message) || err);
    } finally {
      audio.stopStream(s.stream);           // 마이크 트랙 해제
      if (s.meter) s.meter.close();
      if (s.wakeLock) { try { s.wakeLock.release(); } catch (e) { /* 무시 */ } }
      session = null;
      resetRecordView();
    }
    await openMeeting(m.id);
    if (reason) notice(reason, true);
  }

  function resetRecordView() {
    $('setup').hidden = false;
    $('rec-title').hidden = true;
    $('live-info').hidden = true;
    $('timer').textContent = '00:00:00';
    $('rec-status').textContent = IDLE_TEXT;
    $('rec-status').classList.remove('recording');
    $('btn-start').hidden = false;
    $('btn-start').disabled = false;
    $('btn-stop').hidden = true;
    $('btn-history').disabled = false;
    $('btn-latest').hidden = true;
    $('interim').hidden = true;
    $('meter-fill').style.width = '0';
    $('caption-list').textContent = '';
    $('caption-empty').hidden = false;
    $('caption-empty').textContent = idleHint();
    syncCompactBar();
  }

  /* ---------- 완료 화면 ---------- */

  function releaseAudio() {
    const player = $('player');
    player.pause();
    player.removeAttribute('src');
    player.load();
    player.hidden = true;
    if (current && current.audioUrl) URL.revokeObjectURL(current.audioUrl);
    if (current) { current.audioUrl = null; current.audioBlob = null; }
  }

  function finalSegments() {
    return current.segments.filter((seg) => seg.kind !== 'gap' && segmentText(seg));
  }

  async function openMeeting(id) {
    releaseAudio();
    const meeting = await storage.getMeeting(id);
    if (!meeting) { notice('기록을 찾을 수 없습니다.'); return; }
    const segments = await storage.getSegments(id);
    current = { meeting, segments, audioBlob: null, audioUrl: null };
    notice('');

    const a = meeting.audio;
    const recovered = meeting.status === 'recovered';
    $('done-status').textContent = (recovered ? '복구된 기록(불완전) · 약 ' : a.captionOnly ? '자막 기록 완료 · ' : '녹음 완료 · ') + fmt(durationOf(meeting));
    $('done-file').textContent = a.captionOnly ? '음성 파일 없음 · 이 기기에서는 자막만 기록합니다'
      : '파일명: ' + a.filename + ' · ' + util.formatBytes(a.bytes) + ' · 브라우저 내부 저장';

    const warns = [];
    if (recovered) warns.push('앱이 강제 종료된 뒤 저장된 조각으로 복구한 녹음입니다. 마지막 부분이 누락되었을 수 있고, 길이는 저장 시각 기준 추정값입니다.');
    if (a.headerValid === false) warns.push('음성 파일의 시작 부분(컨테이너 헤더)을 확인하지 못했습니다. 재생되지 않을 수 있습니다.');
    (a.gaps || []).forEach((g) => {
      warns.push(g.fromMs != null
        ? '오디오 누락 가능 구간: ' + fmt(g.fromMs) + ' ~ ' + fmt(g.toMs) + ' (' + g.reason + ')'
        : '오디오 누락: ' + (g.atMs != null ? fmt(g.atMs) + ' 부근 ' : '조각 ' + g.seq + ' ') + '(' + g.reason + ')');
    });
    if (a.stoppedAtMs != null) warns.push('자막 우선으로 전환해 ' + fmt(a.stoppedAtMs) + ' 이후에는 녹음된 음성이 없습니다.');
    if (a.silentSuspected) warns.push('녹음 중 마이크 입력이 감지되지 않았습니다. 음성 파일에 소리가 없을 수 있습니다.');
    if (!a.chunks && !a.captionOnly) warns.push('저장된 음성 데이터가 없습니다.');
    $('done-warn').textContent = warns.join('\n');
    $('done-warn').hidden = !warns.length;

    $('btn-play').disabled = !a.chunks;
    $('btn-save-audio').disabled = !a.chunks;
    $('audio-msg').hidden = true;
    $('download-msg').hidden = true;

    const list = $('done-captions');
    list.textContent = '';
    if (!segments.length) {
      const p = document.createElement('p');
      p.className = 'hint';
      p.textContent = '저장된 자막이 없습니다.';
      list.appendChild(p);
    }
    let lastMinute = -1;
    segments.forEach((seg) => {
      const minute = Math.floor((seg.startMs || 0) / 60000);
      list.appendChild(renderSegment(seg, true, seg.kind !== 'gap' && minute !== lastMinute));
      if (seg.kind !== 'gap') lastMinute = minute;
    });

    const hasMinutes = !!meeting.minutes.content;
    $('minutes-text').value = meeting.minutes.content || '';
    $('minutes-text').hidden = !hasMinutes;
    $('minutes-save').hidden = true;
    $('minutes-msg').textContent = hasMinutes
      ? '자동 작성 초안(추출형)입니다. 내용을 직접 수정할 수 있으며 수정 내용은 자동 저장됩니다.'
      : '회의록 작성 후 수정할 수 있습니다.';
    $('btn-generate').textContent = hasMinutes ? '회의록 다시 작성' : '회의록 작성';
    updateDoneButtons();
    selectTab('captions');
    show('done');
  }

  function updateDoneButtons() {
    $('btn-save-captions').disabled = finalSegments().length === 0;
    // 보내기 버튼은 열려 있는 탭의 내용을 보낸다.
    const minutesTab = activeTab === 'minutes';
    $('btn-share').textContent = minutesTab ? '회의록 보내기' : '자막 보내기';
    $('btn-share').disabled = minutesTab ? !current.meeting.minutes.content.trim() : finalSegments().length === 0;
    $('btn-save-minutes').disabled = !current.meeting.minutes.content.trim();
  }

  let activeTab = 'captions';
  function selectTab(name) {
    activeTab = name;
    ['captions', 'minutes'].forEach((n) => {
      const active = n === name;
      $('tab-' + n).classList.toggle('active', active);
      $('tab-' + n).setAttribute('aria-selected', String(active));
      $('pane-' + n).hidden = !active;
    });
    if (current) updateDoneButtons();
  }

  function editSegment(seg, div, textEl) {
    if (div.querySelector('textarea')) return;
    const area = document.createElement('textarea');
    area.value = segmentText(seg);
    area.rows = Math.max(2, Math.ceil(area.value.length / 18));
    area.setAttribute('aria-label', fmt(seg.startMs) + ' 자막 수정');
    textEl.hidden = true;
    div.appendChild(area);
    area.focus();
    area.addEventListener('blur', async () => {
      const value = area.value.replace(/\s+/g, ' ').trim();
      seg.editedText = value === seg.rawText ? null : value; // 원문(rawText)은 덮어쓰지 않는다
      area.remove();
      textEl.hidden = false;
      textEl.textContent = byLine(segmentText(seg)) || '(삭제된 문장)';
      div.classList.toggle('edited', seg.editedText != null);
      try {
        await storage.putSegment(seg);
      } catch (e) {
        notice('자막 수정 내용을 저장하지 못했습니다.');
      }
      updateDoneButtons();
    });
  }

  async function loadAudioBlob() {
    if (current.audioBlob) return current.audioBlob;
    const m = current.meeting;
    const chunks = await storage.getChunks(m.id);
    if (!chunks.length) throw new Error('저장된 음성 데이터가 없습니다.');
    const notes = [];
    if (chunks[0].seq !== 0) {
      notes.push('첫 조각이 없어 재생되지 않을 수 있습니다.');
    } else if ((await audio.validateHeader(chunks[0].blob, m.audio.mimeType)) === false) {
      notes.push('파일 형식 헤더가 올바르지 않아 재생되지 않을 수 있습니다.');
    }
    const missing = chunks[chunks.length - 1].seq + 1 - chunks.length;
    if (missing > 0) notes.push('중간 조각 ' + missing + '개가 누락되어 일부 구간이 빠져 있습니다.');
    current.audioBlob = new Blob(chunks.map((c) => c.blob), { type: m.audio.mimeType });
    current.audioNotes = notes;
    return current.audioBlob;
  }

  function audioMessage(text) {
    $('audio-msg').textContent = text;
    $('audio-msg').hidden = !text;
  }

  async function onPlay() {
    const target = current;
    try {
      const blob = await loadAudioBlob();
      if (current !== target) return;
      const player = $('player');
      if (!current.audioUrl) {
        current.audioUrl = URL.createObjectURL(blob);
        player.src = current.audioUrl;
      }
      player.hidden = false;
      audioMessage(current.audioNotes.join(' '));
      await player.play();
    } catch (err) {
      if (err && err.name === 'NotAllowedError') return; // 재생 컨트롤로 직접 재생 가능
      audioMessage('음성을 재생하지 못했습니다. ' + ((err && err.message) || ''));
    }
  }

  function downloadRequested(filename, saved) {
    $('download-msg').textContent = saved === true ? '저장됨: 기기의 다운로드 폴더 · ' + filename : '다운로드 요청됨: ' + filename + ' — 기기에 실제로 저장되었는지는 브라우저의 다운로드 목록에서 확인하십시오.';
    $('download-msg').hidden = false;
  }

  async function onSaveAudio() {
    try {
      const blob = await loadAudioBlob();
      storage.download(blob, current.meeting.audio.filename);
      downloadRequested(current.meeting.audio.filename);
    } catch (err) {
      audioMessage('음성 파일을 준비하지 못했습니다. ' + ((err && err.message) || ''));
    }
  }

  function captionsAsText() {
    const m = current.meeting;
    const lines = [m.title, '녹음 시작: ' + new Date(m.startedAt).toLocaleString('ko-KR'), (m.audio.captionOnly ? '기록 시간: ' : '녹음 시간: ') + fmt(durationOf(m)), ''];
    current.segments.forEach((seg) => {
      if (seg.kind === 'gap') lines.push('[' + fmt(seg.startMs) + '~' + fmt(seg.endMs) + '] (자막 누락 구간)');
      else if (segmentText(seg)) lines.push('[' + fmt(seg.startMs) + '] ' + segmentText(seg));
    });
    return lines.join('\n') + '\n';
  }

  function onSaveCaptions() {
    const name = current.meeting.files.captions;
    downloadRequested(name, storage.downloadText(captionsAsText(), name, 'text/plain'));
  }

  // 자막을 기기의 공유 기능(메신저, 메일 등)으로 내보낸다. 사용자가 버튼을 누를 때만 실행된다.
  // 열려 있는 탭의 내용(자막 또는 회의록)을 기기의 공유 기능으로 외부 앱에 보낸다.
  async function onShare() {
    const m = current.meeting;
    const isMinutes = activeTab === 'minutes';
    const label = isMinutes ? '회의록' : '자막';
    const text = isMinutes ? m.minutes.content : captionsAsText();
    const filename = isMinutes ? m.files.minutes : m.files.captions;
    const msg = $('download-msg');
    const say = (t) => { msg.textContent = t; msg.hidden = false; };
    try {
      if (navigator.share) {
        // 회의록(.md)은 공유를 지원하지 않는 기기가 많아 텍스트 파일 형식으로 보낸다.
        const file = new File([text], filename.replace(/\.md$/, '.txt'), { type: 'text/plain' });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ title: m.title + ' ' + label, files: [file] });
        } else {
          await navigator.share({ title: m.title + ' ' + label, text });
        }
        say(label + ' 보내기 요청됨: 선택한 앱에서 전송을 완료하십시오.');
        return;
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        say('이 브라우저는 보내기 기능을 지원하지 않아 ' + label + ' 내용을 클립보드에 복사했습니다. 원하는 앱에 붙여 넣으십시오.');
        return;
      }
      say('이 브라우저는 보내기 기능을 지원하지 않습니다. [' + label + ' 저장]으로 파일을 내려받아 전달하십시오.');
    } catch (err) {
      if (err && err.name === 'AbortError') return; // 사용자가 취소
      say(label + ' 내용을 보내지 못했습니다. [' + label + ' 저장]으로 파일을 내려받아 전달하십시오.');
    }
  }

  // 가장 최근 기록의 음성 인식 진단 정보를 보낸다(문제 원인 파악용).
  async function onShareDiag() {
    const say = (t) => { $('diag-msg').textContent = t; $('diag-msg').hidden = false; };
    const meetings = await storage.listMeetings();
    const m = meetings.find((x) => x.diag);
    if (!m) { say('진단 정보가 있는 기록이 없습니다. 자막을 한 번 기록한 뒤 다시 누르십시오.'); return; }
    const text = ['한국어자막 진단', '버전 ' + m.diag.version, m.diag.ua, '기록 ' + m.title + ' · ' + fmt(durationOf(m)) + ' · 자막 ' + (m.segmentCount || 0) + '문장', '']
      .concat(m.diag.log.map((e) => JSON.stringify(e))).join('\n');
    try {
      if (navigator.share) {
        const file = new File([text], '한국어자막_진단.txt', { type: 'text/plain' });
        if (navigator.canShare && navigator.canShare({ files: [file] })) await navigator.share({ title: '한국어자막 진단', files: [file] });
        else await navigator.share({ title: '한국어자막 진단', text });
        say('진단 정보 보내기 요청됨.');
      } else {
        storage.downloadText(text, '한국어자막_진단.txt', 'text/plain');
        say('진단 정보 파일 다운로드를 요청했습니다.');
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      storage.downloadText(text, '한국어자막_진단.txt', 'text/plain');
      say('보내지 못해 파일 다운로드를 요청했습니다.');
    }
  }

  function onSaveMinutes() {
    const name = current.meeting.files.minutes;
    downloadRequested(name, storage.downloadText(current.meeting.minutes.content, name, 'text/markdown'));
  }

  async function onGenerate() {
    const target = current;
    const m = target.meeting;
    // 화면이 아니라 저장된 최종 자막을 다시 읽어 사용한다.
    const segments = await storage.getSegments(m.id);
    const result = minutes.generate(m, segments);
    if (current !== target) return;
    if (!result.ok) {
      $('minutes-msg').textContent = result.message;
      return;
    }
    if (m.minutes.status === 'edited' && m.minutes.content.trim()) {
      const ok = await ask('회의록 다시 작성', ['직접 수정한 회의록 내용이 새 초안으로 바뀝니다. 계속할까요?'],
        [{ label: '다시 작성', value: true, primary: true }, { label: '취소', value: false }]);
      if (!ok || current !== target) return;
    }
    m.minutes = { content: result.content, status: 'generated', generatedAt: new Date().toISOString(), method: 'extractive' };
    $('minutes-text').value = result.content;
    $('minutes-text').hidden = false;
    $('minutes-msg').textContent = '자동 작성 초안(추출형)입니다. 이 기기에서는 생성형 요약을 제공하지 않으며, 자막에서 고른 문장이므로 반드시 검토 후 수정하십시오.';
    $('btn-generate').textContent = '회의록 다시 작성';
    await saveMinutes(target);
    updateDoneButtons();
  }

  async function saveMinutes(target) {
    const el = $('minutes-save');
    try {
      await storage.saveMeeting(target.meeting);
      if (current === target) { el.textContent = '회의록 자동 저장 완료 (브라우저 내부)'; el.hidden = false; }
    } catch (e) {
      if (current === target) { el.textContent = '회의록을 저장하지 못했습니다.'; el.hidden = false; }
    }
  }

  let minutesTimer = null;
  function onMinutesInput() {
    const target = current;
    target.meeting.minutes.content = $('minutes-text').value;
    target.meeting.minutes.status = 'edited';
    updateDoneButtons();
    $('minutes-save').textContent = '저장 중…';
    $('minutes-save').hidden = false;
    clearTimeout(minutesTimer);
    minutesTimer = setTimeout(() => saveMinutes(target), 700);
  }

  // 완료 화면의 [취소]: 이 녹음을 저장하지 않고 버린다(확인 후 삭제).
  async function onCancel() {
    const target = current;
    const ok = await ask('녹음 취소', ['"' + target.meeting.title + '"의 녹음, 자막, 회의록을 저장하지 않고 삭제합니다. 되돌릴 수 없습니다.'],
      [{ label: '삭제하고 첫 화면으로', value: true, danger: true }, { label: '돌아가기', value: false, primary: true }]);
    if (!ok || current !== target) return;
    releaseAudio();
    current = null;
    try {
      await storage.deleteMeeting(target.meeting.id);
    } catch (e) {
      notice('기록을 삭제하지 못했습니다.');
    }
    $('title').value = '';
    updateSetupSummary();
    show('record');
  }

  function updateSetupSummary() {
    const title = $('title').value.trim();
    $('setup-info').textContent = (title || '제목: 오늘 날짜') + ' · ' + $('limit').selectedOptions[0].textContent +
      ' · ' + LANGS[prefs.lang] + ' · ' + INPUTS[prefs.input];
  }

  /* ---------- 설정: 자막 언어와 입력 모드 ---------- */

  function inputHint() {
    if (prefs.input !== 'line') return '마이크: 기기의 마이크로 주변 말소리를 받습니다.';
    if (CAN_CAPTURE) return '라인인: 시작하면 소리를 받을 탭이나 화면을 고르는 창이 뜹니다. 유튜브 등 영상이 재생되는 탭을 고르고 "탭 오디오도 공유"를 켜면 그 소리가 자막으로 표시됩니다.';
    if (NATIVE_APP) return '라인인: 이 폰에서 재생 중인 소리(유튜브 등)를 직접 받아 자막으로 표시합니다. 자막을 시작하면 화면 공유 허용 창이 뜨며, 허용해야 소리를 받을 수 있습니다(화면 영상은 쓰지 않습니다). 안드로이드 13 이상에서 동작하고, 소리 캡처를 막아 둔 앱의 소리는 받을 수 없습니다. 영상 옆에 자막을 띄우려면 분할 화면이나 팝업 창으로 이 앱을 여십시오.';
    if (CAPTION_ONLY) return '라인인: 유선·USB로 연결한 외부 소리 입력이나 다른 기기 스피커에서 나는 소리를 자막으로 표시합니다. 쉬지 않고 이어지는 말은 적당한 길이로 나눠 표시합니다. 안드로이드에서는 이 폰에서 재생 중인 영상의 소리를 앱이 직접 받을 수 없고, 자막을 시작하면 다른 앱의 재생이 멈출 수 있습니다.';
    return '라인인: 기기에 연결된 외부 입력의 소리를 음량·소음 보정 없이 그대로 받습니다. 이 브라우저는 재생 중인 탭의 소리를 직접 받는 기능을 지원하지 않습니다.';
  }

  function syncSettings() {
    document.querySelectorAll('#lang-buttons .choice').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === prefs.lang)));
    document.querySelectorAll('#input-buttons .choice').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.input === prefs.input)));
    $('input-hint').textContent = inputHint();
    if (!session) $('caption-empty').textContent = idleHint();
    updateSetupSummary();
    syncCompactBar();
  }

  function setPref(key, value) {
    if (session) return; // 진행 중에는 바꾸지 않는다
    prefs[key] = value;
    try { localStorage.setItem('kc-' + key, value); } catch (e) { /* 저장 불가 시 이번 실행에만 적용 */ }
    syncSettings();
  }

  /* ---------- 축소 모드: 자막 화면만 표시 ---------- */

  // 직접 켠 경우와, 창이 작아져(분할 화면·팝업 창) 자동으로 켜진 경우가 있다.
  let compactManual = false;
  const smallWindow = window.matchMedia ? window.matchMedia('(max-height: 400px), (max-width: 250px)') : null;
  function applyCompact() {
    document.documentElement.classList.toggle('compact', compactManual || !!(smallWindow && smallWindow.matches));
    $('c-exit').hidden = !compactManual; // 창이 작아서 켜진 경우는 창을 키우면 풀린다
  }
  function syncCompactBar() {
    const el = $('c-status');
    const s = session;
    el.textContent = s ? (s.stopping ? '저장 중…' : '● ' + fmt(s.elapsed()) + ' · ' + LANGS[prefs.lang]) : IDLE_TEXT + ' · ' + LANGS[prefs.lang];
    el.classList.toggle('recording', !!s && !s.stopping);
    $('c-toggle').textContent = s ? '■ 중지' : '● 시작';
    $('c-toggle').disabled = !!s && s.stopping;
  }

  /* ---------- 기록 화면 ---------- */

  const STATUS_BADGE = { recovered: '복구됨(불완전)', recording: '녹음 중 또는 중단됨' };

  async function openHistory() {
    const list = $('history-list');
    list.textContent = '';
    const est = await storage.estimate();
    $('storage-info').textContent = est
      ? '브라우저 저장소 사용량: ' + util.formatBytes(est.usage) + ' / 사용 가능 약 ' + util.formatBytes(est.available)
      : '브라우저 저장소 용량: 확인 불가';
    let meetings = [];
    try {
      meetings = await storage.listMeetings();
    } catch (err) {
      notice('기록을 불러오지 못했습니다. ' + ((err && err.message) || ''));
    }
    if (!meetings.length) {
      const p = document.createElement('p');
      p.className = 'panel hint';
      p.textContent = '저장된 회의가 없습니다.';
      list.appendChild(p);
    }
    meetings.forEach((m) => {
      const item = document.createElement('div');
      item.className = 'history-item';
      const h = document.createElement('h3');
      h.textContent = m.title;
      if (STATUS_BADGE[m.status]) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = STATUS_BADGE[m.status];
        h.appendChild(badge);
      }
      const info = document.createElement('p');
      info.className = 'hint';
      info.textContent = new Date(m.startedAt).toLocaleString('ko-KR') + ' · ' + fmt(durationOf(m)) +
        ' · 자막 ' + (m.segmentCount || 0) + '문장 · 회의록 ' + (m.minutes.content ? '있음' : '없음');
      const file = document.createElement('p');
      file.className = 'filename';
      file.style.textAlign = 'left';
      file.textContent = m.audio.captionOnly ? m.files.captions + ' (자막만 기록)' : m.audio.filename + ' (' + util.formatBytes(m.audio.bytes) + ')';
      const row = document.createElement('div');
      row.className = 'row';
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn';
      openBtn.textContent = '열기';
      openBtn.disabled = m.status === 'recording';
      openBtn.addEventListener('click', () => openMeeting(m.id));
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn';
      delBtn.textContent = '삭제';
      delBtn.disabled = m.status === 'recording';
      delBtn.addEventListener('click', async () => {
        const ok = await ask('기록 삭제', ['"' + m.title + '"의 녹음, 자막, 회의록을 이 브라우저에서 삭제합니다. 되돌릴 수 없습니다.'],
          [{ label: '삭제', value: true, danger: true }, { label: '취소', value: false }]);
        if (!ok) return;
        if (current && current.meeting.id === m.id) { releaseAudio(); current = null; lastView = 'record'; }
        await storage.deleteMeeting(m.id);
        openHistory();
      });
      row.append(openBtn, delBtn);
      item.append(h, info, file, row);
      list.appendChild(item);
    });
    show('history');
  }

  /* ---------- 강제 종료 복구 ---------- */

  async function recover() {
    let meetings;
    try {
      meetings = await storage.listMeetings();
    } catch (err) {
      notice('브라우저 저장소를 열 수 없습니다. 사생활 보호 모드에서는 저장이 제한될 수 있습니다. ' + ((err && err.message) || ''), true);
      return;
    }
    let recovered = 0;
    let retryLater = false;
    for (const m of meetings) {
      if (m.status !== 'recording' || (session && session.meeting.id === m.id)) continue;
      // 다른 탭에서 지금 녹음 중일 수 있으므로 최근에 갱신된 기록은 잠시 뒤 다시 확인한다.
      if (Date.now() - (m.updatedAt || 0) < 40000) { retryLater = true; continue; }
      const chunks = await storage.getChunks(m.id);
      const segments = await storage.getSegments(m.id);
      if (!chunks.length && !segments.length) { await storage.deleteMeeting(m.id); continue; }
      const a = m.audio;
      a.incomplete = true;
      a.chunks = chunks.length;
      a.bytes = chunks.reduce((n, c) => n + (c.bytes || 0), 0);
      const lastSeg = segments[segments.length - 1];
      a.durationMs = Math.max(chunks.length ? chunks[chunks.length - 1].t : 0, lastSeg ? lastSeg.endMs || 0 : 0);
      m.totalMs = a.durationMs;
      a.gaps = (a.gaps || []).filter((g) => g.reason !== '복구 시 조각 누락');
      const have = new Set(chunks.map((c) => c.seq));
      const lastSeq = chunks.length ? chunks[chunks.length - 1].seq : -1;
      for (let i = 0; i <= lastSeq; i++) {
        if (!have.has(i)) a.gaps.push({ seq: i, reason: '복구 시 조각 누락' });
      }
      a.headerValid = chunks.length && chunks[0].seq === 0 ? await audio.validateHeader(chunks[0].blob, a.mimeType) : false;
      m.segmentCount = segments.filter((seg) => seg.kind !== 'gap').length;
      m.status = 'recovered';
      await storage.saveMeeting(m);
      recovered++;
    }
    if (recovered) notice('중단된 녹음 ' + recovered + '건을 복구했습니다. [설정]의 기록에서 확인하십시오. 복구된 녹음은 불완전할 수 있습니다.', true);
    if (retryLater) setTimeout(recover, 45000);
  }

  /* ---------- 초기화 ---------- */

  // 화면 뒤집기(180도) 켜고 끄기. 선택은 이 브라우저에 기억한다.
  function syncFlipButton() {
    $('btn-flip').setAttribute('aria-pressed', String(document.documentElement.classList.contains('flipped')));
  }
  $('btn-flip').addEventListener('click', () => {
    const on = document.documentElement.classList.toggle('flipped');
    try { localStorage.setItem('kc-flip', on ? '1' : '0'); } catch (e) { /* 저장 불가 시 이번 실행에만 적용 */ }
    syncFlipButton();
  });
  syncFlipButton();

  $('btn-compact').addEventListener('click', () => { compactManual = true; applyCompact(); });
  $('c-exit').addEventListener('click', () => { compactManual = false; applyCompact(); });
  $('c-toggle').addEventListener('click', () => { if (session) stopRecording(); else onStart(); });
  if (smallWindow) {
    if (smallWindow.addEventListener) smallWindow.addEventListener('change', applyCompact);
    else if (smallWindow.addListener) smallWindow.addListener(applyCompact);
  }
  $('lang-buttons').addEventListener('click', (e) => {
    const b = e.target.closest('[data-lang]');
    if (b) setPref('lang', b.dataset.lang);
  });
  $('input-buttons').addEventListener('click', (e) => {
    const b = e.target.closest('[data-input]');
    if (b) setPref('input', b.dataset.input);
  });

  $('btn-start').addEventListener('click', onStart);
  $('btn-stop').addEventListener('click', () => stopRecording());
  $('btn-history').addEventListener('click', () => { if (!session) openHistory(); });
  $('btn-back').addEventListener('click', () => show(lastView === 'done' && current ? 'done' : 'record'));
  $('btn-latest').addEventListener('click', () => scrollToLatest(session));
  $('captions').addEventListener('scroll', () => {
    if (!session) return;
    const box = $('captions');
    const atTop = box.scrollTop < 48; // 최신 자막은 맨 위에 있다
    session.autoScroll = atTop;
    if (atTop) $('btn-latest').hidden = true;
  });
  $('tab-captions').addEventListener('click', () => selectTab('captions'));
  $('tab-minutes').addEventListener('click', () => selectTab('minutes'));
  $('btn-play').addEventListener('click', onPlay);
  $('btn-save-audio').addEventListener('click', onSaveAudio);
  $('btn-save-captions').addEventListener('click', onSaveCaptions);
  $('btn-save-minutes').addEventListener('click', onSaveMinutes);
  $('btn-share').addEventListener('click', onShare);
  $('btn-generate').addEventListener('click', onGenerate);
  $('btn-diag').addEventListener('click', onShareDiag);
  $('btn-cancel').addEventListener('click', onCancel);
  $('limit').addEventListener('change', updateSetupSummary);
  $('title').addEventListener('input', updateSetupSummary);
  $('minutes-text').addEventListener('input', onMinutesInput);
  $('btn-new').addEventListener('click', () => {
    releaseAudio();
    current = null;
    notice('');
    $('title').value = '';
    updateSetupSummary();
    show('record');
  });
  $('player').addEventListener('error', () => {
    if ($('player').getAttribute('src')) audioMessage('이 브라우저에서 음성을 재생할 수 없습니다. 파일이 불완전하거나 지원하지 않는 형식일 수 있습니다.');
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !session) return;
    tick(session);            // 복귀 시 실제 녹음 상태와 대조
    if (session.stt) session.stt.kick(); // 꺼진 자막 인식을 바로 되살린다
    requestWakeLock(session); // 화면 켜짐 유지는 숨김 시 해제되므로 다시 요청
  });
  window.addEventListener('beforeunload', (e) => {
    if (session) { e.preventDefault(); e.returnValue = ''; }
  });

  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('service-worker.js').catch(() => {});
  }

  if (CAPTION_ONLY) {
    $('btn-start').textContent = '● 자막 시작';
    $('btn-stop').textContent = '■ 자막 중지';
  }
  $('rec-status').textContent = IDLE_TEXT;
  $('version').textContent = '버전 ' + VERSION;
  syncSettings();
  applyCompact();
  syncCompactBar();
  show('record');
  recover();
})();
