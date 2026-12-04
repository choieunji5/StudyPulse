// StudyPulse - 공부 컨디션 모니터링 및 휴식 타이밍 추천 앱 (Expo Snack용 단일 파일)
// 흐름: 영상 촬영(플래시 ON) -> 서버 분석(HR/RMSSD) -> SQLite 저장 -> 기준선 대비 변화로 휴식 제안
import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, TextInput,
  Animated, Easing, ActivityIndicator, Alert,
} from 'react-native';
import { CameraView, useCameraPermissions, useMicrophonePermissions } from 'expo-camera';
import * as SQLite from 'expo-sqlite';

// ===== 설정 (여기만 바꾸면 됨) =====
const USE_MOCK = false;        // true: 서버 없이 앱 흐름만 테스트(가짜 수치). 실제 측정은 false로!
const SERVER_URL = 'https://studypulse-ve09.onrender.com'; // 실제 분석 서버 주소 (PC의 IP 또는 클라우드 주소)
const MEASURE_SEC = USE_MOCK ? 10 : 60;  // 측정 시간(초). 서버 분석은 최소 30초 이상 필요
const REST_DROP_PCT = 15;     // 기준선 대비 RMSSD가 이 비율 이상 떨어지면 휴식 추천
const STUDY_ALERT_MIN = 50;   // 공부 타이머가 이 간격(분)마다 측정하라고 알려줌 (앱이 켜져 있을 때만)
const BREATH_CYCLES = 6;      // 호흡 가이드 반복 횟수(4초 들숨 + 6초 날숨 = 10초/회)

const C = { navy: '#1F2A44', teal: '#2A7F8E', light: '#F3F5F7', gray: '#5B6B8C', white: '#FFFFFF', red: '#B3412E' };
const KIND_LABEL = { baseline: '공부 전(기준)', after: '공부 중·후', breath: '호흡 후' };

// ===== DB (SQLite) =====
let dbPromise = null;
const getDb = () => {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync('studypulse.db');
      await db.execAsync(
        `CREATE TABLE IF NOT EXISTS sessions (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           subject TEXT NOT NULL,
           kind TEXT NOT NULL,
           ts TEXT NOT NULL,
           study_min INTEGER,
           hr REAL, rmssd REAL, sdnn REAL, sqi REAL,
           change_pct REAL
         );
         CREATE TABLE IF NOT EXISTS study (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           subject TEXT NOT NULL,
           topic TEXT NOT NULL,
           ts TEXT NOT NULL,
           secs INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS logs (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           ts TEXT, msg TEXT
         );`
      );
      return db;
    })();
  }
  return dbPromise;
};
const dbInsert = async (r) => {
  const db = await getDb();
  await db.runAsync(
    'INSERT INTO sessions (subject, kind, ts, study_min, hr, rmssd, sdnn, sqi, change_pct) VALUES (?,?,?,?,?,?,?,?,?)',
    [r.subject, r.kind, r.ts, r.study_min, r.hr, r.rmssd, r.sdnn, r.sqi, r.change_pct]
  );
};
const dbLatest = async (subject, kind) => {
  const db = await getDb();
  return db.getFirstAsync('SELECT * FROM sessions WHERE subject=? AND kind=? ORDER BY id DESC LIMIT 1', [subject, kind]);
};
const dbList = async (subject) => {
  const db = await getDb();
  return db.getAllAsync('SELECT * FROM sessions WHERE subject=? ORDER BY id DESC LIMIT 50', [subject]);
};
// 진단 로그: 앱이 재시작돼도 어느 단계까지 갔는지 확인할 수 있게 DB에 저장
const logEvent = async (msg) => {
  try {
    const db = await getDb();
    await db.runAsync('INSERT INTO logs (ts, msg) VALUES (?,?)', [new Date().toISOString(), String(msg).slice(0, 300)]);
  } catch (e) {}
};
const dbLogs = async () => {
  const db = await getDb();
  return db.getAllAsync('SELECT * FROM logs ORDER BY id DESC LIMIT 25');
};
const dbClear = async (subject) => {
  const db = await getDb();
  await db.runAsync('DELETE FROM sessions WHERE subject=?', [subject]);
  await db.runAsync('DELETE FROM study WHERE subject=?', [subject]);
};
// 공부 기록 (공부 탭): 종료할 때 한 건씩 저장
const dbStudyInsert = async (subject, topic, secs) => {
  const db = await getDb();
  await db.runAsync('INSERT INTO study (subject, topic, ts, secs) VALUES (?,?,?,?)', [subject, topic, new Date().toISOString(), secs]);
};
const dbStudyList = async (subject) => {
  const db = await getDb();
  return db.getAllAsync('SELECT * FROM study WHERE subject=? ORDER BY id DESC LIMIT 300', [subject]);
};
const dayKey = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
const fmtMin = (m) => { const v = Math.floor(m); const h = Math.floor(v / 60); return h > 0 ? `${h}시간 ${v % 60}분` : `${v}분`; };
// 내 휴식 타이밍: 기준 대비 컨디션이 떨어졌던(휴식 추천이 나온) 공부 시간들의 평균
const calcPersonal = (rows) => {
  const hit = (rows || []).filter((h) => h.kind === 'after' && h.study_min && h.change_pct !== null && h.change_pct !== undefined && h.change_pct <= -REST_DROP_PCT);
  if (hit.length === 0) return null;
  return { min: Math.max(10, Math.round(hit.reduce((a, h) => a + h.study_min, 0) / hit.length)), n: hit.length };
};
const TOPICS = ['전공', '과제', '어학', '시험', '기타'];

