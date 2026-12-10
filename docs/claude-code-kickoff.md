# Claude Code 시작 지시문 (prompter-cam 안드로이드 1단계)

사용법: 맥미니에서 prompter-cam 저장소 폴더(예: `~/projects/prompter-cam`, 없으면 먼저 `git clone https://github.com/praiser0852-sys/prompter-cam.git ~/projects/prompter-cam`)로 가서 `claude`를 실행한 뒤 아래 블록을 붙여 넣으세요.

````text
prompter-cam을 안드로이드 앱으로 감싸는 1단계를 진행해 줘. 방향은 "광고 우선, 무료 앱"이야.

## 반드시 지킬 규칙
- 이 저장소의 AGENTS.md와 docs/solo-app-rules.md(1인 웹서비스 6대 규칙)를 먼저 읽고 그대로 따라 줘.
  - 규칙 1대로, 코드를 쓰기 전에 ① 기존 코드와 충돌 지점 탐색 ② 쉬운 말로 질문 3~5개 ③ 짧은 명세서(목표, 건드릴 파일, 작은 작업 2~4개, 완료 기준)를 먼저 보여 주고 내 확인을 받아 줘.
- main에 직접 커밋하거나 푸시하지 마. main은 운영 사이트에 자동 배포돼.
- 새 브랜치 android-twa 에서 작업하고, 끝나면 PR만 열어 줘. PR 병합은 내가 할게.
- 스토어 업로드, Play Console 가입, AdMob 계정 생성, 결제 설정은 하지 마.
- 키스토어(*.jks, *.keystore), keystore.properties, 비밀번호, 토큰, API 키는 절대 커밋하지 마. 채팅이나 로그에도 출력하지 마. .gitignore에 이 파일들을 추가해 줘.
- sudo나 관리자 권한이 필요한 설치가 나오면 멈추고, 내가 직접 실행할 명령을 알려 줘.

## 확정된 방향
- 방식: Capacitor(WebView 껍데기) + 네이티브 AdMob. TWA가 아니야. 이유는 보상형·전면 광고를 네이티브로 쓸 수 있고, 녹화 화면에서 광고를 확실히 뺄 수 있어서야.
- 저장소 루트에 Capacitor를 넣고 android/ 폴더를 만들어 줘. webDir는 build.py가 만드는 site/ 로 해 줘.
- 로딩 방식은 우선 번들 방식(site/를 앱에 포함)으로 해 줘. 운영 사이트를 원격으로 불러오는 방식(server.url)은 쓰지 말고, 장단점만 PR 설명에 적어 줘.
- 앱 안에는 Paddle도 인앱 결제도 넣지 않아. 유료 Pro나 광고 제거는 나중에 할 2단계야.

## 1단계 범위
1. 환경 확인(설치는 필요할 때만, 관리자 권한 필요하면 멈추기)
   - java -version (openjdk@21 있음), Android SDK, adb, Node
   - build.py에 필요한 Pillow, esbuild가 없으면 알려 줘.
2. Capacitor 안드로이드 프로젝트
   - android/ 생성, 앱 이름은 임시로 "PrompterCam", 패키지 이름은 임시로 com.example.promptercam
     (패키지 이름은 내가 정할 거니까 임시값을 쓰고 PR 설명에 "패키지 이름 미정"이라고 적어 줘)
   - AndroidManifest에 INTERNET, CAMERA, RECORD_AUDIO, MODIFY_AUDIO_SETTINGS 권한 추가
3. AdMob 테스트 광고 (@capacitor-community/admob 또는 동급 플러그인)
   - Google 공식 테스트 ID만 사용:
     앱 ID   ca-app-pub-3940256099942544~3347511713
     배너    ca-app-pub-3940256099942544/6300978111
     전면    ca-app-pub-3940256099942544/1033173712
     보상형  ca-app-pub-3940256099942544/5224354917
   - 배치 규칙:
     · 배너: 대본 목록, 설정 화면 아래쪽. 카메라 미리보기·녹화·카운트다운 화면에서는 숨김
     · 전면: 녹화를 저장하거나 내보낸 뒤 결과 화면을 닫을 때만. 최소 3분 간격, 세션당 2회, 하루 5회까지
     · 보상형: Pro 기능을 쓰려 할 때 "광고 보고 24시간 Pro 쓰기". 광고를 끝까지 보면 24시간 동안 Pro 기능을 열어 줌
   - 광고를 못 불러오면 조용히 건너뛰고 앱 흐름을 막지 마.
4. 웹 쪽 수정 (src/app.html 등, 최소한으로)
   - 앱 안에서 실행 중인지 감지: window.Capacitor?.isNativePlatform()
   - 앱 안에서는 Pro 결제·Paddle 동선("Pro 시작하기", Paddle 판매 대행 문구 등)을 숨기고, 대신 보상형 광고 버튼을 보여 줘.
     웹 브라우저에서는 지금 화면을 그대로 유지해 줘.
   - Pro 판정(isPro/needsPro)에 "보상형 광고로 연 24시간"을 더하는 방법을 명세서에 적어 줘.
   - 소스를 고쳤으면 build.py를 실행해서 site/를 갱신하고, build.py의 검사를 통과해야 해.
5. 빌드와 폰 테스트
   - 디버그 APK 빌드: cd android && ./gradlew assembleDebug
   - S26 Ultra를 USB로 연결하면 adb devices로 확인하고 adb install -r 로 설치해 줘. 폰의 USB 디버깅은 내가 켤게.
   - 확인할 것:
     · 앱이 열리는지
     · 카메라 미리보기가 나오는지
     · 녹화 → 저장/공유가 되는지 (녹화 파일 형식도 적어 줘)
     · 마이크 소리가 녹음되는지
     · 테스트 광고 3종이 정해진 자리에서만 나오는지
     · 녹화·프롬프터 화면에 광고가 없는지
     · 앱 안에 Paddle 결제 버튼이 없는지
     · 웹 브라우저 화면이 전과 같은지
   - 규칙 3(블라인드 3대 합격 기준: 시각·성능·조작)과 규칙 6(모바일 390×844 실환경 점검)으로 점검해 줘.

## 이번 단계에서 하지 않을 것
- 스토어 업로드, 릴리스 서명, Play Console, AdMob 실제 ID, app-ads.txt, 개인정보처리방침 수정
  (이것들은 다음 단계에서 따로 계획할게. 필요하면 PR 설명에 "다음 단계 할 일"로만 적어 줘.)

## 마무리
- android-twa 브랜치를 푸시하고 PR을 열어 줘.
- PR 설명에는 이렇게 적어 줘: 한 일, 폰 테스트 결과(스크린샷이나 로그), 확인하지 못한 것, 다음 단계 할 일, 내가 결정할 것(패키지 이름, 앱 이름 등).
- 마지막에 한국어로 짧게 보고해 줘.
````
