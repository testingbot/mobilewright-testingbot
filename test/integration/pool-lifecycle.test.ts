import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NoDeviceAvailableError } from '@mobilewright/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TestingBotDriver } from '../../src/driver.js';
import { setPlaywrightTestForTesting, type CurrentTestInfo } from '../../src/test-info.js';
import { FakeHub } from '../fake-hub/fake-hub.js';

/**
 * Exercises the driver through the same sequence mobilewright's device pool
 * performs: the coordinator's driver instance allocates and releases, a
 * separately constructed instance (the worker process re-imports the config)
 * connects by session id, disconnect is a soft detach so the pool can
 * re-grant the slot, and release actually ends the TestingBot session.
 */
describe('pool lifecycle against FakeHub', () => {
  let hub: FakeHub;
  let coordinator: TestingBotDriver;

  const driverOptions = () => ({
    key: 'k',
    secret: 's',
    hubUrl: hub.hubUrl,
    apiUrl: hub.apiUrl,
    allocationTimeout: 5_000,
    commandTimeout: 2_000,
    // TestingBot sessions must start with an app; tb:// URLs skip the upload.
    apps: { ios: 'tb://prebuilt-ios', android: 'tb://prebuilt-android' } as const,
  });

  beforeEach(async () => {
    hub = new FakeHub();
    await hub.start();
    coordinator = new TestingBotDriver(driverOptions());
  });

  afterEach(async () => {
    await coordinator.dispose();
    await hub.stop();
  });

  it('allocate → connect (second instance) → act → disconnect → reuse → release', async () => {
    await coordinator.prepare();
    const allocated = await coordinator.allocate({ platform: 'ios', deviceType: 'simulator' }, new Set());
    expect(allocated.driver).toBe('testingbot');
    expect(hub.liveSessions()).toHaveLength(1);

    // Worker 1 connects by session UUID over stateless HTTP.
    const worker = new TestingBotDriver(driverOptions());
    const session = await worker.connect({ platform: 'ios', deviceId: allocated.deviceId });
    expect(session.deviceId).toBe(allocated.deviceId);

    const nodes = await worker.getViewHierarchy();
    expect(nodes.length).toBeGreaterThan(0);
    await worker.tap(100, 200);
    const screen = await worker.getScreenSize();
    expect(screen).toMatchObject({ width: 393, height: 852 });

    // Soft detach: the TestingBot session must survive for the next test.
    await worker.disconnect();
    expect(hub.liveSessions()).toHaveLength(1);

    // The pool re-grants the same slot to another worker without re-allocating.
    const worker2 = new TestingBotDriver(driverOptions());
    await worker2.connect({ platform: 'ios', deviceId: allocated.deviceId });
    await worker2.disconnect();

    await coordinator.release(allocated.deviceId);
    expect(hub.liveSessions()).toHaveLength(0);
  });

  it('retries "no device available" itself while the run holds no session', async () => {
    const driver = new TestingBotDriver({ ...driverOptions(), allocationRetryDelay: 20 });
    hub.busyCount = 2;
    const allocated = await driver.allocate({ platform: 'android' }, new Set(), new AbortController().signal);
    expect(hub.requests.filter((r) => r.method === 'POST' && r.path === '/wd/hub/session')).toHaveLength(3);
    await driver.release(allocated.deviceId);
  });

  it('stops retrying when the pool aborts', async () => {
    const driver = new TestingBotDriver({ ...driverOptions(), allocationRetryDelay: 60_000 });
    hub.busyCount = 1;
    const controller = new AbortController();
    const pending = driver.allocate({ platform: 'android' }, new Set(), controller.signal);
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toBeInstanceOf(NoDeviceAvailableError);
    expect(hub.liveSessions()).toHaveLength(0);
  });

  it('session methods before connect() fail with a clear error', async () => {
    const worker = new TestingBotDriver(driverOptions());
    await expect(worker.tap(1, 1)).rejects.toThrow('No active session. Call connect() first.');
  });

  it('maps hub "busy" errors to NoDeviceAvailableError so the pool re-queues', async () => {
    // A held session means the pool will retry on release — hand the error back.
    const held = await coordinator.allocate({ platform: 'ios' }, new Set());
    hub.busyCount = 1;
    await expect(
      coordinator.allocate({ platform: 'android' }, new Set()),
    ).rejects.toBeInstanceOf(NoDeviceAvailableError);
    await coordinator.release(held.deviceId);
    // Next attempt (the pool's retry) succeeds.
    const allocated = await coordinator.allocate({ platform: 'android' }, new Set());
    expect(hub.liveSessions()).toHaveLength(1);
    await coordinator.release(allocated.deviceId);
  });

  it('pins a concrete catalog device for real-device criteria', async () => {
    const allocated = await coordinator.allocate(
      { platform: 'android', deviceType: 'real', osVersion: '>=14' },
      new Set(),
    );
    const session = hub.liveSessions()[0]!;
    expect(session.capabilities['appium:deviceName']).toBe('Pixel 8');
    expect(session.capabilities['appium:platformVersion']).toBe('14');
    expect((session.capabilities['tb:options'] as Record<string, unknown>)['realDevice']).toBe(true);
    expect(allocated.model).toBe('Pixel 8');
    await coordinator.release(allocated.deviceId);
  });

  it('pins a concrete simulator for virtual osVersion ranges via /v1/browsers', async () => {
    const allocated = await coordinator.allocate(
      { platform: 'ios', deviceType: 'simulator', osVersion: '>=16 <18' },
      new Set(),
    );
    const session = hub.liveSessions()[0]!;
    expect(session.capabilities['appium:deviceName']).toBe('iPhone 15');
    expect(session.capabilities['appium:platformVersion']).toBe('17.5');
    expect((session.capabilities['tb:options'] as Record<string, unknown>)['realDevice']).toBe(false);
    await coordinator.release(allocated.deviceId);
  });

  it('deletes a session that resolves after the pool aborted the waiter', async () => {
    hub.allocationDelay = 150;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await expect(
      coordinator.allocate({ platform: 'ios' }, new Set(), controller.signal),
    ).rejects.toThrow();
    // Whether fetch aborted in-flight or the session was deleted post-resolve,
    // nothing may stay allocated (billing + the pool's release-not-publish rule).
    await new Promise((r) => setTimeout(r, 300));
    expect(hub.liveSessions()).toHaveLength(0);
  });

  it('dispose sweeps leftover sessions', async () => {
    await coordinator.allocate({ platform: 'ios' }, new Set());
    await coordinator.allocate({ platform: 'ios' }, new Set());
    expect(hub.liveSessions()).toHaveLength(2);
    await coordinator.dispose();
    expect(hub.liveSessions()).toHaveLength(0);
  });

  it('uploads a local app at allocation and treats installApp as already satisfied', async () => {
    const apkPath = join(tmpdir(), 'fake-app.apk');
    writeFileSync(apkPath, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('apk-bytes')]));
    const driver = new TestingBotDriver({ ...driverOptions(), apps: { android: apkPath } });

    const allocated = await driver.allocate({ platform: 'android', deviceType: 'emulator' }, new Set());
    expect(hub.uploadCount).toBe(1);
    expect(hub.liveSessions()[0]!.capabilities['appium:app']).toBe('tb://fake-app');

    const worker = new TestingBotDriver({ ...driverOptions(), apps: { android: apkPath } });
    await worker.connect({ platform: 'android', deviceId: allocated.deviceId, deviceType: 'emulator' });
    // Same build as declared: no-op instead of a mid-session install.
    await expect(worker.installApp(apkPath)).resolves.toBeUndefined();
    expect(installAppCalls(hub)).toEqual([]);
    // A different binary is uploaded and installed mid-session.
    const otherPath = join(tmpdir(), 'other-app.apk');
    writeFileSync(otherPath, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('different')]));
    await worker.installApp(otherPath);
    expect(hub.uploadCount).toBe(2);
    expect(installAppCalls(hub)).toEqual([{ appPath: 'tb://other-app' }]);
    // A URL is passed straight through.
    await worker.installApp('https://example.com/builds/extra.apk');
    expect(installAppCalls(hub)).toEqual([{ appPath: 'tb://other-app' }, { appPath: 'https://example.com/builds/extra.apk' }]);

    await driver.release(allocated.deviceId);
    await driver.dispose();
  });

  it('pins a deviceId slot under the catalog id the pool matches on', async () => {
    await coordinator.prepare();
    const allocated = await coordinator.allocate({ platform: 'android', deviceId: '1' }, new Set());
    // mobilewright's pool grants a slot only when slot.deviceId === criteria.deviceId.
    expect(allocated.deviceId).toBe('1');
    const [session] = hub.liveSessions();
    expect(session!.capabilities['appium:deviceName']).toBe('Pixel 8');
    expect((session!.capabilities['tb:options'] as Record<string, unknown>)['realDevice']).toBe(true);

    // A second slot for the same physical device waits for the pool instead
    // of queueing at the hub behind this run's own session.
    await expect(coordinator.allocate({ platform: 'android', deviceId: '1' }, new Set()))
      .rejects.toBeInstanceOf(NoDeviceAvailableError);

    // A worker connects by the pool id and lands on the session behind it.
    const worker = new TestingBotDriver(driverOptions());
    await worker.connect({ platform: 'android', deviceId: '1' });
    const { testingbot } = await import('../../src/session-commands.js');
    expect(testingbot.sessionId()).toBe(session!.id);
    await worker.disconnect();

    await coordinator.release('1');
    expect(hub.liveSessions()).toHaveLength(0);
  });

  it('opens URLs on Android with a VIEW intent instead of a package-less deepLink', async () => {
    const allocated = await coordinator.allocate({ platform: 'android', deviceType: 'emulator' }, new Set());
    const worker = new TestingBotDriver(driverOptions());
    await worker.connect({ platform: 'android', deviceId: allocated.deviceId, deviceType: 'emulator' });
    const url = "http://local.testingbot.com:3000/?a=1&b='x'";
    await worker.openUrl(url);
    const shell = hub.requests
      .filter((r) => r.path.endsWith('/execute/sync'))
      .map((r) => r.body as { script: string; args: { command: string; args: string[] }[] })
      .find((b) => b.script === 'mobile: shell');
    // adb joins shell args with spaces, so the URL travels single-quoted.
    expect(shell!.args[0]).toEqual({
      command: 'am',
      args: ['start', '-a', 'android.intent.action.VIEW', '-d', `'${url.replace(/'/g, `'\\''`)}'`],
    });
    await worker.disconnect();
    await coordinator.release(allocated.deviceId);
  });

  it('starts the session with mobilewright installApps when the driver has no apps option', async () => {
    const main = join(tmpdir(), 'ia-main.apk');
    const helper = join(tmpdir(), 'ia-helper.apk');
    writeFileSync(main, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('ia-main-bytes')]));
    writeFileSync(helper, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('ia-helper-bytes')]));
    const { apps: _apps, ...noApps } = driverOptions();
    const driver = new TestingBotDriver(noApps);
    await driver.prepare();
    const criteria = { platform: 'android' as const, deviceType: 'emulator' as const, installApps: [main, helper] };
    const allocated = await driver.allocate(criteria, new Set());
    const caps = hub.liveSessions()[0]!.capabilities;
    expect(caps['appium:app']).toBe('tb://ia-main');
    expect(JSON.parse(String(caps['appium:otherApps']))).toEqual([expect.stringMatching(/ia-helper$/)]);
    // Reported as installed, so mobilewright's fixture does not install them again.
    expect((allocated as { installedApps?: string[] }).installedApps).toEqual([main, helper]);

    // A worker in another process accepts them in installApp() too.
    const worker = new TestingBotDriver(noApps);
    await worker.connect({ platform: 'android', deviceId: allocated.deviceId, deviceType: 'emulator' });
    await expect(worker.installApp(helper)).resolves.toBeUndefined();
    await worker.disconnect();
    await driver.release(allocated.deviceId);
    await driver.dispose();
  });

  it('lists user-installed apps without TestingBot tooling', async () => {
    const android = await coordinator.allocate({ platform: 'android', deviceType: 'emulator' }, new Set());
    const ios = await coordinator.allocate({ platform: 'ios', deviceType: 'simulator' }, new Set());
    const worker = new TestingBotDriver(driverOptions());
    await worker.connect({ platform: 'android', deviceId: android.deviceId, deviceType: 'emulator' });
    expect(await worker.listApps()).toEqual([{ bundleId: 'com.example.app' }, { bundleId: 'com.example.mock' }]);
    await worker.disconnect();
    await worker.connect({ platform: 'ios', deviceId: ios.deviceId, deviceType: 'simulator' });
    expect(await worker.listApps()).toEqual([{ bundleId: 'com.example.App', name: 'Example' }]);
    await worker.disconnect();
    await coordinator.release(android.deviceId);
    await coordinator.release(ios.deviceId);
  });

  it('installs helper apps as appium:otherApps and accepts them from installApps', async () => {
    const main = join(tmpdir(), 'multi-main.apk');
    const helper = join(tmpdir(), 'multi-helper.apk');
    writeFileSync(main, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('main-bytes')]));
    writeFileSync(helper, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('helper-bytes')]));
    const apps = { android: [main, helper] };

    const driver = new TestingBotDriver({ ...driverOptions(), apps });
    const allocated = await driver.allocate({ platform: 'android', deviceType: 'emulator' }, new Set());
    expect(hub.uploadCount).toBe(2); // both binaries uploaded once
    const caps = hub.liveSessions()[0]!.capabilities;
    expect(caps['appium:app']).toBe('tb://multi-main');       // first entry = app under test
    // UiAutomator2 takes otherApps as a JSON string, and the hub resolves tb://
    // only for appium:app — helpers go out as storage download URLs.
    expect(JSON.parse(String(caps['appium:otherApps']))).toEqual([expect.stringMatching(/\/apps\/multi-helper$/)]);

    // mobilewright calls installApp for every installApps entry — each of the
    // declared apps must be accepted as already installed.
    const worker = new TestingBotDriver({ ...driverOptions(), apps });
    await worker.connect({ platform: 'android', deviceId: allocated.deviceId, deviceType: 'emulator' });
    await expect(worker.installApp(main)).resolves.toBeUndefined();
    await expect(worker.installApp(helper)).resolves.toBeUndefined();

    const stranger = join(tmpdir(), 'multi-stranger.apk');
    writeFileSync(stranger, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('stranger')]));
    await worker.installApp(stranger);
    expect(installAppCalls(hub)).toEqual([{ appPath: 'tb://multi-stranger' }]);

    // A second slot reuses the same uploads instead of re-uploading
    // (3 = main + helper + the stranger installed mid-session).
    const second = await driver.allocate({ platform: 'android', deviceType: 'emulator' }, new Set());
    expect(hub.uploadCount).toBe(3);
    expect(hub.liveSessions().map((s) => JSON.parse(String(s.capabilities['appium:otherApps']))))
      .toEqual([[expect.stringMatching(/multi-helper$/)], [expect.stringMatching(/multi-helper$/)]]);

    await driver.release(allocated.deviceId);
    await driver.release(second.deviceId);
    await driver.dispose();
  });

  it('single-app string config produces no otherApps and installs normally', async () => {
    const only = join(tmpdir(), 'solo-app.apk');
    writeFileSync(only, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('solo-bytes')]));
    const driver = new TestingBotDriver({ ...driverOptions(), apps: { android: only } });

    const allocated = await driver.allocate({ platform: 'android', deviceType: 'emulator' }, new Set());
    const caps = hub.liveSessions()[0]!.capabilities;
    expect(caps['appium:app']).toBe('tb://solo-app');
    expect(caps).not.toHaveProperty('appium:otherApps');

    const worker = new TestingBotDriver({ ...driverOptions(), apps: { android: only } });
    await worker.connect({ platform: 'android', deviceId: allocated.deviceId, deviceType: 'emulator' });
    await expect(worker.installApp(only)).resolves.toBeUndefined();

    await driver.release(allocated.deviceId);
    await driver.dispose();
  });

  it('rejects allocation without a configured app', async () => {
    const driver = new TestingBotDriver({ ...driverOptions(), apps: {} });
    await expect(driver.allocate({ platform: 'ios' }, new Set())).rejects.toThrow(/must start with an app/);
    await driver.dispose();
  });

  it('warns once when the run wants more parallel sessions than the plan allows', async () => {
    const { vi } = await import('vitest');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => { });
    try {
      await coordinator.prepare(); // learns max_concurrent: 2 from /v1/user
      const a = await coordinator.allocate({ platform: 'ios' }, new Set());
      const b = await coordinator.allocate({ platform: 'ios' }, new Set());
      expect(warn).not.toHaveBeenCalled(); // at the limit is fine
      const c = await coordinator.allocate({ platform: 'ios' }, new Set());
      const d = await coordinator.allocate({ platform: 'ios' }, new Set());
      expect(warn).toHaveBeenCalledTimes(1); // over the limit, warned once
      expect(String(warn.mock.calls[0]![0])).toContain('plan allows 2');
      for (const s of [a, b, c, d]) await coordinator.release(s.deviceId);
    } finally {
      warn.mockRestore();
    }
  });

  it('observer reports the run verdict to every session, even after release', async () => {
    const a = await coordinator.allocate({ platform: 'ios' }, new Set());
    const b = await coordinator.allocate({ platform: 'ios' }, new Set());
    // Playwright teardown ordering: the pool releases every session (and
    // dispose runs) BEFORE the reporter delivers onRunEnd. Reports must
    // still reach both sessions.
    await coordinator.release(a.deviceId);
    await coordinator.dispose();
    coordinator.observer!.onRunStart?.({ totalTests: 3 });
    coordinator.observer!.onTestEnd?.(
      { id: 't1', title: 'boarding', titlePath: ['', 'ios', 'f', 'boarding'] },
      { status: 'failed', retry: 0, duration: 5, errors: ['Error: no towel'], steps: [] },
    );
    await coordinator.observer!.onRunEnd?.({ status: 'failed', startTime: new Date(0), duration: 10 });

    // Both are reached — but neither ever hosted a test the observer can see,
    // so neither may be stamped with the failing test's verdict. Only the
    // metadata that is true of the whole run goes out.
    expect(hub.testUpdates.get(a.deviceId)).toMatchObject({ 'groups[]': 'mobilewright' });
    expect(hub.testUpdates.get(b.deviceId)).toMatchObject({ 'groups[]': 'mobilewright' });
    for (const id of [a.deviceId, b.deviceId]) {
      expect(hub.testUpdates.get(id)).not.toHaveProperty('test[success]');
      expect(hub.testUpdates.get(id)).not.toHaveProperty('test[status_message]');
    }
  });
});

describe('sessionPerTest against FakeHub', () => {
  let hub: FakeHub;

  beforeEach(async () => {
    hub = new FakeHub();
    await hub.start();
  });

  afterEach(async () => {
    await hub.stop();
  });

  const options = () => ({
    key: 'k',
    secret: 's',
    hubUrl: hub.hubUrl,
    apiUrl: hub.apiUrl,
    allocationTimeout: 5_000,
    commandTimeout: 2_000,
    apps: { ios: 'tb://prebuilt-ios' } as const,
    sessionPerTest: true,
  });

  it('rotates the WebDriver session on every test and reports all of them', async () => {
    const coordinator = new TestingBotDriver(options());
    await coordinator.prepare();
    const allocated = await coordinator.allocate({ platform: 'ios', deviceType: 'simulator' }, new Set());

    const worker = new TestingBotDriver(options());
    // Test 1 uses the session allocate() created.
    await worker.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });
    await worker.tap(1, 1);
    await worker.disconnect();
    expect(hub.liveSessions()).toHaveLength(0); // per-test session ended at test end

    // Test 2 gets a fresh session on the same pool slot.
    await worker.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });
    const fresh = hub.liveSessions()[0]!;
    expect(fresh.id).not.toBe(allocated.deviceId);
    expect(fresh.capabilities['appium:app']).toBe('tb://prebuilt-ios');
    await worker.disconnect();
    expect(hub.liveSessions()).toHaveLength(0);

    await coordinator.release(allocated.deviceId); // original already gone — swallowed
    await coordinator.dispose();

    // The observer reports the original AND the rotated session.
    coordinator.observer!.onRunStart?.({ totalTests: 2 });
    coordinator.observer!.onTestEnd?.(
      { id: 't1', title: 'a test', titlePath: ['', 'ios', 'f', 'a test'] },
      { status: 'passed', retry: 0, duration: 5, errors: [], steps: [] },
    );
    await coordinator.observer!.onRunEnd?.({ status: 'passed', startTime: new Date(0), duration: 1 });
    expect(hub.testUpdates.get(allocated.deviceId)).toMatchObject({ 'test[success]': '1' });
    expect(hub.testUpdates.get(fresh.id)).toMatchObject({ 'test[success]': '1' });
  });

  it('lists each test of a pooled session as a session result', async () => {
    let current: CurrentTestInfo | undefined;
    setPlaywrightTestForTesting({ test: { info: () => { if (!current) throw new Error('no test'); return current; } } });
    const testInfo = (title: string, retry = 0): CurrentTestInfo => ({
      testId: title, title, titlePath: ['f.test.ts', 'cart', title], retry, expectedStatus: 'passed', errors: [],
      annotations: [], project: { name: 'ios' },
    });
    try {
      const coordinator = new TestingBotDriver({ ...options(), sessionPerTest: false });
      await coordinator.prepare();
      const allocated = await coordinator.allocate({ platform: 'ios', deviceType: 'simulator' }, new Set());
      const worker = new TestingBotDriver({ ...options(), sessionPerTest: false });

      current = testInfo('adds');
      await worker.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });
      current.status = 'passed';
      await worker.disconnect();

      current = testInfo('pays', 1);
      await worker.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });
      current.status = 'failed';
      current.errors = [{ message: 'Error: Pay now never appeared' }];
      await worker.disconnect();

      const results = hub.sessionResults.get(allocated.deviceId)!;
      expect(results.map((r) => [r['name'], r['status'], r['retry'], r['status_message']])).toEqual([
        ['cart › adds', 'passed', '0', undefined],
        ['cart › pays (retry 1)', 'failed', '1', 'Error: Pay now never appeared'],
      ]);
      expect(Number(results[0]!['duration_ms'])).toBeGreaterThanOrEqual(0);
      await coordinator.release(allocated.deviceId);
    } finally {
      setPlaywrightTestForTesting(undefined);
    }
  });

  it('stops reporting session results to a server without the endpoint', async () => {
    hub.sessionResultsSupported = false;
    let current: CurrentTestInfo | undefined;
    setPlaywrightTestForTesting({ test: { info: () => { if (!current) throw new Error('no test'); return current; } } });
    try {
      const coordinator = new TestingBotDriver({ ...options(), sessionPerTest: false });
      await coordinator.prepare();
      const allocated = await coordinator.allocate({ platform: 'ios', deviceType: 'simulator' }, new Set());
      const worker = new TestingBotDriver({ ...options(), sessionPerTest: false });
      for (const title of ['one', 'two']) {
        current = { testId: title, title, titlePath: ['f', title], retry: 0, expectedStatus: 'passed', errors: [], annotations: [], project: { name: 'ios' }, status: 'passed' };
        await worker.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });
        await worker.disconnect();
      }
      expect(hub.requests.filter((r) => r.path.endsWith('/results'))).toHaveLength(1);
      await coordinator.release(allocated.deviceId);
    } finally {
      setPlaywrightTestForTesting(undefined);
    }
  });

  it('names, annotates and reports each rotated session from test.info()', async () => {
    let current: CurrentTestInfo | undefined;
    setPlaywrightTestForTesting({ test: { info: () => { if (!current) throw new Error('no test'); return current; } } });
    const testInfo = (title: string, retry = 0): CurrentTestInfo => ({
      testId: title, title, titlePath: ['f.test.ts', title], retry, expectedStatus: 'passed', errors: [],
      annotations: [{ type: 'device.model', description: 'first-slot-device' }], project: { name: 'ios' },
    });
    try {
      const coordinator = new TestingBotDriver(options());
      await coordinator.prepare();
      const allocated = await coordinator.allocate({ platform: 'ios', deviceType: 'simulator' }, new Set());
      const worker = new TestingBotDriver(options());

      current = testInfo('passes');
      await worker.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });
      expect(hub.testUpdates.get(allocated.deviceId)).toMatchObject({ 'test[name]': 'passes' });
      expect(current.annotations).toContainEqual({ type: 'TestingBot', description: `https://testingbot.com/members/tests/${allocated.deviceId}` });
      current.status = 'passed';
      await worker.disconnect();
      expect(hub.testUpdates.get(allocated.deviceId)).toMatchObject({ 'test[success]': '1' });

      current = testInfo('fails', 1);
      await worker.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });
      const second = hub.liveSessions()[0]!.id;
      expect(hub.testUpdates.get(second)).toMatchObject({ 'test[name]': 'fails (retry 1)' });
      current.status = 'failed';
      current.errors = [{ message: 'Error: nope\n  at x' }];
      await worker.disconnect();
      expect(hub.testUpdates.get(second)).toMatchObject({ 'test[success]': '0', 'test[status_message]': 'Error: nope' });
      current = undefined;

      await coordinator.release(allocated.deviceId);
      await coordinator.dispose();
      // The observer agrees with the in-test verdicts — no run aggregate leaks in.
      coordinator.observer!.onRunStart?.({ totalTests: 2 });
      coordinator.observer!.onTestEnd?.({ id: 'x', title: 'x', titlePath: [] }, { status: 'failed', retry: 0, duration: 1, errors: [], steps: [] });
      await coordinator.observer!.onRunEnd?.({ status: 'failed', startTime: new Date(0), duration: 1 });
      expect(hub.testUpdates.get(allocated.deviceId)).toMatchObject({ 'test[success]': '1', 'test[name]': 'passes' });
      expect(hub.testUpdates.get(second)).toMatchObject({ 'test[success]': '0' });
    } finally {
      setPlaywrightTestForTesting(undefined);
    }
  });

  it('keeps the slot\'s deviceName/osVersion filter on rotated sessions', async () => {
    // mobilewright's connect() forwards only platform/deviceId/deviceType, so
    // the rotated session must recover the filter from the allocate() record —
    // otherwise it lands on any real device (e.g. an old "Pixel" on 7.1).
    const opts = { ...options(), apps: { android: 'tb://prebuilt-android' } as const };
    const coordinator = new TestingBotDriver(opts);
    await coordinator.prepare();
    const allocated = await coordinator.allocate(
      { platform: 'android', deviceType: 'real', deviceNamePattern: '^(Pixel 8|Galaxy S23)$', osVersion: '>=12' },
      new Set(),
    );
    expect(hub.liveSessions()[0]!.capabilities['appium:deviceName']).toBe('Pixel 8');

    const worker = new TestingBotDriver(opts);
    await worker.connect({ platform: 'android', deviceId: allocated.deviceId, deviceType: 'real' });
    await worker.disconnect();
    await worker.connect({ platform: 'android', deviceId: allocated.deviceId, deviceType: 'real' });
    const rotated = hub.liveSessions()[0]!;
    expect(rotated.id).not.toBe(allocated.deviceId);
    expect(rotated.capabilities['appium:deviceName']).toBe('Pixel 8');
    expect(rotated.capabilities['appium:platformVersion']).toBe('14');
    await worker.disconnect();
    await coordinator.dispose();
  });

  it('never reports one test\'s failure on the session another test ran in', async () => {
    // The reported defect, end to end through the real run file: two per-test
    // sessions, the first test passes and the second fails. FakeHub sessions
    // last milliseconds, so the two tests' intervals are indistinguishable
    // inside the observer's clock-skew slack and neither session can be
    // attributed — which is exactly the state that used to hand the passing
    // test's session the run aggregate ("1 of 2 tests failed ...", success=0).
    const coordinator = new TestingBotDriver(options());
    await coordinator.prepare();
    const allocated = await coordinator.allocate({ platform: 'ios', deviceType: 'simulator' }, new Set());
    const worker = new TestingBotDriver(options());

    coordinator.observer!.onRunStart?.({ totalTests: 2 });
    await worker.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });
    await worker.disconnect();
    coordinator.observer!.onTestEnd?.(
      { id: 't1', title: 'passes', titlePath: ['', 'ios', 'f', 'passes'] },
      { status: 'passed', retry: 0, duration: 5, errors: [], steps: [] },
    );
    await worker.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });
    const second = hub.liveSessions()[0]!.id;
    await worker.disconnect();
    coordinator.observer!.onTestEnd?.(
      { id: 't2', title: 'fails on purpose', titlePath: ['', 'ios', 'f', 'fails on purpose'] },
      { status: 'failed', retry: 0, duration: 5, errors: ['ExpectError: not visible'], steps: [] },
    );
    await coordinator.release(allocated.deviceId);
    await coordinator.observer!.onRunEnd?.({ status: 'failed', startTime: new Date(0), duration: 10 });

    // Both sessions really did host one test each — the run file proves it —
    // but which is which is not knowable here, so neither carries a verdict.
    for (const id of [allocated.deviceId, second]) {
      expect(hub.testUpdates.get(id)).toMatchObject({ 'groups[]': 'mobilewright' });
      expect(hub.testUpdates.get(id)).not.toHaveProperty('test[success]');
      expect(hub.testUpdates.get(id)).not.toHaveProperty('test[name]');
    }
    await coordinator.dispose();
  });

  it('names each per-test session from the run report\'s worker index and timings', async () => {
    // The same two-session run as above, now with the run report mobilewright
    // exposes at onRunEnd. The driver stamped TEST_WORKER_INDEX on each run-file
    // record from inside the worker and the report reports the same index per
    // test, so the two are joined by identity — and the failing test's verdict
    // lands on its own session instead of being withheld from both.
    const coordinator = new TestingBotDriver(options());
    await coordinator.prepare();
    const allocated = await coordinator.allocate({ platform: 'ios', deviceType: 'simulator' }, new Set());
    const worker = new TestingBotDriver(options());

    // FakeHub answers in well under a millisecond, so the two tests would
    // otherwise share one timestamp and be genuinely indistinguishable. Real
    // device sessions last seconds; a 2ms gap stands in for that.
    const tick = () => new Promise((resolve) => setTimeout(resolve, 2));
    const marks: number[] = [];
    let second: string;
    process.env['TEST_WORKER_INDEX'] = '0';
    try {
      marks.push(Date.now());
      await worker.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });
      await worker.disconnect();
      await tick();
      marks.push(Date.now());
      await worker.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });
      second = hub.liveSessions()[0]!.id;
      await worker.disconnect();
      await tick();
      marks.push(Date.now());
    } finally {
      delete process.env['TEST_WORKER_INDEX'];
    }

    coordinator.observer!.onRunStart?.({ totalTests: 2 });
    coordinator.observer!.onTestEnd?.(
      { id: 'passes', title: 'passes', titlePath: ['', 'ios', 'f', 'passes'] },
      { status: 'passed', retry: 0, duration: 5, errors: [], steps: [] },
    );
    coordinator.observer!.onTestEnd?.(
      { id: 'fails', title: 'fails on purpose', titlePath: ['', 'ios', 'f', 'fails on purpose'] },
      { status: 'failed', retry: 0, duration: 5, errors: ['ExpectError: not visible'], steps: [] },
    );
    await coordinator.release(allocated.deviceId);
    await coordinator.observer!.onRunEnd?.({
      status: 'failed',
      startTime: new Date(0),
      duration: 10,
      jsonReport: async () => ({
        suites: [{
          specs: [
            {
              id: 'passes',
              tests: [{ results: [{ workerIndex: 0, startTime: new Date(marks[0]!).toISOString(), duration: marks[1]! - marks[0]! }] }],
            },
            {
              id: 'fails',
              tests: [{ results: [{ workerIndex: 0, startTime: new Date(marks[1]!).toISOString(), duration: marks[2]! - marks[1]! }] }],
            },
          ],
        }],
      }),
    });

    expect(hub.testUpdates.get(allocated.deviceId)).toMatchObject({
      'test[name]': 'passes', 'test[success]': '1', 'test[status_message]': 'passed',
    });
    expect(hub.testUpdates.get(second)).toMatchObject({
      'test[name]': 'fails on purpose', 'test[success]': '0',
    });
    expect(String(hub.testUpdates.get(second)!['test[status_message]'])).toContain('ExpectError');
    await coordinator.dispose();
  });

  it('a second worker process rotates instead of failing on the consumed original session', async () => {
    const coordinator = new TestingBotDriver(options());
    await coordinator.prepare();
    const allocated = await coordinator.allocate({ platform: 'ios', deviceType: 'simulator' }, new Set());

    const worker1 = new TestingBotDriver(options());
    await worker1.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });
    await worker1.disconnect(); // original session deleted

    // A different worker process (fresh driver instance) gets the same slot:
    // the original id is dead, so it must start a fresh session, not fail.
    const worker2 = new TestingBotDriver(options());
    const session = await worker2.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });
    expect(session.deviceId).toBe(allocated.deviceId); // pool handle unchanged
    expect(hub.liveSessions()).toHaveLength(1);
    await worker2.disconnect();
    await coordinator.dispose();
  });

  it('downloads the session video to the requested output path at run end', async () => {
    const coordinator = new TestingBotDriver(options());
    await coordinator.prepare();
    const allocated = await coordinator.allocate({ platform: 'ios', deviceType: 'simulator' }, new Set());

    const worker = new TestingBotDriver(options());
    await worker.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });
    const output = join(tmpdir(), `tb-e2e-video-${Date.now()}.mp4`);
    await worker.startRecording({ output });
    const result = await worker.stopRecording();
    expect(result.url).toContain('/videos/');
    await worker.disconnect();
    await coordinator.release(allocated.deviceId);

    coordinator.observer!.onRunStart?.({ totalTests: 1 });
    coordinator.observer!.onTestEnd?.(
      { id: 't1', title: 'recorded test', titlePath: ['', 'ios', 'f', 'recorded test'] },
      { status: 'passed', retry: 0, duration: 5, errors: [], steps: [] },
    );
    await coordinator.observer!.onRunEnd?.({ status: 'passed', startTime: new Date(0), duration: 1 });

    const { readFileSync } = await import('node:fs');
    expect(readFileSync(output, 'utf-8')).toContain('fake-mp4-bytes-for-');
    await coordinator.dispose();
  });

  it('webViewBridge lists, drives, and detaches from webviews', async () => {
    const coordinator = new TestingBotDriver(options());
    const allocated = await coordinator.allocate({ platform: 'ios', deviceType: 'simulator' }, new Set());
    const worker = new TestingBotDriver(options());
    await worker.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });

    const webviews = await worker.webViewBridge.listWebViews();
    expect(webviews).toEqual([{ id: 'WEBVIEW_com.example', title: 'Checkout', url: 'https://shop.example/cart' }]);

    const view = await worker.webViewBridge.attachWebView('WEBVIEW_com.example');
    expect(hub.liveSessions()[0]!.context).toBe('WEBVIEW_com.example');
    expect(await view.url()).toBe('https://shop.example/cart');
    expect(await view.title()).toBe('Checkout');
    await view.waitForLoadState();
    await view.close();
    expect(hub.liveSessions()[0]!.context).toBe('NATIVE_APP');

    await worker.disconnect();
    await coordinator.dispose();
  });

  it('explains a launch failure caused by a bundleId that is not installed', async () => {
    const apps = { ios: 'tb://prebuilt-ios' } as const;
    const coordinator = new TestingBotDriver({ ...options(), apps });
    const allocated = await coordinator.allocate({ platform: 'ios', deviceType: 'simulator' }, new Set());
    const worker = new TestingBotDriver({ ...options(), apps });
    await worker.connect({ platform: 'ios', deviceId: allocated.deviceId, deviceType: 'simulator' });

    // The config's bundleId does not match the installed build — the usual
    // cause of Appium's misleading "launchable activity" error.
    await expect(worker.launchApp('com.wrong.id')).rejects.toThrow(/is not installed on this device/);
    await expect(worker.launchApp('com.wrong.id')).rejects.toThrow(/tb:\/\/prebuilt-ios/);

    // A genuinely missing launcher activity keeps the other explanation.
    hub.launcherActivityMissing = true;
    await expect(worker.launchApp(hub.installedBundleId)).rejects.toThrow(/no resolvable launcher activity/);

    await worker.disconnect();
    await coordinator.dispose();
  });

  it('exposes TestingBot commands to test code and resets throttling at the test boundary', async () => {
    const { testingbot } = await import('../../src/session-commands.js');
    const apps = { android: 'tb://prebuilt-android' } as const;
    const coordinator = new TestingBotDriver({ ...options(), apps });
    const allocated = await coordinator.allocate({ platform: 'android', deviceType: 'emulator' }, new Set());
    const worker = new TestingBotDriver({ ...options(), apps });

    // Outside a session the helper explains itself instead of throwing TypeErrors.
    await expect(testingbot.throttle('3G')).rejects.toThrow(/needs a connected device session/);

    await worker.connect({ platform: 'android', deviceId: allocated.deviceId, deviceType: 'emulator' });
    expect(testingbot.sessionId()).toBe(allocated.deviceId);
    expect(testingbot.dashboardUrl()).toContain(allocated.deviceId);

    await testingbot.throttle('3G');
    await testingbot.shell('input', ['keyevent', '3']);
    await testingbot.execute('mobile: getCurrentPackage');

    const scripts = hub.requests
      .filter((r) => r.path.endsWith('/execute/sync'))
      .map((r) => (r.body as { script: string; args: unknown[] }));
    expect(scripts.map((s) => s.script)).toEqual(
      expect.arrayContaining(['tb:throttle', 'mobile: shell', 'mobile: getCurrentPackage']),
    );
    expect(scripts.find((s) => s.script === 'tb:throttle')!.args).toEqual(['3G']);
    expect(scripts.find((s) => s.script === 'mobile: shell')!.args)
      .toEqual([{ command: 'input', args: ['keyevent', '3'] }]);

    // Pooled sessions outlive the test — throttling must not leak forward.
    await worker.disconnect();
    const throttleCalls = hub.requests
      .filter((r) => r.path.endsWith('/execute/sync'))
      .map((r) => (r.body as { script: string; args: unknown[] }))
      .filter((s) => s.script === 'tb:throttle');
    expect(throttleCalls.at(-1)!.args).toEqual(['disable']);

    await coordinator.release(allocated.deviceId);
    await coordinator.dispose();
  });

  it('reuses the full app set (app + otherApps) when rotating sessions per test', async () => {
    const main = join(tmpdir(), 'rot-main.apk');
    const helper = join(tmpdir(), 'rot-helper.apk');
    writeFileSync(main, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('rot-main-bytes')]));
    writeFileSync(helper, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('rot-helper-bytes')]));
    const apps = { android: [main, helper] };

    const coordinator = new TestingBotDriver({ ...options(), apps });
    await coordinator.prepare();
    const allocated = await coordinator.allocate({ platform: 'android', deviceType: 'emulator' }, new Set());
    expect(hub.uploadCount).toBe(2);

    // A worker in another process rotates to a fresh session for its test:
    // it must reuse the coordinator's uploads, not upload the binaries again.
    const worker = new TestingBotDriver({ ...options(), apps });
    await worker.connect({ platform: 'android', deviceId: allocated.deviceId, deviceType: 'emulator' });
    await worker.disconnect();
    await worker.connect({ platform: 'android', deviceId: allocated.deviceId, deviceType: 'emulator' });

    expect(hub.uploadCount).toBe(2); // still just the two original uploads
    const fresh = hub.liveSessions()[0]!.capabilities;
    expect(fresh['appium:app']).toBe('tb://rot-main');
    expect(JSON.parse(String(fresh['appium:otherApps']))).toEqual([expect.stringMatching(/\/apps\/rot-helper$/)]);

    await worker.disconnect();
    await coordinator.dispose();
  });
});

function installAppCalls(hub: { requests: { path: string; body?: unknown }[] }): unknown[] {
  return hub.requests
    .filter((r) => r.path.endsWith('/execute/sync') && (r.body as { script?: string })?.script === 'mobile: installApp')
    .map((r) => (r.body as { args: unknown[] }).args[0]);
}
