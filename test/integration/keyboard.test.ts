import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TestingBotDriver } from '../../src/driver.js';
import { FakeHub } from '../fake-hub/fake-hub.js';

/**
 * `isKeyboardVisible` and `hideKeyboard` arrived with protocol 1.0.0; pin
 * which Appium commands they turn into and the no-op / still-up contract.
 */
describe('keyboard against FakeHub', () => {
  let hub: FakeHub;
  let driver: TestingBotDriver;

  const executed = () => hub.requests
    .filter((r) => r.path.endsWith('/execute/sync'))
    .map((r) => (r.body as { script: string }).script);

  beforeEach(async () => {
    hub = new FakeHub();
    await hub.start();
    driver = new TestingBotDriver({
      key: 'k',
      secret: 's',
      hubUrl: hub.hubUrl,
      apiUrl: hub.apiUrl,
      allocationTimeout: 5_000,
      commandTimeout: 2_000,
      apps: { ios: 'tb://prebuilt-ios', android: 'tb://prebuilt-android' },
    });
    await driver.prepare();
    const allocated = await driver.allocate({ platform: 'android', deviceType: 'emulator' }, new Set());
    await driver.connect({ platform: 'android', deviceId: allocated.deviceId });
  });

  afterEach(async () => {
    await driver.dispose();
    await hub.stop();
  });

  it('isKeyboardVisible reports mobile: isKeyboardShown', async () => {
    expect(await driver.isKeyboardVisible()).toBe(false);
    hub.keyboardShown = true;
    expect(await driver.isKeyboardVisible()).toBe(true);
  });

  it('hideKeyboard does nothing when no keyboard is showing', async () => {
    await driver.hideKeyboard();

    expect(executed()).not.toContain('mobile: hideKeyboard');
  });

  it('hideKeyboard dismisses a showing keyboard', async () => {
    hub.keyboardShown = true;

    await driver.hideKeyboard();

    expect(executed()).toContain('mobile: hideKeyboard');
    expect(hub.keyboardShown).toBe(false);
  });

  it('hideKeyboard fails when the keyboard stays up', async () => {
    hub.keyboardShown = true;
    hub.keyboardStuck = true;

    await expect(driver.hideKeyboard()).rejects.toThrow(/still showing/);
  });
});
