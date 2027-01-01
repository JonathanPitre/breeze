/**
 * The patch scan skips a policy when its schedule is not due in any zone its
 * devices could have. The skip may only save work: every job that the full path
 * creates must still be created, by the same scan and for the same devices.
 */
import './setup';

import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ZoneRead = typeof probe.zoneRead;
const probe = vi.hoisted(() => ({
  recording: false, statements: 0, zoneRead: 'real' as 'real' | 'fails' | 'ignores sites',
  /** Config policy ids, one per load of their settings. */
  loaded: [] as string[],
  /** Assignment targets whose devices were looked up. */
  expanded: [] as string[],
  failingTarget: null as string | null,
}));

// Count what the request pool (`breeze-api`) sends; fixtures use another client.
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) =>
    original(url, options?.connection?.application_name === 'breeze-api'
      ? { ...options, debug: (_connection: number, query: string) => { if (probe.recording && !query.includes('pg_catalog.pg_type')) probe.statements += 1; } }
      : options);
  return { ...actual, default: Object.assign(wrapped, original) };
});
vi.mock('../../services/configPolicyPatching', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/configPolicyPatching')>();
  return {
    ...actual,
    loadPolicyLocalPatchConfig: (policyId: string) => {
      probe.loaded.push(policyId);
      return actual.loadPolicyLocalPatchConfig(policyId);
    },
  };
});
vi.mock('../../services/configPolicyAssignmentDevices', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/configPolicyAssignmentDevices')>();
  return {
    ...actual,
    resolveAssignmentDevices: async (...args: Parameters<typeof actual.resolveAssignmentDevices>) => {
      probe.expanded.push(args[0].targetId);
      if (args[0].targetId === probe.failingTarget) throw new Error('the database was away');
      return actual.resolveAssignmentDevices(...args);
    },
  };
});
vi.mock('../../services/orgTimezones', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/orgTimezones')>();
  return {
    ...actual,
    loadOrgTimezones: async (orgIds: string[]) => {
      // Fails in Postgres, so the transaction it ran in is aborted as well.
      if (probe.zoneRead === 'fails') await db.execute(sql`SELECT 1 / 0`);
      const orgs = await actual.loadOrgTimezones(orgIds);
      if (probe.zoneRead === 'ignores sites') {
        for (const org of orgs.values()) for (const zone of SITE_ZONES) org.zones.delete(zone);
      }
      return orgs;
    },
  };
});

import { db } from '../../db';
import {
  configPolicyFeatureLinks, configPolicyPatchSettings, devices, organizations, partners, patchJobs, patchPolicies, sites,
} from '../../db/schema';
import { __testOnly } from '../../jobs/patchSchedulerWorker';
import { closeRedis } from '../../services/redis';
import { alertPolicy, type AlertPolicyInput, type PolicyOwner } from './alertEvaluationFixtures';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { atSlotTime } from './scheduleClock';
import { getTestDb, getTestRedis } from './setup';

// Zones that only sites have, so that the control below can leave them out.
const SITE_ZONES = ['Asia/Kolkata', 'Asia/Kathmandu', 'Australia/Lord_Howe', 'America/Los_Angeles', 'Asia/Tokyo'];
// Far ahead: a late occurrence counts only when it is newer than the fixtures' rows, which carry the real time.
const NOON = new Date('2031-06-17T12:00:10Z');
const minutesAfterNoon = (minutes: number) => new Date(NOON.getTime() + minutes * 60_000);
const tick = (at: Date) => atSlotTime(at, () => __testOnly.scanAndCreateJobs());

type Schedule = Partial<Pick<typeof configPolicyPatchSettings.$inferInsert, 'scheduleFrequency' | 'scheduleDayOfWeek' | 'scheduleDayOfMonth'>>;
const ringOf = new Map<string, string>();

async function partnerIn(timezone: string): Promise<string> {
  const { id } = await createPartner();
  await getTestDb().update(partners).set({ timezone }).where(eq(partners.id, id));
  const [ring] = await getTestDb().insert(patchPolicies).values({ partnerId: id, kind: 'ring', name: 'Ring' }).returning();
  ringOf.set(id, ring!.id);
  return id;
}

/** `settings` is stored as given, valid or not. */
const orgOf = async (partnerId: string, settings: Record<string, unknown> = {}) =>
  (await createOrganization({ partnerId, settings })).id;

