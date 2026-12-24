/* storage.js — IndexedDB 자동 저장, 복구용 조회, 파일 다운로드 */
(function (root) {
  'use strict';
  const KC = (root.KC = root.KC || {});

  const DB_NAME = 'korean-caption';
  const DB_VERSION = 1;
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in root)) {
        reject(new Error('이 브라우저는 IndexedDB를 지원하지 않습니다.'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('meetings')) db.createObjectStore('meetings', { keyPath: 'id' });
        // 음성 조각과 자막은 회의 레코드와 분리해 [meetingId, seq] 순서로 보관한다.
        if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks', { keyPath: ['meetingId', 'seq'] });
        if (!db.objectStoreNames.contains('segments')) db.createObjectStore('segments', { keyPath: ['meetingId', 'seq'] });
      };
      req.onsuccess = () => {
        req.result.onversionchange = () => req.result.close();
        resolve(req.result);
      };
      req.onerror = () => reject(req.error || new Error('저장소를 열 수 없습니다.'));
    });
    dbPromise.catch(() => { dbPromise = null; });
    return dbPromise;
  }

  // fn(tx)이 IDBRequest를 돌려주면 그 결과를, 아니면 값을 그대로 resolve한다.
  function tx(stores, mode, fn) {
    return open().then((db) => new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode);
      let out;
      t.oncomplete = () => resolve(out && typeof out === 'object' && 'readyState' in out ? out.result : out);
      t.onerror = () => reject(t.error || new Error('저장 오류'));
      t.onabort = () => reject(t.error || new Error('저장이 중단되었습니다(용량 부족 가능).'));
      out = fn(t);
    }));
  }

  const rangeOf = (meetingId) => IDBKeyRange.bound([meetingId, 0], [meetingId, Number.MAX_SAFE_INTEGER]);

  const storage = {
    saveMeeting(meeting) {
      meeting.updatedAt = Date.now();
      return tx('meetings', 'readwrite', (t) => { t.objectStore('meetings').put(meeting); });
    },
    getMeeting(id) {
      return tx('meetings', 'readonly', (t) => t.objectStore('meetings').get(id));
    },
    listMeetings() {
      return tx('meetings', 'readonly', (t) => t.objectStore('meetings').getAll())
        .then((list) => (list || []).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))));
    },
    deleteMeeting(id) {
      return tx(['meetings', 'chunks', 'segments'], 'readwrite', (t) => {
        t.objectStore('meetings').delete(id);
        t.objectStore('chunks').delete(rangeOf(id));
        t.objectStore('segments').delete(rangeOf(id));
      });
    },
    putChunk(chunk) {
      return tx('chunks', 'readwrite', (t) => { t.objectStore('chunks').put(chunk); });
    },
    getChunks(meetingId) {
      return tx('chunks', 'readonly', (t) => t.objectStore('chunks').getAll(rangeOf(meetingId)))
        .then((list) => list || []);
    },
    putSegment(segment) {
      return tx('segments', 'readwrite', (t) => { t.objectStore('segments').put(segment); });
    },
    getSegments(meetingId) {
      return tx('segments', 'readonly', (t) => t.objectStore('segments').getAll(rangeOf(meetingId)))
        .then((list) => list || []);
    },

    // 저장 가능 용량 추정. 지원하지 않으면 null(확인 불가).
    async estimate() {
      try {
        if (!navigator.storage || !navigator.storage.estimate) return null;
        const { quota, usage } = await navigator.storage.estimate();
        if (typeof quota !== 'number') return null;
        return { quota, usage: usage || 0, available: Math.max(0, quota - (usage || 0)) };
      } catch (e) {
        return null;
      }
    },

    // 기기 저장 완료는 확인할 수 없으므로 호출 측에서 '다운로드 요청'으로 표시한다.
    download(blob, filename) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    },
    // 안드로이드 앱에서는 다운로드 폴더에 바로 저장한다. 저장을 확인했으면 true.
    downloadText(text, filename, mime) {
      const native = root.KCNativeBridge;
      if (native && native.saveText) {
        try {
          if (native.saveText(filename, text, mime || 'text/plain')) return true;
        } catch (e) { /* 아래 방식으로 대체 */ }
      }
      storage.download(new Blob([text], { type: (mime || 'text/plain') + ';charset=utf-8' }), filename);
    },
  };

  KC.storage = storage;

  KC.util = {
    pad(n, len) { return String(n).padStart(len || 2, '0'); },
    formatTime(ms) {
      const s = Math.max(0, Math.floor((ms || 0) / 1000));
      const p = KC.util.pad;
      return p(Math.floor(s / 3600)) + ':' + p(Math.floor((s % 3600) / 60)) + ':' + p(s % 60);
    },
    formatBytes(bytes) {
      if (!bytes) return '0 MB';
      const mb = bytes / 1e6; // 10진수 MB
      if (mb >= 1000) return (mb / 1000).toFixed(1) + ' GB';
      return mb >= 100 ? mb.toFixed(0) + ' MB' : mb >= 1 ? mb.toFixed(1) + ' MB' : (bytes / 1e3).toFixed(0) + ' KB';
    },
  };
})(typeof window !== 'undefined' ? window : globalThis);
