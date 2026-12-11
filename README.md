# @testingbot/mobilewright-driver

Run [Mobilewright](https://github.com/mobile-next/mobilewright) mobile tests on [TestingBot](https://testingbot.com)'s device cloud: real iOS/Android devices, iOS simulators and Android emulators.

Supports `mobilewright` 1.x and 0.0.x from 0.0.53 (the first release that accepts driver instances). Node >= 20.19 — mobilewright's own floor since 0.0.56; mobilewright 1.x itself needs Node >= 22.12.

## Quickstart

**One command:**

```bash
npx @testingbot/mobilewright-driver init
```

answers a few questions and writes `mobilewright.config.ts` plus a sample
test (add `--yes` for defaults). Or set up manually:

**1. Install** (in your test project):

```bash
npm install --save-dev mobilewright @mobilewright/test @testingbot/mobilewright-driver
```

**2. Get your credentials** from [testingbot.com/members/user/edit](https://testingbot.com/members/user/edit):

```bash
export TESTINGBOT_KEY=...
export TESTINGBOT_SECRET=...
```

**3. Create `mobilewright.config.ts`:**

```ts
import { defineConfig } from 'mobilewright';
import { TestingBotDriver } from '@testingbot/mobilewright-driver';

export default defineConfig({
  testDir: '.',
  bundleId: 'com.example.MyApp',
  driver: new TestingBotDriver({
    // TestingBot sessions start with the app pre-installed — declare it here.
    // Local paths (.apk / .ipa / simulator .zip) upload automatically.
    apps: {
      // A single path, or an array whose first entry is the app under test
      // and the rest install alongside it (e.g. a mock server or test harness).
      android: './build/app.apk',
      'ios-simulator': './build/app-sim.zip',
      'ios-real': './build/app.ipa', // must be test-signed for real devices
    },
  }),
  projects: [
    { name: 'android', use: { platform: 'android', deviceType: 'emulator' } },
    { name: 'ios', use: { platform: 'ios', deviceType: 'real', osVersion: '>=17' } },
  ],
});
```

With mobilewright 1.x you can skip the driver's `apps` option and list the app in each
project's `installApps` instead (first entry = app under test, the rest install alongside it):

```ts
driver: new TestingBotDriver(),
projects: [
  { name: 'android', use: { platform: 'android', deviceType: 'emulator', installApps: './build/app.apk' } },
  { name: 'ios', use: { platform: 'ios', deviceType: 'real', installApps: './build/app.ipa' } },
],
```

The session starts with those apps installed, and mobilewright does not install them again.
When both are set, the driver's `apps` option wins.

`testingbotDriver({ ... })` is exported as an equivalent spelling of
`new TestingBotDriver({ ... })`, if you prefer the config file to read as configuration.

**4. Write a test** (`app.test.ts`):

```ts
import { test, expect } from '@mobilewright/test';

test('shows the welcome screen', async ({ device, screen, bundleId }) => {
  await device.launchApp(bundleId!);
  await expect(screen.getByText('Welcome')).toBeVisible();
});
```

**5. Run:**

```bash
npx mobilewright test
```

Each device slot maps to a TestingBot session on your [dashboard](https://testingbot.com/members), with video and pass/fail reported automatically. Prefix with `DEBUG=testingbot:*` to see everything the driver does.

## Selecting devices

Device selection comes from the mobilewright project config (`use` block):

| Key | Example | Notes |
| --- | --- | --- |
| `platform` | `'ios'` \| `'android'` | required |
| `deviceType` | `'real'` \| `'simulator'` \| `'emulator'` | default: virtual device |
| `deviceName` | `/iPhone 1[45]/`, `/pixel/i` | regex, matched against TestingBot's device catalogs |
| `osVersion` | `'17'`, `'17.4'`, `'>=16 <18'` | exact, prefix, or range expression |
| `deviceId` | `'29'` | pin one specific physical device (id from `GET /v1/devices`); one session at a time per pinned device |

Regexes and version ranges work on both real and virtual devices: real devices resolve against the live physical catalog (`/v1/devices` — idle devices preferred; if the chosen device is busy, TestingBot queues the session until it frees up), virtual ones against the simulator/emulator catalog (`/v1/browsers`, newest matching OS version wins).

## Sessions, naming, and reporting

- By default a device slot's TestingBot session is reused across tests (fast: you pay device startup once). Sessions that hosted exactly one test are named after that test with its own pass/fail; sessions that hosted several pass only if every test on them passed (e.g. `1 of 3 tests failed. checkout › pays: ...`). Each test is also listed on the session's page under **Tests in this session**, with its own verdict, error and a link to where it starts in the video (`POST /v1/tests/:id/results`, sent as each test ends; `testResults: 'off'` turns it off).
- Set **`sessionPerTest: true`** for one session, video, and named verdict **per test** — the clearest dashboard, at the cost of device startup on every test. The session is named after the test as soon as it starts (`describe › title`, plus `(retry N)` on retries), and its verdict is reported the moment the test ends, while the session is still alive.
- Each test in Playwright's HTML report gets a **`TestingBot`** annotation linking to the session (and its video) that test ran on.
- Tests are matched to sessions **exactly**: `connect()`/`disconnect()` run inside the test, so the driver reads Playwright's `test.info()` there and records which test attempt ran on which session, with its outcome. The heuristic below is only the fallback when `@playwright/test` cannot be resolved from the project.
- Fallback: tests are matched to sessions by **worker identity first**: the driver stamps Playwright's worker index on each session as it records it, and the run report reports the same index per test, so a test that ran in another worker process is never a candidate. Timing separates the tests within one worker, using the worker's own timestamps from the report when it is available.
- A session is only ever given a verdict the driver can stand behind: its own test's, or the run summary when it genuinely hosted several tests (or was the run's only session). When a session cannot be tied to a test — an ambiguous overlap under heavy parallelism, or a worker that died before recording its span — it is reported with build, extra and tags but **no** pass/fail, rather than inheriting a failure from a test that ran somewhere else. `DEBUG=testingbot:observer` names the session and the reason.
- Git metadata is reported automatically when mobilewright captures it: the commit hash, branch, author and subject land in the session's **extra** field (alongside your own `extra`, never replacing it), and the branch is added as a **tag** so the dashboard can filter by it. Enable it with `captureGitInfo: { commit: true }` in `mobilewright.config.ts` — Playwright turns it on by itself in CI.
- Failure messages are reported to the session's status message; `build` groups sessions on the dashboard and **defaults automatically from CI environments** (GitHub Actions, GitLab, CircleCI, Buildkite, Bitrise, Travis, Azure DevOps, Jenkins, TeamCity → e.g. `owner/repo #123`), or from a `TESTINGBOT_BUILD` variable.

## All options

```ts
new TestingBotDriver({
  apps: { android: './build/app.apk' }, // app under test (else the project's installApps), most specific key wins
                                        // ('ios-real' beats 'ios'); tb:// URLs allowed.
                                        // Array = app under test first, helper apps after:
                                        //   android: ['./app.apk', './mock-server.apk']
  key: '...',                 // default: TESTINGBOT_KEY env
  secret: '...',              // default: TESTINGBOT_SECRET env
  sessionPerTest: false,      // true = fresh session (and video) per test
  name: 'checkout flow',      // session name (default 'mobilewright'; per-test names override)
  build: 'ci-1234',           // default: auto-detected from CI env / TESTINGBOT_BUILD
  testResults: 'on',          // 'off' disables pass/fail reporting

  snapshotTuning: {},         // Appium settings applied once per session; default turns off
                              // the wait-for-idle before each hierarchy read (much faster
                              // assertions while the UI animates). false = server defaults
  visibility: 'native',       // 'bounds' = any element with a non-empty frame is visible
                              // (mobilecli-like; helps iOS toBeVisible() on overlapped views)
  allocationRetryDelay: 5_000,// first backoff (ms) when no device is free and the run holds
                              // no session yet; doubles up to 30s until the pool gives up

  allocationTimeout: 395_000, // ms to wait for a device (TestingBot queues busy devices)
  idleTimeout: 230,           // seconds before TestingBot reaps an idle session
  maxDuration: 1800,          // max session length in seconds
  appiumVersion: 'latest',    // pin the Appium version TestingBot uses

  timeZone: 'Europe/Brussels',   // device timezone (tz database name)
  geoCountryCode: 'DE',          // route device traffic via a proxy in this country
  throttleNetwork: '3G',         // or { downloadSpeed, uploadSpeed, latency, loss }
  autoGrantPermissions: true,    // Android: auto-grant app permission dialogs
  autoAcceptAlerts: true,        // iOS: auto-accept system permission alerts
  screenshots: true,             // screenshot at every step (default false)
  video: true,                   // session video (default true)
  recordLogs: 'strip-parameters',// command logs: true | false | 'strip-parameters'
  public: false,                 // make results publicly accessible
  extra: 'commit=abc123',        // custom metadata on the test detail page
  tabletOnly: false,             // restrict allocation to tablets
  phoneOnly: false,              // ...or to phones

  capabilities: {},           // extra Appium capabilities (escape hatch)
  tbOptions: {},              // extra tb:options entries (escape hatch)
});
```

## TestingBot commands inside tests

Some TestingBot features are runtime commands rather than session
capabilities. Import the `testingbot` helper and call them from a test body —
it targets the device session mobilewright connected for that test:

```ts
import { test, expect } from '@mobilewright/test';
import { testingbot } from '@testingbot/mobilewright-driver';

test('checkout survives a slow network', async ({ device, screen, bundleId }) => {
  await device.launchApp(bundleId!);

  await testingbot.annotate('starting checkout');   // shows in the session timeline
  await testingbot.throttle('3G');
  await expect(screen.getByText('Order placed')).toBeVisible();

  console.log(testingbot.dashboardUrl());
});
```

### Available commands

| Command | TestingBot command | What it does |
| --- | --- | --- |
| `throttle(conditions)` | `tb:throttle` | Network conditions mid-test: `'Edge'`, `'3G'`, `'4G'`, `'airplane'`, `'disable'`, or `{ downloadSpeed, uploadSpeed, latency, loss }` (kb/s, ms). Reset automatically at the end of the test. |
| `annotate(text)` | `tb:test-context` | Logs a step into the session's command list, so the timeline shows what the test was doing. |
| `setName(name)` | `tb:test-name` | Names the session on the dashboard. Wins over the automatic test-name at run end. |
| `setBuild(build)` | `tb:test-build` | Groups the session under a build. Wins over the `build` option / CI build at run end. |
| `setTags([...])` | `tb:test-tags` | Tags the session. |
| `setResult(passed)` | `tb:test-result` | Overrides the pass/fail verdict the driver reports at run end — use it for outcomes mobilewright cannot see. |
| `updateInfo({...})` | `tb:test-info` | Bulk update: `name`, `build`, `public`, `statusMessage`, `extra`. `name`, `build` and `statusMessage` win over the run-end report. |
| `breakpoint()` | `tb:break` | Pauses the session for manual inspection with a live view. Debugging only — never leave it in CI. |
| `shell(command, args)` | `mobile: shell` | ADB shell on Android (whitelisted subset on physical devices). |
| `execute(script, ...args)` | any | Escape hatch for any Appium or TestingBot execute-script command. |
| `sessionId()` / `dashboardUrl()` | — | This test's TestingBot session id and dashboard link. |

Notes:

- **Throttling is reset automatically** when the test's device session is
  released, so slow-network conditions never leak into the next test that
  reuses the device.
- Calling a command outside a test body raises an explanatory error rather
  than a null-reference.

### Recipe: name every session after its test

```ts
test.beforeEach(async ({ device }, testInfo) => {
  await testingbot.setName(testInfo.title);
  await testingbot.setTags([testInfo.project.name]);
});
```

Requesting the `device` fixture is what makes the session exist before the
hook runs. With `sessionPerTest: true` each session gets exactly one name;
in pooled mode the last test to run on a session wins (the driver still
reports per-test verdicts afterwards — see above).

## Testing localhost / staging servers (TestingBot Tunnel)

Either run a [TestingBot Tunnel](https://testingbot.com/support/tunnel) yourself and pass its identifier:

```ts
driver: new TestingBotDriver({ tunnelIdentifier: 'my-tunnel' })
```

or let the driver manage one around the run (requires Java and `npm install --save-dev testingbot-tunnel-launcher`):

```ts
driver: new TestingBotDriver({ tunnel: true })                    // identifier generated per run
driver: new TestingBotDriver({ tunnel: { identifier: 'ci-42' } }) // named tunnel
```

The driver starts the tunnel before any device is allocated and closes it after the run. TestingBot only routes mobile sessions through a tunnel they name, so with `tunnel: true` the driver generates a run-unique identifier (`mobilewright-xxxxxxxx`) and puts it in every session it starts.

On the device, address your machine as **`local.testingbot.com`** instead of `localhost` (it resolves to `127.0.0.1` and goes through the tunnel; Android's Chrome and WebViews never send `localhost` to a proxy) — e.g. point the app's API base URL at `http://local.testingbot.com:3000`.

## Running in CI (GitHub Actions example)

```yaml
jobs:
  mobile-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20.19, cache: npm }
      - run: npm ci
      - run: npx mobilewright test
        env:
          TESTINGBOT_KEY: ${{ secrets.TESTINGBOT_KEY }}
          TESTINGBOT_SECRET: ${{ secrets.TESTINGBOT_SECRET }}
          # build name auto-detects as "owner/repo #run" — no config needed
```

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `TestingBot credentials are missing` | Set `TESTINGBOT_KEY` / `TESTINGBOT_SECRET`, or pass `{ key, secret }`. |
| `TestingBot sessions must start with an app` | List the app in the project's `installApps`, or in the driver's `apps` option (per platform / device type). |
| `No TestingBot real device matches ...` / `No TestingBot simulator matches ...` | The criteria matched nothing in the catalog — check [available devices](https://testingbot.com/support/devices), loosen `osVersion`/`deviceName`. |
| Allocation waits for minutes | The matching device is busy; TestingBot queues the session until it frees up (bounded by `allocationTimeout`). |
| `device allocation timed out` (mobilewright 1.x) / `Test timeout ... while setting up "device"` (0.0.x) | More `workers` than your plan's parallel limit: TestingBot queues up to 2× the limit server-side and the rest wait for a free slot. The driver warns with your plan's number — set `workers` to at most that, or raise `use.allocationTimeout` (1.x, default 15 min) / the test `timeout` (0.0.x). |
| `... is a simulator-only build and cannot be installed on a real device` | Build a test-signed `.ipa` for `deviceType: 'real'` projects. |
| `"..." is not installed on this device` | The config's `bundleId` is not the package id of the build in `apps` (check with `aapt2 dump packagename app.apk`), or a stale `bundleId`/env override is in play. |
| `could not install "..." mid-session` | The device rejected the build: iOS simulators need a zipped `.app`, real iPhones a test-signed `.ipa`; check the app's minimum OS version too. Apps the session starts with (`apps` / `installApps`) are never installed twice. |
| Modifier chords fail on iOS | XCUITest cannot hold modifier keys; chords are Android-only (`clearText()` handles iOS differently). |
| Sessions show the run summary instead of a test name | The session hosted several tests: each one is listed under **Tests in this session** on its page. `sessionPerTest: true` gives each test its own session (and video) instead. |
| An iOS project never gets a device in a mixed Android + iOS run | mobilewright's pool keeps idle slots of the other platform and the waiting test never times out. Run each platform in its own `mobilewright test --project ...` invocation, or raise `workers`. |
| `toBeVisible()` fails on iOS for an element that is on screen | XCUITest reports elements drawn under a sibling as invisible. Set `visibility: 'bounds'`. |
| A session shows no pass/fail at all | The driver could not tell which test ran in it and declined to guess. Run with `DEBUG=testingbot:observer` — it logs the session id and why. |
| `DEBUG=testingbot:*` | Prints every allocation, hub command, upload, and report the driver performs. |

## How it maps to TestingBot

| mobilewright concept | TestingBot implementation |
| --- | --- |
| device allocation | Appium session on `hub.testingbot.com` (the session UUID is the device id); busy devices queue server-side |
| app install | uploaded to TestingBot storage at allocation time and passed as `appium:app`, helper apps as `appium:otherApps` (re-signed automatically for real iOS); later `installApp()` calls upload the file and use `mobile: installApp` (re-signed on real iOS too) |
| taps/swipes/gestures | W3C pointer actions |
| view hierarchy | Appium page source, mapped to mobilewright's `ViewNode` tree |
| geolocation | Appium's platform extensions: `mobile: setGeolocation`/`mobile: resetGeolocation` (Android), `mobile: setSimulatedLocation`/`mobile: clearSimulatedLocation` (iOS) |
| software keyboard | `mobile: isKeyboardShown` / `mobile: hideKeyboard`; `hideKeyboard()` re-checks and fails if the keyboard stays up |
| webviews | Appium contexts (`webViewBridge`) |
| pass/fail reporting | `PUT /v1/tests/:session` via the `TestObserver` hooks |
| git metadata | commit/branch/author/subject from the run report → session `extra` + branch tag |
| video | recorded by TestingBot; `startRecording({ output })` downloads the MP4 locally at run end |

## Current limitations

- One TestingBot session may host several mobilewright tests unless `sessionPerTest: true`; a multi-test session keeps one name and fails if any test on it failed.
- **Run Android and iOS projects in separate invocations** (`--project android`, then `--project ios`) unless `workers` exceeds the number of projects. mobilewright's device pool never evicts an idle slot of one platform to make room for the other, so with every slot holding an Android session an iOS test waits indefinitely (mobilewright 1.1 starts the allocation timeout only once an allocation begins). With the default `workers: 1`, any config mixing platforms hits this.
- Modifier key chords (driver-level `pressKeys(['ctrl+a'])`, not exposed by mobilewright 1.x's public API) work on Android only — XCUITest cannot hold modifier keys.
- `pressButton` on iOS supports `HOME`, `VOLUME_UP`, `VOLUME_DOWN` (real devices only — simulators reject the volume buttons), and `BACK` (performed as the system left-edge swipe, so `screen.goBack()` works in navigation stacks); `listApps()` reports the user-installed apps on Android and real iOS devices (`pm list packages -3` / XCUITest `mobile: listApps`, without TestingBot's own tooling) and the foreground app on iOS simulators.
- Screenshots are always PNG. `locator.screenshot()` is cropped to the element and `screenshot({ scale })` downscales. `applyDeviceSettings` turns Android animations off best-effort via `mobile: shell` (a no-op on iOS).
- `setGeolocation` needs the platform driver's location extension to be available: emulators and simulators always are, real devices depend on the OS version TestingBot's Appium build supports (iOS 17+ for XCUITest).
- `setFoldState` (protocol 0.0.62) throws: Appium has no hinge control for TestingBot's foldables.
- Real iOS devices need a test-signed `.ipa`; simulator builds are rejected on real devices with a clear error.
- While attached to a webview, the session's single Appium context is the web layer.

## Development

```bash
npm install
npm test          # unit + FakeHub integration tests (no credentials needed)
npm run build
```

Live e2e tests against a real TestingBot account live in `e2e/` (see `e2e/mobilewright.config.ts`).

`e2e/live.config.ts` runs feature checks (hierarchy speed, fill, element screenshots, iOS back navigation, per-test reporting) against TestingBot's public sample app, so it needs no local builds:

```bash
cd e2e && npm install --no-save mobilewright@latest @mobilewright/test@latest
TESTINGBOT_KEY=... TESTINGBOT_SECRET=... npx mobilewright test -c live.config.ts --project android-emulator
# E2E_SESSION_PER_TEST=1, E2E_FORCE_FAIL=1, E2E_RETRIES=1, E2E_VISIBILITY=bounds, E2E_NO_TUNING=1 toggle scenarios
```

### Releasing

Update `CHANGELOG.md` first — it ships inside the published tarball.


```bash
npm version minor -m "Release v%s"      # patch | minor | major
git push --follow-tags
gh release create "v$(node -p "require('./package.json').version")" --generate-notes
```

## License

Apache-2.0
