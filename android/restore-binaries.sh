#!/bin/sh
# 이 PR은 GitHub 커넥터가 텍스트 파일만 올릴 수 있어서, 이미지(PNG)와 gradle-wrapper.jar 27개를
# android/binary-assets.tgz.b64 한 파일(base64)로 담아 올렸습니다. 아래 한 줄로 원래 위치에 풀어요.
# 풀고 나면 이 스크립트와 .b64 파일은 지우고, 풀린 파일을 커밋하세요.
#   cd <저장소 루트> && sh android/restore-binaries.sh
set -e
cd "$(dirname "$0")/.."
base64 -d < android/binary-assets.tgz.b64 | tar -xz
chmod +x android/gradlew
echo "복원 완료: android/ 아래 이미지와 gradle-wrapper.jar"