async function deviceIn(orgId: string, timezone: string, hostname: string): Promise<string> {
  const site = await createSite({ orgId });
  await getTestDb().update(sites).set({ timezone }).where(eq(sites.id, site!.id));
  return (await createDevice({ orgId, siteId: site!.id, hostname })).id;
}

async function patchPolicy(
  owner: { orgId: string } | { partnerId: string }, scheduleTime: string, more: Schedule = {}, assignments?: AlertPolicyInput['assignments'],
): Promise<string> {
  const owned = { orgId: null, partnerId: null, ...owner } as PolicyOwner;
  const configPolicyId = await alertPolicy(owned, {
    assignments: assignments ?? [owned.orgId
      ? { level: 'organization', targetId: owned.orgId }
      : { level: 'partner', targetId: owned.partnerId! }],
  });
  const partnerId = owned.partnerId
    ?? (await getTestDb().select().from(organizations).where(eq(organizations.id, owned.orgId!)))[0]!.partnerId;
  const [link] = await getTestDb().insert(configPolicyFeatureLinks)
    .values({ configPolicyId, featureType: 'patch', featurePolicyId: ringOf.get(partnerId)!, inlineSettings: {} }).returning();
  await getTestDb().insert(configPolicyPatchSettings)
    .values({ featureLinkId: link!.id, sources: ['os'], scheduleFrequency: 'daily', scheduleTime, ...more });
  return configPolicyId;
}

/** One line per job: its policy, devices, occurrence, zone and status. */
async function jobs(): Promise<string[]> {
  const hosts = new Map((await getTestDb().select({ id: devices.id, hostname: devices.hostname }).from(devices)).map((d) => [d.id, d.hostname]));
  return (await getTestDb().select().from(patchJobs)).map((job) => {
    const targets = job.targets as { deviceIds: string[]; scheduleOccurrenceKey: string; resolvedTimezone: string };
    return [
      targets.deviceIds.map((id) => hosts.get(id)).sort().join('+'), job.scheduledAt?.toISOString(),
      targets.scheduleOccurrenceKey, targets.resolvedTimezone, job.configPolicyId, job.status,
    ].join(' ');
  }).sort();
}
const patchedHosts = async () => (await jobs()).map((job) => job.split(' ')[0]);

beforeEach(() => {
  Object.assign(probe, { recording: false, statements: 0, zoneRead: 'real', loaded: [], expanded: [], failingTarget: null });
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await closeRedis(); });

