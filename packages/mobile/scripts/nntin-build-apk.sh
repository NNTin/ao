#!/usr/bin/env bash
# NNTin fork: build the Android APK locally in Docker and sign it with our own
# release key. See docs/nntin/android-build.md.
#
#   packages/mobile/scripts/nntin-build-apk.sh [--out DIR]
#
# Needs only Docker. The release key lives outside the repository in
# ~/.config/ao-android (created on first run): keep it, every later APK must be
# signed with the same key to install over the previous one.
set -euo pipefail

mobile="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(cd "$mobile/../.." && pwd)"
out="$mobile/build"
image="reactnativecommunity/react-native-android:latest"
keydir="${AO_ANDROID_KEY_DIR:-$HOME/.config/ao-android}"
# Gradle daemon memory. Prebuild's default (2 GiB heap, 512 MiB metaspace) runs out
# in the release lint of the Expo modules.
# Two workers: more ran a 16 GB CI runner out of memory, and the NUC's budget is two.
gradle_jvmargs="${AO_GRADLE_JVMARGS:--Xmx4g -XX:MaxMetaspaceSize=1536m}"
gradle_workers="${AO_GRADLE_WORKERS:-2}"
while (($#)); do
	case "$1" in
		--out) out="${2:?--out needs a directory}"; shift 2 ;;
		*) echo "unknown option: $1" >&2; exit 2 ;;
	esac
done
mkdir -p "$out" "$keydir" && chmod 700 "$keydir"

# Release key (once): a random store password, kept next to the keystore.
if [ ! -f "$keydir/release.keystore" ]; then
	echo "== Creating the release key in $keydir"
	(umask 077; head -c 32 /dev/urandom | base64 | tr -d '/+=' | head -c 32 > "$keydir/password")
	docker run --rm -u "$(id -u):$(id -g)" -v "$keydir:/keys" "$image" bash -c \
		'keytool -genkeypair -v -keystore /keys/release.keystore -alias ao -keyalg RSA -keysize 4096 -validity 10000 \
		 -storepass "$(cat /keys/password)" -keypass "$(cat /keys/password)" -dname "CN=AO NNTin, O=NNTin" >/dev/null'
	chmod 600 "$keydir/release.keystore"
fi

version="$(node -p "require('$mobile/app.json').expo.version")"
commit="$(git -C "$mobile" rev-parse --short=10 HEAD)"
apk="$out/ao-nntin-$version-$commit.apk"

# A new named volume belongs to root; the build runs as this user.
docker run --rm -v ao-mobile-build-cache:/cache "$image" \
	sh -c "mkdir -p /cache/npm /cache/gradle && chown -R $(id -u):$(id -g) /cache"

echo "== Building the APK in $image (arm64-v8a)"
docker run --rm -u "$(id -u):$(id -g)" \
	-e HOME=/tmp/home -e GRADLE_USER_HOME=/cache/gradle -e npm_config_cache=/cache/npm \
	-e SENTRY_DISABLE_AUTO_UPLOAD=true -e EXPO_NO_TELEMETRY=1 -e CI=1 \
	-e ORG_GRADLE_PROJECT_reactNativeArchitectures=arm64-v8a -e "AO_GRADLE_JVMARGS=$gradle_jvmargs" -e "AO_GRADLE_WORKERS=$gradle_workers" \
	-v "$repo:/repo" -v ao-mobile-build-cache:/cache -v "$keydir:/keys:ro" \
	-w /repo/packages/mobile "$image" bash -euo pipefail -c '
		mkdir -p /tmp/home
		npm ci --no-audit --no-fund
		npx expo prebuild --platform android --clean --no-install
		cd android
		sed -i "s|^org.gradle.jvmargs=.*|org.gradle.jvmargs=$AO_GRADLE_JVMARGS|" gradle.properties
		grep -q "^org.gradle.jvmargs=$AO_GRADLE_JVMARGS\$" gradle.properties || printf "\norg.gradle.jvmargs=%s\n" "$AO_GRADLE_JVMARGS" >> gradle.properties
		# Leading newline: prebuild may leave the last property without one.
		printf "\norg.gradle.workers.max=%s\nkotlin.daemon.jvmargs=-Xmx2g\n" "$AO_GRADLE_WORKERS" >> gradle.properties
		tail -5 gradle.properties
		./gradlew --no-daemon assembleRelease
		apk=app/build/outputs/apk/release/app-release.apk
		tools=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)
		"$tools/zipalign" -f -p 4 "$apk" /tmp/aligned.apk
		AO_KS_PASS="$(cat /keys/password)" "$tools/apksigner" sign --ks /keys/release.keystore --ks-key-alias ao \
			--ks-pass env:AO_KS_PASS --key-pass env:AO_KS_PASS \
			--out /repo/packages/mobile/build/signed.apk /tmp/aligned.apk
		"$tools/apksigner" verify --print-certs /repo/packages/mobile/build/signed.apk | head -3'
mv "$mobile/build/signed.apk" "$apk"
rm -f "$mobile/build/signed.apk.idsig"
sha256sum "$apk" | sed 's/  .*//' > "$apk.sha256"
echo "== $apk"
echo "   sha256 $(cat "$apk.sha256")"
