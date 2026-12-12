# Kainos Talk

One app for Proton Mail, Discord, WhatsApp, Messenger and Streamroom (and, if you want them, Gmail, Proton Drive and Thunderbird), with your phone's texts (SMS and RCS) and calls on the PC.

- `desktop/`: the PC app (Electron). Each website runs in its own view inside one window, with a dock that slides up from the bottom to switch between them, and a Texts page shows the phone's texts and calls.
- `android/`: the phone app (Kotlin, Gradle). It is the phone's bridge to the PC, over the local network or Tailscale. It sends the phone's texts (SMS and RCS from the messages app) to the PC's Texts page and sends the replies you write there, and brings the phone's calls to the PC.
- `protocol/`: test vectors for the phone-to-PC sync, checked by both apps' tests.

## What the phone and the PC do together

- **Texts.** Read and answer the phone's SMS and RCS on the PC, start new ones, and search them. A text with a one-time code gets a **Copy** button.
- **Calls.** Answer, decline and place the phone's calls from the PC, with the sound over Bluetooth. **Decline and text…** declines and opens a reply. During a call a strip with the caller, a timer and **End call** stays on every tab, music on the PC pauses, and missed calls offer **Call back** and **Text back**.
- **Contacts by name.** Type a name in New text or Call a number; the PC asks the phone each time and keeps no copy of your contacts.
- **Clipboard and sharing.** Text copied on the PC lands on the phone's clipboard; the phone's **Send clipboard to PC** tile sends the other way. Share files, links or text from the phone to Kainos Talk, and send files from the PC with **Send files to phone…**.
- **Phone files.** Choose folders on the phone that the PC may open, then download from them with **Browse phone files…**.
- **Battery and Ring phone.** The dock shows the phone's battery, and **Ring phone** rings it at full volume, even on silent.

[desktop/README.md](desktop/README.md) explains each of these in detail. The designs are in [docs/](docs/), such as [docs/sms-sync-plan.md](docs/sms-sync-plan.md), [docs/calls-plan.md](docs/calls-plan.md) and [docs/protocol-7-plan.md](docs/protocol-7-plan.md).

## Everyday controls