describe('the same jobs as the full path', () => {
  /** Scans around the quarter hours at which one of the fixtures' zones shows a scheduled time, or an hour to either side of it. */
  function ticksOn(day: string): Date[] {
    const zones = ['UTC', 'America/Toronto', 'Europe/Paris', ...SITE_ZONES];
    const ticks = new Set<number>();
    let found = 0;
    for (let at = Date.parse(`${day}T00:00:00Z`) - 14 * 3_600_000; at < Date.parse(`${day}T20:00:00Z`); at += 900_000) {
      const shown = zones.map((timeZone) => new Date(at).toLocaleTimeString('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' }));
      if (!shown.some((time) => ['01:30', '02:00', '02:30', '03:30'].includes(time))) continue;
      // On time; late; a restart that leaves only the last minutes of the look-back, or none of it.
      for (const minutes of [[-1, 0, 1], [7], [14, 15], [16]][found++ % 4]!) ticks.add(at + minutes * 60_000 + 7_000);
    }
    return [...ticks].sort((a, b) => a - b).map((at) => new Date(at));
  }

  async function createdJobs(ticks: Date[], zoneRead: ZoneRead) {
    await getTestDb().delete(patchJobs);
    await getTestRedis().flushdb();
    Object.assign(probe, { zoneRead, expanded: [] });
    const perTick: string[] = [];
    for (const at of ticks) {
      const { created } = await tick(at);
      if (created) perTick.push(`${at.toISOString()} ${created}`);
    }
    return { jobs: await jobs(), perTick, expanded: probe.expanded.length };
  }

  it('over both clock changes, in every kind of zone, with late ticks and restarts', async () => {
    // One partner-wide schedule over organizations in different zones.
    const toronto = await partnerIn('America/Toronto');
    await patchPolicy({ partnerId: toronto }, '02:30');
    await deviceIn(await orgOf(toronto), 'Asia/Kolkata', 'half-hour');
    await deviceIn(await orgOf(toronto), 'Asia/Kathmandu', 'quarter-hour');
    await deviceIn(await orgOf(toronto), 'Australia/Lord_Howe', 'half-hour-clock-change');
    await deviceIn(await orgOf(toronto, { timezone: 'Europe/Paris' }), '', 'org-zone');
    await deviceIn(await orgOf(toronto), '', 'partner-zone');
    const two = await orgOf(toronto, { timezone: 'Europe/Paris' });
    await deviceIn(two, 'America/Los_Angeles', 'two-sites-west');
    await deviceIn(two, 'Asia/Kolkata', 'two-sites-east');

    const utc = await partnerIn('UTC');
    const own = async (timezone: string, hostname: string, time: string, more: Schedule = {}, settings = {}) => {
      const orgId = await orgOf(utc, settings);
      await patchPolicy({ orgId }, time, more);
      return { orgId, deviceId: await deviceIn(orgId, timezone, hostname) };
    };
    await own('', 'default-zone', '02:00');
    await own('Not/AZone', 'invalid-zones', '02:00', {}, { timezone: 5 });
    await own('America/Los_Angeles', 'weekly', '02:00', { scheduleFrequency: 'weekly', scheduleDayOfWeek: 'sun' });
    await own('America/Los_Angeles', 'monthly', '02:00', { scheduleFrequency: 'monthly', scheduleDayOfMonth: 6 });
    const closer = await own('Asia/Tokyo', 'closer-policy', '02:00');
    await patchPolicy({ orgId: closer.orgId }, '03:30', {}, [{ level: 'device', targetId: closer.deviceId }]);

    // North America forward; Lord Howe back by 30 minutes; North America back.
    const ticks = ['2031-03-09', '2031-04-06', '2031-11-02'].flatMap(ticksOn);
    const full = await createdJobs(ticks, 'fails');
    const checked = await createdJobs(ticks, 'real');
    expect(checked.jobs).toEqual(full.jobs);
    expect(checked.perTick).toEqual(full.perTick);
    // Every device had a job, some jobs were late, and the check did skip most of the work.
    expect(new Set(full.jobs.map((job) => job.split(' ')[0])).size).toBe(12);
    const onTime = new Set(ticks.map((at) => at.toISOString().slice(0, 16)));
    expect(full.jobs.some((job) => !onTime.has(job.split(' ')[1]!.slice(0, 16)))).toBe(true);
    expect(checked.expanded).toBeLessThan(full.expanded / 2);

    // The comparison sees a check that misses a zone.
    const withoutSites = await createdJobs(ticks, 'ignores sites');
    expect(withoutSites.jobs.length).toBeLessThan(full.jobs.length);
    expect(withoutSites.jobs.some((job) => job.startsWith('half-hour '))).toBe(false);
  }, 180_000);

  it('a policy that failed at its time is asked again, and only that one', async () => {
    const partnerId = await partnerIn('UTC');
    const [failing, answered] = [await orgOf(partnerId), await orgOf(partnerId)];
    for (const orgId of [failing, answered]) {
      await patchPolicy({ orgId }, '12:00');
      await deviceIn(orgId, 'UTC', orgId);
    }
    probe.failingTarget = failing;
    expect((await tick(NOON)).created).toBe(1);
    expect((await tick(minutesAfterNoon(1))).created).toBe(0);

    Object.assign(probe, { failingTarget: null, expanded: [] });
    expect((await tick(minutesAfterNoon(2))).created).toBe(1);
    expect(probe.expanded).toEqual([failing]);
    expect((await patchedHosts()).sort()).toEqual([failing, answered].sort());
    expect((await jobs()).every((job) => job.includes(' 2031-06-17T12:00 '))).toBe(true);

    probe.expanded = [];
    expect((await tick(minutesAfterNoon(3))).created).toBe(0);
    expect(probe.expanded).toEqual([]);
  });
});

