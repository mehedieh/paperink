# PAPER (paperink)

A calm, paper-like reader for PDF and EPUB. It's a web app in `www/`, wrapped as an Android app with
[Capacitor](https://capacitorjs.com). GitHub Actions builds and signs the APK on every push. You don't need
Android Studio.

## One-time setup

1. **Create a private repository** on GitHub (for example `paperink`). Keep it **private**: the signing
   key workflow refuses to run in a public repository.
2. **Upload everything in this folder**, including the hidden `.github` folder, then commit to `main`.
   (In the web uploader, drag the folder contents in. On a Mac, press Cmd+Shift+. to show hidden folders.)
3. **Create your signing key:** open **Actions ▸ Create signing key ▸ Run workflow**. When it finishes,
   download the `PAPER-signing-key-…` artifact and unzip it.
4. **Add three secrets:** go to **Settings ▸ Secrets and variables ▸ Actions ▸ New repository secret**.

   | Name | Value |
   |---|---|
   | `ANDROID_KEYSTORE_BASE64` | the whole contents of `ANDROID_KEYSTORE_BASE64.txt` |
   | `ANDROID_KEYSTORE_PASSWORD` | the contents of `ANDROID_KEYSTORE_PASSWORD.txt` |
   | `ANDROID_KEY_ALIAS` | `paper` |

   Save `paper-release.jks` and the password in a safe place, then delete the artifact from the run page.
   **If the key is lost, later builds can't update the installed app.** You'd have to uninstall it,
   and that deletes the books stored inside it.
5. **Build:** open **Actions ▸ Build APK ▸ Run workflow**, or push any change.

## Getting the APK

- **Releases:** each signed build on `main` is published as a release `v1.0.<run>` with the `.apk`
  attached. This is the easiest way to download it on a phone.
- **Artifacts:** open **Actions ▸ the run ▸ Artifacts ▸ PAPER-1.0.<run>**. This downloads a `.zip` that
  contains the APK, and it's kept for 30 days.

To install, open the APK on your phone and allow "Install unknown apps" for your browser or file manager
when Android asks. Later builds install over the earlier one and keep your library, because they're
signed with the same key and have a higher version number.

If you build before adding the secrets, you get a **debug** APK. That's fine for testing, but each debug
build has a different key, so you must uninstall the old one before installing the next.

## How the build works

`build-apk.yml` runs on Ubuntu with Node 22 and Java 21. It:
1. installs Capacitor (`package.json`),
2. runs `npx cap add android` to generate the Android project (it isn't committed),
3. generates icons and splash screens from `assets/` with `@capacitor/assets`,
4. sets `versionCode` to the run number and `versionName` to `1.0.<run>`,
5. runs `npx cap sync android` to copy `www/` and the plugins,
6. runs `./gradlew assembleRelease`, then zipaligns and signs with `apksigner`, and verifies the result,
7. uploads the artifact and creates a release.

App ID: `com.paperink.reader` (in `capacitor.config.json`). **Don't change it after you've installed the app**,
because Android treats a new ID as a different app.

## Updating the app

Edit files in `www/` and push. That's all. Each push produces a new signed APK.

## Notes for the Android version

- Export (notes as Markdown/TXT, library backup) opens Android's **share sheet**, so you can save to
  Files or Drive, or send by email. Apps can't download files the way a browser does.
- The phone's **Back** button closes panels, then the open book, then returns Home, then exits.
- Reading fonts (Literata, Noto Serif Bengali, etc.) load from Google Fonts the first time you're online.
- Books are stored inside the app. Uninstalling deletes them, so use **Settings ▸ Back up library**.
