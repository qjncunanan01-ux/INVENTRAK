#!/usr/bin/env bash
# Local release build of the STAFF app (bypasses the EAS free-tier quota).
#
# The staff twin of mobile-client/scripts/local-release-build.sh: expo prebuild
# + Gradle assembleRelease, signed with the dedicated staff keystore at
# .keystore/inventrak-staff-release.jks (git-ignored, different key from the
# customer app on purpose).
#
# IMPORTANT SIGNING NOTE: the locally-signed APK uses a different key than the
# EAS-built ones, so Android refuses to UPDATE an EAS install with it.
# One-time fix: uninstall the old app first. After that, every local build
# updates in place.
#
# Usage (Git Bash on Windows):
#   bash scripts/local-release-build.sh
# Output: ./INVENTRAK-staff.apk
#
# Optional: INVENTRAK_SHRINK=1 enables R8 minification + resource shrinking.
# It cuts the APK noticeably but is NOT yet verified on a device — build once
# without it, confirm the app runs, then try it.
set -euo pipefail
cd "$(dirname "$0")/.." # staff-client/

: "${EXPO_PUBLIC_API_URL:=https://inventrak-api.onrender.com}"
export EXPO_PUBLIC_API_URL
echo "== release API: $EXPO_PUBLIC_API_URL =="

export EXPO_PUBLIC_DEMO_POLICY_PREVIEW=false
echo "== release demo policy preview: off =="
npx expo export --platform android --clear --output-dir .expo/release-preflight

JKS_DIR=".keystore"
JKS="$JKS_DIR/inventrak-staff-release.jks"
CREDS="$JKS_DIR/credentials.env"

# 1) Keystore: created Dec 2026 for the v1.5.2 build; reuse it forever.
if [ ! -f "$JKS" ]; then
  mkdir -p "$JKS_DIR"
  echo "== generating staff release keystore (one-time) =="
  keytool -genkeypair -v -keystore "$JKS" -alias inventrak-staff -keyalg RSA \
    -keysize 2048 -validity 10000 \
    -storepass inventrak-demo-2026 -keypass inventrak-demo-2026 \
    -dname "CN=INVENTRAK Staff, OU=Capstone, O=INVENTRAK, L=Manila, C=PH"
fi
if [ ! -f "$CREDS" ]; then
  {
    echo "INVENTRAK_RELEASE_STORE_FILE=$(pwd -W 2>/dev/null || pwd)/.keystore/inventrak-staff-release.jks"
    echo "INVENTRAK_RELEASE_STORE_PASSWORD=inventrak-demo-2026"
    echo "INVENTRAK_RELEASE_KEY_ALIAS=inventrak-staff"
    echo "INVENTRAK_RELEASE_KEY_PASSWORD=inventrak-demo-2026"
  } > "$CREDS"
fi
# shellcheck disable=SC1090
source "$CREDS"
export INVENTRAK_RELEASE_STORE_FILE INVENTRAK_RELEASE_STORE_PASSWORD \
  INVENTRAK_RELEASE_KEY_ALIAS INVENTRAK_RELEASE_KEY_PASSWORD

# 2) Regenerate the native project from app.json (CNG) and patch signing.
echo "== expo prebuild =="
npx expo prebuild --platform android --no-install
python scripts/patch-gradle-signing.py

# 3) Gradle release build.
if [ ! -f android/local.properties ]; then
  echo "sdk.dir=C:/Users/Jico/AppData/Local/Android/Sdk" > android/local.properties
fi

GRADLE_FLAGS=(assembleRelease --no-daemon --max-workers=2)
if [ "${INVENTRAK_SHRINK:-0}" = "1" ]; then
  echo "== R8 minify + resource shrinking ENABLED (unverified on device) =="
  GRADLE_FLAGS+=(-Pandroid.enableMinifyInReleaseBuilds=true -Pandroid.enableShrinkResourcesInReleaseBuilds=true)
fi

echo "== gradle assembleRelease (30-40 min on first run) =="
cd android
ORG_GRADLE_JVM="-Xmx4g -XX:MaxMetaspaceSize=1g" ./gradlew.bat "${GRADLE_FLAGS[@]}"

# 4) Publish the APK next to app.json.
cp app/build/outputs/apk/release/app-release.apk ../INVENTRAK-staff.apk
echo ""
echo "== done: $(cd .. && pwd)/INVENTRAK-staff.apk =="
