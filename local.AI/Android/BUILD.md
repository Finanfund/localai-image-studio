# LocalAI Community for Android

Build from the repository root on Windows with JDK 17, Gradle 8.14.8 on
PATH, Android SDK platform 36 and Build Tools 35.0.0. Set `JAVA_HOME` and
`ANDROID_HOME` to the JDK and SDK directories. Install Node.js 22.12+ and npm.
Keep the sibling `ComfyUI` mask sources in their checked-in location.

```bat
npm ci --prefix local.AI\Web
local.AI\Android\build-android.cmd
```

The first build needs network access for npm and Gradle dependencies.
After installing the dependencies, use `build-android.cmd -Offline` to reuse the Gradle cache.
The script overlays the Android UI on the shared Web sources and creates
`local.AI\Android\app\build\outputs\apk\release\app-release-unsigned.apk`.
Use Android SDK Build Tools to sign your own copy. In the following commands
set `KEYSTORE` to your own keystore outside the checkout and `KEY_ALIAS`
to its alias. The signer prompts for your password.

```bat
set "TOOLS=%ANDROID_HOME%\build-tools\35.0.0"
"%TOOLS%\zipalign.exe" -P 16 -f 4 local.AI\Android\app\build\outputs\apk\release\app-release-unsigned.apk aligned.apk
"%TOOLS%\apksigner.bat" sign --ks "%KEYSTORE%" --ks-key-alias "%KEY_ALIAS%" --out community.apk aligned.apk
"%TOOLS%\apksigner.bat" verify --verbose --print-certs community.apk
```

The package ID is `app.localai.android.community`. Android updates require
the same signing certificate. The client connects to `127.0.0.1:8194` on
the device. To reach a local service over USB, enable USB debugging on a
trusted device and run `adb reverse tcp:8194 tcp:8194`. Remove the mapping
with `adb reverse --remove tcp:8194` when finished.