// ===== 호흡 가이드 =====
function Breathing({ onGoMeasure }) {
  const scale = useRef(new Animated.Value(0.6)).current;
  const stopRef = useRef(false);
  const [running, setRunning] = useState(false);
  const [label, setLabel] = useState('시작을 눌러 주세요');
  const [count, setCount] = useState(0);

  useEffect(() => () => { stopRef.current = true; }, []);

  const anim = (to, ms) =>
    new Promise((res) =>
      Animated.timing(scale, { toValue: to, duration: ms, easing: Easing.inOut(Easing.ease), useNativeDriver: true }).start(res)
    );

  const run = async () => {
    stopRef.current = false;
    setRunning(true);
    for (let i = 0; i < BREATH_CYCLES && !stopRef.current; i++) {
      setCount(i + 1);
      setLabel('들이쉬기 (4초)');
      await anim(1, 4000);
      if (stopRef.current) break;
      setLabel('내쉬기 (6초)');
      await anim(0.6, 6000);
    }
    setRunning(false);
    setLabel(stopRef.current ? '중단했어요' : '완료! 이제 호흡 후 측정을 해 보세요');
  };

  return (
    <View style={s.center}>
      <Text style={s.h2}>호흡 가이드</Text>
      <Text style={s.sub}>4초 들이쉬고 6초 내쉬기, 총 {BREATH_CYCLES}회</Text>
      <Animated.View style={[s.circle, { transform: [{ scale }] }]}>
        <Text style={s.circleText}>{label}</Text>
      </Animated.View>
      {running ? <Text style={s.sub}>{count} / {BREATH_CYCLES}회</Text> : null}
      {!running ? (
        <>
          <Btn title="시작" onPress={run} />
          <Btn title="호흡 후 측정하러 가기" ghost onPress={onGoMeasure} />
        </>
      ) : (
        <Btn title="중단" ghost onPress={() => { stopRef.current = true; }} />
      )}
    </View>
  );
}

// ===== 작은 컴포넌트 =====
const Btn = ({ title, onPress, ghost, disabled }) => (
  <TouchableOpacity
    style={[s.btn, ghost && s.btnGhost, disabled && { opacity: 0.4 }]}
    onPress={onPress}
    disabled={disabled}
  >
    <Text style={[s.btnText, ghost && { color: C.teal }]}>{title}</Text>
  </TouchableOpacity>
);

const Chip = ({ title, active, onPress }) => (
  <TouchableOpacity style={[s.chip, active && s.chipActive]} onPress={onPress}>
    <Text style={[s.chipText, active && { color: C.white }]}>{title}</Text>
  </TouchableOpacity>
);

// 파형 표시 (외부 라이브러리 없이 View로 그림)
function Wave({ data }) {
  if (!data || data.length < 2) return null;
  const N = 70, W = 300, H = 80, amp = H / 2 - 4;
  const bars = Array.from({ length: N }, (_, i) => data[Math.floor((i * data.length) / N)] || 0);
  return (
    <View style={{ width: W, height: H, backgroundColor: C.light, alignSelf: 'center' }}>
      {bars.map((v, i) => (
        <View
          key={i}
          style={{
            position: 'absolute', left: 4 + i * (W - 8) / N, width: 3,
            top: v >= 0 ? H / 2 - v * amp : H / 2,
            height: Math.max(1, Math.abs(v) * amp),
            backgroundColor: C.teal,
          }}
        />
      ))}
    </View>
  );
}

