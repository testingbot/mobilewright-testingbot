# Changelog

## 0.9.0 — 2026-12-14

Fixes found by running every example in the TestingBot documentation
against the live grid.

### Added
- **Apps from mobilewright's `installApps`.** With no driver `apps` option for
  the platform, the session starts with the project's `installApps` (first =
  app under test, the rest as helper apps) and reports them as installed, so
  the app list no longer has to be declared twice.
- **Mid-session installs.** `installApp()` with an app the session did not
  start with uploads it (local file) and installs it through `mobile:
  installApp`; TestingBot re-signs it on real iOS devices.
- **Each test of a pooled session on the dashboard.** As a test ends, the
  driver records it under the session it ran in (`POST /v1/tests/:id/results`:
  name, verdict, error, duration), and the session's page lists it with a
  link into the video. Servers without the endpoint are asked once per run.
- **`listApps()` lists installed apps**: `pm list packages -3` on Android,
  `mobile: listApps` on real iOS, without TestingBot's own tooling. iOS
  simulators still report the foreground app.

### Fixed
- **`deviceId` pins never ran a test.** mobilewright's pool grants a slot only
  when `slot.deviceId === criteria.deviceId`, but the slot carried the session
  UUID, so the test waited forever on an allocated device. A pinned slot now
  carries the catalog id and the session is looked up from it (in every
  process); a second slot for the same pinned device waits for the pool
  instead of queueing at the hub behind the run's own session.
- **`tunnel: true` did not route any traffic.** TestingBot only routes mobile
  sessions through a tunnel they name; the driver now generates a run-unique
  identifier for an anonymous tunnel and passes it to workers.
- **Helper apps failed on Android** with `'otherApps' must be of type string`:
  UiAutomator2 takes a JSON-array string. Helper apps are also sent as storage
  download URLs, since the hub resolves `tb://` only for `appium:app`.
- **`device.goto()` / `openUrl()` failed on Android** with `URI and package
  arguments are required`. Android now opens URLs with a VIEW intent
  (`am start`), falling back to `mobile: deepLink` with a package.
- **`setResult()`, `setBuild()`, `setName()` and `updateInfo()` were undone at
  run end** by the automatic report. Values a test sets explicitly now win.
- **Concurrent runs from one directory reported to each other's sessions**:
  the shared run file was keyed by cwd. It is now keyed by a per-run id the
  coordinator hands to its workers.

## 0.8.0 — 2026-12-02

Supports mobilewright 1.0 (`@mobilewright/protocol` 1.0.0).

### Added
- `isKeyboardVisible()` and `hideKeyboard()` — required by `MobilewrightSession`
  as of protocol 1.0.0. Routed through `mobile: isKeyboardShown` /
  `mobile: hideKeyboard`, with the legacy `/appium/device/*` endpoints as a
  fallback. `hideKeyboard()` is a no-op when no keyboard is showing and throws
  when it is still up afterwards, as the protocol requires.

### Changed
- The `@mobilewright/protocol` peer range now also accepts `^1.0.0`
  (`>=0.0.53 <0.1.0 || ^1.0.0`).
- CI runs the floor leg on Node 20.19 and the latest-upstream legs (CI matrix
  and nightly) on Node 22.12, mobilewright 1.x's own floor.

## 0.7.0 — 2026-11-10

### Added
- **Exact per-test reporting.** The driver reads Playwright's `test.info()`
  inside `connect()`/`disconnect()` (which run inside the test), so each
  session's test and outcome are known exactly instead of reconstructed from
  timestamps. With `sessionPerTest` each session is named after its test as it
  starts (`describe › title (retry N)`) and gets its verdict when the test
  ends; pooled sessions fail if any test on them failed. Every test in the
  Playwright report links to its TestingBot session. The timing-based join
  remains as the fallback.
- **Element screenshots.** `locator.screenshot()` is cropped to the element
  (points → pixels via the screen scale) and `screenshot({ scale })`
  downscales; previously both returned the full screen.
- **`screen.goBack()` on iOS** performs the system left-edge back swipe
  instead of throwing.
- **`snapshotTuning`** option, on by default: `waitForIdleTimeout: 0` (plus
  `animationCoolOffTimeout: 0` on iOS) once per session. Measured on
  production: fill + assert 7.3s → 3.5s on an Android emulator, 3.4s → 2.95s
  on an iOS simulator. `false` keeps the server defaults.
- **`visibility: 'bounds'`** option: judge `isVisible` by frame size, like
  local mobilecli.
- **`allocationRetryDelay`** option: a "no device available" error while the
  run holds no session is retried with backoff (5s doubling to 30s) until
  the pool gives up. mobilewright's pool only retries when one of its own
  slots is released, so such a test previously idled until its timeout.

### Fixed
- `fill()` / `clearText()` on iOS now clear the focused field through its
  element reference. XCUITest's page source has no focused flag, and React
  Native fields put the caret at the start, so the old backspace fallback
  never removed anything (`fill('7')` on a field holding `0` gave `70`).
- Rotated `sessionPerTest` sessions now correct the test's `device.model` /
  `device.osVersion` annotations, which described the pool slot's first
  session.

## 0.6.0 — 2026-10-28