- **Ctrl+,** opens [Settings](desktop/README.md#settings-accounts-and-search). Choose a theme, reduce motion, adjust phone sharing or manage [separate accounts](docs/accounts.md) for Gmail, Proton Mail, Discord, WhatsApp and Messenger.
- **Ctrl+Shift+F** [searches synced texts and loaded web pages](docs/unified-search.md). Open a result to jump to the message or the right account.
- **Add a picture** in Texts lets you [preview and send one MMS](docs/picture-messaging.md) through a compatible paired phone. Check the recipient and select **Send MMS**. Your carrier may charge for it.
- **Ctrl+Shift+P** opens Commands. Type an app name, a recent conversation or an action such as “send files”. Use the arrow keys and Enter to open it.
- **Catch up** in the dock menu or tray lists notifications held during Quiet. Opening a group takes you to the app, text thread or call history. Dismiss all clears the list without marking messages read.
- **Phone** on the dock opens the paired phone’s controls. Send files, browse shared folders, ring the phone or switch on automatic clipboard sharing. Each new pairing starts with sharing off.

See [desktop shortcuts](desktop/README.md#outside-the-window) to bind these actions in your desktop environment.

## Install

Download both apps from the [latest release](https://github.com/HuuTrucNguyen0508/kainos-talk/releases/latest):

- **PC (Linux, x86-64):** `Kainos-Talk-<version>-x86_64.AppImage`. Make it executable
  (`chmod +x Kainos-Talk-*.AppImage`) and run it.
- **PC (Windows 10 or 11, x64):** `Kainos-Talk-<version>-Setup.exe` installs it;
  `Kainos-Talk-<version>-portable.exe` runs without installing. Both are unsigned: when
  SmartScreen says "Windows protected your PC", choose **More info**, then **Run anyway**. Allow
  Kainos Talk on private networks when Windows Firewall asks, so the phone can connect.
- **Phone (Android 13 or newer):** `Kainos-Talk-<version>.apk`. Open it on the phone and allow
  installing from that source. Open **Texts** on the PC. On the same Wi-Fi, open Kainos Talk on
  the phone and select this computer. Compare the codes before confirming on both devices.
  Under **Phone access**, allow **Texts** for SMS history and sending, and **Contacts** for names.
- **Calls on the PC:** in the phone app, allow **Calls** under **Phone access**, and pair the phone with the
  PC over Bluetooth so call audio plays through the PC.
- **Keep both on the same release line.** The phone and PC apps from 0.4.0 on speak sync
  protocol 7 and refuse older ones, so a 0.3.x phone can't connect to a 0.4.x PC, or the other
  way round. Any 0.4.x phone connects to any 0.4.x PC; a feature the phone app is too old for
  is greyed out on the PC until the phone app is updated.

On first launch the PC app asks which apps you want; change them any time with **Choose apps…**
in the Kainos mark's menu on the dock.

The PC and the phone find each other on the local network; on Linux the PC's firewall must allow
48090/tcp and 5353/udp from it (see [desktop/README.md](desktop/README.md)). When both are on the
same [Tailscale](https://tailscale.com) network, they stay connected away from the Wi-Fi too: the
phone learns the PC's Tailscale address the first time they connect on the Wi-Fi.

The Streamroom tab opens a [Streamroom](https://github.com/HuuTrucNguyen0508/streamroom) server you
choose under **Server** in its tab's menu. Kainos runs none itself:

- **On this PC:** follow Streamroom's
  [Run Streamroom on your own computer](https://github.com/HuuTrucNguyen0508/streamroom/blob/main/docs/local.md)
  (`pnpm build && pnpm start`, port 8080 by default), then pick **This PC**. If it uses another
  port, set it with **Change this PC's port…**.
- **Your own deployment:** deploy Streamroom to Cloudflare with its
  [Cloudflare guide](https://github.com/HuuTrucNguyen0508/streamroom/blob/main/docs/cloudflare.md),
  then add its address with **Add an address…**.

## Requirements

Node 26 and pnpm 12.

## Commands

```sh
pnpm install
pnpm build   # compile the desktop app
pnpm start   # build and launch the desktop app
pnpm test    # unit tests
```

See [desktop/README.md](desktop/README.md) for the desktop app's layout and the off-screen smoke test.

## Release builds

```sh
pnpm --filter desktop package          # desktop/release/Kainos-Talk-<version>-x86_64.AppImage
pnpm --filter desktop package:win      # desktop/release/Kainos-Talk-<version>-Setup.exe and -portable.exe (Wine on Linux)
cd android && ./gradlew assembleRelease # android/app/build/outputs/apk/release/app-release.apk
```

The Android build needs JDK 17 and the Android SDK. A release APK is signed only when
`android/signing.properties` (git-ignored) or `KAINOS_SIGNING_*` environment variables give
`storeFile`, `storePassword`, `keyAlias` and `keyPassword`; without them it is unsigned, and with
only some of them the build stops. `KAINOS_SMOKE_APP=desktop/release/linux-unpacked/kainos-talk
node desktop/test/smoke.ts` runs the desktop smoke test against the packaged app. The **Windows
build** workflow (GitHub Actions) runs on every push to `main`: it builds the Windows files on
Windows, runs the desktop unit tests there and checks the packaged app starts; its artifact holds
the `.exe` files.

A release goes out only from a commit that workflow passed on. Bump the version in
`desktop/package.json` and `android/app/build.gradle.kts`, push the commit, then run
`pnpm release-check <full sha>`. It passes only when the Windows build passed on that exact
commit, the commit holds the same files as the checkout the AppImage and APK are built from, and
both versions agree, and it prints the tag and the command that downloads the `.exe` files. Give
`gh release create` that full sha as `--target`.

## Licence

MIT. See [LICENSE](LICENSE). The desktop app ships an unmodified build of
[Vencord](https://github.com/Vendicated/Vencord), which is GPL-3.0; its licence and source are
listed in [desktop/vendor/vencord](desktop/vendor/vencord/README.md).
