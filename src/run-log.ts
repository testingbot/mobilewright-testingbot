import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { AttemptOutcome } from './test-info.js';

/**
 * Tiny JSONL file shared between the coordinator process (allocator half,
 * observer) and worker processes (session half) of one mobilewright run —
 * needed by sessionPerTest, where workers create WebDriver sessions the
 * coordinator never sees but the observer must still report on. Keyed by the
 * run id the coordinator puts in RUN_ID_ENV in prepare() — worker processes
 * inherit it — so two runs started from the same directory at the same time
 * never read each other's records. Before prepare() (and in processes that
 * never see the variable) it falls back to the cwd.
 */

/** Environment variable carrying this run's id from the coordinator to workers. */
export const RUN_ID_ENV = 'TESTINGBOT_MOBILEWRIGHT_RUN_ID';

export interface SessionRecord {
  type: 'session';
  sessionId: string;
  /** Wall-clock ms of connect()/disconnect() — present on records written at
   *  test end, used to attribute a test's verdict to its session. */
  startedAt?: number;
  endedAt?: number;
  /** Playwright's TEST_WORKER_INDEX for the process that ran this test. The
   *  identity half of the observer's session-to-test join: the run report
   *  reports the same index per test, so a session can be matched against the
   *  tests of its own worker instead of every test in the run. */
  workerIndex?: number;
  /** The test attempt that ran in this connect/disconnect cycle, read from
   *  Playwright's test.info() inside the worker — an exact join, when present. */
  test?: AttemptOutcome;
}

export interface AppRecord {
  type: 'app';
  platform: string;
  deviceType?: string;
  /** Uploaded app URLs: app under test first, then any otherApps. */
  urls: string[];
  /** The configured paths/URLs those came from, for installApp() checks in workers. */
  sources?: string[];
}

export interface RecordingRecord {
  type: 'recording';
  sessionId: string;
  /** Local MP4 path the caller asked stopRecording() to produce. */
  output: string;
}

/**
 * The criteria a pool slot was allocated with. mobilewright's connect() only
 * forwards platform/deviceId/deviceType, so a worker rotating sessions
 * (sessionPerTest) looks the slot's deviceName/osVersion filter up here —
 * without it every rotated session would land on an arbitrary device.
 */
export interface SlotRecord {
  type: 'slot';
  /** The pool deviceId — the WebDriver session id allocate() returned. */
  deviceId: string;
  deviceType?: string;
  osVersion?: string;
  deviceNamePattern?: string;
  /** A `deviceId` pin from the config: rotated sessions pin the same device. */
  pinnedDeviceId?: string;
}

/**
 * Maps a pool device id that is not a WebDriver session id (a `deviceId` pin,
 * where the pool must see the catalog id it matches slots on) to the session.
 */
export interface AliasRecord {
  type: 'alias';
  poolDeviceId: string;
  sessionId: string;
}

/**
 * Values a test set explicitly with testingbot.setName/setBuild/setResult/
 * updateInfo. They win over what the observer would report at run end.
 */
export interface OverrideRecord {
  type: 'override';
  sessionId: string;
  name?: string;
  build?: string;
  success?: boolean;
  statusMessage?: string;
}

export type SessionOverride = Omit<OverrideRecord, 'type' | 'sessionId'>;

type Record_ = SessionRecord | AppRecord | RecordingRecord | SlotRecord | AliasRecord | OverrideRecord;

export interface MergedSession {
  sessionId: string;
  /** Number of connect/disconnect cycles (= tests) recorded for this session. */
  spans: number;
  startedAt?: number;
  endedAt?: number;
  /** The worker process that ran this session's test(s) — only when every
   *  recorded cycle agrees, since a pooled slot re-granted across workers has
   *  no single owner. */
  workerIndex?: number;
  /** Test attempts recorded for this session (one per span, when known). */
  tests: AttemptOutcome[];
}

export class RunLog {
  /**
   * @param dir directory for the run file
   * @param key fixed key (tests); by default the run id from RUN_ID_ENV, or the
   *   cwd before the coordinator has set one. Resolved on every access, so an
   *   instance created at config import follows the id set later in prepare().
   */
  constructor(private readonly dir: string = tmpdir(), private readonly key?: string) {}