Tracks `@mobilewright/protocol` 0.0.67.

### Added
- `fill(text)` — required by `MobilewrightSession` as of protocol 0.0.67.
  Clears the focused field (as `clearText()` does), then types `text`;
  `fill('')` only clears.
- `clearAppData(bundleId)` — required as of protocol 0.0.67. Routed through
  Appium's `mobile: clearApp` (`pm clear` on Android, which also resets runtime
  permissions; simulator-only on iOS).

## 0.5.0 — 2026-09-30

Tracks `@mobilewright/protocol` 0.0.62.

### Added
- `setFoldState(state)` — required by `MobilewrightSession` as of protocol
  0.0.62. It throws a descriptive error: neither UiAutomator2 nor XCUITest
  exposes a hinge control, so there is no way to fold a TestingBot device.
- The `FoldState` type is exported, declared locally like `Geolocation` since
  it does not exist in 0.0.53.

## 0.4.0 — 2026-09-07

Tracks `@mobilewright/protocol` 0.0.56.

### Added
- `setGeolocation(geolocation | null)` — required by `MobilewrightSession` as of
  protocol 0.0.56. Routed through the platform drivers' own extensions
  (`mobile: setGeolocation` / `mobile: resetGeolocation` on UiAutomator2,
  `mobile: setSimulatedLocation` / `mobile: clearSimulatedLocation` on XCUITest)
  rather than the deprecated, Android-only `/location` endpoint. Emulators and
  simulators always support it; real devices depend on the OS version
  TestingBot's Appium build covers (iOS 17+ for XCUITest).
- `testingbotDriver({ ... })` — a factory equivalent to
  `new TestingBotDriver({ ... })`, for config files that read better as
  configuration. The constructor is unchanged.
- The `Geolocation` type is exported. It is declared locally rather than
  re-exported from the protocol: the type does not exist in 0.0.53, the floor
  of the supported peer range, and the shape is identical.

### Changed
- **Node floor raised to 20.19** (from 18), matching `mobilewright`'s own
  `engines.node` since 0.0.56. Nothing in this package needed the bump; it was
  already unreachable to run the driver on Node 18.

### Known gaps
- `ScreenshotOptions.clip`, also new in protocol 0.0.56, is not honoured —
  `screenshot({ clip })` returns the full screen uncropped. TestingBot returns a
  whole-screen PNG with no server-side crop, so supporting it means cropping
  client-side.

## 0.3.1 — 2026-08-25

- Fix the `init` scaffold emitting a config that failed to typecheck under
  strict TypeScript.
- Add the `sessionPerTest` attribution repro to the e2e harness.

(0.3.0 was tagged but never published; its change is listed below.)

## 0.3.0 — 2026-08-25

### Fixed
- **Session-to-test attribution.** A passing test's session could be reported
  with the run-level verdict: any session the observer could not join to a test
  fell through to the run aggregate. Sessions are now attributed by *worker
  identity* — Playwright's worker index, visible to both the worker process and
  the run report — with timing used only to break ties within a worker. A
  session that still cannot be attributed gets its build, tags and extra data
  but **no** verdict; the driver abstains rather than name a session after the
  wrong test. Every abstention is logged under `DEBUG=testingbot:observer`.

  Verified over 11 live runs, including concurrent ones where one worker's
  session ran entirely inside another worker's window and timing alone was
  genuinely ambiguous.

## 0.2.0 — 2026-08-17

First substantive public release.

### Devices and sessions
- Device allocation as an Appium session on `hub.testingbot.com`; the session
  UUID is the pool's device id and workers re-attach to it by id. Busy devices
  queue server-side.
- Virtual-device criteria (`deviceName` patterns, `osVersion` ranges) resolved
  against the `/v1/browsers` catalog; real devices picked from the full device
  list, preferring idle ones.
- Allocation aligned with the hub's queueing model, including the plan's
  parallel-plus-queue cap classified as retriable, and a warning when a run asks
  for more parallel sessions than the plan allows.
- `sessionPerTest: true` for a fresh TestingBot session per test.
- Driver-managed TestingBot Local tunnels (`tunnel: true`, or a named tunnel).

### Apps
- Apps declared per platform slot and uploaded to TestingBot storage at
  allocation time, passed as `appium:app`; helper apps via `appium:otherApps`.
  Uploads are deduplicated by sha256 within a run.
- Launch failures are diagnosed: a bundle id that is simply not installed is
  distinguished from a genuinely missing launcher activity.

### Reporting
- A bundled `TestObserver`: session names, pass/fail, build, and git metadata
  (commit, branch, author, subject) pushed to TestingBot; session videos
  downloaded to `RecordingOptions.output` at run end.
- TestingBot runtime commands available inside tests via the `testingbot`
  helper (`throttle`, `shell`, `setName`, `setBuild`, `setTags`, `setResult`,
  `annotate`, `updateInfo`, `breakpoint`, `execute`).

### Other
- `webViewBridge` over Appium contexts.
- `npx @testingbot/mobilewright-driver init` scaffolder.
- Published via npm trusted publishing (OIDC) — no publish token anywhere.

## 0.1.0 — 2026-08-17

Initial release: allocation via Appium sessions, app install carried in the
session capabilities, and observer-based reporting.
