#!/usr/bin/env bash
set -euo pipefail
# Requires JDK 17 and the Android 35 platform and build tools.
cd "$(dirname "$0")"
: "${CONSOLE_ORIGIN:?HTTPS origin without trailing slash}" "${CONSOLE_CA:?PEM CA certificate}" "${SIGN_DIR:?Directory with release.p12 and password}"
tools=${BUILD_TOOLS:-"${ANDROID_HOME}/build-tools/35.0.0"}
platform=${ANDROID_JAR:-"${ANDROID_HOME}/platforms/android-35/android.jar"}
out=../dist/android
mkdir -p "$out"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp -R res "$tmp/"
mkdir "$tmp"/{src,classes,res/xml,res/raw}
[[ "$CONSOLE_ORIGIN" =~ ^https://([a-zA-Z0-9.-]+)(:[0-9]{1,5})?$ ]] || exit 2
host=${BASH_REMATCH[1]}
openssl x509 -in "$CONSOLE_CA" -outform der -out "$tmp/res/raw/console_ca.der"
cat > "$tmp/res/xml/network_security_config.xml" <<XML
<network-security-config>
  <domain-config cleartextTrafficPermitted="false">
    <domain includeSubdomains="false">$host</domain>
    <trust-anchors><certificates src="@raw/console_ca"/></trust-anchors>
  </domain-config>
</network-security-config>
XML
echo "<resources><string name=\"origin\">$CONSOLE_ORIGIN</string></resources>" > "$tmp/res/values/origin.xml"
"$tools/aapt2" compile --dir "$tmp/res" -o "$tmp/res.zip"
"$tools/aapt2" link -o "$tmp/app.apk" -I "$platform" --manifest AndroidManifest.xml --java "$tmp/src" "$tmp/res.zip"
javac --release 11 -classpath "$platform" -encoding UTF-8 -d "$tmp/classes" "$tmp/src/dev/wbw1537/personalagent/R.java" \
    ConsoleActivity.java NotificationService.java NotificationFeed.java
jar cf "$tmp/classes.jar" -C "$tmp/classes" .
"$tools/d8" --release --lib "$platform" --min-api 26 --output "$tmp" "$tmp/classes.jar"
zip -qj "$tmp/app.apk" "$tmp/classes.dex"
"$tools/zipalign" -f 4 "$tmp/app.apk" "$tmp/aligned.apk"
"$tools/apksigner" sign --ks "$SIGN_DIR/release.p12" --ks-key-alias personal-agent --ks-pass "file:$SIGN_DIR/password" \
    --v4-signing-enabled false --out "$tmp/PersonalAgent.apk" "$tmp/aligned.apk"
"$tools/apksigner" verify --verbose --print-certs "$tmp/PersonalAgent.apk"
"$tools/zipalign" -c 4 "$tmp/PersonalAgent.apk"
install -m 644 "$tmp/PersonalAgent.apk" "$out/PersonalAgent.apk"
sha256sum "$out/PersonalAgent.apk"
