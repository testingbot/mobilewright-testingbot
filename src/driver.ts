import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import createDebug from 'debug';
import {
  NoDeviceAvailableError,
  type AllocatedDevice,
  type Bounds,
  type AllocationCriteria,
  type AppInfo,
  type ConnectionConfig,
  type DeviceInfo,
  type DeviceSettings,
  type DeviceType,
  type GestureSequence,
  type HardwareButton,
  type LaunchOptions,
  type ListDevicesOptions,
  type MobilewrightDriver,
  type Orientation,
  type Platform,
  type RecordingOptions,
  type RecordingResult,
  type ScreenSize,
  type ScreenshotOptions,
  type Session,
  type SwipeDirection,
  type SwipeOptions,
  type TestObserver,
  type ViewNode,
} from '@mobilewright/protocol';
import {
  doubleTapActions,
  edgeSwipeBackActions,
  gestureActions,
  longPressActions,
  swipeActions,
  tapActions,
} from './actions.js';
import { AppStorage } from './app-storage.js';
import { appsForCriteria, buildCapabilities, type PinnedDevice } from './capabilities.js';
import { DeviceCatalog } from './device-catalog.js';
import { RestApiError, SessionNotActiveError, toAllocationError, withAllocationContext } from './errors.js';
import { Keepalive } from './keepalive.js';
import { parseChord, toAndroidKeyPress, toW3CKeyActions, typeTextActions } from './keys.js';
import { TestingBotTestObserver } from './observer.js';
import { requireCredentials, resolveOptions, TUNNEL_ID_ENV, type ResolvedOptions, type TestingBotDriverOptions } from './options.js';
import { RestApiClient, type SessionResult, type UserInfo } from './rest-api.js';
import { transformPng } from './png.js';
import { RUN_ID_ENV, RunLog, type SessionOverride } from './run-log.js';
import { attemptName, attemptOutcome, currentTestInfo } from './test-info.js';
import { exactVerdict } from './observer.js';
import { setActiveDriver, type ThrottlePreset, type ThrottleProfile } from './session-commands.js';
import { TunnelManager } from './tunnel.js';
import { AppiumWebViewBridge } from './webview.js';
import { WebDriverClient } from './webdriver-client.js';

const debug = createDebug('testingbot:driver');

/**
 * Mirrors `Geolocation` from `@mobilewright/protocol`, which only gained the
 * type in 0.0.56. Declaring it here keeps the driver compiling against the
 * 0.0.53 floor of the peer range; the shape is identical, so the class still
 * satisfies `MobilewrightSession` on newer protocols.
 */
export interface Geolocation {
  /** Latitude in degrees, between -90 and 90. */
  latitude: number;
  /** Longitude in degrees, between -180 and 180. */
  longitude: number;
}

/**
 * Mirrors `FoldState` from `@mobilewright/protocol`, which only gained the
 * type in 0.0.62. Declared locally for the same reason as `Geolocation`.
 */
export type FoldState = 'folded' | 'half-open' | 'open' | number;

interface AllocatedSession {
  sessionId: string;
  platform: Platform;
  deviceName?: string;
  osVersion?: string;
  /** Set only when this allocation pinned a catalog device by name. */
  pinnedName?: string;
}

interface ActiveSession {
  sessionId: string;
  platform: Platform;
  deviceType?: DeviceType;
  screenSize?: ScreenSize;
  /** Wall-clock ms of connect(); brackets the test in sessionPerTest mode. */
  connectedAt: number;
  /** Set once tb:throttle applied non-default conditions in this test. */
  throttled?: boolean;
}

const ANDROID_BUTTON_KEYCODES: Record<HardwareButton, number> = {
  HOME: 3,
  BACK: 4,
  POWER: 26,
  VOLUME_UP: 24,
  VOLUME_DOWN: 25,
  ENTER: 66,
  DPAD_UP: 19,
  DPAD_DOWN: 20,
  DPAD_LEFT: 21,
  DPAD_RIGHT: 22,
  DPAD_CENTER: 23,
  APP_SWITCH: 187,
  LOCK: 26, // same as POWER — locks the screen
};

/** Default snapshot tuning per platform (see the `snapshotTuning` option). */
const SNAPSHOT_TUNING: Record<Platform, Record<string, unknown>> = {
  android: { waitForIdleTimeout: 0 },
  ios: { waitForIdleTimeout: 0, animationCoolOffTimeout: 0 },
};

// XCUITest's mobile: pressButton supports exactly these names on iOS.
const IOS_BUTTON_NAMES: Partial<Record<HardwareButton, string>> = {
  HOME: 'home',
  VOLUME_UP: 'volumeup',
  VOLUME_DOWN: 'volumedown',
};

/**
 * Allocation criteria with the app list mobilewright 1.x passes to allocate()
 * (`installApps`); declared locally so the driver still builds against 0.0.x.
 */
type AppCriteria = Pick<AllocationCriteria, 'platform' | 'deviceType'> & { installApps?: string[] };

/**
 * Mobilewright driver for TestingBot's device cloud.
 *
 * The WebDriver session is the allocation: `allocate()` creates an Appium
 * session on hub.testingbot.com and hands its UUID to the device pool as the
 * deviceId; worker processes `connect()` to that UUID over plain stateless
 * HTTP. `disconnect()` only detaches (the pool re-grants slots without
 * re-allocating) — the session actually ends in `release()`/`dispose()`.
 */
export class TestingBotDriver implements MobilewrightDriver {
  readonly observer: TestObserver | undefined;
  /** WebView support via Appium contexts (its presence signals capability). */
  readonly webViewBridge: AppiumWebViewBridge;

  private readonly options: ResolvedOptions;
  private readonly hub: WebDriverClient;
  private readonly api: RestApiClient;
  private readonly catalog: DeviceCatalog;
  private readonly storage: AppStorage;
  private readonly keepalive: Keepalive;
  private readonly runLog: RunLog;
  private readonly tunnel = new TunnelManager();

  /** Sessions created by this instance's allocate() (coordinator process). */
  private readonly allocated = new Map<string, AllocatedSession>();
  /** Every session ever allocated this run — release() does NOT remove
   *  entries, because the observer must report sessions the pool released
   *  before onRunEnd fires (which, with Playwright's teardown ordering, is
   *  all of them). */
  private readonly everAllocated = new Map<string, AllocatedSession>();
  /** Pool device id -> session id, for slots pinned with `deviceId` (coordinator). */
  private readonly aliasedSessions = new Map<string, string>();
  /** Set once the API answered that it has no per-test results endpoint. */
  private sessionResultsUnsupported = false;
  /** Refcount of real-device names pinned by in-flight/live allocations. */
  private readonly pinCounts = new Map<string, number>();
  /** The session this instance is connected to (worker process). */
  private active: ActiveSession | undefined;
  /** sessionPerTest: pool slots whose original session this instance has already probed/used. */
  private readonly rotatedDeviceIds = new Set<string>();
  /** Plan limits from GET /v1/user, for the over-parallelism warning. */
  private userInfo: UserInfo | undefined;
  /** Allocations currently waiting on POST /session. */
  private inFlightAllocations = 0;
  private warnedAboutParallelism = false;

