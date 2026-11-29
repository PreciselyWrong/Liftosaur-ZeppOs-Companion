# Installing Lifto Companion on your watch: tester guide

This guide is for people who want to test the application. No technical skill is
required, and **you do not need a computer**: everything happens on your phone.

Allow about five minutes.

## Before you start

You need:

- An Amazfit watch running Zepp OS 3.6 or later. Preview packages include these 28 targets; package coverage is not confirmed compatibility:
  - **Round**: Active 2 (Round), Active 2 NFC (Round), Active 3 Premium, Active Edge, Active Max, Balance, Balance 2, Balance 2 XT, Balance 3, Balance 3 Ti, Balance Ultra, Cheetah (Round), Cheetah 2 Pro, Cheetah 2 Ultra, Cheetah Pro, Cheetah Pro Kelvin Kiptum, Falcon, T-Rex 3, T-Rex 3 Pro (44mm), T-Rex 3 Pro (48mm), T-Rex Ultra, T-Rex Ultra 2.
  - **Square**: Active, Active 2 (Square), Active 2 NFC (Square), Bip 6, Bip Max, Cheetah (Square).
- The **Zepp** app installed and signed in to your account with your watch paired.
- The current GitHub release.

## The QR codes

Open the **[current GitHub release](https://github.com/PreciselyWrong/Liftosaur-ZeppOs-Companion/releases)** and choose the QR code for Lifto Companion or Lifto Workout Extension.

## Step 1: enable Developer Mode

Developer Mode is a standard Zepp feature for sideloading preview applications.

1. Open the **Zepp** app on your phone.
2. Tap **Profile** at the bottom right.
3. Tap **Settings** > **About**.
4. Tap the **Zepp** icon or version number **7 times** in a row until a message confirms Developer Mode is enabled.
5. Go back to **Profile** and tap your paired watch under **My Devices**.
6. Scroll down: **Developer Mode** is now visible.

Official documentation: [docs.zepp.com/docs/guides/tools/zepp-app](https://docs.zepp.com/docs/guides/tools/zepp-app/).

## Step 2: scan the QR code

1. Make sure your watch is **connected** to the Zepp app (shows as connected on the home screen).
2. In the Zepp app, go to **Profile** > your watch > **Developer Mode**.
3. Tap **+** at the top right, then choose **Scan**.
4. Scan the QR code from the current GitHub release.

The application downloads to your phone and transfers to the watch over Bluetooth. Allow up to a minute.

## Step 3: settings and Liftosaur account (optional)

**You can skip this step.** With no API key, Lifto Companion runs in **demo mode** on sample workouts: every screen, timer, note, and transition works, and nothing is saved to any cloud account. You do not need a Liftosaur subscription to test the watch interface.

To sync with your own Liftosaur account, you need a Liftosaur Premium subscription (the cloud API is a Premium feature). Configure it **right after installing**:

### Get your API key

1. Open [liftosaur.com](https://www.liftosaur.com) or the Liftosaur mobile app.
2. Go to **Settings** > **API Keys**.
3. Copy your personal API key (starts with `lftsk_`).

### Enter it in the Zepp app

1. In the Zepp app, go to **Profile** > your watch > **Developer Mode**.
2. Open the **Mini Program** tab.
3. Next to **Lifto Companion**, tap **Settings**.
4. Paste your key into the API Key box.
The settings save automatically on your phone.

Under **Workout display**, turn on **Exercise images** to show the picture supplied by Liftosaur in the workout list, **Info** and **Prepare**. This option is off by default and is configured separately for each app. Images need the phone connection to load; exercise notes remain available if a picture cannot load. Image transfer and display still need physical-watch validation.

This 0.5.16 beta reuses the 32 most recently used converted pictures across phone Side Service restarts; a missing file is rebuilt. Long-term file retention depends on Zepp and remains under physical validation. Reopen Info to retry an interrupted download.

### How Direct Sync works

Once configured, the watch connects directly to Liftosaur Cloud:
- **Live Sync**: Workouts start on Liftosaur Cloud. Completed sets synchronize after workout actions or during the passive refresh window.
- **Cross-device Continuity**: You can view or continue the same workout on your watch or in the official Liftosaur phone app.
- **Automatic Progression**: Finishing on the watch automatically updates your history, progression rules, 1RM records, and advances to the next scheduled day.
- **Special Sets**: Timed and unilateral holds run on the watch; see [Timed Sets](timed-sets.md). Custom prompted variables and separate unilateral AMRAP repetitions still require the phone.

## Step 4: start the application

- **Lifto Companion**: On your watch, press the side button to open the app list: **Lifto Companion** is ready to launch.
- **Lifto Workout Extension**: The extension runs inside native Zepp Strength Training and Free Training workouts instead of the app list. Adding the data page is device-specific:
  - **Amazfit Active 2** (firmware 7.23.0.1):
    **Workout > Strength Training > Settings > More > Data Page > Add Page > Lifto**
  - **Amazfit Active 3 Premium** (Zepp OS 6, firmware 6.3.13.5) [TESTED (tester report) installation; not full compatibility certification]:
    **Workout Settings > Data page > scroll to bottom > Add page > App/Workout Data > tick Lifto**

Free Training support is included in 0.5.7 but remains UNKNOWN on physical hardware. Active 2 testers should look for Lifto under **Workout > Free Training > Settings > More > Data Page > Add Page** and report the exact result.

## Things to know

- **Each QR code expires after about 7 days.** This is a server limit imposed by Zepp. When a code expires, return to the [GitHub releases](https://github.com/PreciselyWrong/Liftosaur-ZeppOs-Companion/releases) for the refreshed code.
- **A release refresh provides new QR codes.** Scanning a newer app version updates the existing installation without losing settings.
- **To uninstall**: long press the Lifto Companion icon in the watch app list and tap delete, or remove it from the Zepp app under Developer Mode.

## Troubleshooting

| Symptom | Likely cause & fix |
|---|---|
| Cannot find Developer Mode | Redo step 1 by tapping the version 7 times in Profile > Settings > About. |
| "Download failed" | The QR code expired, check the GitHub release for a fresh code. |
| Install hangs or fails | The watch lost Bluetooth connection. Reconnect the watch in the Zepp app and retry. |
| App does not appear on watch | The watch model is not running Zepp OS 3.6 or later. |
| Workout data page missing | Follow the device-specific path above. On Active 2, check Settings > More > Data Page. On Active 3 Premium (TESTED tester report), check Workout Settings > Data page > scroll to bottom > Add page > App/Workout Data > tick Lifto. |
| Watch says cannot reach account | Check that the API key starts with `lftsk_` and was entered under Settings in Developer Mode. |

## Reporting a problem

Please include:

- The **exact model** of your watch and its Zepp OS version.
- What you were doing when the issue occurred.
- A photo of the screen if something is displayed incorrectly.

To capture a Lifto restart, enable **Record watch diagnostics** in **Zepp > Profile > your watch > Developer Mode > the affected Lifto app > Settings**, open that app on the watch, and use it normally. For Lifto Workout, open its data page inside a Zepp workout. After a restart, reopen the same app, return to its phone settings, and copy **Recent watch steps** under **Diagnostics**. Each product keeps a separate opt-in report with the latest 12 events from the current run and each of the three previous runs, so tapping in the reopened app does not erase the restart. Events include safe action names, phone request types and outcomes, and drawing phases. Available firmware, app, and display metadata are captured automatically. Supported devices may also provide app and system memory samples at each tap, phone request and phone reply. The report contains no workout content and cannot include a native crash stack; its last event is a clue, not a confirmed cause. Switching recording off clears the retained report after reconnection.

Lifto Workout also keeps a small health summary on the watch at all times, even with recording off: the last and slowest redraw, set save and storage write, the session size and journal length, the last phone reply's type, shape and size, memory peaks, image counters, and whether the previous run ended without a clean exit (closed by the watch while on screen, without the page being left). It is written only when you leave the data page, a short moment after the page opens, and after a finished workout is saved, never on a tap. The watch sends it to the phone whenever it changes, even with recording off, and the phone settings page shows it under **Watch status** (including how many session saves failed); with recording on it also appears at the end of **Recent watch steps** as **Health summary**. The watch sends the full report once per new run and afterwards only the health summary when it changed. For a physical-watch release check, follow the [device smoke checklist](device-smoke-checklist.md).
