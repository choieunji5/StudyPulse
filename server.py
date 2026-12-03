"""PPG 분석 서버: 앱에서 보낸 손가락 영상(.mov/.mp4)을 받아 HR, RMSSD, SDNN, 품질(SQI)을 계산한다."""
import os
import tempfile
import time

import cv2
import numpy as np
from flask import Flask, jsonify, request
from scipy.interpolate import CubicSpline
from scipy.signal import butter, detrend, filtfilt, find_peaks, medfilt, welch

app = Flask(__name__)
LAST = {}   # 디버그용: 마지막 측정의 원신호(빨강 평균)와 결과 (/debug/last)

FS = 30.0          # 균일 재샘플링 주파수(Hz)
SKIP_SEC = 5       # 촬영 초반(노출 안정화) 제외
MIN_SEC = 20       # 분석에 필요한 최소 길이
FS_UP = 250.0      # 피크 위치 보정용 보간 주파수
SQI_MIN = 0.6      # 이 값 미만이면 재측정 요청


def extract_red(path):
    """영상 각 프레임 중앙부의 빨강 채널 평균과 시각(초)을 반환."""
    cap = cv2.VideoCapture(path)
    vals, ts = [], []
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        h, w = frame.shape[:2]
        roi = frame[h // 4: 3 * h // 4, w // 4: 3 * w // 4]
        vals.append(float(roi[:, :, 2].mean()))  # OpenCV는 BGR → 인덱스 2가 빨강
        ts.append(cap.get(cv2.CAP_PROP_POS_MSEC) / 1000.0)
    fps = cap.get(cv2.CAP_PROP_FPS) or FS
    cap.release()
    vals, ts = np.array(vals), np.array(ts)
    # 타임스탬프가 비정상이면 fps로 대체
    if len(ts) < 2 or np.any(np.diff(ts) <= 0):
        ts = np.arange(len(vals)) / fps
    return vals, ts


def analyze_video(path):
    raw, ts = extract_red(path)
    if len(raw):
        LAST.clear()
        LAST["raw"] = [round(float(v), 2) for v in raw]
        LAST["ts"] = [round(float(t), 4) for t in ts]
    if len(raw) == 0:
        return {"ok": False, "reason": "영상을 읽지 못했어요(코덱 문제 가능). 다시 촬영해 주세요."}
    if len(raw) < FS * (SKIP_SEC + MIN_SEC):
        return {"ok": False, "reason": "영상이 너무 짧아요. 최소 30초 이상 측정해 주세요."}
    if raw.mean() < 60:
        return {"ok": False, "reason": "손가락이 카메라와 플래시를 덮지 못한 것 같아요."}
    saturated = float((raw > 250).mean())

    # 균일 시간축으로 재샘플링 후 초반 제외
    t = np.arange(ts[0], ts[-1], 1 / FS)
    sig = np.interp(t, ts, raw)[int(SKIP_SEC * FS):]

    b, a = butter(3, [0.7, 3.5], btype="band", fs=FS)
    f = filtfilt(b, a, detrend(sig))

    # 스펙트럼 집중도(신호가 한 주파수에 모여 있을수록 깨끗한 맥파)
    freqs, pxx = welch(f, fs=FS, nperseg=min(len(f), int(FS * 15)))
    band = (freqs >= 0.7) & (freqs <= 3.5)
    dom = freqs[band][np.argmax(pxx[band])]
    near = band & (np.abs(freqs - dom) <= 0.2)
    spec_conc = float(pxx[near].sum() / pxx[band].sum())

    # 3차 스플라인으로 보간(30fps의 낮은 시간 해상도 보정) 후 피크 검출
    tt = np.arange(len(f)) / FS
    tu = np.arange(0, tt[-1], 1 / FS_UP)
    fu = CubicSpline(tt, f)(tu)
    peaks, _ = find_peaks(fu, distance=int(0.4 * FS_UP), prominence=0.3 * np.std(fu))
    if len(peaks) < 10:
        return {"ok": False, "reason": "맥박 피크를 충분히 찾지 못했어요. 다시 측정해 주세요."}

    ibi = np.diff(peaks) / FS_UP * 1000.0                      # ms
    med = medfilt(ibi, 5)
    valid = (ibi > 300) & (ibi < 1500) & (np.abs(ibi - med) < 0.2 * med)
    if valid.sum() < 8:
        return {"ok": False, "reason": "유효한 박동 간격이 부족해요. 다시 측정해 주세요."}

    good = ibi[valid]
    pair = valid[:-1] & valid[1:]                              # 연속으로 유효한 쌍만 차분
    d = np.diff(ibi)[pair]
    hr = 60000.0 / good.mean()
    rmssd = float(np.sqrt(np.mean(d ** 2))) if len(d) else float("nan")
    sdnn = float(np.std(good, ddof=1))
    valid_ratio = float(valid.mean())
    sqi = 0.5 * valid_ratio + 0.5 * min(1.0, spec_conc * 1.5)
    # 안정 시 HRV로는 비현실적인 변동(잡음으로 피크가 흔들린 신호)이면 감점
    if rmssd / good.mean() > 0.15 or sdnn / good.mean() > 0.15:
        sqi *= 0.7
    sqi = round(sqi, 3)
    if saturated > 0.3:
        sqi = round(sqi * 0.7, 3)

    wf = f[: int(FS * 10)]
    wf = (wf / (np.abs(wf).max() + 1e-9))[::2]                 # 10초, 약 150점
    return {
        "ok": True, "hr": round(float(hr), 1), "rmssd": round(rmssd, 1), "sdnn": round(sdnn, 1),
        "sqi": sqi, "beats": int(valid.sum()), "valid_ratio": round(valid_ratio, 3),
        "spec_conc": round(spec_conc, 3), "saturated": round(saturated, 3),
        "frames": int(len(raw)), "dur_s": round(float(ts[-1] - ts[0]), 1),
        "fps_est": round(len(raw) / max(float(ts[-1] - ts[0]), 1e-6), 1), "n_peaks": int(len(peaks)),
        "good": sqi >= SQI_MIN, "waveform": [round(float(v), 3) for v in wf],
    }


@app.get("/health")
def health():
    return jsonify({"status": "ok"})


@app.get("/debug/last")
def debug_last():
    """마지막 측정의 신호를 JSON으로 반환 (알고리즘 튜닝용, 제출 후 삭제 권장)"""
    return jsonify(LAST)


@app.post("/analyze")
def analyze():
    t0 = time.time()
    if "video" not in request.files:
        return jsonify({"ok": False, "reason": "영상 파일이 없어요."}), 400
    up = request.files["video"]
    suffix = os.path.splitext(up.filename or "")[1] or ".mov"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        up.save(tmp.name)
        path = tmp.name
    t1 = time.time()
    size_mb = os.path.getsize(path) / 1e6
    try:
        res = analyze_video(path)
        t2 = time.time()
        LAST["result"] = {k: v for k, v in res.items() if k != "waveform"}
        res["timing"] = {"upload_s": round(t1 - t0, 1), "analyze_s": round(t2 - t1, 1), "mb": round(size_mb, 1)}
        print(f"[analyze] size={size_mb:.1f}MB upload={t1 - t0:.1f}s analyze={t2 - t1:.1f}s ok={res.get('ok')}", flush=True)
        return jsonify(res)
    except Exception as e:  # 시연 중 서버가 죽지 않도록
        return jsonify({"ok": False, "reason": f"분석 중 오류: {e}"}), 500
    finally:
        os.remove(path)


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000)