  constructor(options: TestingBotDriverOptions = {}) {
    this.options = resolveOptions(options);
    this.hub = new WebDriverClient(this.options.hubUrl, this.options.commandTimeout);
    this.api = new RestApiClient(this.options.apiUrl, this.options.key, this.options.secret);
    this.catalog = new DeviceCatalog(this.api);
    this.storage = new AppStorage(this.api);
    this.keepalive = new Keepalive(this.hub);
    this.runLog = new RunLog();
    this.webViewBridge = new AppiumWebViewBridge(this.hub, () => this.session().sessionId);
    this.observer = this.options.testResults === 'off'
      ? undefined
      : new TestingBotTestObserver(this.api, {
        // Union of coordinator-allocated sessions and (with sessionPerTest)
        // the per-test sessions workers logged to the shared run file;
        // a timed worker record wins over the coordinator's untimed one.
        sessions: () => {
          const byId = new Map(
            [...this.everAllocated.keys()].map((sessionId) => [sessionId, { sessionId, spans: 0 }]),
          );
          for (const record of this.runLog.sessions()) byId.set(record.sessionId, record);
          return [...byId.values()];
        },
        build: this.options.build,
        extra: this.options.extra,
        recordings: () => this.runLog.recordings(),
        overrides: () => this.runLog.overrides(),
      });
  }

  // ─── DeviceAllocator ────────────────────────────────────────────

  async prepare(): Promise<void> {
    requireCredentials(this.options);
    // A fresh run id gives this run its own run file (worker processes inherit
    // the variable), so concurrent runs from one directory stay apart.
    process.env[RUN_ID_ENV] = randomUUID();
    this.runLog.truncate();
    this.userInfo = await this.api.getUser();
    debug('credentials verified against %s (plan %s, parallel %s vm / %s device)',
      this.options.apiUrl, this.userInfo.plan, this.userInfo.max_concurrent, this.userInfo.max_concurrent_mobile);
    if (this.options.tunnel && !this.options.tunnelIdentifier) {
      // The hub only routes mobile sessions through a tunnel they name, so an
      // anonymous `tunnel: true` gets a run-unique identifier. Workers inherit
      // it through the environment for the sessions they start themselves.
      this.options.tunnelIdentifier = `mobilewright-${randomUUID().slice(0, 8)}`;
      process.env[TUNNEL_ID_ENV] = this.options.tunnelIdentifier;
    }
    await this.tunnel.start(this.options);
  }

