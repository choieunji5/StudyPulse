# StudyPulse
스마트폰 카메라 PPG 기반 공부 컨디션 모니터링 및 휴식 타이밍 추천 앱
(부경대학교 휴먼바이오융합전공 기말 프로젝트)

손가락으로 카메라와 플래시를 덮고 60초간 촬영하면 맥박 신호(PPG)에서 심박수(HR)와 HRV 지표(RMSSD, SDNN)를 계산하고,
공부 전 기준 대비 변화를 보고 휴식과 호흡 가이드를 제안합니다. 의료 진단 목적이 아니며 개인 기준선 대비 변화 모니터링 도구입니다.

## 구성
| 파일 | 역할 |
|---|---|
| `App.js` | 모바일 앱 (React Native / Expo, Snack·Expo Go에서 실행). 촬영, 결과 표시, 공부 타이머, 호흡 가이드, SQLite 기록 |
| `server.py` | 분석 서버 (Flask). 영상에서 빨강 채널 추출, 필터링, 보간, 피크 검출, HR·RMSSD·SDNN·SQI 계산 후 영상 즉시 삭제 |
| `test_synth.py` | 합성 PPG 영상으로 알고리즘 동작 확인 |
| `render.yaml`, `requirements.txt` | 서버 클라우드 배포 설정 (Render) |

## 앱 설정 (App.js 상단)
- `USE_MOCK = true`: 서버 없이 UI 흐름만 확인 (가짜 수치). **실제 측정은 `false`로 변경**
- `SERVER_URL`: 배포한 분석 서버 주소

## 한계
- 폰 카메라 PPG는 움직임·압력에 민감하며 HRV(RMSSD)는 잡음에 과대 추정될 수 있어 경향성 중심으로 해석
- Expo Go에서는 카메라 프레임을 앱에서 직접 읽을 수 없어 신호처리를 서버로 분리

---

# StudyPulse 실행 방법 (iPhone + Expo Snack)

구조: 아이폰 앱(Snack) → 영상 업로드 → PC 파이썬 서버 분석 → 결과를 앱에 표시·SQLite 저장

## 1. PC에서 서버 실행
```
pip install -r requirements.txt
python server.py
```
- PC의 IP 확인: Windows `ipconfig` / Mac `ipconfig getifaddr en0` (예: 192.168.0.23)
- 방화벽이 5000 포트를 막으면 허용해 주세요.
- 알고리즘 sanity check: `python test_synth.py`

## 2. Snack 설정
1. https://snack.expo.dev 접속 → App.js 내용을 전부 붙여넣기
2. 상단 `SERVER_URL`을 `http://PC의IP:5000` 으로 수정
3. 의존성(expo-camera, expo-sqlite)은 Snack이 자동 추가를 물어보면 수락
4. 아이폰에서 **Expo Go** 앱 설치 → Snack의 "My Device" QR 스캔 (아이폰 카메라로 QR 스캔 가능)
5. 앱의 "서버 연결 확인" 버튼으로 먼저 연결 테스트

## 연결이 안 될 때
- 아이폰과 PC가 **같은 Wi-Fi**여야 함. 학교 Wi-Fi는 기기 간 통신을 막는 경우가 많음 → **아이폰 핫스팟에 PC를 연결**하면 해결되는 경우가 많음
- 처음 연결 시 iOS "로컬 네트워크" 권한 허용 필요
- 그래도 안 되면 ngrok: `ngrok http 5000` 후 나온 https 주소를 SERVER_URL에 입력

## 측정 요령
- 앉아서 팔을 책상에 고정, 손가락을 카메라+플래시에 **가볍게** 덮기 (세게 누르면 혈류가 막힘)
- 앱은 처음 5초를 분석에서 제외하고, 품질(SQI)이 낮으면 저장하지 않고 재측정을 안내
- 기준 측정 → 공부 후 측정 → (호흡 가이드) → 호흡 후 측정 순서로 사용

---

# 폰만으로 시연하기 (서버를 클라우드에 배포)

PC 없이 시연하려면 server.py를 클라우드에 올리고, App.js의 `SERVER_URL`을 그 주소로 바꾸면 됩니다.

## Render(무료)로 배포
1. 이 폴더를 GitHub 저장소에 올리기 (최종 보고서용 GitHub 링크로도 사용)
2. https://render.com 가입 → New → **Blueprint** → 저장소 선택 (render.yaml 자동 인식)
   - 또는 New → Web Service에서 Build `pip install -r requirements.txt`, Start `gunicorn server:app --worker-class gthread --threads 4 --workers 1 --timeout 600 --bind 0.0.0.0:$PORT`
3. 배포가 끝나면 `https://xxxx.onrender.com` 주소가 생김 → App.js의 `SERVER_URL`에 입력
4. 앱의 "서버 연결 확인"으로 테스트

## 시연 전 주의
- 무료 플랜은 15분 정도 안 쓰면 잠들고, 깨우는 데 30~60초 걸림 → **발표 직전에 폰 브라우저로 `주소/health`를 열어 깨워 두기**
- 행사장 인터넷(또는 폰 데이터)이 필요함. 영상이 몇 MB라 업로드에 몇 초 걸릴 수 있음
- 서버는 영상을 분석 후 바로 삭제함 (보고서에 개인정보 처리 방식으로 명시 가능)
- 다른 대안: Railway, Fly.io, Hugging Face Spaces(Docker)
