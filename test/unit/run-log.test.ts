import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunLog } from '../../src/run-log.js';

/** A run log in its own directory, so parallel test files cannot collide. */
const runLog = () => new RunLog(mkdtempSync(join(tmpdir(), 'tb-run-log-')), 'key');

describe('RunLog.sessions', () => {
  it('counts one span per timed record and unions their bounds', () => {
    const log = runLog();
    log.append({ type: 'session', sessionId: 's1', startedAt: 100, endedAt: 200 });
    log.append({ type: 'session', sessionId: 's1', startedAt: 300, endedAt: 400 });
    expect(log.sessions()).toEqual([{ sessionId: 's1', spans: 2, startedAt: 100, endedAt: 400, tests: [] }]);
  });

  it('keeps the worker index a session was recorded from', () => {
    const log = runLog();
    log.append({ type: 'session', sessionId: 's1', startedAt: 100, endedAt: 200, workerIndex: 2 });
    expect(log.sessions()[0]).toMatchObject({ workerIndex: 2 });
  });

  it('drops the worker index when a pooled session was re-granted across workers', () => {
    // Two workers ran tests on the same pooled session, so there is no single
    // owner to filter its candidate tests by.
    const log = runLog();
    log.append({ type: 'session', sessionId: 's1', startedAt: 100, endedAt: 200, workerIndex: 0 });
    log.append({ type: 'session', sessionId: 's1', startedAt: 300, endedAt: 400, workerIndex: 1 });
    expect(log.sessions()[0]!.workerIndex).toBeUndefined();
  });

  it('leaves the worker index unset outside a Playwright worker', () => {
    const log = runLog();
    log.append({ type: 'session', sessionId: 's1', startedAt: 100, endedAt: 200 });
    expect(log.sessions()[0]!.workerIndex).toBeUndefined();
  });

  it('records an untimed session with no spans and survives a truncated line', () => {
    const log = runLog();
    log.append({ type: 'session', sessionId: 's1' });
    expect(log.sessions()).toEqual([{ sessionId: 's1', spans: 0, tests: [] }]);
    log.truncate();
    expect(log.sessions()).toEqual([]);
  });
});

describe('RunLog aliases and overrides', () => {
  it('maps a pinned pool device id to its session, latest alias winning', () => {
    const log = runLog();
    expect(log.sessionFor('sess-uuid')).toBe('sess-uuid'); // unaliased ids are sessions
    log.append({ type: 'alias', poolDeviceId: '29', sessionId: 'first' });
    log.append({ type: 'alias', poolDeviceId: '29', sessionId: 'second' });
    expect(log.sessionFor('29')).toBe('second');
  });

  it('merges explicit overrides per session, later calls winning field by field', () => {
    const log = runLog();
    log.append({ type: 'override', sessionId: 's1', name: 'one', success: false });
    log.append({ type: 'override', sessionId: 's1', name: 'two' });
    log.append({ type: 'override', sessionId: 's2', build: 'b' });
    expect(log.overrides()).toEqual(new Map([
      ['s1', { name: 'two', success: false }],
      ['s2', { build: 'b' }],
    ]));
  });
});

describe('RunLog run key', () => {
  it('keys the file by the run id once the coordinator sets one', async () => {
    const { RUN_ID_ENV } = await import('../../src/run-log.js');
    const dir = mkdtempSync(join(tmpdir(), 'tb-run-key-'));
    const previous = process.env[RUN_ID_ENV];
    try {
      delete process.env[RUN_ID_ENV];
      const log = new RunLog(dir);
      const cwdPath = log.path;
      process.env[RUN_ID_ENV] = 'run-a';
      const runA = log.path;
      process.env[RUN_ID_ENV] = 'run-b';
      // Two runs from one directory get separate files.
      expect(new Set([cwdPath, runA, log.path]).size).toBe(3);
    } finally {
      if (previous === undefined) delete process.env[RUN_ID_ENV];
      else process.env[RUN_ID_ENV] = previous;
    }
  });
});