  /**
   * mobilewright's pool re-queues a NoDeviceAvailableError and only retries
   * when one of its own slots is released. With no session held by this run,
   * nothing is ever released, so the test would idle until its allocation
   * timeout even if a device frees up seconds later. Retry here instead, with
   * backoff, until the pool's signal aborts (or allocationTimeout without one).
   */
  async allocate(
    criteria: AllocationCriteria,
    takenDeviceIds: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<AllocatedDevice> {
    const deadline = signal ? Infinity : Date.now() + this.options.allocationTimeout;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.allocateOnce(criteria, takenDeviceIds, signal);
      } catch (err) {
        if (!(err instanceof NoDeviceAvailableError) || signal?.aborted) throw err;
        if (this.allocated.size > 0) {
          debug('no device available; this run holds %d session(s), handing back to the pool', this.allocated.size);
          throw err;
        }
        const delay = Math.min(this.options.allocationRetryDelay * 2 ** (attempt - 1), 30_000);
        if (Date.now() + delay > deadline) throw err;
        debug('no device available (%s); retry %d in %dms', err.message, attempt, delay);
        if (!(await sleep(delay, signal))) throw err;
      }
    }
  }

  private async allocateOnce(
    criteria: AllocationCriteria,
    _takenDeviceIds: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<AllocatedDevice> {
    requireCredentials(this.options);
    // takenDeviceIds is unused: every allocate() creates a fresh, exclusive
    // WebDriver session; physical-device contention is handled server-side.
    this.warnIfOverParallel(criteria);

    let pinned: PinnedDevice | undefined;
    let reservedName: string | undefined;
    if (criteria.deviceId) {
      if (this.aliasedSessions.has(criteria.deviceId)) {
        // One physical device: a second slot for it can only be served once
        // the first is released — hand back to the pool instead of queueing
        // at the hub behind our own session.
        throw new NoDeviceAvailableError(`device ${criteria.deviceId} is already held by this run`);
      }
      pinned = await this.catalog.resolveDeviceId(criteria.deviceId);
    } else if (criteria.deviceType === 'real') {
      // pickRealDevice increments pinCounts synchronously before returning,
      // so concurrent allocates (the pool fires them without awaiting) see
      // each other's picks and spread across devices.
      pinned = await this.catalog.pickRealDevice(criteria, this.pinCounts);
      reservedName = pinned.deviceName;
    } else if (criteria.osVersion || criteria.deviceNamePattern) {
      // Virtual devices: resolve osVersion ranges and deviceName regexes
      // against the simulator/emulator catalog (GET /v1/browsers) — the hub's
      // own name matching is not regex-based for virtual devices.
      pinned = await this.catalog.pickVirtualDevice(criteria);
    }

    // TestingBot sessions must start with an app — resolve and upload the
    // configured one now so it can ride along in the allocation caps.
    const appSources = this.appSourcesFor(criteria);
    const appUrls = await this.resolveAppUrls(criteria, appSources);
    if (appUrls.length && criteria.platform) {
      // Workers rotating sessions per test reuse these uploads instead of
      // re-uploading the binaries, and installApp() in any worker accepts the
      // apps the session started with.
      this.runLog.append({ type: 'app', platform: criteria.platform, deviceType: criteria.deviceType, urls: appUrls, sources: appSources });
    }
    // Apps taken from mobilewright's installApps are installed with the
    // session; reporting them keeps the fixture from installing them again.
    const installedApps = ((criteria as AppCriteria).installApps ?? []).filter((app) => appSources.includes(app));

    const capabilities = buildCapabilities(criteria, this.options, pinned, appUrls);
    debug('allocating: %o', { ...capabilities.alwaysMatch, 'tb:options': '[redacted]' });

    if (signal?.aborted) {
      throw new NoDeviceAvailableError('allocation aborted before it started');
    }

    // POST /session queues inside the hub until a matching device frees up
    // (up to its 390s queue TTL). Aborting the socket is the correct way to
    // give up: the hub's 'aborted' handler removes the pending queue entry,
    // so nothing leaks. The one race — the response arriving just as the
    // pool aborts — is handled by deleting the session that slipped through.
    let sessionId: string;
    let caps: Record<string, unknown>;
    this.inFlightAllocations += 1;
    try {
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        ({ sessionId, capabilities: caps } = await this.hub.newSession(capabilities, {
          timeout: this.options.allocationTimeout,
          signal: controller.signal,
        }));
      } catch (err) {
        if (signal?.aborted) {
          debug('allocation aborted while queued — hub dropped the pending request');
          throw new NoDeviceAvailableError('allocation aborted');
        }
        throw withAllocationContext(toAllocationError(err), describeAllocation(criteria));
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
      if (signal?.aborted) {
        debug('allocation resolved as the pool aborted, deleting session %s', sessionId);
        await this.hub.deleteSession(sessionId)
          .catch(() => this.api.stopTest(sessionId).catch(() => { }));
        throw new NoDeviceAvailableError('allocation aborted');
      }
    } catch (err) {
      if (reservedName) this.unpin(reservedName);
      throw err;
    } finally {
      this.inFlightAllocations -= 1;
    }

    const platform = criteria.platform ?? (String(caps['platformName']).toLowerCase() === 'ios' ? 'ios' : 'android');
    await this.applySnapshotTuning(sessionId, platform);
    const session: AllocatedSession = {
      sessionId,
      platform,
      deviceName: pinned?.deviceName ?? str(caps['appium:deviceName'] ?? caps['deviceName']),
      osVersion: pinned?.platformVersion ?? str(caps['appium:platformVersion'] ?? caps['platformVersion']),
      pinnedName: reservedName,
    };
    this.allocated.set(sessionId, session);
    this.everAllocated.set(sessionId, session);
    // mobilewright's pool matches a `deviceId` criterion against the slot's
    // deviceId, so a pinned slot must carry the catalog id, not the session
    // UUID — otherwise no test is ever granted the slot. The alias lets every
    // process find the session behind it.
    const poolDeviceId = criteria.deviceId ?? sessionId;
    if (poolDeviceId !== sessionId) {
      this.aliasedSessions.set(poolDeviceId, sessionId);
      this.runLog.append({ type: 'alias', poolDeviceId, sessionId });
    }
    if (this.options.sessionPerTest) {
      // Workers rotating sessions on this slot need its device filter, which
      // mobilewright's connect() does not forward.
      this.runLog.append({
        type: 'slot',
        deviceId: poolDeviceId,
        deviceType: criteria.deviceType,
        osVersion: criteria.osVersion,
        deviceNamePattern: criteria.deviceNamePattern,
        ...(criteria.deviceId ? { pinnedDeviceId: criteria.deviceId } : {}),
      });
    }
    this.keepalive.start(sessionId);
    debug('allocated session %s (%s %s) — https://testingbot.com/members/tests/%s',
      sessionId, session.deviceName, session.osVersion, sessionId);

    return {
      deviceId: poolDeviceId,
      platform,
      driver: 'testingbot',
      model: session.deviceName,
      osVersion: session.osVersion,
      type: criteria.deviceType,
      ...(installedApps.length ? { installedApps } : {}),
    };
  }

  async release(poolDeviceId: string): Promise<void> {
    const deviceId = this.aliasedSessions.get(poolDeviceId) ?? poolDeviceId;
    this.aliasedSessions.delete(poolDeviceId);
    this.keepalive.stop(deviceId);
    const session = this.allocated.get(deviceId);
    this.allocated.delete(deviceId);
    if (session?.pinnedName) this.unpin(session.pinnedName);
    try {
      await this.hub.deleteSession(deviceId);
      debug('released session %s', deviceId);
    } catch (err) {
      debug('DELETE /session/%s failed (%s), trying REST stop', deviceId, err);
      await this.api.stopTest(deviceId).catch(() => { });
    }
  }

  async dispose(): Promise<void> {
    this.keepalive.stopAll();
    const leftover = [...this.allocated.keys()];
    for (const session of this.allocated.values()) {
      if (session.pinnedName) this.unpin(session.pinnedName);
    }
    this.allocated.clear();
    this.aliasedSessions.clear();
    await Promise.all(leftover.map((id) =>
      this.hub.deleteSession(id).catch(() => this.api.stopTest(id).catch(() => { })),
    ));
    if (leftover.length) debug('disposed %d leftover session(s)', leftover.length);
    await this.tunnel.stop();
  }

  // ─── MobilewrightSession: connection ───────────────────────────

  async connect(config: ConnectionConfig): Promise<Session> {
    const poolDeviceId = config.deviceId;
    if (!poolDeviceId) {
      throw new Error(
        'TestingBotDriver.connect requires a deviceId (the WebDriver session UUID from allocate()). ' +
        'Run through "mobilewright test" so the device pool allocates first.',
      );
    }
    const timeout = config.timeout ?? this.options.commandTimeout;

    // A `deviceId` pin hands the pool the catalog id; find its session.
    const slotSessionId = this.runLog.sessionFor(poolDeviceId);

    if (!this.options.sessionPerTest) {
      // Liveness probe — also validates the id belongs to a live TB session.
      await this.hub.get(slotSessionId, '/orientation', { timeout });
      this.active = { sessionId: slotSessionId, platform: config.platform, deviceType: config.deviceType, connectedAt: Date.now() };
      setActiveDriver(this);
      this.annotateTest(slotSessionId);
      debug('connected to session %s', slotSessionId);
      return { deviceId: poolDeviceId, platform: config.platform };
    }

    // sessionPerTest: the first test on this slot uses the session allocate()
    // created; every later connect starts a fresh one (the previous test's
    // session was deleted in disconnect()). The original may also already be
    // gone when another worker process ran the slot's first test — then the
    // probe fails and we rotate too.
    let sessionId: string | undefined;
    if (!this.rotatedDeviceIds.has(poolDeviceId)) {
      try {
        await this.hub.get(slotSessionId, '/orientation', { timeout });
        sessionId = slotSessionId;
      } catch {
        debug('slot %s has no live session, starting a fresh one', poolDeviceId);
      }
      this.rotatedDeviceIds.add(poolDeviceId);
    }
    let rotated: { model?: string; osVersion?: string } | undefined;
    if (!sessionId) {
      const fresh = await this.startFreshSession(config, poolDeviceId);
      sessionId = fresh.sessionId;
      rotated = { model: fresh.model, osVersion: fresh.osVersion };
    }
    this.active = { sessionId, platform: config.platform, deviceType: config.deviceType, connectedAt: Date.now() };
    setActiveDriver(this);
    await this.nameSessionAfterTest(sessionId);
    this.annotateTest(sessionId, rotated);
    debug('connected to session %s (slot %s)', sessionId, poolDeviceId);
    return { deviceId: poolDeviceId, platform: config.platform };
  }

  async disconnect(): Promise<void> {
    const session = this.active;
    this.active = undefined;
    setActiveDriver(undefined);
    if (!session) return;
    // First thing, before any await: the timed record is what lets the
    // observer attribute this test's verdict to exactly this session, and a
    // session it cannot attribute gets no verdict at all. Nothing in teardown
    // — a hub round-trip, a hung request, the worker dying — may come between
    // the test ending and this line.
    const info = currentTestInfo();
    const outcome = info && attemptOutcome(info);
    this.runLog.append({
      type: 'session',
      sessionId: session.sessionId,
      startedAt: session.connectedAt,
      endedAt: Date.now(),
      workerIndex: workerIndex(),
      ...(outcome ? { test: outcome } : {}),
    });
    if (session.throttled) {
      // A pooled session outlives the test: reset network conditions so they
      // cannot leak into whichever test gets this slot next.
      await this.hub.execute(session.sessionId, 'tb:throttle', ['disable']).catch((err) => {
        debug('could not reset throttling on %s: %s', session.sessionId, err);
      });
    }
    if (this.options.sessionPerTest && outcome && this.options.testResults !== 'off') {
      // This session hosted exactly this attempt: report its verdict now, while
      // the session is alive, instead of relying on the run-end observer alone.
      const update = { ...exactVerdict([outcome]), ...this.runLog.overrides().get(session.sessionId) };
      await this.api.updateTest(session.sessionId, update).catch((err) => {
        debug('could not report verdict for %s: %s', session.sessionId, err);
      });
    }
    if (!this.options.sessionPerTest && info && outcome && this.options.testResults !== 'off') {
      await this.reportSessionResult(session.sessionId, {
        name: attemptName(info),
        status: outcome.status,
        ...(outcome.error ? { statusMessage: outcome.error } : {}),
        durationMs: Date.now() - session.connectedAt,
        retry: outcome.retry,
      });
    }
    if (!this.options.sessionPerTest) {
      // Soft detach only: the pool re-grants this slot to the next test and
      // ends the session via release(). A pooled session that hosted exactly
      // one test is renamed to that test at run end.
      return;
    }
    // sessionPerTest: this test's session ends here; the next connect starts
    // a fresh one. release()/dispose() failures on the long-gone original
    // pool session are swallowed there.
    await this.hub.deleteSession(session.sessionId)
      .catch(() => this.api.stopTest(session.sessionId).catch(() => { }));
    debug('ended per-test session %s', session.sessionId);
  }

  /**
   * The configured apps for an allocation as session-ready URLs: local files
   * are uploaded (tb://). Helper apps (every entry after the first) become
   * download URLs, because the hub resolves tb:// only for the app under test.
   */
  private async resolveAppUrls(
    criteria: AppCriteria,
    sources: string[] = this.appSourcesFor(criteria),
  ): Promise<string[]> {
    const urls: string[] = [];
    for (const [index, app] of sources.entries()) {
      let url = isRemoteApp(app) ? app : (await this.storage.ensureUploaded(app, criteria.deviceType)).app_url;
      if (index > 0 && url.startsWith('tb://')) {
        const entry = await this.api.getStorageEntry(url);
        if (!entry.url) throw new Error(`TestingBotDriver: storage entry ${url} has no download URL for the helper app "${app}".`);
        url = entry.url;
      }
      urls.push(url);
    }
    return urls;
  }

  /**
   * List this test under the pooled session it ran in, so the session's
   * dashboard page shows each test with its own verdict and video position.
   * A server without the endpoint (404) is not asked again in this process.
   */
  private async reportSessionResult(sessionId: string, result: SessionResult): Promise<void> {
    if (this.sessionResultsUnsupported) return;
    try {
      await this.api.reportSessionResult(sessionId, result);
    } catch (err) {
      // 404 without "Could not find test": the server has no results
      // endpoint (or it is switched off), not a missing session.
      if (err instanceof RestApiError && err.httpStatus === 404 && !/could not find test/i.test(err.message)) {
        this.sessionResultsUnsupported = true;
      }
      debug('could not report "%s" in session %s: %s', result.name, sessionId, err);
    }
  }

  /**
   * The apps a session starts with: the driver's `apps` option for this
   * platform/device type, else mobilewright's own `installApps` (first entry =
   * app under test, the rest install alongside it).
   */
  private appSourcesFor(criteria: AppCriteria): string[] {
    const configured = appsForCriteria(criteria, this.options.apps);
    return configured.length ? configured : (criteria.installApps ?? []).filter(Boolean);
  }

  /**
   * Remember a value a test set explicitly (testingbot.setName, ...), so the
   * run-end report does not overwrite it. @internal
   */
  recordOverride(fields: SessionOverride): void {
    this.runLog.append({ type: 'override', sessionId: this.session().sessionId, ...fields });
  }

  /** Create a new hub session for this slot from the connect() config. */
  private async startFreshSession(
    config: ConnectionConfig,
    poolDeviceId: string,
  ): Promise<{ sessionId: string; model?: string; osVersion?: string }> {
    // mobilewright's connect() passes only platform/deviceId/deviceType, so
    // the slot's deviceName/osVersion filter comes from the coordinator's
    // allocate() record. Values on the config win when a caller provides them.
    const slot = this.runLog.slotFor(poolDeviceId);
    const configName = config.deviceName instanceof RegExp ? config.deviceName.source : config.deviceName;
    const criteria: AllocationCriteria = {
      platform: config.platform,
      deviceType: config.deviceType ?? (slot?.deviceType as AllocationCriteria['deviceType']),
      osVersion: config.osVersion ?? slot?.osVersion,
      deviceNamePattern: configName ?? slot?.deviceNamePattern,
    };
    let pinned: PinnedDevice | undefined;
    if (slot?.pinnedDeviceId) {
      pinned = await this.catalog.resolveDeviceId(slot.pinnedDeviceId);
    } else if (criteria.deviceType === 'real') {
      pinned = await this.catalog.pickRealDevice(criteria, this.pinCounts);
    } else if (criteria.osVersion || criteria.deviceNamePattern) {
      pinned = await this.catalog.pickVirtualDevice(criteria);
    }
    // Prefer the app the coordinator already uploaded for this platform.
    let appUrls = criteria.platform ? this.runLog.appUrlsFor(criteria.platform, criteria.deviceType) : undefined;
    if (!appUrls?.length) appUrls = await this.resolveAppUrls(criteria);
    const capabilities = buildCapabilities(criteria, this.options, pinned, appUrls);
    const { sessionId, capabilities: caps } = await this.hub.newSession(capabilities, { timeout: this.options.allocationTimeout });
    this.runLog.append({ type: 'session', sessionId });
    await this.applySnapshotTuning(sessionId, config.platform);
    debug('started per-test session %s — https://testingbot.com/members/tests/%s', sessionId, sessionId);
    return {
      sessionId,
      model: pinned?.deviceName ?? str(caps['appium:deviceName'] ?? caps['deviceName']),
      osVersion: pinned?.platformVersion ?? str(caps['appium:platformVersion'] ?? caps['platformVersion']),
    };
  }

  /**
   * Link the running test to its TestingBot session in Playwright's report.
   * A rotated per-test session can land on a different device than the pool
   * slot's first one, so the fixture's device annotations are corrected too.
   */
  private annotateTest(sessionId: string, device?: { model?: string; osVersion?: string }): void {
    const info = currentTestInfo();
    if (!info) return;
    info.annotations.push({ type: 'TestingBot', description: `https://testingbot.com/members/tests/${sessionId}` });
    for (const annotation of info.annotations) {
      if (annotation.type === 'device.model' && device?.model) annotation.description = device.model;
      if (annotation.type === 'device.osVersion' && device?.osVersion) annotation.description = device.osVersion;
    }
  }

  /** sessionPerTest: name the session after its test as soon as it starts. */
  private async nameSessionAfterTest(sessionId: string): Promise<void> {
    if (this.options.testResults === 'off') return;
    const info = currentTestInfo();
    if (!info) return;
    await this.api.updateTest(sessionId, { name: attemptName(info) }).catch((err) => {
      debug('could not name session %s: %s', sessionId, err);
    });
  }

  /**
   * Turn off the backend's wait-for-idle before each page-source read (see the
   * `snapshotTuning` option). Once per session, best-effort: a server that
   * rejects a setting still leaves a working session.
   */
  private async applySnapshotTuning(sessionId: string, platform: Platform): Promise<void> {
    if (this.options.snapshotTuning === false) return;
    const settings = { ...SNAPSHOT_TUNING[platform], ...this.options.snapshotTuning };
    try {
      await this.hub.post(sessionId, '/appium/settings', { settings });
      debug('snapshot tuning applied to %s: %o', sessionId, settings);
    } catch (err) {
      debug('snapshot tuning rejected on %s (%s), keeping server defaults', sessionId, err);
    }
  }

  // ─── TestingBot-specific session commands ─────────────────────

  /** Run any Appium/TestingBot execute-script command on the live session. */
  async executeScript<T = unknown>(script: string, ...args: unknown[]): Promise<T> {
    return await this.hub.execute<T>(this.session().sessionId, script, args);
  }

  /** WebDriver session id of the device this instance is connected to. */
  currentSessionId(): string {
    return this.session().sessionId;
  }

  /** `tb:throttle` — change network conditions mid-test. */
  async throttle(conditions: ThrottlePreset | ThrottleProfile): Promise<void> {
    const session = this.session();
    await this.hub.execute(session.sessionId, 'tb:throttle', [conditions]);
    const off = conditions === 'disable' || (typeof conditions === 'object' && conditions.disable === true);
    session.throttled = !off;
    debug('throttle %o applied to %s', conditions, session.sessionId);
  }

  // ─── MobilewrightSession: device settings ──────────────────────

  /**
   * Best-effort, fire-and-forget per the protocol: Android animation scales
   * via `mobile: shell` (may be unavailable depending on TestingBot's Appium
   * feature flags — failures are logged, never thrown); iOS has no equivalent.
   */
  async applyDeviceSettings(settings: DeviceSettings): Promise<void> {
    const { sessionId, platform } = this.session();
    if (platform !== 'android' || settings.animations === undefined) return;
    const value = settings.animations === 'off' ? '0' : '1';
    for (const key of ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale']) {
      try {
        await this.hub.execute(sessionId, 'mobile: shell', [{
          command: 'settings',
          args: ['put', 'global', key, value],
        }]);
      } catch (err) {
        debug('applyDeviceSettings: could not set %s (%s)', key, err);
        return; // same failure for the remaining keys — stop early
      }
    }
    debug('animations turned %s', settings.animations);
  }

  // ─── MobilewrightSession: UI hierarchy ─────────────────────────

  async getViewHierarchy(): Promise<ViewNode[]> {
    const { sessionId, platform } = this.session();
    const xml = await this.hub.source(sessionId);
    const { parseHierarchy } = await import('./hierarchy.js');
    return parseHierarchy(xml, platform, this.options.visibility);
  }

  // ─── MobilewrightSession: input ────────────────────────────────

  async tap(x: number, y: number): Promise<void> {
    await this.hub.performActions(this.session().sessionId, tapActions(x, y));
  }

  async doubleTap(x: number, y: number): Promise<void> {
    await this.hub.performActions(this.session().sessionId, doubleTapActions(x, y));
  }

  async longPress(x: number, y: number, duration?: number): Promise<void> {
    await this.hub.performActions(this.session().sessionId, longPressActions(x, y, duration));
  }

  async typeText(text: string): Promise<void> {
    const { sessionId, platform } = this.session();
    if (platform === 'android') {
      // UiAutomator2's typing extension handles unicode; W3C key actions don't.
      await this.hub.execute(sessionId, 'mobile: type', [{ text }]);
    } else {
      await this.hub.performActions(sessionId, typeTextActions(text));
    }
  }

  async pressKeys(keys: string[]): Promise<void> {
    const { sessionId, platform } = this.session();
    const chords = keys.map(parseChord);
    if (platform === 'android') {
      for (const chord of chords) {
        await this.hub.execute(sessionId, 'mobile: pressKey', [toAndroidKeyPress(chord)]);
      }
      return;
    }
    // XCUITest/WDA dispatches complete key events only — held modifiers in
    // W3C key actions do not combine into chords on iOS.
    const chorded = chords.find((c) => c.modifiers.length > 0);
    if (chorded) {
      throw new Error(
        `TestingBotDriver: modifier chords ("${chorded.modifiers.join('+')}+${chorded.key}") are not ` +
        'supported on iOS — XCUITest cannot hold modifier keys. Press single keys instead.',
      );
    }
    await this.hub.performActions(sessionId, toW3CKeyActions(chords));
  }

  async clearText(): Promise<void> {
    const { sessionId, platform } = this.session();
    if (platform === 'android') {
      // Select-all + delete on the focused field.
      await this.pressKeys(['ctrl+a', 'backspace']);
      return;
    }
    // iOS: clear the focused field through its element reference. Backspaces
    // only delete what is left of the caret, and tapping a field (React Native
    // in particular) can put the caret at the start, so key-based deletion
    // leaves the value untouched.
    const active = await this.activeElementId(sessionId);
    if (active) {
      try {
        await this.hub.post(sessionId, `/element/${active}/clear`, {});
        return;
      } catch (err) {
        debug('clearText: element clear failed (%s), falling back to backspaces', err);
      }
    }
    // Fallback: one backspace per character of the focused field's value.
    const { parseHierarchy } = await import('./hierarchy.js');
    const nodes = parseHierarchy(await this.hub.source(sessionId), 'ios');
    const focused = findFocused(nodes);
    const length = focused?.value?.length ?? 40;
    if (length > 0) {
      await this.hub.performActions(sessionId, toW3CKeyActions(
        Array.from({ length }, () => ({ modifiers: [], key: 'backspace' })),
      ));
    }
  }

  /** WebDriver id of the focused element (GET /element/active), if any. */
  private async activeElementId(sessionId: string): Promise<string | undefined> {
    try {
      const ref = await this.hub.get<Record<string, string> | null>(sessionId, '/element/active');
      return ref?.['element-6066-11e4-a52e-4f304ffac5c0'] ?? ref?.['ELEMENT'];
    } catch (err) {
      debug('no active element (%s)', err);
      return undefined;
    }
  }

  /**
   * The protocol only hands us the focused field, so clear it the same way
   * `clearText()` does, then type the new value.
   */
  async fill(text: string): Promise<void> {
    await this.clearText();
    if (text) await this.typeText(text);
  }

  async swipe(direction: SwipeDirection, opts?: SwipeOptions): Promise<void> {
    const { sessionId } = this.session();
    const screen = await this.getScreenSize();
    await this.hub.performActions(sessionId, swipeActions(direction, screen, opts));
  }

  async gesture(gestures: GestureSequence): Promise<void> {
    await this.hub.performActions(this.session().sessionId, gestureActions(gestures));
  }

  async pressButton(button: HardwareButton): Promise<void> {
    const { sessionId, platform } = this.session();
    if (platform === 'android') {
      await this.hub.execute(sessionId, 'mobile: pressKey', [{ keycode: ANDROID_BUTTON_KEYCODES[button] }]);
      return;
    }
    if (button === 'BACK') {
      // iOS has no back button; screen.goBack() lands here. Use the system
      // edge-swipe-back gesture that UINavigationController responds to.
      const screen = await this.getScreenSize();
      await this.hub.performActions(sessionId, edgeSwipeBackActions(screen));
      return;
    }
    const name = IOS_BUTTON_NAMES[button];
    if (!name) {
      throw new Error(`TestingBotDriver: hardware button "${button}" is not supported on iOS`);
    }
    await this.hub.execute(sessionId, 'mobile: pressButton', [{ name }]);
  }

  /**
   * Both UiAutomator2 and XCUITest expose `mobile: isKeyboardShown`; older
   * driver versions only answer the legacy JSONWP endpoint.
   */
  async isKeyboardVisible(): Promise<boolean> {
    const { sessionId } = this.session();
    try {
      return Boolean(await this.hub.execute<boolean>(sessionId, 'mobile: isKeyboardShown', []));
    } catch (err) {
      debug('mobile: isKeyboardShown failed (%s), trying the legacy endpoint', err);
      return Boolean(await this.hub.get<boolean>(sessionId, '/appium/device/is_keyboard_shown'));
    }
  }

  /**
   * Protocol contract: a no-op when no keyboard is showing, and an error when
   * the keyboard stays up. Appium's own hideKeyboard does neither reliably
   * (XCUITest errors when there is nothing to hide, and may "succeed" without
   * dismissing anything), so check visibility on both sides of the call.
   */
  async hideKeyboard(): Promise<void> {
    if (!(await this.isKeyboardVisible())) return;
    const { sessionId } = this.session();
    let failure: unknown;
    try {
      await this.hub.execute(sessionId, 'mobile: hideKeyboard', []);
    } catch (err) {
      debug('mobile: hideKeyboard failed (%s), trying the legacy endpoint', err);
      try {
        await this.hub.post(sessionId, '/appium/device/hide_keyboard', {});
      } catch (legacyErr) {
        failure = legacyErr;
      }
    }
    // The keyboard animates out; give it a moment before calling it stuck.
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 250));
      if (!(await this.isKeyboardVisible())) return;
    }
    throw new Error(
      'TestingBotDriver: the software keyboard is still showing after hideKeyboard().' +
      (failure instanceof Error ? `\n${failure.message}` : ''),
    );
  }

  // ─── MobilewrightSession: screen ───────────────────────────────

  async screenshot(opts?: ScreenshotOptions & { clip?: Bounds; scale?: number }): Promise<Buffer> {
    const { sessionId } = this.session();
    // TestingBot/Appium produce PNG; a jpeg format request falls back to PNG.
    let buffer: Buffer = Buffer.from(await this.hub.screenshot(sessionId), 'base64');
    const factor = opts?.scale !== undefined && opts.scale > 0 && opts.scale < 1 ? opts.scale : 1;
    if (opts?.clip || factor < 1) {
      // `clip` is in screen points (locator.screenshot() passes element
      // bounds); the PNG is in physical pixels.
      const ratio = opts?.clip ? (await this.getScreenSize()).scale : 1;
      const rect = opts?.clip && {
        x: opts.clip.x * ratio,
        y: opts.clip.y * ratio,
        width: opts.clip.width * ratio,
        height: opts.clip.height * ratio,
      };
      const transformed = transformPng(buffer, rect, factor);
      if (transformed) buffer = transformed;
      else debug('screenshot: could not crop/scale this PNG, returning the full screen');
    }
    if (opts?.path) await writeFile(opts.path, buffer);
    return buffer;
  }

  async getScreenSize(): Promise<ScreenSize> {
    const session = this.session();
    if (session.screenSize) return session.screenSize;
    const rect = await this.hub.get<{ width: number; height: number }>(session.sessionId, '/window/rect');
    // scale = physical pixels / logical units: derived from one screenshot's
    // PNG header so it is correct on both platforms without extra commands.
    let scale = 1;
    try {
      const png = Buffer.from(await this.hub.screenshot(session.sessionId), 'base64');
      const pngWidth = png.readUInt32BE(16); // IHDR width
      if (pngWidth > 0 && rect.width > 0) {
        scale = Math.round((pngWidth / rect.width) * 100) / 100;
      }
    } catch {
      // scale stays 1 — viewport math still works, crops may be off on 2x/3x screens.
    }
    session.screenSize = { width: rect.width, height: rect.height, scale };
    return session.screenSize;
  }

  async getOrientation(): Promise<Orientation> {
    const value = await this.hub.get<string>(this.session().sessionId, '/orientation');
    return value.toLowerCase() === 'landscape' ? 'landscape' : 'portrait';
  }

  async setOrientation(orientation: Orientation): Promise<void> {
    const session = this.session();
    await this.hub.post(session.sessionId, '/orientation', { orientation: orientation.toUpperCase() });
    session.screenSize = undefined; // width/height swap
  }

  /**
   * TestingBot runs the stock Appium platform drivers, so the override goes
   * through their extensions rather than the legacy `/location` endpoint:
   * UiAutomator2 exposes `mobile: setGeolocation`/`mobile: resetGeolocation`,
   * XCUITest `mobile: setSimulatedLocation`/`mobile: clearSimulatedLocation`.
   */
  async setGeolocation(geolocation: Geolocation | null): Promise<void> {
    const { sessionId, platform } = this.session();
    const [set, clear] = platform === 'android'
      ? ['mobile: setGeolocation', 'mobile: resetGeolocation']
      : ['mobile: setSimulatedLocation', 'mobile: clearSimulatedLocation'];
    if (geolocation === null) {
      await this.hub.execute(sessionId, clear);
      debug('geolocation override cleared on %s', sessionId);
      return;
    }
    const { latitude, longitude } = geolocation;
    await this.hub.execute(sessionId, set, [{ latitude, longitude }]);
    debug('geolocation set to %d,%d on %s', latitude, longitude, sessionId);
  }

  /**
   * Neither UiAutomator2 nor XCUITest exposes a hinge control, and TestingBot's
   * foldables are real devices, so there is nothing to route this through.
   */
  async setFoldState(state: FoldState): Promise<void> {
    this.session();
    throw new Error(
      `TestingBotDriver: setFoldState("${state}") is not supported — Appium has no ` +
      'command to fold or unfold a device on TestingBot.',
    );
  }

  // ─── MobilewrightSession: apps ─────────────────────────────────

  async launchApp(bundleId: string, opts?: LaunchOptions): Promise<void> {
    const { sessionId, platform } = this.session();
    if (platform === 'android' && opts?.activity) {
      await this.hub.execute(sessionId, 'mobile: startActivity', [{
        intent: `${bundleId}/${opts.activity}`,
      }]);
      return;
    }
    try {
      await this.hub.execute(sessionId, 'mobile: activateApp', [{ appId: bundleId, bundleId }]);
    } catch (err) {
      if (err instanceof Error && /launchable activity|No activity found|not installed/i.test(err.message)) {
        throw await this.explainLaunchFailure(bundleId, err);
      }
      throw err;
    }
  }

  /**
   * Appium reports a missing package and a missing launcher activity with the
   * same "Unable to resolve the launchable activity" text. Ask the device
   * which case it is: a bundleId that is simply not installed (the usual
   * cause — the config's `bundleId` does not match the package id of the
   * build in `apps`) deserves a completely different fix than a real
   * launcher-activity problem.
   */
  private async explainLaunchFailure(bundleId: string, err: Error): Promise<Error> {
    const session = this.session();
    let installed: boolean | undefined;
    try {
      installed = await this.hub.execute<boolean>(session.sessionId, 'mobile: isAppInstalled', [
        { appId: bundleId, bundleId },
      ]);
    } catch {
      // Fall through with an unknown install state.
    }

    if (installed === false) {
      const configured = appsForCriteria(
        { platform: session.platform, deviceType: session.deviceType },
        this.options.apps,
      ).map((a) => `"${a}"`).join(', ');
      return new Error(
        `TestingBotDriver: "${bundleId}" is not installed on this device, so it cannot be launched. ` +
        `The session was started with ${configured || 'the app from the driver\'s `apps` option'}` +
        ` — make sure \`bundleId\` in your mobilewright config is that build's package id` +
        (session.platform === 'android'
          ? ' (check it with: aapt2 dump packagename app.apk).'
          : ' (check it with: unzip -p app.ipa "Payload/*.app/Info.plist" | plutil -extract CFBundleIdentifier raw -).') +
        `\n${err.message}`,
      );
    }

    return new Error(
      `TestingBotDriver could not launch "${bundleId}": the app is installed but has no resolvable ` +
      "launcher activity. Pass one explicitly — device.launchApp(bundleId, { activity: '.MainActivity' }) — " +
      'or build the app with a MAIN/LAUNCHER intent filter.\n' + err.message,
    );
  }

  async terminateApp(bundleId: string): Promise<void> {
    const { sessionId } = this.session();
    await this.hub.execute(sessionId, 'mobile: terminateApp', [{ appId: bundleId, bundleId }]);
  }

  /**
   * Both drivers name the extension `mobile: clearApp`. UiAutomator2 runs
   * `pm clear`, which also revokes runtime permissions as the protocol
   * requires; XCUITest only supports it on simulators and reports its own
   * error on real iOS devices.
   */
  async clearAppData(bundleId: string): Promise<void> {
    const { sessionId } = this.session();
    await this.hub.execute(sessionId, 'mobile: clearApp', [{ appId: bundleId, bundleId }]);
  }

  /**
   * User-installed apps: `pm list packages -3` on Android, XCUITest's
   * `mobile: listApps` on iOS. Falls back to the foreground app when the
   * device does not allow either.
   */
  async listApps(): Promise<AppInfo[]> {
    const { sessionId, platform } = this.session();
    try {
      if (platform === 'android') {
        const out = await this.hub.execute<string>(sessionId, 'mobile: shell', [{ command: 'pm', args: ['list', 'packages', '-3'] }]);
        const apps = parsePmPackages(String(out ?? ''));
        if (apps.length) return apps;
      } else {
        const out = await this.hub.execute<Record<string, Record<string, unknown>>>(sessionId, 'mobile: listApps', [{ applicationType: 'User' }]);
        const apps = parseIosApps(out);
        if (apps.length) return apps;
      }
    } catch (err) {
      debug('listing apps failed (%s), reporting the foreground app only', err);
    }
    try {
      return [await this.getForegroundApp()];
    } catch {
      return [];
    }
  }

  async getForegroundApp(): Promise<AppInfo> {
    const { sessionId, platform } = this.session();
    if (platform === 'ios') {
      const info = await this.hub.execute<{ bundleId: string; name?: string }>(sessionId, 'mobile: activeAppInfo', []);
      return { bundleId: info.bundleId, name: info.name };
    }
    try {
      const pkg = await this.hub.execute<string>(sessionId, 'mobile: getCurrentPackage', []);
      return { bundleId: pkg };
    } catch {
      // Older UiAutomator2 versions only expose the legacy endpoint.
      const pkg = await this.hub.get<string>(sessionId, '/appium/device/current_package');
      return { bundleId: pkg };
    }
  }

  /**
   * Install an app into the running session. Apps the session started with
   * (driver `apps` / mobilewright `installApps`) are already there and are
   * skipped. Anything else goes through Appium's `mobile: installApp`: a local
   * file is uploaded to TestingBot storage first, and the TestingBot VM
   * downloads the `tb://` or `https://` URL (and re-signs it on real iOS).
   */
  async installApp(path: string): Promise<void> {
    const session = this.session();
    const declared = [...new Set([
      ...appsForCriteria({ platform: session.platform, deviceType: session.deviceType }, this.options.apps),
      ...this.runLog.appSourcesFor(session.platform, session.deviceType),
    ])];
    for (const app of declared) {
      if (app === path || (!isRemoteApp(app) && !isRemoteApp(path) && await sameFileContents(app, path))) {
        debug('installApp(%s): installed with the session, skipping', path);
        return;
      }
    }
    const url = isRemoteApp(path) ? path : (await this.storage.ensureUploaded(path, session.deviceType)).app_url;
    debug('installApp(%s): installing %s mid-session', path, url);
    try {
      await this.hub.execute(session.sessionId, 'mobile: installApp', [{ appPath: url }]);
    } catch (err) {
      throw new Error(
        `TestingBot could not install "${path}" mid-session: ${err instanceof Error ? err.message : String(err)}` +
        (session.platform === 'ios'
          ? (session.deviceType === 'simulator'
              ? ' (iOS simulators need a simulator build: a zipped .app)'
              : ' (real iPhones need a device build: an .ipa)')
          : ''),
      );
    }
  }

  async uninstallApp(bundleId: string): Promise<void> {
    const { sessionId } = this.session();
    await this.hub.execute(sessionId, 'mobile: removeApp', [{ appId: bundleId, bundleId }]);
  }

  // ─── MobilewrightSession: device ───────────────────────────────

  async listDevices(opts?: ListDevicesOptions): Promise<DeviceInfo[]> {
    requireCredentials(this.options);
    const devices = await this.catalog.listDevices(opts?.platform);
    return opts?.state ? devices.filter((d) => d.state === opts.state) : devices;
  }

  async openUrl(url: string): Promise<void> {
    const { sessionId, platform } = this.session();
    if (platform === 'android') {
      // UiAutomator2's deepLink requires a target package. A VIEW intent lets
      // Android pick the handler instead (browser, or the app for its own
      // links), like opening the link on the device would.
      try {
        await this.hub.execute(sessionId, 'mobile: shell', [{
          command: 'am',
          args: ['start', '-a', 'android.intent.action.VIEW', '-d', shellQuote(url)],
        }]);
        return;
      } catch (err) {
        debug('am start for %s failed (%s), falling back to deepLink', url, err);
      }
      const pkg = /^https?:/i.test(url) ? 'com.android.chrome' : (await this.getForegroundApp()).bundleId;
      await this.hub.execute(sessionId, 'mobile: deepLink', [{ url, package: pkg }]);
      return;
    }
    // XCUITest has no universal deep-link command; Safari via the WebDriver
    // url endpoint is the broadest fallback.
    try {
      await this.hub.execute(sessionId, 'mobile: deepLink', [{ url }]);
    } catch {
      await this.hub.post(sessionId, '/url', { url });
    }
  }

  // ─── MobilewrightSession: recording ────────────────────────────

  async startRecording(opts: RecordingOptions): Promise<void> {
    // TestingBot records every session (tb:options.screenrecorder is enabled
    // by default in buildCapabilities); nothing to start. When the caller
    // wants a local file, note the request — the video only finalizes after
    // the session ends, so the observer downloads it at run end.
    if (opts.output) {
      this.runLog.append({ type: 'recording', sessionId: this.session().sessionId, output: opts.output });
    }
  }

  async stopRecording(): Promise<RecordingResult> {
    const { sessionId } = this.session();
    // The video asset finalizes after the session ends; return what we can.
    try {
      const test = await this.api.getTest(sessionId);
      if (typeof test.video === 'string' && test.video) {
        return { status: 'success', url: test.video, duration: test.duration };
      }
      if (test.video === false) {
        return { status: 'disabled' };
      }
    } catch {
      // fall through to the dashboard link
    }
    return { status: 'pending', url: `https://testingbot.com/members/tests/${sessionId}` };
  }

  // ─── internals ─────────────────────────────────────────────────

  private session(): ActiveSession {
    if (!this.active) throw new SessionNotActiveError();
    return this.active;
  }

  /**
   * Requesting more parallel sessions than the plan allows is not fatal —
   * TestingBot queues the extras — but the wait happens inside mobilewright's
   * test-scoped device fixture, so queued tests can hit the Playwright test
   * timeout with a confusing "timed out setting up device" failure. Warn once
   * with the actual numbers instead.
   */
  private warnIfOverParallel(criteria: AllocationCriteria): void {
    if (this.warnedAboutParallelism || !this.userInfo) return;
    const isReal = criteria.deviceType === 'real';
    const limit = isReal ? this.userInfo.max_concurrent_mobile : this.userInfo.max_concurrent;
    if (typeof limit !== 'number' || limit <= 0) return;
    const wanted = this.allocated.size + this.inFlightAllocations + 1;
    if (wanted > limit) {
      this.warnedAboutParallelism = true;
      console.warn(
        `TestingBotDriver: this run wants ${wanted}+ parallel ${isReal ? 'device' : 'VM'} sessions but the ` +
        `plan allows ${limit} (TestingBot queues up to ${limit * 2} more server-side; the rest wait for a ` +
        `freed slot). The wait counts against mobilewright's test timeout — set workers: ${limit} (or fewer) ` +
        'in mobilewright.config.ts, or raise the test timeout to cover the expected queue time.',
      );
    }
  }

  private unpin(name: string): void {
    const count = this.pinCounts.get(name) ?? 0;
    if (count <= 1) this.pinCounts.delete(name);
    else this.pinCounts.set(name, count - 1);
  }
}

