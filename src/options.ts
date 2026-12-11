import { detectCiBuild } from './ci.js';

/**
 * Carries the identifier the coordinator generated for an anonymous
 * `tunnel: true` to worker processes (they import the config before it exists).
 */
export const TUNNEL_ID_ENV = 'TESTINGBOT_MOBILEWRIGHT_TUNNEL_ID';

/**
 * Which allocations an app entry applies to. Specific keys win over
 * platform-wide ones ('ios-real' beats 'ios').
 */
export type AppSlot =
  | 'android'
  | 'android-emulator'
  | 'android-real'
  | 'ios'
  | 'ios-simulator'
  | 'ios-real';

export interface TestingBotDriverOptions {
  /**
   * App under test per platform/device type. TestingBot sessions must start
   * with an app (or a browser) — there is no app-less session or mid-session
   * install — so the driver uploads these at allocation time and starts the
   * session with `appium:app`. Values are local paths (.apk/.ipa/.zip) or
   * existing storage URLs ("tb://...").
   *
   *   apps: { android: './build/app.apk', 'ios-simulator': './build/app.zip', 'ios-real': './build/app.ipa' }
   *
   * Pass an array to install helper apps alongside the app under test (they
   * ride along as `appium:otherApps`); the FIRST entry is the app under test:
   *
   *   apps: { android: ['./build/app.apk', './build/mock-server.apk'] }
   */
  apps?: Partial<Record<AppSlot, string | string[]>>;
  /** TestingBot API key. Default: TESTINGBOT_KEY (or TB_KEY) env variable. */
  key?: string;
  /** TestingBot API secret. Default: TESTINGBOT_SECRET (or TB_SECRET) env variable. */
  secret?: string;
  /** WebDriver hub URL. Default: https://hub.testingbot.com/wd/hub */
  hubUrl?: string;
  /** REST API base URL. Default: https://api.testingbot.com/v1 */
  apiUrl?: string;
  /**
   * Max time to wait for a device allocation (POST /session), in ms. The hub
   * queues the request until a matching device frees up and gives up after
   * 390s, so the default (395s) lets the hub's own verdict arrive first.
   */
  allocationTimeout?: number;
  /** Per-WebDriver-command timeout, in ms. Default: 60000. */
  commandTimeout?: number;
  /**
   * TestingBot idle timeout in seconds (`tb:options.idletimeout`). Pooled
   * device slots sit idle between tests, so this defaults higher than
   * TestingBot's own default of 130. Default: 230.
   */
  idleTimeout?: number;
  /** TestingBot max session duration in seconds (`tb:options.maxduration`). */
  maxDuration?: number;
  /** Pin the Appium version TestingBot uses (`tb:options.appiumVersion`). */
  appiumVersion?: string;
  /** Test name shown on the TestingBot dashboard (`tb:options.name`). */
  name?: string;
  /**
   * Build name for grouping sessions on the dashboard (`tb:options.build`).
   * Defaults from the CI environment (GitHub Actions, GitLab, CircleCI,
   * Buildkite, Bitrise, Travis, Azure, Jenkins, TeamCity — e.g.
   * "owner/repo #123") or the TESTINGBOT_BUILD variable.
   */
  build?: string;
  /** Device timezone (tz database name, e.g. "Europe/Brussels"). Default: "Etc/UTC". */
  timeZone?: string;
  /** Route device traffic through a proxy in this country ("DE", "US", "*" = random). */
  geoCountryCode?: string;
  /** Simulate network conditions: a preset ("Edge", "3G", "4G", "airplane") or custom speeds. */
  throttleNetwork?: string | { downloadSpeed: number; uploadSpeed: number; latency: number; loss: number };
  /** Capture a screenshot at every test step. Default: false. */
  screenshots?: boolean;
  /** Record a video of each session. Default: true. */
  video?: boolean;
  /** Command-log capture: true, false, or 'strip-parameters' (redacts request params). */
  recordLogs?: boolean | 'strip-parameters';
  /** Make test results publicly accessible. Default: false. */
  public?: boolean;
  /** Custom metadata (release, commit hash, ...) shown on the test detail page. */
  extra?: string;
  /** Android: auto-grant all app permission dialogs (`appium:autoGrantPermissions`). */
  autoGrantPermissions?: boolean;
  /** iOS: auto-accept system permission alerts (`appium:autoAcceptAlerts`). */
  autoAcceptAlerts?: boolean;
  /** Restrict allocation to tablets only. */
  tabletOnly?: boolean;
  /** Restrict allocation to phones only. */
  phoneOnly?: boolean;
  /**
   * Route sessions through a running TestingBot Tunnel with this identifier
   * (`tb:options.tunnelIdentifier`). Start the tunnel yourself, or use the
   * `tunnel` option to have the driver manage one.
   */
  tunnelIdentifier?: string;
  /**
   * Have the driver start a TestingBot Tunnel before the run and stop it
   * afterwards, so tests can reach localhost/staging servers. Requires the
   * optional `testingbot-tunnel-launcher` package (and Java) on the machine.
   * Pass `true` (the driver generates a run-unique identifier, since the hub
   * only routes mobile sessions through a named tunnel), or an object with a
   * tunnel `identifier` and any other testingbot-tunnel-launcher options.
   */
  tunnel?: boolean | ({ identifier?: string } & Record<string, unknown>);
  /** Extra W3C/Appium capabilities, merged last (escape hatch). */
  capabilities?: Record<string, unknown>;
  /** Extra `tb:options` entries, merged last (escape hatch). */
  tbOptions?: Record<string, unknown>;
  /** Report pass/fail to TestingBot after the run. Default: 'on'. */
  testResults?: 'on' | 'off';
  /**
   * Start a fresh TestingBot session for every test instead of reusing the
   * device slot's session across tests. One dashboard entry, video, and
   * pass/fail per test — at the cost of session startup time (device boot)
   * on every test. Default: false (mobilewright's pool reuses sessions).
   */
  sessionPerTest?: boolean;
  /**
   * Appium settings applied once per session to speed up hierarchy polling.
   * mobilewright reads the hierarchy every 100ms and waits for two identical
   * reads, so the backend's own wait-for-idle before each read is wasted time.
   * Default: `{ waitForIdleTimeout: 0 }`, plus `animationCoolOffTimeout: 0` on
   * iOS. Entries here are merged over the defaults; `false` keeps the server's
   * defaults.
   */
  snapshotTuning?: false | Record<string, unknown>;
  /**
   * How element visibility is judged. 'native' (default) uses the Appium
   * backend's flag; 'bounds' counts any element with a non-empty frame as
   * visible, matching local mobilecli. Use 'bounds' if `toBeVisible()` fails on
   * iOS for elements that are on screen but overlapped by a sibling.
   */
  visibility?: 'native' | 'bounds';
  /**
   * First delay, in ms, before retrying an allocation that failed with "no
   * device available" while this run holds no session (doubles per attempt,
   * capped at 30s). Default: 5000.
   */
  allocationRetryDelay?: number;
}