// 영상 업로드: 최신 Expo의 fetch는 {uri,name,type} 형태의 FormData를 지원하지 않아 XHR 사용
// (서버가 잠들어 있으면 첫 응답이 느릴 수 있어 대기 시간을 넉넉히 둠)
const uploadVideo = (uri, name, type, onProgress) =>
  new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('video', { uri, name, type });
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${SERVER_URL}/analyze`);
    xhr.timeout = 600000;
    xhr.upload.onprogress = (e) => {
      if (onProgress && e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      try { resolve(JSON.parse(xhr.responseText)); }
      catch (e) { reject(new Error(`서버 응답 오류(${xhr.status}): ${String(xhr.responseText).slice(0, 120)}`)); }
    };
    xhr.onerror = () => reject(new Error('네트워크 오류 (인터넷 연결 또는 서버 주소 확인)'));
    xhr.ontimeout = () => reject(new Error('서버 응답 시간 초과 (10분)'));
    xhr.send(form);
  });

// ===== 메인 앱 =====
export default function App() {
  const [tab, setTab] = useState('measure');          // measure | history | breath
  const [subject, setSubject] = useState('P01');      // 익명 참가자 코드
  const [kind, setKind] = useState('baseline');
  const [studyMin, setStudyMin] = useState('');
  const [phase, setPhase] = useState('idle');         // idle | recording | analyzing | done
  const [elapsed, setElapsed] = useState(0);
  const [result, setResult] = useState(null);
  const [history, setHistory] = useState([]);
  const [perm, requestPerm] = useCameraPermissions();
  const [micPerm, requestMic] = useMicrophonePermissions();
  const [statusText, setStatusText] = useState('');
  const [logs, setLogs] = useState([]);
  const [splash, setSplash] = useState(true);           // 시작 로고 화면
  const splashAnim = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(splashAnim, { toValue: 1, duration: 700, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
    const id = setTimeout(() => setSplash(false), 2000);
    return () => clearTimeout(id);
  }, [splashAnim]);
  const [torchOn, setTorchOn] = useState(false);      // 플래시(토치): 녹화 시작 후에 켠다
  const [studyStart, setStudyStart] = useState(null);   // 공부 타이머 시작 시각(ms)
  const [now, setNow] = useState(Date.now());
  const nextAlertRef = useRef(STUDY_ALERT_MIN);
  const alertMinRef = useRef(STUDY_ALERT_MIN);
  const [topic, setTopic] = useState('전공');
  const [studyRows, setStudyRows] = useState([]);
  const [personal, setPersonal] = useState(null);
  const studyElapsedMin = studyStart ? Math.floor((now - studyStart) / 60000) : 0;
  const studySecs = studyStart ? Math.max(0, Math.floor((now - studyStart) / 1000)) : 0;
  const camRef = useRef(null);
  const timerRef = useRef(null);
  const cancelRef = useRef(false);
  const startedRef = useRef(false);

  const loadHistory = useCallback(async () => {
    try { setHistory(await dbList(subject)); } catch (e) { Alert.alert('DB 오류', String(e)); }
  }, [subject]);

  const loadLogs = useCallback(async () => {
    try { setLogs(await dbLogs()); } catch (e) {}
  }, []);
  useEffect(() => { logEvent('앱 시작(또는 재시작)'); }, []);
  const loadStudy = useCallback(async () => {
    try {
      setStudyRows(await dbStudyList(subject));
      setPersonal(calcPersonal(await dbList(subject)));
    } catch (e) {}
  }, [subject]);
  useEffect(() => { if (tab === 'history') { loadHistory(); loadLogs(); } }, [tab, loadHistory, loadLogs]);
  useEffect(() => { if (tab === 'study') loadStudy(); }, [tab, loadStudy]);
  useEffect(() => () => clearInterval(timerRef.current), []);

  // 공부 타이머: 1초마다 갱신, 설정 간격마다 측정 알림
  useEffect(() => {
    if (!studyStart) return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [studyStart]);
  useEffect(() => {
    if (studyStart && studyElapsedMin >= nextAlertRef.current) {
      nextAlertRef.current += alertMinRef.current;
      Alert.alert('측정할 시간이에요', `공부 ${studyElapsedMin}분 경과. 측정 종류를 "공부 중·후"로 선택하고 1분 측정해 보세요.`);
    }
  }, [studyElapsedMin, studyStart]);
  const startStudy = async () => {
    let m = STUDY_ALERT_MIN;
    try { const p = calcPersonal(await dbList(subject)); if (p) m = p.min; } catch (e) {}   // 내 휴식 타이밍이 있으면 알림 간격에 사용
    alertMinRef.current = m;
    nextAlertRef.current = m;
    setNow(Date.now());
    setStudyStart(Date.now());
  };
  const resetStudy = () => { setStudyStart(null); nextAlertRef.current = alertMinRef.current; };
  const endStudy = async () => {
    if (!studyStart) return;
    const secs = Math.floor((Date.now() - studyStart) / 1000);
    if (secs >= 5) { try { await dbStudyInsert(subject, topic, secs); } catch (e) {} }
    resetStudy();
    loadStudy();
  };

  const checkServer = async () => {
    try {
      const r = await fetch(`${SERVER_URL}/health`);
      const j = await r.json();
      Alert.alert('서버 연결', j.status === 'ok' ? '연결 성공!' : '응답이 이상해요');
    } catch (e) {
      Alert.alert('서버 연결 실패', `${SERVER_URL}\n\nPC 서버 실행 여부, IP 주소, 같은 Wi-Fi인지 확인하세요.`);
    }
  };

  const begin = async () => {
    if (!perm || !perm.granted) {
      const r = await requestPerm();
      if (!r.granted) { Alert.alert('카메라 권한이 필요해요'); return; }
    }
    // 무음 촬영이지만 일부 환경에서 영상 녹화 시 마이크 권한을 요구하므로 미리 요청(거부해도 진행)
    if (micPerm && !micPerm.granted) { try { await requestMic(); } catch (e) {} }
    setResult(null);
    cancelRef.current = false;
    startedRef.current = false;
    setElapsed(0);
    setTorchOn(false);
    setPhase('recording');
  };

  const onCameraReady = async () => {
    if (startedRef.current) return;
    startedRef.current = true;
    await new Promise((r) => setTimeout(r, 700)); // 플래시 안정화
    timerRef.current = setInterval(() => setElapsed((e) => e + 1), 1000);
    try {
      logEvent(`녹화 시작 (${MEASURE_SEC}초, ${kind})`);
      const rec = camRef.current.recordAsync({ maxDuration: MEASURE_SEC, mute: true, videoQuality: '480p' });
      // 녹화 시작 직후에 토치를 켜야 iOS에서 꺼지지 않음 (서버는 초반 5초를 분석에서 제외)
      setTimeout(() => setTorchOn(true), 800);
      const video = await rec;
      logEvent(`녹화 완료: ${video && video.uri ? String(video.uri).slice(-40) : '없음'}`);
      clearInterval(timerRef.current);
      setTorchOn(false);
      if (cancelRef.current) { setPhase('idle'); return; }
      await analyze(video.uri);
    } catch (e) {
      clearInterval(timerRef.current);
      setPhase('idle');
      logEvent(`촬영 오류: ${e}`);
      Alert.alert('촬영 오류', String(e));
    }
  };

  const cancel = () => {
    cancelRef.current = true;
    try { camRef.current && camRef.current.stopRecording(); } catch (e) {}
    clearInterval(timerRef.current);
    setTorchOn(false);
    setPhase('idle');
  };

  const analyze = async (uri) => {
    setPhase('analyzing');
    setStatusText('업로드 준비 중...');
    logEvent('분석 시작(업로드 준비)');
    try {
      if (USE_MOCK) {
        // 데모 모드: 서버 호출 없이 가짜 값 생성 (UI·DB·휴식 추천 흐름 테스트용)
        await new Promise((r) => setTimeout(r, 800));
        const rnd = (a, b) => Math.round((a + Math.random() * (b - a)) * 10) / 10;
        const mock = {
          ok: true, good: true, sqi: 0.9, beats: 55,
          hr: rnd(68, 82),
          rmssd: kind === 'baseline' ? rnd(42, 55) : kind === 'after' ? rnd(30, 42) : rnd(45, 58),
          sdnn: rnd(40, 60),
          waveform: Array.from({ length: 150 }, (_, i) => Math.sin(i / 3.2) * 0.8 + (Math.random() - 0.5) * 0.1),
        };
        const refM = kind === 'after' ? await dbLatest(subject, 'baseline')
          : kind === 'breath' ? await dbLatest(subject, 'after') : null;
        const chM = refM && refM.rmssd ? ((mock.rmssd - refM.rmssd) / refM.rmssd) * 100 : null;
        await dbInsert({
          subject, kind, ts: new Date().toISOString(),
          study_min: studyMin ? parseInt(studyMin, 10) : (kind === 'after' && studyStart ? studyElapsedMin : null),
          hr: mock.hr, rmssd: mock.rmssd, sdnn: mock.sdnn, sqi: mock.sqi, change_pct: chM,
        });
        setResult({ ...mock, change: chM, ref: refM, saved: true });
        if (kind === 'baseline' && !studyStart) startStudy();
        setPhase('done');
        return;
      }
      const ext = (uri.split('.').pop() || 'mov').toLowerCase();
      let lastBucket = -1;
      const data = await uploadVideo(uri, `ppg.${ext}`, ext === 'mp4' ? 'video/mp4' : 'video/quicktime', (pct) => {
        setStatusText(pct >= 100 ? '서버가 분석 중... (무료 서버라 1~3분 걸릴 수 있어요)' : `영상 업로드 ${pct}%`);
        const b = Math.floor(pct / 25);
        if (b !== lastBucket) { lastBucket = b; logEvent(`업로드 ${pct}%`); }
      });
      logEvent(`서버 응답: ok=${data.ok} good=${data.good} sqi=${data.sqi} ${data.reason || ''} ${data.timing ? JSON.stringify(data.timing) : ''}`);
      if (!data.ok) { setResult({ error: data.reason }); setPhase('done'); return; }
      if (!data.good) {
        setResult({ ...data, poor: true });
        setPhase('done');
        return;
      }
      // 비교 기준: 공부 후 -> 공부 전(기준), 호흡 후 -> 직전 공부 후
      const ref = kind === 'after' ? await dbLatest(subject, 'baseline')
        : kind === 'breath' ? await dbLatest(subject, 'after') : null;
      const change = ref && ref.rmssd ? ((data.rmssd - ref.rmssd) / ref.rmssd) * 100 : null;
      await dbInsert({
        subject, kind, ts: new Date().toISOString(),
        study_min: studyMin ? parseInt(studyMin, 10) : (kind === 'after' && studyStart ? studyElapsedMin : null),
        hr: data.hr, rmssd: data.rmssd, sdnn: data.sdnn, sqi: data.sqi, change_pct: change,
      });
      setResult({ ...data, change, ref, saved: true });
      if (kind === 'baseline' && !studyStart) startStudy();
      setPhase('done');
    } catch (e) {
      logEvent(`통신 실패: ${e}`);
      setResult({ error: `서버 통신 실패: ${e}\n서버 주소(${SERVER_URL})를 확인하세요.` });
      setPhase('done');
    }
  };

  // ----- 화면: 촬영 중 -----
  if (phase === 'recording') {
    return (
      <View style={s.recWrap}>
        <CameraView
          ref={camRef}
          style={s.camera}
          facing="back"
          mode="video"
          enableTorch={torchOn}
          onCameraReady={onCameraReady}
        />
        {/* 성공 기준 안내: 손가락이 렌즈에 붙으면 화면 전체가 붉고 어둡게 보인다 */}
        <View pointerEvents="none" style={s.fingerOverlay}>
          <Text style={s.goalText}>목표: 화면 전체가 붉고 어둡게</Text>
        </View>
        <View style={s.recPanel}>
          <Text style={s.recTitle}>손가락 끝을 카메라 렌즈에 살짝 붙이세요</Text>
          <Text style={s.recSub}>렌즈 두 개와 플래시를 한꺼번에 덮고, 위 화면이 붉게 변하면 성공이에요. 손과 팔은 고정하세요</Text>
          <Text style={s.recTime}>{elapsed} / {MEASURE_SEC}초</Text>
          <View style={s.barBg}><View style={[s.barFill, { width: `${Math.min(100, (elapsed / MEASURE_SEC) * 100)}%` }]} /></View>
          <Btn title={torchOn ? '플래시 끄기' : '플래시 켜기'} ghost onPress={() => setTorchOn((v) => !v)} />
          <Btn title="취소" ghost onPress={cancel} />
        </View>
      </View>
    );
  }

  // ----- 결과 카드 -----
  const renderResult = () => {
    if (phase === 'analyzing') {
      return <View style={s.center}><ActivityIndicator size="large" color={C.teal} /><Text style={s.sub}>{statusText || '서버에서 분석 중...'}</Text></View>;
    }
    if (!result) return null;
    if (result.error) return <View style={s.card}><Text style={[s.h3, { color: C.red }]}>측정 실패</Text><Text style={s.body}>{result.error}</Text></View>;
    if (result.poor) {
      return (
        <View style={s.card}>
          <Text style={[s.h3, { color: C.red }]}>신호 품질이 낮아요 (SQI {result.sqi})</Text>
          <Text style={s.body}>저장하지 않았어요. 아래 힌트를 확인하고 다시 측정해 주세요.</Text>
          {result.saturated > 0.3 ? <Text style={s.hint}>• 화면이 너무 밝게 포화됐어요. 손가락을 플래시에서 살짝 띄워 보세요.</Text> : null}
          {result.spec_conc < 0.4 ? <Text style={s.hint}>• 맥박 리듬이 일정하게 잡히지 않아요. 손과 팔을 책상에 고정하세요.</Text> : null}
          {result.valid_ratio < 0.7 ? <Text style={s.hint}>• 유효한 박동이 적어요. 세게 누르지 말고 가볍게 덮어 주세요.</Text> : null}
          <Text style={s.caption}>유효비율 {result.valid_ratio} · 스펙트럼집중 {result.spec_conc} · 포화 {result.saturated}</Text>
        </View>
      );
    }
    const restRec = kind === 'after' && result.change !== null && result.change <= -REST_DROP_PCT;
    // 한눈에 보이는 요약 문장
    let sumText = null; let sumColor = C.teal;
    if (kind === 'baseline') {
      sumText = '기준값이 저장됐어요. 이제 공부를 시작하세요!';
    } else if (result.change !== null && result.ref) {
      const pct = Math.abs(result.change).toFixed(0);
      if (kind === 'after') {
        if (restRec) { sumText = `기준보다 ${pct}% 낮아요. 쉬어갈 때예요`; sumColor = C.red; }
        else if (result.change < 0) { sumText = `기준보다 ${pct}% 낮지만 아직 괜찮아요`; }
        else { sumText = '기준 이상이에요. 컨디션 좋아요'; }
      } else if (kind === 'breath') {
        sumText = result.change >= 0 ? `호흡 후 ${pct}% 회복했어요` : `호흡 후에도 ${pct}% 낮아요. 조금 더 쉬어요`;
        if (result.change < 0) sumColor = C.red;
      }
    }
    return (
      <View style={s.card}>
        {sumText ? <Text style={[s.sumText, { color: sumColor }]}>{sumText}</Text> : null}
        <Wave data={result.waveform} />
        <View style={s.row}>
          <Stat label="심박수" value={`${result.hr}`} unit="bpm" />
          <Stat label="RMSSD" value={`${result.rmssd}`} unit="ms" />
          <Stat label="SDNN" value={`${result.sdnn}`} unit="ms" />
        </View>
        <Text style={s.caption}>신호 품질 SQI {result.sqi} · 유효 박동 {result.beats}개 · 저장됨</Text>
        {result.valid_ratio !== undefined ? (
          <Text style={s.caption}>유효비율 {result.valid_ratio} · 스펙트럼집중 {result.spec_conc} · 포화 {result.saturated}</Text>
        ) : null}
        {result.change !== null && result.ref ? (
          <View style={{ marginTop: 12 }}>
            <Text style={s.body}>
              {kind === 'after' ? '공부 전 기준' : '직전 공부 후'} RMSSD {result.ref.rmssd}ms 대비{' '}
              <Text style={{ fontWeight: '700' }}>{result.change >= 0 ? '+' : ''}{result.change.toFixed(0)}%</Text>
            </Text>
            {kind === 'after' ? (
              <Text style={[s.h3, { color: restRec ? C.red : C.teal, marginTop: 8 }]}>
                {restRec ? '휴식 추천: 잠깐 쉬면서 호흡 가이드를 해 보세요' : '컨디션 유지 중이에요'}
              </Text>
            ) : null}
          </View>
        ) : kind !== 'baseline' ? (
          <Text style={[s.caption, { marginTop: 10 }]}>비교할 {kind === 'after' ? '기준(공부 전)' : '공부 후'} 측정이 아직 없어요.</Text>
        ) : null}
      </View>
    );
  };

  // ----- 화면: 탭 -----
  return (
    <View style={s.root}>
      {splash ? (
        <View style={s.splash}>
          <Animated.View style={{ opacity: splashAnim, transform: [{ scale: splashAnim.interpolate({ inputRange: [0, 1], outputRange: [0.7, 1] }) }], alignItems: 'center' }}>
            <Logo size={110} />
            <Text style={s.splashTitle}>StudyPulse</Text>
            <Text style={s.splashSub}>공부 컨디션을 맥박으로 읽는 휴식 알림 앱</Text>
          </Animated.View>
          <Text style={s.splashFoot}>휴먼바이오융합전공 · 디지털헬스케어플랫폼</Text>
        </View>
      ) : null}
      <View style={s.header}>
        <Logo size={38} />
        <View style={{ marginLeft: 10 }}>
          <Text style={s.title}>StudyPulse</Text>
          <Text style={s.tagline}>공부 컨디션을 맥박으로 읽는 휴식 알림</Text>
        </View>
      </View>
      {USE_MOCK ? <Text style={s.mockBanner}>데모 모드: 가짜 수치입니다 (실제 측정 아님)</Text> : null}
      <View style={s.tabs}>
        {[['measure', '측정'], ['study', '공부'], ['history', '기록'], ['breath', '호흡']].map(([k, t]) => (
          <Chip key={k} title={t} active={tab === k} onPress={() => setTab(k)} />
        ))}
      </View>

      {tab === 'measure' && (
        <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
          <Text style={s.label}>참가자 코드 (익명)</Text>
          <TextInput style={s.input} value={subject} onChangeText={setSubject} autoCapitalize="characters" />
          <Text style={s.label}>측정 종류</Text>
          <View style={s.row}>
            {Object.keys(KIND_LABEL).map((k) => (
              <Chip key={k} title={KIND_LABEL[k]} active={kind === k} onPress={() => setKind(k)} />
            ))}
          </View>
          <View style={s.timerBox}>
            <Text style={s.h3}>{studyStart ? `공부 중 · ${studyElapsedMin}분 경과` : '공부 타이머 꺼짐'}</Text>
            <Text style={s.caption}>{studyStart ? `${alertMinRef.current}분마다 측정 알림 (앱이 켜져 있을 때)` : '기준 측정을 저장하면 자동으로 시작돼요'}</Text>
            <View style={s.row}>
              {!studyStart ? <Chip title="공부 시작" onPress={startStudy} /> : <Chip title="타이머 초기화" onPress={resetStudy} />}
            </View>
          </View>
          {kind === 'after' && (
            <>
              <Text style={s.label}>공부한 시간 (분) — 비우면 타이머 값 사용</Text>
              <TextInput style={s.input} value={studyMin} onChangeText={setStudyMin} keyboardType="number-pad" placeholder={studyStart ? `자동: ${studyElapsedMin}분` : '예: 100'} />
            </>
          )}
          <View style={[s.guideBox, { flexDirection: 'row', alignItems: 'center' }]}>
            <View style={{ flex: 1, paddingRight: 8 }}>
              <Text style={s.guideTitle}>잘 재는 방법</Text>
              <Text style={s.guideLine}>1. 손가락 끝으로 카메라와 플래시를 함께 덮어요</Text>
              <Text style={s.guideLine}>2. 세게 누르지 말고 가볍게 대요</Text>
              <Text style={s.guideLine}>3. 팔꿈치를 책상에 받치고 {MEASURE_SEC}초간 가만히 있어요</Text>
            </View>
            <FingerGuide />
          </View>
          <Btn title={`측정 시작 (${MEASURE_SEC}초)`} onPress={begin} disabled={phase === 'analyzing'} />
          <Btn title="서버 연결 확인" ghost onPress={checkServer} />
          {renderResult()}
        </ScrollView>
      )}

      {tab === 'study' && (() => {
        const todayK = dayKey(new Date());
        const todaySecs = studyRows.filter((r) => dayKey(new Date(r.ts)) === todayK).reduce((a, r) => a + r.secs, 0) + studySecs;
        const days = Array.from({ length: 7 }, (_, i) => {
          const d = new Date(); d.setDate(d.getDate() - (6 - i));
          const k = dayKey(d);
          const secs = studyRows.filter((r) => dayKey(new Date(r.ts)) === k).reduce((a, r) => a + r.secs, 0) + (i === 6 ? studySecs : 0);
          return { label: `${d.getMonth() + 1}/${d.getDate()}`, min: secs / 60 };
        });
        const maxMin = Math.max(30, ...days.map((d) => d.min));
        const byTopic = TOPICS.map((tp) => ({ tp, min: studyRows.filter((r) => r.topic === tp && dayKey(new Date(r.ts)) === todayK).reduce((a, r) => a + r.secs, 0) / 60 + (studyStart && tp === topic ? studySecs / 60 : 0) })).filter((x) => x.min > 0);
        const mm = String(Math.floor(studySecs / 60)).padStart(2, '0');
        const ss = String(studySecs % 60).padStart(2, '0');
        return (
          <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
            <View style={s.studyHero}>
              <Text style={s.studyHeroLabel}>오늘 공부한 시간</Text>
              <Text style={s.studyHeroVal}>{fmtMin(todaySecs / 60)}</Text>
            </View>
            <Text style={s.label}>무엇을 공부하나요?</Text>
            <View style={[s.row, { flexWrap: 'wrap' }]}>
              {TOPICS.map((tp) => <Chip key={tp} title={tp} active={topic === tp} onPress={() => setTopic(tp)} />)}
            </View>
            <View style={s.studyTimerBox}>
              <Text style={s.studyTimer}>{mm}:{ss}</Text>
              <Text style={s.caption}>{studyStart ? `${topic} 공부 중 · ${alertMinRef.current}분마다 측정 알림` : '시작을 누르면 공부 타이머가 돌아가요'}</Text>
            </View>
            {!studyStart ? <Btn title="공부 시작" onPress={startStudy} /> : <Btn title="공부 종료·저장" onPress={endStudy} />}
            <View style={s.guideBox}>
              <Text style={s.guideTitle}>내 휴식 타이밍</Text>
              {personal ? (
                <Text style={s.guideLine}>측정 {personal.n}회 기준, 나는 공부 약 {personal.min}분 뒤부터 컨디션이 떨어졌어요. 다음 공부부터 {personal.min}분마다 알려드려요.</Text>
              ) : (
                <Text style={s.guideLine}>"공부 중·후" 측정에서 휴식 추천이 쌓이면 내가 몇 분 뒤에 지치는지 알려드려요. 지금은 기본 {STUDY_ALERT_MIN}분마다 알려요.</Text>
              )}
            </View>
            <View style={s.trendBox}>
              <Text style={s.guideTitle}>최근 7일 공부 시간 (분)</Text>
              <View style={{ flexDirection: 'row', alignItems: 'flex-end', height: 150, marginTop: 6 }}>
                {days.map((d, i) => (
                  <View key={i} style={{ flex: 1, alignItems: 'center', justifyContent: 'flex-end' }}>
                    <Text style={s.trendVal}>{Math.round(d.min)}</Text>
                    <View style={{ width: '60%', height: Math.max(3, (d.min / maxMin) * 100), backgroundColor: i === 6 ? C.teal : '#9DB8C0', borderRadius: 4 }} />
                    <Text style={[s.trendVal, { marginTop: 4 }]}>{d.label}</Text>
                  </View>
                ))}
              </View>
            </View>
            {byTopic.length > 0 ? (
              <View style={s.trendBox}>
                <Text style={s.guideTitle}>오늘 과목별</Text>
                {byTopic.map((x) => (
                  <View key={x.tp} style={{ flexDirection: 'row', alignItems: 'center', marginTop: 6 }}>
                    <Text style={[s.guideLine, { width: 46 }]}>{x.tp}</Text>
                    <View style={{ height: 10, borderRadius: 5, backgroundColor: C.teal, width: `${Math.max(4, (x.min / Math.max(...byTopic.map((y) => y.min))) * 60)}%` }} />
                    <Text style={[s.caption, { marginLeft: 8 }]}>{fmtMin(x.min)}</Text>
                  </View>
                ))}
              </View>
            ) : null}
          </ScrollView>
        );
      })()}

      {tab === 'history' && (
        <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
          <Text style={s.label}>{subject} 측정 기록 (최근 50개)</Text>
          {history.length === 0 ? <Text style={s.sub}>아직 기록이 없어요.</Text> : null}
          <TrendChart items={history} />
          {history.map((h) => (
            <View key={h.id} style={s.hrow}>
              <View style={{ flex: 1 }}>
                <Text style={s.h3}>{KIND_LABEL[h.kind] || h.kind}</Text>
                <Text style={s.caption}>{new Date(h.ts).toLocaleString('ko-KR')}{h.study_min ? ` · 공부 ${h.study_min}분` : ''}</Text>
              </View>
              <View style={{ alignItems: 'flex-end' }}>
                <Text style={s.body}>HR {h.hr} · RMSSD {h.rmssd}</Text>
                {h.change_pct !== null && h.change_pct !== undefined ? (
                  <Text style={s.caption}>{h.change_pct >= 0 ? '+' : ''}{Number(h.change_pct).toFixed(0)}%</Text>
                ) : null}
              </View>
            </View>
          ))}
          <Btn title="새로고침" ghost onPress={loadHistory} />
          <Btn
            title="이 참가자 기록 삭제"
            ghost
            onPress={() => Alert.alert('삭제할까요?', `${subject}의 기록이 모두 지워져요.`, [
              { text: '취소', style: 'cancel' },
              { text: '삭제', style: 'destructive', onPress: async () => { await dbClear(subject); loadHistory(); } },
            ])}
          />
          <Text style={s.label}>진단 로그 (최근 25개, 위가 최신)</Text>
          {logs.length === 0 ? <Text style={s.caption}>로그 없음</Text> : null}
          {logs.map((l) => (
            <Text key={l.id} style={s.caption}>{new Date(l.ts).toLocaleTimeString('ko-KR')}  {l.msg}</Text>
          ))}
        </ScrollView>
      )}

      {tab === 'breath' && <Breathing onGoMeasure={() => { setKind('breath'); setTab('measure'); }} />}
    </View>
  );
}

// 폰 뒷면과 손가락 위치 그림 (카메라 렌즈와 플래시를 손가락이 함께 덮는 모습)
const FingerGuide = () => (
  <View style={{ width: 86, height: 130 }}>
    <View style={{ position: 'absolute', left: 8, top: 0, width: 70, height: 130, borderRadius: 14, backgroundColor: '#C9D3E0', borderWidth: 2, borderColor: C.navy }} />
    <View style={{ position: 'absolute', left: 14, top: 8, width: 38, height: 38, borderRadius: 10, backgroundColor: '#3B4560' }} />
    <View style={{ position: 'absolute', left: 18, top: 12, width: 14, height: 14, borderRadius: 7, backgroundColor: '#11151F', borderWidth: 2, borderColor: '#8A93A6' }} />
    <View style={{ position: 'absolute', left: 18, top: 29, width: 14, height: 14, borderRadius: 7, backgroundColor: '#11151F', borderWidth: 2, borderColor: '#8A93A6' }} />
    <View style={{ position: 'absolute', left: 38, top: 18, width: 9, height: 9, borderRadius: 5, backgroundColor: '#FFE9A8' }} />
    <View style={{ position: 'absolute', left: 6, top: 2, width: 50, height: 52, borderRadius: 26, backgroundColor: '#F2C9A5', opacity: 0.8, borderWidth: 2, borderColor: '#D9A67C', alignItems: 'center', justifyContent: 'center' }}>
      <Text style={{ fontSize: 10, fontWeight: '800', color: '#7A4B24' }}>손가락</Text>
    </View>
  </View>
);

// RMSSD 변화 그래프 (오래된 것 -> 최신 순, 최대 10개). 막대 색: 기준=회색, 공부 후=주황, 호흡 후=청록
const KIND_COLOR = { baseline: '#8A93A6', after: '#E08A2E', breath: '#2A7F8E' };
const TrendChart = ({ items }) => {
  const pts = (items || []).filter((h) => h.rmssd).slice(0, 10).reverse();
  if (pts.length < 2) return null;
  const max = Math.max(...pts.map((h) => h.rmssd));
  const H = 110;
  return (
    <View style={s.trendBox}>
      <Text style={s.guideTitle}>RMSSD 변화 (ms)</Text>
      <View style={{ flexDirection: 'row', alignItems: 'flex-end', height: H + 34, marginTop: 6 }}>
        {pts.map((h) => (
          <View key={h.id} style={{ flex: 1, alignItems: 'center', justifyContent: 'flex-end' }}>
            <Text style={s.trendVal}>{Math.round(h.rmssd)}</Text>
            <View style={{ width: '60%', height: Math.max(4, (h.rmssd / max) * H), backgroundColor: KIND_COLOR[h.kind] || C.teal, borderRadius: 4 }} />
          </View>
        ))}
      </View>
      <View style={{ flexDirection: 'row', gap: 12, marginTop: 8 }}>
        <Text style={[s.caption, { color: KIND_COLOR.baseline }]}>■ 공부 전</Text>
        <Text style={[s.caption, { color: KIND_COLOR.after }]}>■ 공부 중·후</Text>
        <Text style={[s.caption, { color: KIND_COLOR.breath }]}>■ 호흡 후</Text>
      </View>
    </View>
  );
};

// 앱 로고: 청록 둥근 사각형 안에 맥박(파형) 막대
const Logo = ({ size = 40 }) => {
  const hs = [0.3, 0.55, 1, 0.45, 0.75, 0.35];
  const inner = size * 0.56;
  return (
    <View style={{ width: size, height: size, borderRadius: size * 0.26, backgroundColor: C.teal, alignItems: 'center', justifyContent: 'center' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', height: inner, gap: Math.max(2, size * 0.04) }}>
        {hs.map((h, i) => (
          <View key={i} style={{ width: Math.max(3, size * 0.07), height: inner * h, borderRadius: size * 0.04, backgroundColor: '#FFFFFF' }} />
        ))}
      </View>
    </View>
  );
};

const Stat = ({ label, value, unit }) => (
  <View style={{ alignItems: 'center', flex: 1 }}>
    <Text style={s.caption}>{label}</Text>
    <Text style={s.big}>{value}</Text>
    <Text style={s.caption}>{unit}</Text>
  </View>
);

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.white, paddingTop: 56, paddingHorizontal: 20 },
  header: { flexDirection: 'row', alignItems: 'center', marginBottom: 12 },
  title: { fontSize: 24, fontWeight: '800', color: C.navy },
  tagline: { fontSize: 12, color: '#6B7A90', marginTop: 1 },
  splash: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: C.navy, alignItems: 'center', justifyContent: 'center', zIndex: 100 },
  splashTitle: { color: '#FFFFFF', fontSize: 34, fontWeight: '800', marginTop: 22 },
  splashSub: { color: '#8FA3BF', fontSize: 14, marginTop: 8 },
  splashFoot: { position: 'absolute', bottom: 44, color: '#5F7391', fontSize: 12 },
  tabs: { flexDirection: 'row', gap: 8, marginBottom: 12 },
  studyHero: { backgroundColor: C.navy, borderRadius: 14, padding: 18, alignItems: 'center' },
  studyHeroLabel: { color: '#8FA3BF', fontSize: 13, fontWeight: '700' },
  studyHeroVal: { color: C.white, fontSize: 34, fontWeight: '800', marginTop: 4 },
  studyTimerBox: { alignItems: 'center', paddingVertical: 14 },
  studyTimer: { fontSize: 52, fontWeight: '800', color: C.navy },
  sumText: { fontSize: 20, fontWeight: '800', marginBottom: 10 },
  guideBox: { backgroundColor: '#EAF4F6', borderRadius: 10, padding: 12, marginTop: 14 },
  guideTitle: { fontSize: 14, fontWeight: '800', color: C.navy, marginBottom: 4 },
  guideLine: { fontSize: 13, color: C.navy, lineHeight: 20 },
  trendBox: { backgroundColor: C.light, borderRadius: 10, padding: 12, marginTop: 10 },
  trendVal: { fontSize: 11, color: C.navy, marginBottom: 2 },
  mockBanner: { backgroundColor: '#FDECEA', color: '#B3412E', fontWeight: '700', fontSize: 13, padding: 8, borderRadius: 6, marginBottom: 10, overflow: 'hidden' },
  row: { flexDirection: 'row', gap: 8, marginVertical: 8, alignItems: 'center' },
  center: { alignItems: 'center', paddingVertical: 20, gap: 12 },
  label: { fontSize: 14, fontWeight: '700', color: C.teal, marginTop: 14 },
  input: { backgroundColor: C.light, borderRadius: 8, padding: 12, fontSize: 16, color: C.navy, marginTop: 6 },
  chip: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: 20, backgroundColor: C.light },
  chipActive: { backgroundColor: C.teal },
  chipText: { color: C.navy, fontWeight: '600' },
  btn: { backgroundColor: C.teal, borderRadius: 10, paddingVertical: 14, alignItems: 'center', marginTop: 12, minWidth: 200 },
  btnGhost: { backgroundColor: C.white, borderWidth: 1.5, borderColor: C.teal },
  btnText: { color: C.white, fontSize: 16, fontWeight: '700' },
  card: { backgroundColor: C.light, borderRadius: 12, padding: 16, marginTop: 18 },
  h2: { fontSize: 22, fontWeight: '800', color: C.navy },
  h3: { fontSize: 16, fontWeight: '700', color: C.navy },
  sub: { fontSize: 14, color: C.gray },
  body: { fontSize: 15, color: C.navy },
  caption: { fontSize: 12, color: C.gray, marginTop: 2 },
  hint: { fontSize: 14, color: C.navy, marginTop: 6 },
  timerBox: { backgroundColor: C.light, borderRadius: 10, padding: 12, marginTop: 14 },
  big: { fontSize: 30, fontWeight: '800', color: C.teal },
  circle: { width: 220, height: 220, borderRadius: 110, backgroundColor: C.teal, alignItems: 'center', justifyContent: 'center', marginVertical: 24 },
  circleText: { color: C.white, fontSize: 16, fontWeight: '700', textAlign: 'center', paddingHorizontal: 20 },
  hrow: { flexDirection: 'row', paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: C.light },
  recWrap: { flex: 1, backgroundColor: C.navy },
  camera: { height: 200, marginTop: 56, marginHorizontal: 20, borderRadius: 12, overflow: 'hidden' },
  recPanel: { padding: 24, alignItems: 'center', gap: 10 },
  recTitle: { color: C.white, fontSize: 17, fontWeight: '800', textAlign: 'center' },
  recSub: { color: '#8FA3BF', fontSize: 13, textAlign: 'center' },
  fingerOverlay: { position: 'absolute', top: 56, left: 20, right: 20, height: 200, justifyContent: 'flex-end', alignItems: 'center', paddingBottom: 10, zIndex: 5 },
  goalText: { color: '#FFD166', fontSize: 14, fontWeight: '800', backgroundColor: 'rgba(0,0,0,0.45)', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8, overflow: 'hidden' },
  recTime: { color: C.white, fontSize: 40, fontWeight: '800', marginTop: 12 },
  barBg: { width: '100%', height: 8, backgroundColor: '#33415f', borderRadius: 4, overflow: 'hidden' },
  barFill: { height: 8, backgroundColor: C.teal },
});