/**
 * The Playwright worker process this driver instance is running in, set by the
 * runner itself (workerProcessEntry sets TEST_WORKER_INDEX). Absent in the
 * coordinator process and in any non-Playwright host, which is why every
 * consumer treats it as a hint rather than a requirement.
 */
function workerIndex(): number | undefined {
  const raw = Number.parseInt(process.env['TEST_WORKER_INDEX'] ?? '', 10);
  return Number.isInteger(raw) && raw >= 0 ? raw : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function describeAllocation(criteria: AllocationCriteria): string {
  const parts = [
    criteria.platform,
    criteria.deviceType,
    criteria.deviceNamePattern && `deviceName /${criteria.deviceNamePattern}/`,
    criteria.osVersion && `osVersion "${criteria.osVersion}"`,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'the requested device';
}

/** Values usable directly as appium:app without an upload. */
/** Resolves true after `ms`, or false as soon as `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(true); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isRemoteApp(value: string): boolean {
  return /^(tb|https?):\/\//i.test(value);
}

/** Whether two local files hold the same bytes (path shortcut first). */
async function sameFileContents(a: string, b: string): Promise<boolean> {
  const { resolve } = await import('node:path');
  if (resolve(a) === resolve(b)) return true;
  try {
    const { readFile } = await import('node:fs/promises');
    const [dataA, dataB] = await Promise.all([readFile(a), readFile(b)]);
    return dataA.equals(dataB);
  } catch {
    return false;
  }
}

function findFocused(nodes: ViewNode[]): ViewNode | undefined {
  for (const node of nodes) {
    if (node.isFocused) return node;
    const inChildren = findFocused(node.children);
    if (inChildren) return inChildren;
  }
  return undefined;
}

/** Single-quote a value for the device shell (adb joins shell args with spaces). */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Packages TestingBot's own tooling installs on Android devices. */
const ANDROID_INFRA_PACKAGES = [/^io\.appium\./, /^com\.testingbot\./, /^jp\.co\.cyberagent\.stf/];

/** `pm list packages` output ("package:com.example\n...") as AppInfo, without our tooling. */
export function parsePmPackages(output: string): AppInfo[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^package:/, ''))
    .filter((id) => id && !ANDROID_INFRA_PACKAGES.some((re) => re.test(id)))
    .map((bundleId) => ({ bundleId }));
}

/** XCUITest `mobile: listApps` result (bundle id -> Info.plist keys) as AppInfo. */
export function parseIosApps(result: Record<string, Record<string, unknown>> | null | undefined): AppInfo[] {
  if (!result || typeof result !== 'object') return [];
  return Object.entries(result)
    .filter(([bundleId]) => !/^com\.facebook\.WebDriverAgent|^com\.testingbot\.|^testingbot\.|\.xctrunner$/.test(bundleId))
    .map(([bundleId, info]) => {
      const name = info?.['CFBundleDisplayName'] ?? info?.['CFBundleName'];
      return typeof name === 'string' && name ? { bundleId, name } : { bundleId };
    });
}