export interface ResolvedOptions {
  apps: Partial<Record<AppSlot, string | string[]>>;
  key: string;
  secret: string;
  hubUrl: string;
  apiUrl: string;
  allocationTimeout: number;
  commandTimeout: number;
  idleTimeout: number;
  maxDuration: number | undefined;
  appiumVersion: string | undefined;
  name: string | undefined;
  build: string | undefined;
  timeZone: string | undefined;
  geoCountryCode: string | undefined;
  throttleNetwork: string | { downloadSpeed: number; uploadSpeed: number; latency: number; loss: number } | undefined;
  screenshots: boolean | undefined;
  video: boolean;
  recordLogs: boolean | 'strip-parameters' | undefined;
  public: boolean | undefined;
  extra: string | undefined;
  autoGrantPermissions: boolean | undefined;
  autoAcceptAlerts: boolean | undefined;
  tabletOnly: boolean | undefined;
  phoneOnly: boolean | undefined;
  tunnelIdentifier: string | undefined;
  tunnel: false | ({ identifier?: string } & Record<string, unknown>);
  capabilities: Record<string, unknown>;
  tbOptions: Record<string, unknown>;
  testResults: 'on' | 'off';
  sessionPerTest: boolean;
  snapshotTuning: false | Record<string, unknown>;
  visibility: 'native' | 'bounds';
  allocationRetryDelay: number;
}

/**
 * Resolve options against environment variables and defaults. Missing
 * credentials are tolerated here (`key`/`secret` become empty strings): the
 * config file constructing the driver is imported in every mobilewright
 * process, so throwing from the constructor would break unrelated commands.
 * `prepare()` fails fast instead.
 */
export function resolveOptions(options: TestingBotDriverOptions = {}): ResolvedOptions {
  return {
    apps: options.apps ?? {},
    key: options.key ?? process.env['TESTINGBOT_KEY'] ?? process.env['TB_KEY'] ?? '',
    secret: options.secret ?? process.env['TESTINGBOT_SECRET'] ?? process.env['TB_SECRET'] ?? '',
    hubUrl: (options.hubUrl ?? 'https://hub.testingbot.com/wd/hub').replace(/\/+$/, ''),
    apiUrl: (options.apiUrl ?? 'https://api.testingbot.com/v1').replace(/\/+$/, ''),
    allocationTimeout: options.allocationTimeout ?? 395_000,
    commandTimeout: options.commandTimeout ?? 60_000,
    idleTimeout: options.idleTimeout ?? 230,
    maxDuration: options.maxDuration,
    appiumVersion: options.appiumVersion,
    name: options.name,
    build: options.build ?? detectCiBuild(),
    timeZone: options.timeZone,
    geoCountryCode: options.geoCountryCode,
    throttleNetwork: options.throttleNetwork,
    screenshots: options.screenshots,
    video: options.video ?? true,
    recordLogs: options.recordLogs,
    public: options.public,
    extra: options.extra,
    autoGrantPermissions: options.autoGrantPermissions,
    autoAcceptAlerts: options.autoAcceptAlerts,
    tabletOnly: options.tabletOnly,
    phoneOnly: options.phoneOnly,
    tunnelIdentifier: options.tunnelIdentifier
      ?? (typeof options.tunnel === 'object' ? options.tunnel.identifier : undefined)
      ?? (options.tunnel ? process.env[TUNNEL_ID_ENV] : undefined),
    tunnel: options.tunnel === true ? {} : (options.tunnel || false),
    capabilities: options.capabilities ?? {},
    tbOptions: options.tbOptions ?? {},
    testResults: options.testResults ?? 'on',
    sessionPerTest: options.sessionPerTest ?? false,
    snapshotTuning: options.snapshotTuning === false ? false : (options.snapshotTuning ?? {}),
    visibility: options.visibility ?? 'native',
    allocationRetryDelay: options.allocationRetryDelay ?? 5_000,
  };
}

/** Ensure credentials are present, with an actionable message when not. */
export function requireCredentials(opts: ResolvedOptions): void {
  if (!opts.key || !opts.secret) {
    throw new Error(
      'TestingBot credentials are missing. Set TESTINGBOT_KEY and TESTINGBOT_SECRET ' +
      'environment variables, or pass { key, secret } to new TestingBotDriver(...). ' +
      'Find your credentials at https://testingbot.com/members/user/edit',
    );
  }
}