describe('closer and farther policies', () => {
  it('a closer policy that is not due still blocks a farther one that is', async () => {
    const partnerId = await partnerIn('UTC');
    await patchPolicy({ partnerId }, '12:00');
    const blocked = await orgOf(partnerId);
    await deviceIn(blocked, 'UTC', 'blocked');
    await patchPolicy({ orgId: blocked }, '20:00');
    await deviceIn(await orgOf(partnerId), 'UTC', 'open');

    expect((await tick(NOON)).created).toBe(1);
    expect(probe.expanded).toEqual([partnerId]);
    expect(await patchedHosts()).toEqual(['open']);
  });

  it('notes whether a policy can be scheduled also when it is not due', async () => {
    const partnerId = await partnerIn('UTC');
    const orgId = await orgOf(partnerId);
    // Each policy is the closer one for its own device and the farther one for the other's.
    for (const [time, hostname] of [['12:00', 'noon'], ['20:00', 'evening']] as const) {
      const deviceId = await deviceIn(orgId, 'UTC', hostname);
      await patchPolicy({ orgId }, time, {}, [{ level: 'device', targetId: deviceId }, { level: 'organization', targetId: orgId }]);
    }
    await tick(NOON);
    await tick(minutesAfterNoon(8 * 60));
    expect((await patchedHosts()).sort()).toEqual(['evening', 'noon']);
    // Two loads per scan. The due policy loads the closer one itself only in the scan where it comes first.
    expect(probe.loaded).toHaveLength(5);
  });

  it('a broken ring is still reported by every scan', async () => {
    const partnerId = await partnerIn('UTC');
    const policyId = await patchPolicy({ orgId: await orgOf(partnerId) }, '20:00');
    await getTestDb().update(patchPolicies).set({ enabled: false }).where(eq(patchPolicies.partnerId, partnerId));
    await tick(NOON);
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain(`Skipping config policy ${policyId}: invalid ring reference`);
  });
});

describe('which policies are resolved', () => {
  it('an organization without sites is checked in its own zone', async () => {
    const partnerId = await partnerIn('UTC');
    const [due, notDue] = [await orgOf(partnerId), await orgOf(partnerId, { timezone: 'Asia/Tokyo' })];
    for (const orgId of [due, notDue]) await patchPolicy({ orgId }, '12:00');
    expect((await tick(NOON)).created).toBe(0);
    expect(probe.expanded).toEqual([due]);
  });

  it('a partner-wide policy when it is due in one of its organizations', async () => {
    const partnerId = await partnerIn('UTC');
    await patchPolicy({ partnerId }, '21:00');
    await orgOf(partnerId); // no sites
    await deviceIn(await orgOf(partnerId), 'UTC', 'utc');
    await deviceIn(await orgOf(partnerId), 'Asia/Tokyo', 'tokyo');

    await tick(minutesAfterNoon(-1));
    expect(probe.expanded).toEqual([]);
    expect((await tick(NOON)).created).toBe(1);
    expect(await patchedHosts()).toEqual(['tokyo']);
  });

  it('every policy when the zones cannot be read, and the due job is created', async () => {
    const partnerId = await partnerIn('UTC');
    const [due, idle] = [await orgOf(partnerId), await orgOf(partnerId)];
    await patchPolicy({ orgId: due }, '12:00');
    await deviceIn(due, 'UTC', 'due');
    await patchPolicy({ orgId: idle }, '02:00');
    probe.zoneRead = 'fails';

    expect((await tick(NOON)).created).toBe(1);
    expect([...probe.expanded].sort()).toEqual([due, idle].sort());
    expect(await patchedHosts()).toEqual(['due']);
  });

  it('a policy whose organizations include one with an invalid stored zone', async () => {
    const [broken, valid] = [await partnerIn('UTC'), await partnerIn('UTC')];
    for (const partnerId of [broken, valid]) {
      await patchPolicy({ partnerId }, '02:00');
      await deviceIn(await orgOf(partnerId), 'UTC', `valid-${partnerId}`);
    }
    await deviceIn(await orgOf(broken), 'Not/AZone', 'invalid');
    await tick(NOON);
    expect(probe.expanded).toEqual([broken]);
  });

  it('none in an idle scan, which sends a fixed number of statements per policy', async () => {
    const partnerId = await partnerIn('UTC');
    const counts: number[] = [];
    let have = 0;
    for (const size of [1, 2, 8]) {
      for (; have < size; have++) {
        const orgId = await orgOf(partnerId);
        await patchPolicy({ orgId }, '02:00');
        await deviceIn(orgId, 'UTC', `idle-${have}`);
      }
      Object.assign(probe, { statements: 0, recording: true });
      await tick(NOON);
      probe.recording = false;
      counts.push(probe.statements);
    }
    expect(probe.expanded).toEqual([]);
    const perPolicy = counts[1]! - counts[0]!;
    expect(perPolicy).toBeGreaterThan(0);
    expect(perPolicy).toBeLessThanOrEqual(6);
    expect(counts[2]).toBe(counts[1]! + 6 * perPolicy);
  });
});