  get path(): string {
    const key = this.key ?? process.env[RUN_ID_ENV] ?? process.cwd();
    const hash = createHash('sha256').update(key).digest('hex').slice(0, 12);
    return join(this.dir, `testingbot-mobilewright-${hash}.jsonl`);
  }

  truncate(): void {
    try {
      writeFileSync(this.path, '');
    } catch {
      // best-effort — a failed truncate only risks over-reporting old sessions
    }
  }

  append(record: Record_): void {
    try {
      appendFileSync(this.path, JSON.stringify(record) + '\n');
    } catch {
      // best-effort — reporting degrades, tests must not fail over this
    }
  }

  read(): Record_[] {
    try {
      return readFileSync(this.path, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record_);
    } catch {
      return [];
    }
  }

  /**
   * Session records merged by id. A pooled session hosts one test per
   * connect/disconnect cycle, so it accumulates one timed record per test:
   * `spans` counts them, and startedAt/endedAt cover their union. A session
   * with exactly one span hosted exactly one test — attributable; more than
   * one span means several tests shared it.
   */
  sessions(): MergedSession[] {
    const byId = new Map<string, MergedSession>();
    const workersSeen = new Map<string, Set<number>>();
    for (const record of this.read()) {
      if (record.type !== 'session') continue;
      const merged = byId.get(record.sessionId) ?? { sessionId: record.sessionId, spans: 0, tests: [] };
      if (record.test) merged.tests.push(record.test);
      if (record.startedAt !== undefined && record.endedAt !== undefined) {
        merged.spans += 1;
        merged.startedAt = Math.min(merged.startedAt ?? record.startedAt, record.startedAt);
        merged.endedAt = Math.max(merged.endedAt ?? record.endedAt, record.endedAt);
      }
      if (record.workerIndex !== undefined) {
        const seen = workersSeen.get(record.sessionId) ?? new Set<number>();
        seen.add(record.workerIndex);
        workersSeen.set(record.sessionId, seen);
      }
      byId.set(record.sessionId, merged);
    }
    for (const merged of byId.values()) {
      const seen = workersSeen.get(merged.sessionId);
      if (seen?.size === 1) merged.workerIndex = [...seen][0];
    }
    return [...byId.values()];
  }

  sessionIds(): string[] {
    return this.sessions().map((r) => r.sessionId);
  }

  recordings(): RecordingRecord[] {
    return this.read().filter((r): r is RecordingRecord => r.type === 'recording');
  }

  /** The WebDriver session behind a pool device id (the id itself when not aliased). */
  sessionFor(poolDeviceId: string): string {
    const aliases = this.read().filter((r): r is AliasRecord => r.type === 'alias' && r.poolDeviceId === poolDeviceId);
    return aliases.at(-1)?.sessionId ?? poolDeviceId;
  }

  /** Explicit per-session values, later calls winning field by field. */
  overrides(): Map<string, SessionOverride> {
    const out = new Map<string, SessionOverride>();
    for (const r of this.read()) {
      if (r.type !== 'override') continue;
      const { type: _type, sessionId, ...fields } = r;
      const defined = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
      out.set(sessionId, { ...out.get(sessionId), ...defined });
    }
    return out;
  }

  slotFor(deviceId: string): SlotRecord | undefined {
    return this.read().find((r): r is SlotRecord => r.type === 'slot' && r.deviceId === deviceId);
  }

  appUrlsFor(platform: string, deviceType: string | undefined): string[] | undefined {
    return this.appRecordFor(platform, deviceType)?.urls;
  }

  /** The configured app sources a session for this platform/type started with. */
  appSourcesFor(platform: string, deviceType: string | undefined): string[] {
    return this.appRecordFor(platform, deviceType)?.sources ?? [];
  }

  private appRecordFor(platform: string, deviceType: string | undefined): AppRecord | undefined {
    const apps = this.read().filter((r): r is AppRecord => r.type === 'app');
    return apps.find((a) => a.platform === platform && a.deviceType === deviceType)
      ?? apps.find((a) => a.platform === platform);
  }
}
