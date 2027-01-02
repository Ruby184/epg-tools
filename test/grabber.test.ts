import { EventEmitter, getEventListeners } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import {
  HTTPError,
  NetworkError,
  replaceOption,
  type KyInstance,
  type Options as KyOptions,
} from 'ky';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type {
  CacheEntryMeta,
  CacheStore,
  ChannelDayKey,
  StateEntry,
  StoredStateMeta,
} from '../src/cache/types.js';
import { XmltvDate } from '../src/xmltv/date.js';
import { CacheManager, MemoryCacheDriver } from '../src/cache/main.js';
import type { XmltvProgramme } from '../src/xmltv/types.js';
import {
  covered,
  fellShort,
  grab,
  ReporterError,
  resolveAllowance,
  resolveChannels,
  resolveSites,
  SiteStateHandle,
  StateKey,
  UnchangedError,
} from '../src/grabber/main.js';
import { errorMessage } from '../src/core/error.js';
import {
  emitter,
  EVENT_TYPES,
  noCounts,
  type EpgEvent,
  type EpgEventInput,
  type EpgEventMap,
  type TimeSpent,
} from '../src/core/events.js';
import { MANY_LABELS, openSession } from '../src/grabber/session.js';
import PQueue from 'p-queue';
import { SiteRun, type Run } from '../src/grabber/site-run.js';
import { combineReporters, emitterReporter, jsonReporter } from '../src/core/reporters.js';
import { collect } from './reporting.js';
import type {
  ChannelsBatching,
  ChannelsDaysBatching,
  DaysBatching,
  ChannelsContext,
  GrabberChannel,
  GrabSummary,
  Remember,
  RememberOptions,
  SiteConfig,
  StreamedChannelDay,
  StreamSiteConfig,
} from '../src/grabber/main.js';

const NOW = new Date('2026-07-17T12:00:00.000Z');
const TODAY = '2026-07-17';
const TOMORROW = '2026-07-18';
const DAY_AFTER = '2026-07-19';

class MemoryCache implements CacheStore {
  entries = new Map<string, { programmes: XmltvProgramme[]; meta: CacheEntryMeta }>();

  private keyOf(key: ChannelDayKey): string {
    return `${key.site}|${key.channelId}|${key.day}`;
  }

  seed(key: ChannelDayKey, meta: CacheEntryMeta, programmes: XmltvProgramme[] = []): void {
    this.entries.set(this.keyOf(key), { programmes, meta });
  }

  get(key: ChannelDayKey): { programmes: XmltvProgramme[]; meta: CacheEntryMeta } | undefined {
    return this.entries.get(this.keyOf(key));
  }

  /** What each batch was asked for, so a test can say how many there were. */
  batches: ChannelDayKey[][] = [];

  async getMeta(key: ChannelDayKey): Promise<CacheEntryMeta | undefined> {
    return this.entries.get(this.keyOf(key))?.meta;
  }

  async getMetas(keys: readonly ChannelDayKey[]): Promise<Array<CacheEntryMeta | undefined>> {
    this.batches.push([...keys]);

    // One after another, as a real store does: a batch is one piece of work,
    // and answering it with a `Promise.all` would multiply whatever bound the
    // caller had chosen by the size of the batch.
    const metas: Array<CacheEntryMeta | undefined> = [];

    for (const key of keys) {
      metas.push(await this.getMeta(key));
    }

    return metas;
  }

  /** What each site remembers, by `site|key` — see the state tests below. */
  state = new Map<string, { data: unknown; meta: StoredStateMeta }>();
  /** Which groups were read and written, so a test can say how often. */
  stateReads: string[] = [];
  stateWrites: string[] = [];

  /** Remember a group as an earlier run would have left it. */
  seedState(site: string, key: string, data: unknown, writtenAt: string = NOW.toISOString()): void {
    this.state.set(`${site}|${key}`, { data, meta: { writtenAt, schema: 1, writtenBy: 'test' } });
  }

  async getState(site: string, key: string): Promise<StateEntry | undefined> {
    this.stateReads.push(`${site}|${key}`);

    return this.state.get(`${site}|${key}`);
  }

  async setState(
    site: string,
    key: string,
    data: unknown,
    meta?: { writtenAt?: string },
  ): Promise<void> {
    this.stateWrites.push(`${site}|${key}`);
    this.seedState(site, key, data, meta?.writtenAt ?? NOW.toISOString());
  }

  async read(key: ChannelDayKey): Promise<XmltvProgramme[] | undefined> {
    return this.entries.get(this.keyOf(key))?.programmes;
  }

  async write(
    key: ChannelDayKey,
    programmes: XmltvProgramme[],
    meta?: Partial<CacheEntryMeta>,
  ): Promise<void> {
    this.entries.set(this.keyOf(key), {
      programmes,
      meta: {
        grabbedAt: meta?.grabbedAt ?? new Date().toISOString(),
        programmeCount: meta?.programmeCount ?? programmes.length,
      },
    });
  }

  async delete(key: ChannelDayKey): Promise<void> {
    this.entries.delete(this.keyOf(key));
  }

  async close(): Promise<void> {}

  async prune({ before }: { before: string }): Promise<number> {
    let removed = 0;

    for (const [key] of this.entries) {
      const day = key.split('|')[2];

      if (day !== undefined && day < before) {
        this.entries.delete(key);
        removed++;
      }
    }

    return removed;
  }
}

function programme(start: string, channel = 'raw.source'): XmltvProgramme {
  return { channel, start: XmltvDate.from(new Date(start)), title: [{ value: `p-${start}` }] };
}

/** A real server for a site's requests, so ky's hooks are in play — and what it was asked. */
async function server(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void>; asked: IncomingMessage[] }> {
  const asked: IncomingMessage[] = [];
  const instance = createServer((request, response) => {
    asked.push(request);
    handler(request, response);
  });

  await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve));

  return {
    asked,
    url: `http://127.0.0.1:${(instance.address() as AddressInfo).port}/`,
    close: () => new Promise<void>((resolve) => instance.close(() => resolve())),
  };
}

function channel(id: string): GrabberChannel {
  return { xmltvId: id, siteId: `site-${id}` };
}

/** Where {@link answering} answers from. */
const ANSWERING = 'http://example.invalid/';

/**
 * ky options answering a call to {@link ANSWERING} at once, with `status` and
 * `body`, from no network — so a site's calls through `http` are made, paced
 * and counted — and sending any other where it was meant to go.
 */
function answering(status = 200, body = '{"canned":true}'): KyOptions {
  return {
    retry: 0,
    fetch: async (input, init) =>
      (input instanceof Request ? input.url : String(input)).startsWith(ANSWERING)
        ? new Response(status === 304 ? null : body, {
            status,
            headers: { 'content-type': 'application/json' },
          })
        : globalThis.fetch(input, init),
  };
}

function makeConfig(overrides: Partial<SiteConfig<unknown>> = {}): SiteConfig<unknown> {
  return {
    site: 'example.com',
    channels: [channel('one.example')],
    days: 1,
    ky: answering(),
    async request({ http }) {
      return http.get(`${ANSWERING}epg`).json();
    },
    parseDay({ day }) {
      return [programme(`${day}T06:00:00.000Z`)];
    },
    ...overrides,
  };
}

/** A batched-fetch site: one request returns items for a group of channels. */
interface BatchData {
  items: { id: string }[];
}

type ChannelsConfig = SiteConfig<unknown, ChannelsBatching>;

function makeBatchConfig(overrides: Partial<ChannelsConfig> = {}): ChannelsConfig {
  return {
    site: 'batch.example',
    channels: [channel('a'), channel('b'), channel('c')],
    days: 1,
    batching: { mode: 'channels' },
    async request({ channels }) {
      return { items: channels.map((c) => ({ id: c.siteId })) } satisfies BatchData;
    },
    parseDay({ channel: ch, payload, day }) {
      const item = (payload as BatchData).items.find((i) => i.id === ch.siteId);
      return item ? [programme(`${day}T06:00:00.000Z`, ch.siteId)] : [];
    },
    ...overrides,
  };
}

type DaysConfig = SiteConfig<unknown, DaysBatching>;

/** A day-batched site: one request covers several days of one channel. */
function makeDaysConfig(overrides: Partial<DaysConfig> = {}): DaysConfig {
  return {
    site: 'days.example',
    channels: [channel('a')],
    days: 4,
    batching: { mode: 'days' },
    async request({ days }) {
      return { items: days.map((day) => ({ id: day })) } satisfies BatchData;
    },
    parseDay({ channel: ch, payload, day }) {
      const item = (payload as BatchData).items.find((i) => i.id === day);
      return item ? [programme(`${day}T06:00:00.000Z`, ch.siteId)] : [];
    },
    ...overrides,
  };
}

describe('grab', () => {
  it('leaves out a programme without a valid start, saying so, so the entry reads back', async () => {
    const cache = new CacheManager({ driver: new MemoryCacheDriver() });
    const report = collect();
    const config = makeConfig({
      parseDay: ({ day }) => [
        { start: new Date('not a time'), title: [{ value: 'Lost' }] } as never,
        programme(`${day}T06:00:00.000Z`),
      ],
    });

    await grab([config], { cache, now: NOW, reporter: report.reporter });

    // Kept, the entry would read as broken and be grabbed again every run.
    expect(
      await cache.inspect({ site: 'example.com', channelId: 'one.example', day: TODAY }),
    ).toMatchObject({ status: 'readable', meta: { programmeCount: 1 } });
    expect(report.events).toContainEqual(
      expect.objectContaining({
        type: 'site:warning',
        site: 'example.com',
        message: `one.example ${TODAY}: 1 programme without a valid start left out`,
      }),
    );
  });

  it('skips fresh cache entries and fetches stale ones', async () => {
    const cache = new MemoryCache();
    const fetchedDays: string[] = [];

    cache.seed(
      { site: 'example.com', channelId: 'one.example', day: TODAY },
      { grabbedAt: NOW.toISOString(), programmeCount: 1 },
    );

    const config = makeConfig({
      days: 2,
      staleness: { alwaysRefetchDays: 0 },
      async request({ day }) {
        fetchedDays.push(day);
        return { canned: true };
      },
    });

    const summary = await grab([config], { cache, now: NOW });

    expect(summary.fromCache).toBe(1);
    expect(summary.fetched).toBe(1);
    expect(summary.failed).toBe(0);
    expect(fetchedDays).toEqual([TOMORROW]);
  });

  it('counts a channel-day that parsed to nothing, without failing it', async () => {
    const cache = new MemoryCache();
    const config = makeConfig({
      days: 2,
      channels: [channel('one.example'), channel('two.example')],
      parseDay({ channel: ch, day }) {
        return ch.xmltvId === 'two.example' ? [] : [programme(`${day}T06:00:00.000Z`)];
      },
    });

    const summary = await grab([config], { cache, now: NOW });

    expect(summary.fetched).toBe(4);
    expect(summary.empty).toBe(2);
    expect(summary.failed).toBe(0);
    // Cached like any other entry — what makes it come round again is the
    // staleness policy, not the grab.
    expect(
      cache.get({ site: 'example.com', channelId: 'two.example', day: TODAY })?.meta,
    ).toMatchObject({ programmeCount: 0 });
  });

  it('refetches a day cached empty a day ago, and leaves a full one alone', async () => {
    const cache = new MemoryCache();
    const yesterday = new Date(NOW.getTime() - 26 * 3_600_000).toISOString();
    const asked: string[] = [];

    cache.seed(
      { site: 'example.com', channelId: 'empty.example', day: TOMORROW },
      {
        grabbedAt: yesterday,
        programmeCount: 0,
      },
    );
    cache.seed(
      { site: 'example.com', channelId: 'full.example', day: TOMORROW },
      {
        grabbedAt: yesterday,
        programmeCount: 3,
      },
    );

    const config = makeConfig({
      days: 2,
      channels: [channel('empty.example'), channel('full.example')],
      staleness: { alwaysRefetchDays: 0 },
      async request({ channel: ch, day }) {
        asked.push(`${ch.xmltvId} ${day}`);
        return { canned: true };
      },
    });

    await grab([config], { cache, now: NOW });

    expect(asked).toContain(`empty.example ${TOMORROW}`);
    expect(asked).not.toContain(`full.example ${TOMORROW}`);
  });

  it('alwaysRefetchDays=1 forces a refetch of today even when cached fresh', async () => {
    const cache = new MemoryCache();

    cache.seed(
      { site: 'example.com', channelId: 'one.example', day: TODAY },
      { grabbedAt: NOW.toISOString(), programmeCount: 1 },
    );

    const summary = await grab([makeConfig({ staleness: { alwaysRefetchDays: 1 } })], {
      cache,
      now: NOW,
    });

    expect(summary.fetched).toBe(1);
    expect(summary.fromCache).toBe(0);
  });

  it('maxAgeDays busts an entry grabbed too long ago', async () => {
    const cache = new MemoryCache();

    cache.seed(
      { site: 'example.com', channelId: 'old.example', day: TODAY },
      { grabbedAt: '2026-07-07T12:00:00.000Z', programmeCount: 1 },
    );
    cache.seed(
      { site: 'example.com', channelId: 'new.example', day: TODAY },
      { grabbedAt: '2026-07-16T12:00:00.000Z', programmeCount: 1 },
    );

    const config = makeConfig({
      channels: [channel('old.example'), channel('new.example')],
      staleness: { alwaysRefetchDays: 0, maxAgeDays: 7 },
    });

    const summary = await grab([config], { cache, now: NOW });

    expect(summary.fetched).toBe(1);
    expect(summary.fromCache).toBe(1);
    expect(
      cache.get({ site: 'example.com', channelId: 'old.example', day: TODAY })?.meta.grabbedAt,
    ).toBe(NOW.toISOString());
  });

  it('per-site days override wins over the global option', async () => {
    const cache = new MemoryCache();
    const fetchedDays: string[] = [];

    const config = makeConfig({
      days: 2,
      async request({ day }) {
        fetchedDays.push(day);
        return {};
      },
    });

    await grab([config], { cache, now: NOW, days: 5 });

    expect(fetchedDays.sort()).toEqual([TODAY, TOMORROW]);
  });

  it('normalizes programme channel to xmltvId and sorts by start before writing', async () => {
    const cache = new MemoryCache();

    const config = makeConfig({
      parseDay: () => [
        programme(`${TODAY}T20:00:00.000Z`, 'wrong-id'),
        programme(`${TODAY}T06:00:00.000Z`, 'another-wrong-id'),
        programme(`${TODAY}T12:00:00.000Z`, 'raw.source'),
      ],
    });

    await grab([config], { cache, now: NOW });

    const written = cache.get({ site: 'example.com', channelId: 'one.example', day: TODAY });
    expect(written).toBeDefined();
    expect(written!.programmes.map((p) => p.channel)).toEqual([
      'one.example',
      'one.example',
      'one.example',
    ]);
    expect(written!.programmes.map((p) => p.start.toISOString())).toEqual([
      `${TODAY}T06:00:00.000Z`,
      `${TODAY}T12:00:00.000Z`,
      `${TODAY}T20:00:00.000Z`,
    ]);
    expect(written!.meta.grabbedAt).toBe(NOW.toISOString());
  });

  it('keeps a programme whose optional field it could not read, and says so', async () => {
    // A source that gives a usable programme and an unusable `date` has given
    // a usable programme. Losing the listing over the one field it could have
    // been written without is the wrong trade — and the field going quietly
    // would be worse than either.
    const cache = new MemoryCache();
    const said: string[] = [];

    const config = makeConfig({
      parseDay({ programme, day }) {
        return [
          programme(new Date(`${day}T06:00:00.000Z`), 'Ranné správy')
            .date('20')
            .stop('nope')
            .desc('Prehľad dňa'),
        ];
      },
    });

    const summary = await grab([config], {
      cache,
      now: NOW,
      reporter: (event) => {
        if (event.type === 'site:warning') {
          said.push(event.message);
        }
      },
    });

    expect(summary.fetched).toBe(1);
    expect(summary.failed).toBe(0);

    const written = cache.get({
      site: 'example.com',
      channelId: 'one.example',
      day: TODAY,
    })!.programmes;

    // The programme is there, with everything that could be read.
    expect(written).toHaveLength(1);
    expect(written[0]!.title).toEqual([{ value: 'Ranné správy' }]);
    expect(written[0]!.desc).toEqual([{ value: 'Prehľad dňa' }]);
    expect(written[0]!.date).toBeUndefined();
    expect(written[0]!.stop).toBeUndefined();

    // And both omissions were said, naming the channel-day and the field.
    expect(said).toHaveLength(2);
    expect(said[0]).toContain(`one.example ${TODAY}: date:`);
    expect(said[0]).toContain('left out');
    expect(said[1]).toContain('stop:');
  });

  it('parses with a builder bound to the channel and its language', async () => {
    const cache = new MemoryCache();

    const config = makeConfig({
      channels: [{ xmltvId: 'one.example', siteId: '1', lang: 'sk' }],
      parseDay({ programme, day }) {
        // No channel id anywhere, and no `lang` repeated per element.
        return [
          programme(new Date(`${day}T06:00:00.000Z`), 'Ranné správy')
            .stop(new Date(`${day}T07:00:00.000Z`))
            .desc('Prehľad dňa')
            .category('news')
            .country('US')
            .episode(3, 2),
          programme(new Date(`${day}T20:00:00.000Z`), 'Film', { lang: 'en' }).new(),
        ];
      },
    });

    const summary = await grab([config], { cache, now: NOW });

    expect(summary.fetched).toBe(1);
    const written = cache.get({
      site: 'example.com',
      channelId: 'one.example',
      day: TODAY,
    })!.programmes;

    expect(written.map((p) => p.channel)).toEqual(['one.example', 'one.example']);
    expect(written[0]!.title).toEqual([{ value: 'Ranné správy', lang: 'sk' }]);
    expect(written[0]!.desc).toEqual([{ value: 'Prehľad dňa', lang: 'sk' }]);
    expect(written[0]!.category).toEqual([{ value: 'news', lang: 'sk' }]);
    // Not the channel's language: a country is a code, and `lang="sk"` on one
    // claims `US` is Slovak prose. The elements that carry words take the
    // default; the one that carries a code does not.
    expect(written[0]!.country).toEqual([{ value: 'US' }]);
    expect(written[0]!.stop?.toISOString()).toBe(`${TODAY}T07:00:00.000Z`);
    // `.episode(3, 2)` is episode 3 of season 2, in both systems the builder emits.
    expect(written[0]!.episodeNum).toEqual([
      { system: 'xmltv_ns', value: '1.2.0/1' },
      { system: 'onscreen', value: 'S02E03' },
    ]);
    // A programme may say its own language over the channel's.
    expect(written[1]!.title).toEqual([{ value: 'Film', lang: 'en' }]);
    expect(written[1]!.new).toBe(true);
  });

  it('takes the numbering a title carries off it when asked', async () => {
    const cache = new MemoryCache();

    const config = makeConfig({
      channels: [{ xmltvId: 'one.example', siteId: '1', lang: 'sk' }],
      parseDay({ programme, day }) {
        return [
          programme(new Date(`${day}T06:00:00.000Z`), 'Komisár Rex III (13)', { numbered: true }),
        ];
      },
    });

    await grab([config], { cache, now: NOW });

    const [written] = cache.get({
      site: 'example.com',
      channelId: 'one.example',
      day: TODAY,
    })!.programmes;

    expect(written!.title).toEqual([{ value: 'Komisár Rex', lang: 'sk' }]);
    expect(written!.episodeNum).toEqual([
      { system: 'xmltv_ns', value: '2.12.0/1' },
      { system: 'onscreen', value: 'S03E13' },
    ]);
  });

  it('takes builders and plain programmes in the same parse', async () => {
    const cache = new MemoryCache();

    const config = makeConfig({
      parseDay({ programme, channel: ch, day }) {
        return [
          programme(new Date(`${day}T06:00:00.000Z`), 'Built'),
          {
            channel: ch.xmltvId,
            start: XmltvDate.from(new Date(`${day}T08:00:00.000Z`)),
            title: [{ value: 'Plain' }],
          },
        ];
      },
    });

    await grab([config], { cache, now: NOW });

    const written = cache.get({
      site: 'example.com',
      channelId: 'one.example',
      day: TODAY,
    })!.programmes;
    expect(written.map((p) => p.title[0]?.value)).toEqual(['Built', 'Plain']);
    expect(written.every((p) => p.channel === 'one.example')).toBe(true);
  });

  it('records a failed task without aborting the other tasks', async () => {
    const cache = new MemoryCache();
    const boom = new Error('network down');

    const config = makeConfig({
      channels: [channel('good.example'), channel('bad.example')],
      async request({ channel: ch }) {
        if (ch.xmltvId === 'bad.example') {
          throw boom;
        }

        return {};
      },
    });

    const report = collect();
    const summary = await grab([config], { cache, now: NOW, reporter: report.reporter });

    expect(summary.fetched).toBe(1);
    expect(summary.failed).toBe(1);
    // The request is what failed, and it says which channel-day went with it —
    // the summary is now only the count.
    expect(report.failures).toEqual([
      expect.objectContaining({
        type: 'request:failed',
        site: 'example.com',
        channels: ['bad.example'],
        days: [TODAY],
        entries: 1,
        error: boom,
      }),
    ]);
    expect(cache.get({ site: 'example.com', channelId: 'good.example', day: TODAY })).toBeDefined();
    expect(report.messages.some((line) => line.includes('network down'))).toBe(true);
  });

  it('runs channel-days sequentially per site when concurrency is 1', async () => {
    const cache = new MemoryCache();
    let inFlight = 0;
    let maxInFlight = 0;

    const config = makeConfig({
      days: 4,
      async request() {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return {};
      },
    });

    const summary = await grab([config], { cache, now: NOW });

    expect(summary.fetched).toBe(4);
    expect(maxInFlight).toBe(1);
  });

  it('stops sending for a site that answers 429, and finishes the run after', async () => {
    // One 429 with a short Retry-After, then normal service.
    let hits = 0;
    const server = createServer((_request, response) => {
      hits++;

      if (hits === 1) {
        response.writeHead(429, { 'retry-after': '0' });
      } else {
        response.writeHead(200, { 'content-type': 'application/json' });
      }

      response.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const cache = new MemoryCache();
      const report = collect();
      const asked: number[] = [];

      const config = makeConfig({
        days: 3,
        backoff: { fallbackMs: 40, maxMs: 40 },
        async request({ http }) {
          asked.push(Date.now());
          // retry: 0, so the 429 reaches the grabber as a failure rather than
          // being resent inside the request — the hold is the queue's doing,
          // not ky's.
          return http.get(`http://127.0.0.1:${port}/epg`, { retry: 0 }).json();
        },
      });

      const summary = await grab([config], { cache, now: NOW, reporter: report.reporter });

      // All three days were attempted — the two behind the 429 were held, not
      // dropped — and only the first failed.
      expect(asked).toHaveLength(3);
      expect(summary.fetched).toBe(2);
      expect(summary.failed).toBe(1);
      expect(report.messages.some((line) => line.includes('HTTP 429: holding requests'))).toBe(
        true,
      );
    } finally {
      server.close();
    }
  });

  it('paces a fetched channel list in the site queue, like any other request', async () => {
    const cache = new MemoryCache();
    const at: string[] = [];

    const config = makeConfig({
      days: 3,
      rateLimit: { requests: 1, perMs: 20 },
      channels: () => {
        at.push('channels');
        return [channel('one')];
      },
      async request({ day, http }) {
        at.push(`request ${day}`);
        return http.get(`${ANSWERING}epg`).json();
      },
    });

    const startedAt = Date.now();
    await grab([config], { cache, now: NOW });
    const elapsed = Date.now() - startedAt;

    // Asking the source for its channels is a request to it too, so the site's
    // own spacing applies between that and the days that follow.
    expect(at).toEqual([
      'channels',
      `request ${TODAY}`,
      `request ${TOMORROW}`,
      `request ${DAY_AFTER}`,
    ]);

    // The whole run rather than the gap between two of them, which is what
    // makes this a bound and not a race. A rate-limited queue cannot start its
    // nth task before n-1 windows have passed since it opened, and it opened no
    // earlier than `startedAt` — so four requests at one per 20ms take at least
    // 60ms however the event loop behaves. Comparing two adjacent timestamps
    // instead measures zero whenever a stall leaves several windows expired at
    // once and the queue catches up inside one tick.
    expect(elapsed).toBeGreaterThanOrEqual(55);
  });

  describe('a channel list kept between runs', () => {
    /** A site whose list is fetched, counting how often the source is asked. */
    function fetchingSite(
      asked: string[],
      overrides: Partial<SiteConfig<unknown>> = {},
    ): SiteConfig<unknown> {
      return makeConfig({
        channels: () => {
          asked.push('fetched');
          return [channel('one')];
        },
        ...overrides,
      });
    }

    it('is fetched once and read back by the next run', async () => {
      const cache = new MemoryCache();
      const asked: string[] = [];
      const config = fetchingSite(asked, { cacheChannels: true });

      await grab([config], { cache, now: NOW });
      await grab([config], { cache, now: NOW });

      // The second run asks the cache instead of the source — and gets the same
      // channels, so it grabs the same channel-days.
      expect(asked).toEqual(['fetched']);
      // The list, under the one key an entry holds it under — `metadata` beside
      // it is for a site with something to say about the list itself.
      expect(cache.state.get('example.com|channels')?.data).toEqual({
        channels: [{ xmltvId: 'one', siteId: 'site-one' }],
      });
      expect(cache.stateWrites.filter((key) => key.endsWith('|channels'))).toEqual([
        'example.com|channels',
      ]);
    });

    describe('and what the site is told about it', () => {
      /** A site that is handed its own last list, and says what it saw. */
      const seeing = (seen: (ChannelsContext['cached'] | undefined)[]) =>
        makeConfig({
          cacheChannels: { maxAgeDays: 1 },
          channels: (context: ChannelsContext) => {
            seen.push(context.cached);

            return [channel('one')];
          },
        });

      it('hands back the list it stored, once there is one to hand back', async () => {
        const cache = new MemoryCache();
        const seen: (ChannelsContext['cached'] | undefined)[] = [];
        const config = seeing(seen);
        const state = SiteStateHandle.open(cache, config.site);
        const later = new Date(NOW.getTime() + 2 * 86_400_000);

        await resolveChannels(config, { state, now: NOW });
        await state.save();
        // Two days on, so the stored list is past its age and the site is asked
        // again — which is the only time being handed the old one is any use.
        await resolveChannels(config, {
          state: SiteStateHandle.open(cache, config.site),
          now: later,
        });

        expect(seen[0]).toBeUndefined();
        expect(seen[1]).toEqual({ channels: [{ xmltvId: 'one', siteId: 'site-one' }], at: NOW });
      });

      it('hands back what it said beside the list, run after run', async () => {
        const cache = new MemoryCache();
        const seen: unknown[] = [];
        const config = makeConfig({
          cacheChannels: { maxAgeDays: 1 },
          channels: ({ cached }: ChannelsContext) => {
            seen.push(cached?.metadata);

            // Nothing new since: the list and what describes it, handed back.
            return cached === undefined
              ? { channels: [channel('one')], metadata: { version: 7 } }
              : { channels: [...cached.channels], metadata: cached.metadata };
          },
        });

        for (const days of [0, 2, 4]) {
          const state = SiteStateHandle.open(cache, config.site);

          await resolveChannels(config, {
            state,
            now: new Date(NOW.getTime() + days * 86_400_000),
          });
          await state.save();
        }

        expect(seen).toEqual([undefined, { version: 7 }, { version: 7 }]);
      });

      it('tells a site nothing when the stored list is stamped in the future', async () => {
        const cache = new MemoryCache();
        const seen: (ChannelsContext['cached'] | undefined)[] = [];
        const config = seeing(seen);
        const state = SiteStateHandle.open(cache, config.site);
        // A clock that moved, or a cache copied from a machine ahead of this
        // one — the same list `fresh` already refuses to hand back.
        const ahead = new Date(NOW.getTime() + 2 * 86_400_000);

        await resolveChannels(config, { state, now: ahead });
        await state.save();
        await resolveChannels(config, {
          state: SiteStateHandle.open(cache, config.site),
          now: NOW,
        });

        // Handed it, a site that can tell nothing has changed hands it straight
        // back — and it is stored again as fetched now, which is how a stale
        // list outlives the guard that was meant to drop it.
        expect(seen).toEqual([undefined, undefined]);
      });

      it('tells a site nothing when the run was told to refresh', async () => {
        const cache = new MemoryCache();
        const seen: (ChannelsContext['cached'] | undefined)[] = [];
        const config = seeing(seen);
        const state = SiteStateHandle.open(cache, config.site);

        await resolveChannels(config, { state, now: NOW });
        await state.save();
        await resolveChannels(config, {
          state: SiteStateHandle.open(cache, config.site),
          now: NOW,
          refresh: true,
        });

        // A run told to ask the source again means it: handing the site its old
        // list would be inviting it to hand the same one straight back.
        expect(seen).toEqual([undefined, undefined]);
      });

      it('keeps a list the site handed straight back, and renews its age', async () => {
        const cache = new MemoryCache();
        let asked = 0;
        const config = makeConfig({
          cacheChannels: { maxAgeDays: 1 },
          channels: (context: ChannelsContext) => {
            asked += 1;

            // What a source that can tell nothing has changed does with it.
            return context.cached === undefined
              ? [channel('one')]
              : [...(context.cached.channels as GrabberChannel[])];
          },
        });
        const later = new Date(NOW.getTime() + 2 * 86_400_000);
        const open = () => SiteStateHandle.open(cache, config.site);

        const first = await resolveChannels(config, { state: open(), now: NOW });
        const state = open();
        const second = await resolveChannels(config, { state, now: later });

        await state.save();

        expect(second).toEqual(first);
        expect(asked).toBe(2);
        // Stored again at the later time, so the next run inside a day is
        // served from the cache without the site being asked at all.
        expect(cache.state.get('example.com|channels')?.meta?.writtenAt).toBe(later.toISOString());
      });
    });

    // The two ways a selection can go wrong once a list is cached. Both were
    // real: the selection used to be applied by wrapping the site's own
    // `channels` function, which is called on neither of these paths.
    describe('and a selection over it', () => {
      const select = new Set(['two']);

      const both = (asked: string[]) =>
        makeConfig({
          cacheChannels: true,
          channels: () => {
            asked.push('fetched');
            return [channel('one'), channel('two')];
          },
        });

      it('still applies when the list came from the cache', async () => {
        const cache = new MemoryCache();
        const asked: string[] = [];
        const config = both(asked);
        const state = SiteStateHandle.open(cache, config.site);

        // Warm it, then ask again with a selection. The second call is served
        // from the cache — the site is asked once — and must still narrow.
        await resolveChannels(config, { state, now: NOW });

        expect(await resolveChannels(config, { state, select, now: NOW })).toEqual([
          { xmltvId: 'two', siteId: 'site-two' },
        ]);
        expect(asked).toEqual(['fetched']);
      });

      it('does not narrow what the cache keeps', async () => {
        const cache = new MemoryCache();
        const asked: string[] = [];
        const config = both(asked);
        const state = SiteStateHandle.open(cache, config.site);

        expect(await resolveChannels(config, { state, select, now: NOW })).toEqual([
          { xmltvId: 'two', siteId: 'site-two' },
        ]);
        await state.save();

        // What was stored is the site's whole list, so the next run — selecting
        // something else, or nothing — is not quietly short of a channel.
        expect(cache.state.get('example.com|channels')?.data).toEqual({
          channels: [
            { xmltvId: 'one', siteId: 'site-one' },
            { xmltvId: 'two', siteId: 'site-two' },
          ],
        });
        expect(await resolveChannels(config, { state, now: NOW })).toHaveLength(2);
        expect(asked).toEqual(['fetched']);
      });
    });

    describe('when fetching it again fails', () => {
      /** What ky throws for a response with this status. */
      const refused = (status: number): HTTPError =>
        new HTTPError(
          new Response(null, { status }),
          new Request('https://example.com/channels'),
          {} as ConstructorParameters<typeof HTTPError>[2],
        );

      /** A site whose source answers its list once, and fails it after that. */
      const refusing = (asked: string[], failure: () => unknown = () => refused(429)) =>
        makeConfig({
          cacheChannels: { maxAgeDays: 1 },
          channels: () => {
            asked.push('fetched');

            if (asked.length > 1) {
              throw failure();
            }

            return [channel('one')];
          },
        });
      // Two days on, so the stored list is past its age and the source is asked.
      const later = new Date(NOW.getTime() + 2 * 86_400_000);

      /** The list stored for `config`, as a first run at `NOW` leaves it. */
      async function stored(cache: MemoryCache, config: SiteConfig<unknown>): Promise<void> {
        const state = SiteStateHandle.open(cache, config.site);

        await resolveChannels(config, { state, now: NOW });
        await state.save();
      }

      it('uses the list it stored, however old, and says so', async () => {
        const cache = new MemoryCache();
        const asked: string[] = [];
        const warned: string[] = [];
        const config = refusing(asked);
        const state = SiteStateHandle.open(cache, config.site);

        await stored(cache, config);

        expect(
          await resolveChannels(config, {
            state,
            now: later,
            says: { log: () => {}, warn: (message) => warned.push(message) },
          }),
        ).toEqual([{ xmltvId: 'one', siteId: 'site-one' }]);
        await state.save();

        expect(asked).toEqual(['fetched', 'fetched']);
        expect(warned).toEqual([
          `could not fetch its channel list, so the one stored ${NOW.toISOString()} is used: ` +
            'Request failed with status code 429: GET https://example.com/channels',
        ]);
        // Not stored again as if it were fetched now, so the next command asks
        // the source as this one did.
        expect(cache.state.get('example.com|channels')?.meta?.writtenAt).toBe(NOW.toISOString());
      });

      it('uses it on a refresh too, since asking is what failed', async () => {
        const cache = new MemoryCache();
        const config = refusing([]);

        await stored(cache, config);

        expect(
          await resolveChannels(config, {
            state: SiteStateHandle.open(cache, config.site),
            now: NOW,
            refresh: true,
          }),
        ).toEqual([{ xmltvId: 'one', siteId: 'site-one' }]);
      });

      it('lets the grab go on with it', async () => {
        const cache = new MemoryCache();
        const run = collect();
        const config = refusing([]);

        await stored(cache, config);

        const summary = await grab([config], { cache, now: later, reporter: run.reporter });

        expect(summary).toMatchObject({ fetched: 1, sitesFailed: 0 });
        expect(run.of('site:warning').map((event) => event.message)).toEqual([
          expect.stringContaining('could not fetch its channel list, so the one stored'),
        ]);
      });

      // The source did not answer, whatever the site made of it on the way.
      for (const [said, failure] of [
        ['a 503', () => refused(503)],
        [
          'a network error',
          () =>
            new NetworkError(new Request('https://example.com/channels'), {
              cause: new TypeError('fetch failed'),
            }),
        ],
        [
          "the site's own error over a network failure",
          () => new Error('the lineup could not be read', { cause: new TypeError('fetch failed') }),
        ],
      ] as const) {
        it(`uses it after ${said}`, async () => {
          const cache = new MemoryCache();
          const config = refusing([], failure);

          await stored(cache, config);

          expect(
            await resolveChannels(config, {
              state: SiteStateHandle.open(cache, config.site),
              now: later,
            }),
          ).toEqual([{ xmltvId: 'one', siteId: 'site-one' }]);
        });
      }

      // The source answered, and the answer was the trouble: a list from before
      // it said so would hide what the site is saying.
      for (const [said, failure, message] of [
        ['a 404', () => refused(404), 'status code 404'],
        [
          "the site's own error",
          () => new Error('lineup USA-OTA-12345 is not on the account'),
          'is not on the account',
        ],
      ] as const) {
        it(`fails the site after ${said}`, async () => {
          const cache = new MemoryCache();
          const config = refusing([], failure);

          await stored(cache, config);

          await expect(
            resolveChannels(config, {
              state: SiteStateHandle.open(cache, config.site),
              now: later,
            }),
          ).rejects.toThrow(message);
        });
      }

      it('fails the site when nothing was stored to fall back on', async () => {
        const config = refusing(['already asked once']);

        await expect(
          resolveChannels(config, {
            state: SiteStateHandle.open(new MemoryCache(), config.site),
            now: NOW,
          }),
        ).rejects.toThrow('429');
      });

      it('fails rather than falls back once the run is cancelled', async () => {
        const cache = new MemoryCache();
        const controller = new AbortController();
        const config = makeConfig({
          cacheChannels: { maxAgeDays: 1 },
          channels: () => {
            controller.abort();
            throw refused(503);
          },
        });

        // A list to fall back on, which only a fetched one is: a list written
        // out in the config is never stored.
        await stored(cache, { ...config, channels: () => [channel('one')] });

        // A cancel is not a source that failed: the run is stopping, and a list
        // handed back here would have it carry on as if nothing had happened.
        await expect(
          resolveChannels(config, {
            state: SiteStateHandle.open(cache, config.site),
            now: later,
            signal: controller.signal,
          }),
        ).rejects.toThrow('503');
      });
    });

    it('is fetched again once it is older than the site allows', async () => {
      const cache = new MemoryCache();
      const asked: string[] = [];
      const config = fetchingSite(asked, { cacheChannels: { maxAgeDays: 1 } });

      await grab([config], { cache, now: NOW });
      // A day and a minute later, which a one-day list has not survived.
      await grab([config], { cache, now: new Date(NOW.getTime() + 86_460_000) });

      expect(asked).toEqual(['fetched', 'fetched']);
    });

    it('is left alone by a site that never asked for it to be kept', async () => {
      const cache = new MemoryCache();
      const asked: string[] = [];
      const config = fetchingSite(asked);

      await grab([config], { cache, now: NOW });
      await grab([config], { cache, now: NOW });

      // Off unless asked: the group is neither read nor written, and the source
      // answers every run as it did before any of this existed. The site's own
      // bag is still read — `ctx.state` has to be there before the first
      // request — but that is one small read and no write.
      expect(asked).toEqual(['fetched', 'fetched']);
      expect(cache.stateWrites).toEqual([]);
      expect(cache.stateReads.filter((key) => key.endsWith('|channels'))).toEqual([]);
    });

    it('is fetched whatever is cached when the run refetches everything', async () => {
      const cache = new MemoryCache();
      const asked: string[] = [];
      const config = fetchingSite(asked, { cacheChannels: true });

      await grab([config], { cache, now: NOW });
      await grab([config], { cache, now: NOW, staleness: { refetchAll: true } });

      // `--refresh` means ask the source, and a channel list is something the
      // source says.
      expect(asked).toEqual(['fetched', 'fetched']);
    });

    it('is fetched again when what was stored is not a channel list', async () => {
      const cache = new MemoryCache();
      const asked: string[] = [];
      const config = fetchingSite(asked, { cacheChannels: true });

      cache.seedState('example.com', 'channels', { channels: [{ nothing: 'like a channel' }] });
      await grab([config], { cache, now: NOW });

      expect(asked).toEqual(['fetched']);
      expect(cache.state.get('example.com|channels')?.data).toEqual({
        channels: [{ xmltvId: 'one', siteId: 'site-one' }],
      });
    });

    it('is fetched again when it was stored as a bare list, before there was metadata', async () => {
      const cache = new MemoryCache();
      const asked: string[] = [];
      const config = fetchingSite(asked, { cacheChannels: true });

      // What an older version of this package wrote. One entry holds the list
      // and what the site said about it, under one key each — so a list stored
      // without that envelope is not read, which costs one fetch, once, against
      // carrying two stored shapes for ever.
      cache.seedState('example.com', 'channels', [{ xmltvId: 'one', siteId: 'site-one' }]);
      await grab([config], { cache, now: NOW });

      expect(asked).toEqual(['fetched']);
    });
  });

  describe("a channel's data", () => {
    /** A site whose one channel carries `data`. */
    const carrying = (data: unknown) =>
      makeConfig({ channels: [{ ...channel('one'), data }] as GrabberChannel[] });

    it('is taken as it is when it is plain', async () => {
      const shared = { region: 'sk' };
      const data = {
        name: 'One',
        number: 1,
        hd: true,
        none: null,
        missing: undefined,
        groups: ['news', 'sport'],
        nested: { deeper: [{ id: 'a' }] },
        // The same object twice is fine: JSON writes it twice.
        home: shared,
        away: shared,
        bare: Object.create(null) as object,
      };

      expect(await resolveChannels(carrying(data))).toEqual([{ ...channel('one'), data }]);
    });

    for (const [what, data, said] of [
      ['a date', { since: new Date(0) }, 'an instance of Date at data.since'],
      ['a map', { lookup: new Map() }, 'an instance of Map at data.lookup'],
      ['a function', { parse: () => 1 }, 'a function at data.parse'],
      ['NaN', { rating: Number.NaN }, 'NaN at data.rating'],
      ['undefined in a list', { ids: ['a', undefined] }, 'undefined at data.ids[1]'],
    ] as const) {
      it(`refuses ${what}, and says where`, async () => {
        await expect(resolveChannels(carrying(data))).rejects.toThrow(
          `Site "example.com": channel "one" holds ${said}`,
        );
      });
    }

    it('refuses a circular one', async () => {
      const data: Record<string, unknown> = {};

      data['self'] = data;

      await expect(resolveChannels(carrying(data))).rejects.toThrow(
        'a circular reference at data.self',
      );
    });

    it('fails the site it belongs to, and no other', async () => {
      const run = collect();
      const summary = await grab(
        [{ ...carrying({ since: new Date(0) }), site: 'dated.example' }, makeConfig()],
        { cache: new MemoryCache(), now: NOW, reporter: run.reporter },
      );

      expect(summary).toMatchObject({ fetched: 1, sitesFailed: 1 });
      expect(run.of('site:failed').map((event) => event.site)).toEqual(['dated.example']);
    });

    it('refuses a fetched list before it is stored, with nothing stored standing in', async () => {
      const cache = new MemoryCache();
      let fetches = 0;
      const config = makeConfig({
        cacheChannels: { maxAgeDays: 1 },
        channels: () => {
          fetches += 1;

          return [{ ...channel('one'), data: fetches === 1 ? {} : { lookup: new Map() } }];
        },
      });
      const first = SiteStateHandle.open(cache, config.site);

      await resolveChannels(config, { state: first, now: NOW });
      await first.save();

      // Past the list's age, so the source is asked again — and answers with
      // something no copy would keep. That is an answer, not a source that did
      // not give one, so the list from before does not stand in.
      await expect(
        resolveChannels(config, {
          state: SiteStateHandle.open(cache, config.site),
          now: new Date(NOW.getTime() + 2 * 86_400_000),
        }),
      ).rejects.toThrow('an instance of Map at data.lookup');
      expect(cache.state.get('example.com|channels')?.meta?.writtenAt).toBe(NOW.toISOString());
    });
  });

  describe('resolveSites, when one list fails', () => {
    /** A site whose source refuses its list, counting how often it is asked. */
    const refusing = (asked: string[]) =>
      makeConfig({
        site: 'broken.example',
        channels: () => {
          asked.push('channels');
          throw new Error('Request failed with status code 429');
        },
      });
    const fine = makeConfig({ site: 'fine.example', channels: [channel('one')] });

    it('rejects, with nothing to say what to do instead', async () => {
      await expect(resolveSites([fine, refusing([])])).rejects.toThrow('429');
    });

    /** A site that keeps the list it fetches, and a store that will not. */
    const unsaved = (refuse: () => void) => {
      const store = new MemoryCache();

      store.setState = async () => {
        refuse();
        throw new Error('EACCES: permission denied');
      };

      return {
        store,
        site: makeConfig({ cacheChannels: true, channels: () => [channel('one')] }),
      };
    };

    it('rejects for a list it cannot save too, with nothing to say what to do instead', async () => {
      const { store, site } = unsaved(() => {});

      await expect(resolveSites([fine, site], { store })).rejects.toThrow(
        'EACCES: permission denied',
      );
    });

    it('rejects a run cancelled as a list was saved, and says nothing of the site', async () => {
      const controller = new AbortController();
      const { store, site } = unsaved(() => {
        controller.abort();
      });
      const run = collect();

      await expect(
        resolveSites([fine, site], {
          store,
          signal: controller.signal,
          emit: emitter({ reporter: run.reporter }),
          failed: () => undefined,
        }),
      ).rejects.toThrow('EACCES: permission denied');
      expect(run.events).toEqual([]);
    });

    it('resolves the rest, and leaves out a site it is told to', async () => {
      const seen: string[] = [];
      const sites = await resolveSites([fine, refusing([])], {
        failed: (site, error) => {
          seen.push(`${site.site}: ${errorMessage(error)}`);

          return undefined;
        },
      });

      expect(sites.map((site) => site.site)).toEqual(['fine.example']);
      expect(seen).toEqual(['broken.example: Request failed with status code 429']);
    });

    it('puts in its place whatever it is handed', async () => {
      const held = { ...refusing([]), channels: [channel('held')] };
      const sites = await resolveSites([fine, refusing([])], { failed: () => held });

      expect(sites.map((site) => site.site)).toEqual(['fine.example', 'broken.example']);
      expect(sites[1]).toBe(held);
    });

    it('rejects a cancelled run, whatever it is told', async () => {
      const controller = new AbortController();
      const failed = vi.fn();
      const cancelling = makeConfig({
        channels: () => {
          controller.abort();
          throw new Error('aborted');
        },
      });

      await expect(
        resolveSites([cancelling], { signal: controller.signal, failed }),
      ).rejects.toThrow('aborted');
      expect(failed).not.toHaveBeenCalled();
    });

    it('is handed to a grab, which counts it and asks it nothing', async () => {
      const asked: string[] = [];
      const run = collect();
      const failedSites: { site: string; error: unknown }[] = [];
      const sites = await resolveSites([fine, refusing(asked)], {
        failed: (site, error) => {
          failedSites.push({ site: site.site, error });

          return undefined;
        },
      });

      const summary = await grab(sites, {
        cache: new MemoryCache(),
        now: NOW,
        reporter: run.reporter,
        failedSites,
      });

      // As a list that failed in the grab's own hands is counted and said.
      expect(summary).toMatchObject({ fetched: 1, sitesFailed: 1 });
      expect(
        run.of('site:failed').map((event) => `${event.site}: ${errorMessage(event.error)}`),
      ).toEqual(['broken.example: Request failed with status code 429']);
      expect(run.of('site:done').find((event) => event.site === 'broken.example')).toMatchObject({
        requests: 0,
        fetched: 0,
        sitesFailed: 1,
      });
      expect(asked).toEqual(['channels']);
    });
  });

  it('tells a caller of `covered` how many channels each site left to another', async () => {
    const offering = (site: string, ...ids: string[]) =>
      makeConfig({ site, channels: ids.map((id) => channel(id)) });
    const lost: [string, number][] = [];

    const left = await covered(
      [
        offering('a.example', 'one', 'two'),
        offering('b.example', 'one', 'two', 'three'),
        offering('c.example', 'three'),
      ],
      'first',
      { now: NOW, log: () => {}, warn: () => {} },
      (site, count) => lost.push([site, count]),
    );

    expect(
      left.map(({ site, channels }) => [
        site,
        (channels as GrabberChannel[]).map(({ xmltvId }) => xmltvId),
      ]),
    ).toEqual([
      ['a.example', ['one', 'two']],
      ['b.example', ['three']],
      ['c.example', []],
    ]);
    expect(lost).toEqual([
      ['b.example', 2],
      ['c.example', 1],
    ]);
  });

  describe("a site's own state", () => {
    it('reaches every request and parse, and survives to the next run', async () => {
      const cache = new MemoryCache();
      const seen: Array<unknown> = [];
      const config = makeConfig({
        days: 2,
        async request({ state }) {
          seen.push(state.get('token'));
          state.set('token', 'from-the-first-request');

          return {};
        },
        parseDay({ state, day }) {
          // The same Map the request was handed, not a copy of it.
          seen.push(`parse ${day}: ${String(state.get('token'))}`);

          return [];
        },
      });

      await grab([config], { cache, now: NOW });

      expect(cache.state.get('example.com|state')?.data).toEqual([
        ['token', 'from-the-first-request'],
      ]);

      await grab([config], { cache, now: NOW });

      // Nothing on the first request of the first run; by the second run it is
      // whatever the site left behind.
      expect(seen[0]).toBeUndefined();
      expect(seen).toContain('from-the-first-request');
      expect(seen.filter((entry) => entry === undefined)).toHaveLength(1);
    });

    it('is saved by a site that still hears a cancel, so its pace lets go of a hold', async () => {
      const run = new AbortController();
      const cache = new MemoryCache();
      let listening: boolean | undefined;
      const save = cache.setState.bind(cache);

      // Asked, as the site saves what it remembered: is its pacing still
      // listening for the run's cancel?
      cache.setState = async (...args: Parameters<typeof save>) => {
        listening = getEventListeners(run.signal, 'abort').some(
          (listener) => listener.name === 'cancelled',
        );

        return save(...args);
      };

      await grab(
        [
          makeConfig({
            async request({ state }) {
              state.set('token', 'remembered');

              return {};
            },
          }),
        ],
        { cache, now: NOW, signal: run.signal },
      );

      expect(listening).toBe(true);
    });

    it('lets go of the run’s cancel, though saying its save failed throws', async () => {
      const stop = new AbortController();
      const cache = new MemoryCache();

      cache.setState = async () => {
        throw new Error('the store is gone');
      };

      const run: Run = {
        defaults: { days: 1 },
        cache,
        now: NOW,
        grabbedAt: NOW.toISOString(),
        startDay: TODAY,
        timeZone: 'UTC',
        // A reporter nothing keeps the throws of.
        emit: Object.assign(
          (event: EpgEventInput) => {
            if (event.type === 'site:failed') {
              throw new Error('the reporter is gone');
            }
          },
          { hears: new Set(EVENT_TYPES) },
        ),
        signal: stop.signal,
        localWork: new PQueue({ concurrency: 1 }),
        enqueue: (queue, task, options = {}) =>
          queue.add(task, { ...options, signal: stop.signal }),
        tally: noCounts(),
        requested: () => {},
        spent: undefined,
      };
      const site = new SiteRun(
        makeConfig({
          async request({ state }) {
            state.set('token', 'remembered');

            return {};
          },
        }),
        run,
      );

      await expect(site.run()).rejects.toThrow('the reporter is gone');
      expect(
        getEventListeners(stop.signal, 'abort').map((listener) => listener.name),
      ).not.toContain('cancelled');
    });

    it('is the same bag its channel list was handed', async () => {
      const cache = new MemoryCache();
      const seen: unknown[] = [];
      const config = makeConfig({
        days: 2,
        channels: ({ state }) => {
          // What fetching a list teaches a site that is about nothing in the
          // list: the token it was fetched with, the zone it is written in.
          state.set('token', 'from-the-channel-list');

          return [channel('one')];
        },
        async request({ state }) {
          seen.push(state.get('token'));

          return {};
        },
        parseDay({ state }) {
          seen.push(state.get('token'));

          return [];
        },
      });

      await grab([config], { cache, now: NOW });

      // Every request and every parse of the run, not a copy that starts empty
      // — and it is kept, like anything else the site put there.
      expect(seen).toEqual(Array.from({ length: 4 }, () => 'from-the-channel-list'));
      expect(cache.state.get('example.com|state')?.data).toEqual([
        ['token', 'from-the-channel-list'],
      ]);
    });

    it('is a bag of its own where there is no state to share', async () => {
      const said: string[] = [];
      const config = makeConfig({
        channels: ({ state }) => {
          said.push(`started with ${String(state.size)}`);
          state.set('token', 'nowhere to keep it');

          return [channel('one')];
        },
      });

      // `--list-channels` and friends: no store, so nothing to open a handle
      // over. The site writes to its bag exactly as it would in a run, and what
      // it wrote goes nowhere.
      expect(await resolveChannels(config)).toEqual([channel('one')]);
      expect(said).toEqual(['started with 0']);
    });

    it('is written only when the site changed something', async () => {
      const cache = new MemoryCache();
      const config = makeConfig({
        async request() {
          return {};
        },
      });

      await grab([config], { cache, now: NOW });

      // A site that never touches its bag costs no write — the group is read
      // once per site run and left as it was. So is what it remembers, read at
      // the end to drop what has passed, and finding nothing to drop.
      expect(cache.stateWrites).toEqual([]);
      expect(cache.stateReads).toEqual(['example.com|state', 'example.com|remembered']);
    });

    it('is empty for a store that remembers nothing, and still works', async () => {
      const cache = new MemoryCache();
      const config = makeConfig({
        async request({ state }) {
          state.set('cursor', 12);

          return {};
        },
      });

      // A store whose state goes nowhere — `NoCacheDriver`, a read-only
      // filesystem. The site's own code neither knows nor breaks.
      cache.setState = async (): Promise<void> => {};

      const summary = await grab([config], { cache, now: NOW });

      expect(summary.fetched).toBe(1);
      expect(cache.state.size).toBe(0);
    });
  });

  it("hands parseDay the site's client, and the run's signal", async () => {
    const cache = new MemoryCache();
    const controller = new AbortController();
    let seen: { sameClient: boolean; signal: AbortSignal | undefined } | undefined;
    let client: unknown;

    const config = makeConfig({
      ky: { prefix: 'https://example.test' },
      async request({ http }) {
        client = http;
        return {};
      },
      parseDay({ http, signal, day }) {
        seen = { sameClient: http === client, signal };
        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    await grab([config], { cache, now: NOW, signal: controller.signal });

    // The very instance the request used — same prefix, headers, retry, proxy
    // and baked-in signal — rather than one the site had to build again.
    expect(seen?.sameClient).toBe(true);
    expect(seen?.signal?.aborted).toBe(false);
    controller.abort(new Error('done with it'));
    expect(seen?.signal?.aborted).toBe(true);
  });

  it('says when a run’s own parsing is why every source looked slow', async () => {
    // The failure this exists to end: `parseDay` is the site's own code on the
    // main thread, so while it works through a big document nothing else runs
    // — including the reads that finish *other* sites' requests. Every source
    // is then measured as slow at once, which reads as a network problem and
    // is not one.
    const cache = new MemoryCache();
    let loopMaxMs = -1;

    const config = makeConfig({
      days: 1,
      // Answered at once, so the parse starts before the monitor would have
      // sampled for the first time if the run did not wait for it to: a block
      // before the first sample is one it never sees, and this one read as
      // a few milliseconds that way.
      async request() {
        return {};
      },
      parseDay({ channel, day, programme }) {
        const until = Date.now() + 1200;

        while (Date.now() < until) {
          // A parse that never yields, as a synchronous one does not.
        }

        return [programme(new Date(`${day}T06:00:00.000Z`), channel.xmltvId)];
      },
    });

    const report = collect();

    await grab([config], {
      cache,
      now: NOW,
      reporter: (event) => {
        report.reporter(event);

        if (event.type === 'grab:done') {
          loopMaxMs = event.loopMaxMs;
        }
      },
    });

    // The parse held the loop for over a second, and the summary says so in
    // the one place somebody reading request times will see it.
    expect(loopMaxMs).toBeGreaterThanOrEqual(1000);
    expect(report.messages.at(-1)).toContain('blocked for up to');
    expect(report.messages.at(-1)).toContain("this run's own parsing");
  });

  it('counts what a site asked for, a parse’s own requests included', async () => {
    // Counted at the queue rather than off the `request:*` events, which is the
    // difference this asserts: a parse's fetch takes a slot and is a request to
    // the same source, but no event names it — and a streamed site, which emits
    // one pair per pass, would report a document fetched a hundred times as one
    // request.
    const cache = new MemoryCache();
    const done: { requests: number; ms: number; requestMs: number }[] = [];

    const config = makeConfig({
      days: 2,
      async parseDay({ day, paced }) {
        await paced(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
        });

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    await grab([config], {
      cache,
      now: NOW,
      reporter: (event) => {
        if (event.type === 'site:done') {
          done.push({ requests: event.requests, ms: event.ms, requestMs: event.requestMs });
        }
      },
    });

    // Two days, and the fetch each parse made. Not the channel list, which is
    // written out in the config and asks the source nothing.
    expect(done[0]?.requests).toBe(4);
    // Spent waiting on the source, which here is the two sleeps and nothing
    // like the whole site. Not their sum: `Date.now()` rounds down and a timer
    // may fire a touch early, so two five-millisecond sleeps can measure nine
    // — the claim is that the waiting was recorded, not that it was exact.
    expect(done[0]?.requestMs).toBeGreaterThanOrEqual(5);
    expect(done[0]?.ms).toBeGreaterThanOrEqual(done[0]!.requestMs);
  });

  it('counts a channel list as a request only when it was fetched', async () => {
    const requests = async (config: SiteConfig<unknown>, cache = new MemoryCache()) => {
      const run = collect();

      await grab([config], { cache, now: NOW, reporter: run.reporter });

      return run.of('site:done')[0]?.requests;
    };
    const cache = new MemoryCache();
    const fetched = makeConfig({ cacheChannels: true, channels: () => [channel('one.example')] });

    // Asked of the source: one request, then the day.
    expect(await requests(fetched, cache)).toBe(2);
    // Still fresh in the cache the next time, so only the day: today's, which
    // is always asked again.
    expect(await requests(fetched, cache)).toBe(1);
    // Written out in the config: the day alone.
    expect(await requests(makeConfig())).toBe(1);
  });

  it('paces a request a parse makes in the site queue, like any other', async () => {
    const cache = new MemoryCache();
    const at: string[] = [];

    const config = makeConfig({
      days: 2,
      rateLimit: { requests: 1, perMs: 30 },
      async request({ day }) {
        at.push(`request ${day}`);
        return {};
      },
      async parseDay({ day, paced }) {
        await paced(async () => {
          at.push(`detail ${day}`);
        });

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    const summary = await grab([config], { cache, now: NOW });

    expect(summary.fetched).toBe(2);
    // A parse's own request is a request to the same source, so the site's
    // spacing applies to it — and it goes ahead of the next planned day, so a
    // channel-day in hand is finished rather than joined by another.
    expect(at).toEqual([
      `request ${TODAY}`,
      `detail ${TODAY}`,
      `request ${TOMORROW}`,
      `detail ${TOMORROW}`,
    ]);

    // The order is the claim: a parse's request can only land between two
    // planned ones by having gone through the same queue. How far apart they
    // are is not asserted — a stalled event loop leaves several rate-limit
    // windows expired at once, and the queue then catches up within a single
    // tick, so the gap can measure zero without anything being wrong. The
    // spacing itself is p-queue's, and covered where the channel list is
    // fetched.
  });

  it('holds the whole site when a request a parse made is answered with 429', async () => {
    let hits = 0;
    const server = createServer((_request, response) => {
      response.writeHead(++hits === 1 ? 429 : 200, {
        'content-type': 'application/json',
        ...(hits === 1 ? { 'retry-after': '0' } : {}),
      });
      response.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const cache = new MemoryCache();
      const report = collect();
      const config = makeConfig({
        days: 2,
        backoff: { fallbackMs: 40, maxMs: 40 },
        async parseDay({ day, paced, http }) {
          await paced(({ signal }) =>
            http
              .get(`http://127.0.0.1:${port}/detail`, { retry: 0, ...(signal ? { signal } : {}) })
              .json()
              .catch(() => ({})),
          );

          return [programme(`${day}T06:00:00.000Z`)];
        },
      });

      await grab([config], { cache, now: NOW, reporter: report.reporter });

      // The client reports a slow-down to the queue whoever asked for it, so a
      // parse cannot talk a site past a limit its requests are respecting.
      expect(report.messages.some((line) => line.includes('HTTP 429: holding requests'))).toBe(
        true,
      );
    } finally {
      server.close();
    }
  });

  it("holds one response at a time per unit of a site's concurrency", async () => {
    const cache = new MemoryCache();
    let inHand = 0;
    let peak = 0;

    const config = makeConfig({
      days: 6,
      async request() {
        return {};
      },
      async parseDay({ day }) {
        inHand++;
        peak = Math.max(peak, inHand);
        // Long enough that a site racing ahead would have fetched the rest.
        await new Promise((resolve) => setTimeout(resolve, 5));
        inHand--;

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    const summary = await grab([config], { cache, now: NOW });

    expect(summary.fetched).toBe(6);
    // The request slot no longer spans the parse, so this is what keeps a site
    // from fetching six responses and holding them while one is parsed.
    expect(peak).toBe(1);
  });

  it('drops a request a parse queued when the run is cancelled', async () => {
    const cache = new MemoryCache();
    const controller = new AbortController();
    let details = 0;

    const config = makeConfig({
      days: 4,
      concurrency: 2,
      async parseDay({ day, paced }) {
        controller.abort(new Error('run cancelled'));

        await paced(async () => {
          details++;
        }).catch(() => {});

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    const summary = await grab([config], { cache, now: NOW, signal: controller.signal });

    // Queued behind the abort, so it is dropped rather than sent — and the
    // parse sees the rejection rather than hanging on a queue that has stopped.
    expect(details).toBe(0);
    expect(summary.fetched).toBe(0);
  });

  it.each([
    ['none', { signal: undefined }],
    ['one put in its place', { signal: replaceOption(new AbortController().signal) }],
  ])(
    'ends on a cancel though a call waits behind a hold with no signal of the run’s: %s',
    { timeout: 2000 },
    async (_what, signal) => {
      const controller = new AbortController();
      const report = collect();
      const running = grab(
        [
          makeConfig({
            ky: {
              retry: 0,
              fetch: async () =>
                new Response('{}', { status: 429, headers: { 'retry-after': '30' } }),
            },
            async request() {
              return {};
            },
            async parseDay({ http, day }) {
              for (let call = 0; call < 2; call++) {
                await http.get(`${ANSWERING}detail`, signal).catch(() => undefined);
              }

              return [programme(`${day}T06:00:00.000Z`)];
            },
          }),
        ],
        {
          cache: new MemoryCache(),
          now: NOW,
          signal: controller.signal,
          reporter: (event) => {
            report.reporter(event);

            if (event.type === 'pacing:held') {
              setTimeout(() => controller.abort(new Error('run cancelled')), 20);
            }
          },
        },
      );

      await running;
      expect(report.of('run:cancelled')).toHaveLength(1);
    },
  );

  it("asks the cache about a channel's whole window at once", async () => {
    const cache = new MemoryCache();
    const config = makeConfig({ days: 3, channels: [channel('one'), channel('two')] });

    await grab([config], { cache, now: NOW });

    // One question per channel rather than one per channel-day: the answer for a
    // single day is worth almost nothing on its own, and a store that can settle
    // a window in one round trip only gets to if it is asked that way.
    expect(cache.batches.map((batch) => batch.map((key) => `${key.channelId} ${key.day}`))).toEqual(
      [
        [`one ${TODAY}`, `one ${TOMORROW}`, `one ${DAY_AFTER}`],
        [`two ${TODAY}`, `two ${TOMORROW}`, `two ${DAY_AFTER}`],
      ],
    );
  });

  it('still fetches only the days a batched answer says are stale', async () => {
    const cache = new MemoryCache();
    const fetched: string[] = [];
    const config = makeConfig({
      days: 3,
      async request({ day }) {
        fetched.push(day);
        return {};
      },
    });

    // Fresh in the middle of the window, and inside neither the always-refetch
    // window nor the age limit.
    cache.seed(
      { site: 'example.com', channelId: 'one.example', day: TOMORROW },
      { grabbedAt: NOW.toISOString(), programmeCount: 2 },
      [programme(`${TOMORROW}T06:00:00.000Z`)],
    );

    const summary = await grab([config], { cache, now: NOW });

    expect(fetched).toEqual([TODAY, DAY_AFTER]);
    expect(summary.fromCache).toBe(1);
    expect(summary.fetched).toBe(2);
  });

  it('bounds cache work and parsing at localConcurrency, across sites', async () => {
    // A cache whose every operation takes a turn of the event loop, so the
    // overlap is observable rather than instantaneous.
    class SlowCache extends MemoryCache {
      inFlight = 0;
      max = 0;

      private async slow<T>(work: () => T): Promise<T> {
        this.inFlight++;
        this.max = Math.max(this.max, this.inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        this.inFlight--;
        return work();
      }

      override async getMeta(key: ChannelDayKey): Promise<CacheEntryMeta | undefined> {
        return this.slow(() => this.get(key)?.meta);
      }

      override async write(key: ChannelDayKey, programmes: XmltvProgramme[]): Promise<void> {
        return this.slow(() => super.write(key, programmes));
      }
    }

    const cache = new SlowCache();
    const sites = ['a.example', 'b.example'].map((site) =>
      makeConfig({
        site,
        days: 4,
        channels: [channel('one'), channel('two'), channel('three')],
      }),
    );

    // 2 sites × 3 channels × 4 days: six sweeps of four days and 24 writes, all
    // of which the old unbounded Promise.all would have started at once.
    const summary = await grab(sites, { cache, now: NOW, localConcurrency: 3 });

    expect(summary.fetched).toBe(24);
    expect(cache.max).toBe(3);
  });

  it.each(['paced', 'http'] as const)(
    'lets another site parse while one waits on requests its parses made, through %s',
    async (through) => {
      // The starvation this ends: a parse that fetches details through `paced`
      // held its `localWork` slot for the whole wait, so a site making detail
      // calls for a wide response filled every slot in the run, and another
      // site's parses — however cheap — queued behind its pacing. A consumer
      // measured a site with two sub-second requests finishing after 170s.
      //
      // Ordered rather than timed: the detail calls wait on a gate that only
      // the other site finishing opens. Holding the slots through the wait, that
      // is a deadlock, which the fallback breaks so the order can say so.
      class CountingCache extends MemoryCache {
        writing = 0;
        maxWriting = 0;

        override async write(key: ChannelDayKey, programmes: XmltvProgramme[]): Promise<void> {
          this.writing++;
          this.maxWriting = Math.max(this.maxWriting, this.writing);
          await new Promise((resolve) => setTimeout(resolve, 1));
          this.writing--;

          return super.write(key, programmes);
        }
      }

      const cache = new CountingCache();
      const order: string[] = [];
      let open: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const fallback = setTimeout(() => {
        order.push('fallback');
        open();
      }, 2000);

      const detailed = makeBatchConfig({
        site: 'detailed.example',
        concurrency: 4,
        channels: ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map(channel),
        ky: { retry: 0, fetch: async () => gate.then(() => new Response('{}')) },
        async parseDay({ day, paced, http }) {
          await Promise.all(
            through === 'paced'
              ? [paced(() => gate), paced(() => gate)]
              : [http.get(`${ANSWERING}detail/1`), http.get(`${ANSWERING}detail/2`)],
          );

          return [programme(`${day}T06:00:00.000Z`)];
        },
      });
      const plain = makeBatchConfig({
        site: 'plain.example',
        // After the detailed site's parses have taken the slots, which is the
        // case that matters: not first in the queue, but behind the waiting.
        async request({ channels }) {
          await new Promise((resolve) => setTimeout(resolve, 20));

          return { items: channels.map((c) => ({ id: c.siteId })) } satisfies BatchData;
        },
      });

      const summary = await grab([detailed, plain], {
        cache,
        now: NOW,
        localConcurrency: 4,
        reporter: (event) => {
          if (event.type === 'site:done') {
            order.push(event.site);

            if (event.site === 'plain.example') {
              open();
            }
          }
        },
      });

      clearTimeout(fallback);

      expect(summary.fetched).toBe(11);
      expect(order).toEqual(['plain.example', 'detailed.example']);
      // Every detailed parse came back from its wait at once, and each took a
      // slot back before writing: the bound on files still holds.
      expect(cache.maxWriting).toBeLessThanOrEqual(4);
    },
  );

  it('runs two sites in parallel under the site queue', async () => {
    const cache = new MemoryCache();
    let inFlight = 0;
    let maxInFlight = 0;

    const request = async (): Promise<unknown> => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight--;
      return {};
    };

    const siteA = makeConfig({ site: 'a.example', request });
    const siteB = makeConfig({ site: 'b.example', request });

    const summary = await grab([siteA, siteB], { cache, now: NOW });

    expect(summary.fetched).toBe(2);
    expect(maxInFlight).toBe(2);
  });

  it('resolves channels from a function', async () => {
    const cache = new MemoryCache();

    const config = makeConfig({
      channels: async () => [channel('fn.example')],
    });

    const summary = await grab([config], { cache, now: NOW });

    expect(summary.fetched).toBe(1);
    expect(cache.get({ site: 'example.com', channelId: 'fn.example', day: TODAY })).toBeDefined();
  });

  it("hands a channels function the site's own client, and the same one requests use", async () => {
    const cache = new MemoryCache();
    let listClient: unknown;
    let requestClient: unknown;

    const config = makeConfig({
      ky: { prefix: 'https://api.example.tv' },
      channels: (ctx) => {
        listClient = ctx.http;
        return [channel('fn.example')];
      },
      async request({ http }) {
        requestClient = http;
        return {};
      },
    });

    await grab([config], { cache, now: NOW });

    expect(typeof (listClient as { get?: unknown })?.get).toBe('function');
    expect(listClient).toBe(requestClient); // built once for the site, not per call
  });

  it("carries a channel's data through to the request and to parseDay", async () => {
    const cache = new MemoryCache();
    const seen: unknown[] = [];

    const config: SiteConfig<unknown, 'none', { token: string }> = {
      site: 'example.com',
      days: 1,
      channels: () => [{ xmltvId: 'one.example', siteId: 'site-one', data: { token: 't-1' } }],
      async request({ channel }) {
        seen.push(channel.data?.token);
        return {};
      },
      parseDay({ channel, day }) {
        seen.push(channel.data?.token);
        return [programme(`${day}T06:00:00.000Z`, channel.xmltvId)];
      },
    };

    const summary = await grab([config], { cache, now: NOW });

    expect(summary.fetched).toBe(1);
    expect(seen).toEqual(['t-1', 't-1']);
  });

  it("aborts a channels function's own requests through the client it was given", async () => {
    // A server that accepts and never answers, so the request is still in
    // flight when the run is cancelled — the case a queue cannot handle for
    // you, and the reason the signal rides on the client.
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const cache = new MemoryCache();
      const controller = new AbortController();
      const boom = new Error('run cancelled');

      const config = makeConfig({
        // Nothing here forwards the signal; the instance carries it.
        channels: async ({ http }) => {
          setTimeout(() => controller.abort(boom), 10);
          await http.get(`http://127.0.0.1:${port}/channels`, { retry: 0 });
          return [channel('fn.example')];
        },
      });

      const report = collect();
      const summary = await grab([config], {
        cache,
        now: NOW,
        signal: controller.signal,
        reporter: report.reporter,
      });

      expect(summary.fetched).toBe(0);
      // The whole site, not a channel-day of it: nothing was reached, so there
      // is no grid to attribute it across — which its own count says outright,
      // and which is why no `allowMissing` forgives it.
      expect(summary).toMatchObject({ failed: 0, sitesFailed: 1 });
      expect(report.failures).toEqual([
        expect.objectContaining({ type: 'site:failed', site: 'example.com', error: boom }),
      ]);
    } finally {
      server.close();
    }
  });

  it('drops what is still queued when aborted, rather than failing it one by one', async () => {
    const cache = new MemoryCache();
    const controller = new AbortController();
    const boom = new Error('run cancelled');
    let calls = 0;

    const config = makeConfig({
      days: 20,
      async request() {
        calls++;

        if (calls === 2) {
          controller.abort(boom);
        }

        return {};
      },
    });

    const report = collect();
    const summary = await grab([config], {
      cache,
      now: NOW,
      signal: controller.signal,
      reporter: report.reporter,
    });

    // The 18 channel-days still waiting are removed from the queue, not
    // dequeued only to notice and report themselves failed.
    expect(calls).toBe(2);
    expect(summary.fetched).toBe(1);
    expect(summary.failed).toBe(1);
    expect(report.failures).toEqual([
      expect.objectContaining({ type: 'request:failed', days: [TOMORROW], error: boom }),
    ]);
  });

  it('does nothing at all for a signal that is already aborted', async () => {
    const cache = new MemoryCache();
    const controller = new AbortController();
    let calls = 0;
    controller.abort(new Error('cancelled before it began'));

    const config = makeConfig({
      days: 20,
      async request() {
        calls++;
        return {};
      },
    });

    const summary = await grab([config], { cache, now: NOW, signal: controller.signal });

    expect(calls).toBe(0);
    expect(summary).toEqual({
      fetched: 0,
      empty: 0,
      fromCache: 0,
      unchanged: 0,
      failed: 0,
      sitesFailed: 0,
    });
  });

  it('leaves nothing unhandled when the abort lands after the run is over', async () => {
    // The run holds one rejection for the whole of itself, raced against every
    // queued task. A cancel that arrives once there is nothing left to race
    // must not surface as an unhandled rejection.
    const cache = new MemoryCache();
    const controller = new AbortController();
    const unhandled: unknown[] = [];
    const record = (error: unknown): void => void unhandled.push(error);

    process.on('unhandledRejection', record);

    try {
      const summary = await grab([makeConfig()], { cache, now: NOW, signal: controller.signal });

      controller.abort(new Error('cancelled too late'));

      // An unhandled rejection is reported a turn of the loop after the fact.
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(summary.fetched).toBe(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', record);
    }
  });

  it('startDay moves the window', async () => {
    const cache = new MemoryCache();
    const fetchedDays: string[] = [];

    const config = makeConfig({
      days: 2,
      async request({ day }) {
        fetchedDays.push(day);
        return { canned: true };
      },
    });

    await grab([config], { cache, now: NOW, startDay: TOMORROW });

    expect(fetchedDays).toEqual([TOMORROW, '2026-07-19']);
  });

  it('startDay does not move the staleness reference, which stays on now', async () => {
    const cache = new MemoryCache();
    const fetchedDays: string[] = [];

    // Both days are cached fresh. With alwaysRefetchDays=1 only *today* is
    // force-refetched — today being a fact about `now`, not about where the
    // window happens to start.
    for (const day of [TODAY, TOMORROW]) {
      cache.seed(
        { site: 'example.com', channelId: 'one.example', day },
        { grabbedAt: NOW.toISOString(), programmeCount: 1 },
      );
    }

    const config = makeConfig({
      days: 2,
      staleness: { alwaysRefetchDays: 1 },
      async request({ day }) {
        fetchedDays.push(day);
        return { canned: true };
      },
    });

    await grab([config], { cache, now: NOW, startDay: TODAY });
    expect(fetchedDays).toEqual([TODAY]);

    fetchedDays.length = 0;

    // Shifting the window forward must not make tomorrow "today": it stays
    // served from cache, and only the uncached day behind it is fetched.
    await grab([config], { cache, now: NOW, startDay: TOMORROW });
    expect(fetchedDays).toEqual(['2026-07-19']);
  });
});

describe('grab with batching: channels', () => {
  it("fetches a day's channels in one request and caches each channel-day", async () => {
    const cache = new MemoryCache();
    const batchCalls: string[][] = [];

    const config = makeBatchConfig({
      async request({ channels }) {
        batchCalls.push(channels.map((c) => c.xmltvId));
        return { items: channels.map((c) => ({ id: c.siteId })) } satisfies BatchData;
      },
    });

    const summary = await grab([config], { cache, now: NOW });

    expect(batchCalls).toEqual([['a', 'b', 'c']]); // one request, all channels
    expect(summary.fetched).toBe(3); // three channel-days written
    expect(summary.failed).toBe(0);
    for (const id of ['a', 'b', 'c']) {
      const written = cache.get({ site: 'batch.example', channelId: id, day: TODAY });
      expect(written?.programmes.map((p) => p.channel)).toEqual([id]); // normalized to xmltvId
    }
  });

  it('includes only the stale channels in the batch', async () => {
    const cache = new MemoryCache();
    cache.seed(
      { site: 'batch.example', channelId: 'b', day: TODAY },
      { grabbedAt: NOW.toISOString(), programmeCount: 1 },
    );
    const batchCalls: string[][] = [];

    const config = makeBatchConfig({
      staleness: { alwaysRefetchDays: 0 },
      async request({ channels }) {
        batchCalls.push(channels.map((c) => c.xmltvId));
        return { items: channels.map((c) => ({ id: c.siteId })) } satisfies BatchData;
      },
    });

    const summary = await grab([config], { cache, now: NOW });

    expect(batchCalls).toEqual([['a', 'c']]); // b was fresh, left out
    expect(summary.fromCache).toBe(1);
    expect(summary.fetched).toBe(2);
  });

  it('caps channels per request at channelsPerRequest', async () => {
    const cache = new MemoryCache();
    const batchCalls: string[][] = [];

    const config = makeBatchConfig({
      batching: { mode: 'channels', channelsPerRequest: 2 },
      async request({ channels }) {
        batchCalls.push(channels.map((c) => c.xmltvId));
        return { items: channels.map((c) => ({ id: c.siteId })) } satisfies BatchData;
      },
    });

    await grab([config], { cache, now: NOW });

    expect(batchCalls).toEqual([['a', 'b'], ['c']]); // sequential at concurrency 1
  });

  it('hands out a Date of its own for every day in a context', async () => {
    const cache = new MemoryCache();
    let same = true;
    let parsedDate: Date | undefined;
    let contextDate: Date | undefined;

    const config: SiteConfig<unknown, DaysBatching> = {
      site: 'days.example',
      channels: [channel('a')],
      days: 2,
      batching: { mode: 'days' },
      async request({ days, dates, from, to, channelDays }) {
        // A site shifting `from` to widen its query must not quietly move the
        // days it is about to parse: these all describe the same day and used
        // to be the same object.
        same = from === dates[0] || to === dates[1] || channelDays[0]!.date === dates[0];
        from.setUTCHours(6);
        contextDate = dates[0]!;
        return { days };
      },
      parseDay({ day, date }) {
        if (day === TODAY) {
          parsedDate = date;
        }

        return [];
      },
    };

    await grab([config], { cache, now: NOW });

    expect(same).toBe(false);
    expect(contextDate?.toISOString()).toBe(`${TODAY}T00:00:00.000Z`);
    expect(parsedDate?.toISOString()).toBe(`${TODAY}T00:00:00.000Z`);
  });

  it('lists the channel-days it is for, matching the channels it covers', async () => {
    const cache = new MemoryCache();
    const wanted: string[][] = [];

    const config = makeBatchConfig({
      async request({ channels, channelDays }) {
        wanted.push(channelDays.map(({ channel: ch, day }) => `${ch.xmltvId} ${day}`));
        return { items: channels.map((c) => ({ id: c.siteId })) } satisfies BatchData;
      },
    });

    await grab([config], { cache, now: NOW });

    expect(wanted).toEqual([[`a ${TODAY}`, `b ${TODAY}`, `c ${TODAY}`]]);
  });

  it('still asks per day, one day at a time', async () => {
    const cache = new MemoryCache();
    const calls: { channels: string[]; day: string }[] = [];

    const config = makeBatchConfig({
      days: 2,
      channels: [channel('a'), channel('b')],
      async request({ channels, day }) {
        calls.push({ channels: channels.map((c) => c.xmltvId), day });
        return { items: channels.map((c) => ({ id: c.siteId })) } satisfies BatchData;
      },
    });

    await grab([config], { cache, now: NOW });

    expect(calls).toEqual([
      { channels: ['a', 'b'], day: TODAY },
      { channels: ['a', 'b'], day: TOMORROW },
    ]);
  });

  it('fails every channel in a batch when the request throws', async () => {
    const cache = new MemoryCache();
    const boom = new Error('batch down');

    const config = makeBatchConfig({
      channels: [channel('a'), channel('b')],
      async request(): Promise<BatchData> {
        throw boom;
      },
    });

    const report = collect();
    const summary = await grab([config], { cache, now: NOW, reporter: report.reporter });

    expect(summary.fetched).toBe(0);
    expect(summary.failed).toBe(2);
    // One event for the request, naming both channel-days it took down, rather
    // than one event each.
    expect(report.failures).toEqual([
      expect.objectContaining({
        type: 'request:failed',
        site: 'batch.example',
        channels: ['a', 'b'],
        entries: 2,
        error: boom,
      }),
    ]);
  });

  it('a per-channel parse failure does not sink the rest of the batch', async () => {
    const cache = new MemoryCache();
    const boom = new Error('bad parse');

    const config = makeBatchConfig({
      channels: [channel('a'), channel('b')],
      parseDay({ channel: ch, day }) {
        if (ch.xmltvId === 'a') {
          throw boom;
        }

        return [programme(`${day}T06:00:00.000Z`, ch.siteId)];
      },
    });

    const report = collect();
    const summary = await grab([config], { cache, now: NOW, reporter: report.reporter });

    expect(summary.fetched).toBe(1);
    expect(summary.failed).toBe(1);
    // A parse failure is one channel-day's own, so it says which — where a
    // failed request says only how many it covered.
    expect(report.failures).toEqual([
      expect.objectContaining({
        type: 'entry:failed',
        site: 'batch.example',
        channelId: 'a',
        day: TODAY,
        error: boom,
      }),
    ]);
    expect(cache.get({ site: 'batch.example', channelId: 'b', day: TODAY })).toBeDefined();
  });
});

describe('grab with batching: days', () => {
  it("fetches a channel's whole window in one request and caches each day", async () => {
    const cache = new MemoryCache();
    const calls: { channel: string; days: string[]; from: string; to: string }[] = [];

    const config = makeDaysConfig({
      async request({ channel: ch, days, from, to }) {
        calls.push({
          channel: ch.xmltvId,
          days,
          from: from.toISOString(),
          to: to.toISOString(),
        });
        return { items: days.map((day) => ({ id: day })) } satisfies BatchData;
      },
    });

    const summary = await grab([config], { cache, now: NOW });

    expect(calls).toEqual([
      {
        channel: 'a',
        days: [TODAY, TOMORROW, '2026-07-19', '2026-07-20'],
        from: `${TODAY}T00:00:00.000Z`,
        to: '2026-07-20T00:00:00.000Z',
      },
    ]);
    expect(summary.fetched).toBe(4); // one request, four channel-days written
    expect(summary.failed).toBe(0);
    for (const day of [TODAY, TOMORROW, '2026-07-19', '2026-07-20']) {
      const written = cache.get({ site: 'days.example', channelId: 'a', day });
      expect(written?.programmes.map((p) => p.start.toISOString())).toEqual([
        `${day}T06:00:00.000Z`,
      ]);
    }
  });

  it('includes only the stale days, leaving gaps where the cache is fresh', async () => {
    const cache = new MemoryCache();
    cache.seed(
      { site: 'days.example', channelId: 'a', day: TOMORROW },
      { grabbedAt: NOW.toISOString(), programmeCount: 1 },
    );
    const calls: string[][] = [];

    const config = makeDaysConfig({
      staleness: { alwaysRefetchDays: 0 },
      async request({ days }) {
        calls.push(days);
        return { items: days.map((day) => ({ id: day })) } satisfies BatchData;
      },
    });

    const summary = await grab([config], { cache, now: NOW });

    expect(calls).toEqual([[TODAY, '2026-07-19', '2026-07-20']]); // tomorrow was fresh
    expect(summary.fromCache).toBe(1);
    expect(summary.fetched).toBe(3);
  });

  it('caps days per request at daysPerRequest', async () => {
    const cache = new MemoryCache();
    const calls: string[][] = [];

    const config = makeDaysConfig({
      batching: { mode: 'days', daysPerRequest: 3 },
      async request({ days }) {
        calls.push(days);
        return { items: days.map((day) => ({ id: day })) } satisfies BatchData;
      },
    });

    await grab([config], { cache, now: NOW });

    expect(calls).toEqual([[TODAY, TOMORROW, '2026-07-19'], ['2026-07-20']]);
  });

  it('asks once per channel, each with its own days', async () => {
    const cache = new MemoryCache();
    const calls: { channel: string; days: string[] }[] = [];

    const config = makeDaysConfig({
      days: 2,
      channels: [channel('a'), channel('b')],
      async request({ channel: ch, days }) {
        calls.push({ channel: ch.xmltvId, days });
        return { items: days.map((day) => ({ id: day })) } satisfies BatchData;
      },
    });

    const summary = await grab([config], { cache, now: NOW });

    expect(calls).toEqual([
      { channel: 'a', days: [TODAY, TOMORROW] },
      { channel: 'b', days: [TODAY, TOMORROW] },
    ]);
    expect(summary.fetched).toBe(4);
  });

  it('fails every day the request covered when it throws', async () => {
    const cache = new MemoryCache();
    const boom = new Error('range down');

    const config = makeDaysConfig({
      days: 2,
      async request(): Promise<BatchData> {
        throw boom;
      },
    });

    const report = collect();
    const summary = await grab([config], { cache, now: NOW, reporter: report.reporter });

    expect(summary.fetched).toBe(0);
    expect(summary.failed).toBe(2);
    expect(report.failures).toEqual([
      expect.objectContaining({
        type: 'request:failed',
        site: 'days.example',
        days: [TODAY, TOMORROW],
        entries: 2,
        error: boom,
      }),
    ]);
  });

  it('a per-day parse failure does not sink the other days', async () => {
    const cache = new MemoryCache();
    const boom = new Error('bad day');

    const config = makeDaysConfig({
      days: 2,
      parseDay({ channel: ch, day }) {
        if (day === TODAY) {
          throw boom;
        }

        return [programme(`${day}T06:00:00.000Z`, ch.siteId)];
      },
    });

    const report = collect();
    const summary = await grab([config], { cache, now: NOW, reporter: report.reporter });

    expect(summary.fetched).toBe(1);
    expect(summary.failed).toBe(1);
    expect(report.failures).toEqual([
      expect.objectContaining({ type: 'entry:failed', day: TODAY, error: boom }),
    ]);
    expect(cache.get({ site: 'days.example', channelId: 'a', day: TOMORROW })).toBeDefined();
  });
});

describe('grab with batching: both', () => {
  it('covers many channels over many days in one request', async () => {
    const cache = new MemoryCache();
    const calls: { channels: string[]; days: string[] }[] = [];

    const config: SiteConfig<unknown, ChannelsDaysBatching> = {
      site: 'grid.example',
      channels: [channel('a'), channel('b'), channel('c')],
      days: 2,
      batching: { mode: 'both' },
      async request({ channels, days }) {
        calls.push({ channels: channels.map((c) => c.xmltvId), days });
        return {};
      },
      parseDay({ channel: ch, day }) {
        return [programme(`${day}T06:00:00.000Z`, ch.siteId)];
      },
    };

    const summary = await grab([config], { cache, now: NOW });

    expect(calls).toEqual([{ channels: ['a', 'b', 'c'], days: [TODAY, TOMORROW] }]);
    expect(summary.fetched).toBe(6); // one request, the whole 3 × 2 grid
  });

  it('cuts the grid along both caps at once', async () => {
    const cache = new MemoryCache();
    const calls: { channels: string[]; days: string[] }[] = [];

    const config: SiteConfig<unknown, ChannelsDaysBatching> = {
      site: 'grid.example',
      channels: [channel('a'), channel('b'), channel('c')],
      days: 3,
      batching: { mode: 'both', channelsPerRequest: 2, daysPerRequest: 2 },
      async request({ channels, days }) {
        calls.push({ channels: channels.map((c) => c.xmltvId), days });
        return {};
      },
      parseDay: () => [],
    };

    await grab([config], { cache, now: NOW });

    // Days are cut first, then each run's channels: 2 day-runs × 2 channel-groups.
    expect(calls).toEqual([
      { channels: ['a', 'b'], days: [TODAY, TOMORROW] },
      { channels: ['c'], days: [TODAY, TOMORROW] },
      { channels: ['a', 'b'], days: ['2026-07-19'] },
      { channels: ['c'], days: ['2026-07-19'] },
    ]);
  });

  it('keeps a fresh channel-day caught inside a request out of the cache write', async () => {
    const cache = new MemoryCache();
    cache.seed(
      { site: 'grid.example', channelId: 'b', day: TOMORROW },
      { grabbedAt: NOW.toISOString(), programmeCount: 1 },
      [programme(`${TOMORROW}T20:00:00.000Z`, 'b')],
    );
    const parsed: string[] = [];
    let covered: { channels: string[]; days: string[] } | undefined;
    let wanted: string[] | undefined;

    const config: SiteConfig<unknown, ChannelsDaysBatching> = {
      site: 'grid.example',
      channels: [channel('a'), channel('b')],
      days: 2,
      batching: { mode: 'both' },
      staleness: { alwaysRefetchDays: 0 },
      async request({ channels, days, channelDays }) {
        covered = { channels: channels.map((c) => c.xmltvId), days };
        wanted = channelDays.map(
          ({ channel: ch, day, date }) => `${ch.xmltvId} ${day} ${date.toISOString()}`,
        );
        return {};
      },
      parseDay({ channel: ch, day }) {
        parsed.push(`${ch.xmltvId} ${day}`);
        return [programme(`${day}T06:00:00.000Z`, ch.siteId)];
      },
    };

    const summary = await grab([config], { cache, now: NOW });

    // b/tomorrow is inside the rectangle the request covered, but it was fresh:
    // channelDays leaves it out, and it is neither parsed nor rewritten.
    expect(covered).toEqual({ channels: ['a', 'b'], days: [TODAY, TOMORROW] });
    expect(wanted).toEqual([
      `a ${TODAY} ${TODAY}T00:00:00.000Z`,
      `a ${TOMORROW} ${TOMORROW}T00:00:00.000Z`,
      `b ${TODAY} ${TODAY}T00:00:00.000Z`,
    ]);
    expect(parsed.sort()).toEqual([`a ${TODAY}`, `a ${TOMORROW}`, `b ${TODAY}`]);
    expect(summary.fromCache).toBe(1);
    expect(summary.fetched).toBe(3);
    expect(cache.get({ site: 'grid.example', channelId: 'b', day: TOMORROW })?.programmes).toEqual([
      programme(`${TOMORROW}T20:00:00.000Z`, 'b'),
    ]);
  });
});

describe('grab over a grid too big to plan by scanning', () => {
  const CHANNELS = 120;
  const DAYS = 14;
  const all = Array.from({ length: CHANNELS }, (_, index) =>
    channel(`c${String(index).padStart(3, '0')}`),
  );
  const window = Array.from({ length: DAYS }, (_, index) => {
    const date = new Date(NOW);
    date.setUTCDate(date.getUTCDate() + index);
    return date.toISOString().slice(0, 10);
  });

  it("asks once per channel-day, a day at a time in the site's channel order", async () => {
    const cache = new MemoryCache();
    const asked: string[] = [];

    const config = makeConfig({
      channels: all,
      days: DAYS,
      async request({ channel: ch, day }) {
        asked.push(`${ch.xmltvId} ${day}`);
        return {};
      },
      parseDay: () => [],
    });

    await grab([config], { cache, now: NOW, siteConcurrency: 1 });

    expect(asked).toHaveLength(CHANNELS * DAYS);
    // Requests are grouped by day first — a day group is what gets cut into
    // channel groups, whether or not the mode batches either axis.
    expect(asked).toEqual(window.flatMap((day) => all.map((ch) => `${ch.xmltvId} ${day}`)));
  });

  it('cuts the same grid into batches without losing a channel-day', async () => {
    const cache = new MemoryCache();
    // Half the channels are fresh on the first day, so the plan has to trim
    // that day out of the groups that no longer need it.
    for (const ch of all.slice(0, CHANNELS / 2)) {
      cache.seed(
        { site: 'grid.example', channelId: ch.xmltvId, day: window[0]! },
        { grabbedAt: NOW.toISOString(), programmeCount: 1 },
      );
    }

    const covered: string[] = [];

    const config: SiteConfig<unknown, ChannelsDaysBatching> = {
      site: 'grid.example',
      channels: all,
      days: DAYS,
      batching: { mode: 'both', channelsPerRequest: 25, daysPerRequest: 5 },
      staleness: { alwaysRefetchDays: 0 },
      async request({ channelDays }) {
        covered.push(...channelDays.map(({ channel: ch, day }) => `${ch.xmltvId} ${day}`));
        return {};
      },
      parseDay: () => [],
    };

    const summary = await grab([config], { cache, now: NOW });

    const expected = all.flatMap((ch) =>
      window
        .filter((day) => !(day === window[0] && all.indexOf(ch) < CHANNELS / 2))
        .map((day) => `${ch.xmltvId} ${day}`),
    );

    expect(covered.slice().sort()).toEqual(expected.slice().sort());
    expect(summary.fetched).toBe(expected.length);
    expect(summary.fromCache).toBe(CHANNELS / 2);
    expect(summary.failed).toBe(0);
  });
});

describe('grab with a site that is missing a mandatory member', () => {
  /** What the site failed with, for a config the types would have caught. */
  async function failure(config: Partial<SiteConfig<unknown>>): Promise<string> {
    const cache = new MemoryCache();
    const report = collect();
    const summary = await grab([config as SiteConfig<unknown>], {
      cache,
      now: NOW,
      reporter: report.reporter,
    });

    expect(summary.fetched).toBe(0);
    expect(cache.entries.size).toBe(0);
    expect(summary).toMatchObject({ failed: 0, sitesFailed: 1 });

    const failed = report.of('site:failed')[0]!;

    expect(failed.error).toBeInstanceOf(TypeError);

    return (failed.error as Error).message;
  }

  /** A site that would work, less the one member the case is about. */
  function without(missing: keyof SiteConfig<unknown>): Partial<SiteConfig<unknown>> {
    const config: Partial<SiteConfig<unknown>> = {
      site: 'example.com',
      channels: [channel('one.example')],
      days: 1,
      async request() {
        return { canned: true };
      },
      parseDay({ day }) {
        return [programme(`${day}T06:00:00.000Z`)];
      },
    };

    delete config[missing];

    return config;
  }

  it('names the cache namespace a site without one would have shared', async () => {
    expect(await failure(without('site'))).toContain('A site must define site');
  });

  it('fails the site rather than dying on the channel list', async () => {
    expect(await failure(without('channels'))).toContain('Site "example.com" must define channels');
  });

  // The two halves of a site: both are checked before the first request goes
  // out, rather than each where it is called.
  it('fails the site rather than silently grabbing nothing', async () => {
    expect(await failure(without('request'))).toContain('Site "example.com" must define request');
  });

  it('fails the site rather than once per channel-day it fetched', async () => {
    expect(await failure(without('parseDay'))).toContain('Site "example.com" must define parseDay');
  });

  it('says what arrived when the member is there but is not a function', async () => {
    const config = { ...without('parseDay'), parseDay: 'parseDay' as unknown as never };

    expect(await failure(config)).toContain("channel-day's programmes (got a string)");
  });
});

describe('a site that streams its whole window', () => {
  /** A streaming site over three channels and two days, yielding what it is told to. */
  function streamSite(
    emissions: (channels: GrabberChannel[], days: string[]) => StreamedChannelDay[],
    overrides: Partial<StreamSiteConfig> = {},
  ): StreamSiteConfig {
    return {
      site: 'stream.example',
      channels: [channel('a'), channel('b')],
      days: 2,
      // eslint-disable-next-line require-yield
      async *stream({ channels, days }) {
        yield* emissions(channels, days);
      },
      ...overrides,
    };
  }

  /** One programme, so an entry can be told from an empty one. */
  function some(day: string, channel: GrabberChannel): StreamedChannelDay {
    return { channel, day, programmes: [programme(`${day}T06:00:00.000Z`, channel.siteId)] };
  }

  it('gives the time its document takes to arrive to the source, not to nothing', async () => {
    const report = collect();

    await grab(
      [
        streamSite(() => [], {
          // A document arriving slowly, long after any headers did.
          async *stream({ channels, days }) {
            await new Promise((resolve) => setTimeout(resolve, 40));
            yield some(days[0]!, channels[0]!);
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    const [done] = report.of('site:done');

    expect(done!.msBy.source).toBeGreaterThanOrEqual(30);
  });

  it('writes every channel-day it yields, and counts them as fetched', async () => {
    const cache = new MemoryCache();
    const summary = await grab(
      [streamSite((channels, days) => days.flatMap((day) => channels.map((ch) => some(day, ch))))],
      { cache, now: NOW },
    );

    expect(summary.fetched).toBe(4);
    expect(summary.empty).toBe(0);
    expect(summary.failed).toBe(0);
    expect(cache.entries.size).toBe(4);
    // The programmes are the site's, with the channel normalized to the output id.
    expect(cache.get({ site: 'stream.example', channelId: 'a', day: TODAY })?.programmes).toEqual([
      expect.objectContaining({ channel: 'a' }),
    ]);
  });

  it('is asked once, for every stale channel-day at once', async () => {
    const cache = new MemoryCache();
    const asked: Array<{ channels: string[]; days: string[]; pairs: number }> = [];

    cache.seed(
      { site: 'stream.example', channelId: 'a', day: TOMORROW },
      { grabbedAt: NOW.toISOString(), programmeCount: 3 },
    );

    await grab(
      [
        {
          ...streamSite(() => []),
          staleness: { alwaysRefetchDays: 0 },
          async *stream({ channels, days, channelDays, from, to }) {
            asked.push({
              channels: channels.map((ch) => ch.xmltvId),
              days,
              pairs: channelDays.length,
            });
            expect(from.toISOString()).toBe(`${TODAY}T00:00:00.000Z`);
            expect(to.toISOString()).toBe(`${TOMORROW}T00:00:00.000Z`);

            yield* channelDays.map(({ channel: ch, day }) => some(day, ch));
          },
        },
      ],
      { cache, now: NOW },
    );

    // One pass over the lot — and the channel-day already fresh in the cache is
    // not among the pairs it is asked for, though its day still is.
    expect(asked).toEqual([{ channels: ['a', 'b'], days: [TODAY, TOMORROW], pairs: 3 }]);
  });

  it('caches empty every channel-day the document never mentioned', async () => {
    const cache = new MemoryCache();
    const report = collect();
    const summary = await grab([streamSite((channels, days) => [some(days[0]!, channels[0]!)])], {
      cache,
      now: NOW,
      reporter: report.reporter,
    });

    // The stream ended cleanly, so silence about a channel-day means nothing on
    // — the same as a `parseDay` returning []. Cached, so the staleness policy
    // decides when to ask again rather than every run asking.
    expect(summary.fetched).toBe(4);
    expect(summary.empty).toBe(3);
    expect(summary.failed).toBe(0);
    expect(
      cache.get({ site: 'stream.example', channelId: 'b', day: TOMORROW })?.programmes,
    ).toEqual([]);
    expect(report.messages).toContain(
      '[stream.example] 3 channel-day(s) not in the document: caching them empty',
    );
  });

  it('adds to a channel-day it yields a second time', async () => {
    const cache = new MemoryCache();
    const summary = await grab(
      [
        streamSite((channels, days) => {
          const [day] = days;
          const [a] = channels;

          return [
            { channel: a!, day: day!, programmes: [programme(`${day}T06:00:00.000Z`, 'a')] },
            // The same channel-day again, as a document ordered by time rather
            // than grouped by channel would give it.
            { channel: a!, day: day!, programmes: [programme(`${day}T05:00:00.000Z`, 'a')] },
          ];
        }),
      ],
      { cache, now: NOW },
    );

    const entry = cache.get({ site: 'stream.example', channelId: 'a', day: TODAY });

    // Both lots, in order — not the second in place of the first.
    expect(entry?.programmes.map((p) => p.start.toISOString())).toEqual([
      `${TODAY}T05:00:00.000Z`,
      `${TODAY}T06:00:00.000Z`,
    ]);
    // And counted once, however often it was mentioned.
    expect(summary.fetched).toBe(4);
  });

  it('stops counting a channel-day empty once a later emission fills it', async () => {
    const cache = new MemoryCache();
    const summary = await grab(
      [
        streamSite((channels, days) => [
          { channel: channels[0]!, day: days[0]!, programmes: [] },
          some(days[0]!, channels[0]!),
        ]),
      ],
      { cache, now: NOW },
    );

    // Empty when it was all there was of it, and not once it was not.
    expect(summary.empty).toBe(3);
    expect(
      cache.get({ site: 'stream.example', channelId: 'a', day: TODAY })?.programmes,
    ).toHaveLength(1);
  });

  it('ignores a channel-day it was not asked for, saying how many', async () => {
    const cache = new MemoryCache();
    const report = collect();

    cache.seed(
      { site: 'stream.example', channelId: 'a', day: TOMORROW },
      { grabbedAt: NOW.toISOString(), programmeCount: 2 },
      [programme(`${TOMORROW}T20:00:00.000Z`, 'a')],
    );

    const summary = await grab(
      [
        {
          ...streamSite(() => []),
          staleness: { alwaysRefetchDays: 0 },
          async *stream({ channels, days }) {
            // Everything the document holds, including the channel-day already
            // fresh in the cache and a channel nobody asked about.
            yield* days.flatMap((day) => channels.map((ch) => some(day, ch)));
            yield some(days[0]!, channel('unknown'));
          },
        },
      ],
      { cache, now: NOW, reporter: report.reporter },
    );

    // A fresh entry is not rewritten, and its grabbedAt stands.
    expect(cache.get({ site: 'stream.example', channelId: 'a', day: TOMORROW })?.meta).toEqual({
      grabbedAt: NOW.toISOString(),
      programmeCount: 2,
    });
    expect(summary.fetched).toBe(3);
    expect(report.messages).toContain(
      '[stream.example] ignored 2 channel-day(s) it was not asked for',
    );
  });

  it('fails what it never reached when the stream throws', async () => {
    const cache = new MemoryCache();
    const report = collect();
    const summary = await grab(
      [
        {
          ...streamSite(() => []),
          async *stream({ channels, days }) {
            yield some(days[0]!, channels[0]!);
            throw new Error('the connection went away');
          },
        },
      ],
      { cache, now: NOW, reporter: report.reporter },
    );

    // What arrived is kept; what the document never reached is short rather than
    // empty, which is the whole reason a stream must throw rather than end.
    expect(summary.fetched).toBe(1);
    expect(summary.empty).toBe(0);
    expect(summary.failed).toBe(3);
    // One event for the pass that broke, naming the three channel-days it was
    // still owed rather than one event each.
    expect(report.failures).toEqual([
      expect.objectContaining({
        type: 'request:failed',
        channels: ['a', 'b'],
        days: [TODAY, TOMORROW],
        entries: 3,
      }),
    ]);
    expect(cache.entries.size).toBe(1);
  });

  it('fails what it never reached when the stream throws nothing at all', async () => {
    const cache = new MemoryCache();
    const summary = await grab(
      [
        {
          ...streamSite(() => []),
          async *stream({ channels, days }) {
            yield some(days[0]!, channels[0]!);
            // As a promise rejected with no reason does.
            await Promise.reject();
          },
        },
      ],
      { cache, now: NOW },
    );

    // Not a document that ended well, with nothing to say of the other three.
    expect(summary).toMatchObject({ fetched: 1, empty: 0, failed: 3 });
    expect(cache.entries.size).toBe(1);
  });

  it('carries the run to a stop when it is cancelled mid-document', async () => {
    const cache = new MemoryCache();
    const controller = new AbortController();
    let yielded = 0;

    const summary = await grab(
      [
        {
          ...streamSite(() => []),
          channels: [channel('a'), channel('b'), channel('c')],
          days: 4,
          async *stream({ channelDays }) {
            for (const { channel: ch, day } of channelDays) {
              yielded++;

              if (yielded === 2) {
                controller.abort();
              }

              yield some(day, ch);
            }
          },
        },
      ],
      { cache, now: NOW, signal: controller.signal },
    );

    // Stopped where it was told to rather than reading out the rest of a
    // document nobody is waiting for: the emission that fired the abort is the
    // last one pulled out of the generator, of twelve it had to give.
    expect(yielded).toBe(2);
    expect(summary.fetched).toBeLessThan(12);
    // And nothing was cached empty on the way out: the pass did not finish, so
    // silence about a channel-day says nothing about what is on it.
    expect([...cache.entries.values()].every((entry) => entry.programmes.length > 0)).toBe(true);
  });

  it('keeps writing while it splits, without running ahead of the cache', async () => {
    const cache = new MemoryCache();
    let alive = 0;
    let mostAlive = 0;

    // A store slow enough that the split would outrun it, and one that says how
    // many writes are in flight at once.
    const slow = new MemoryCache();

    slow.write = async (key, programmes, meta): Promise<void> => {
      alive++;
      mostAlive = Math.max(mostAlive, alive);
      await new Promise((resolve) => setTimeout(resolve, 1));
      await MemoryCache.prototype.write.call(cache, key, programmes, meta);
      alive--;
    };

    const summary = await grab(
      [
        {
          ...streamSite(() => []),
          channels: Array.from({ length: 20 }, (_, index) => channel(`c${index}`)),
          days: 5,
          async *stream({ channelDays }) {
            yield* channelDays.map(({ channel: ch, day }) => some(day, ch));
          },
        },
      ],
      { cache: slow, now: NOW, localConcurrency: 4 },
    );

    // A hundred channel-days through a queue four wide: all of them written, and
    // never more than four writes at once — the split is held back by the queue
    // rather than filling it.
    expect(summary.fetched).toBe(100);
    expect(summary.failed).toBe(0);
    expect(cache.entries.size).toBe(100);
    expect(mostAlive).toBeLessThanOrEqual(4);
  });

  it('gets the site state and the client every other site gets', async () => {
    const cache = new MemoryCache();
    let seen: { sameState: boolean; hasHttp: boolean; logged: string[] } | undefined;
    const report = collect();

    await grab(
      [
        {
          ...streamSite(() => []),
          async *stream({ channelDays, http, state, log }) {
            state.set('passes', 1);
            log('one pass, and here is a warning');
            seen = {
              sameState: state instanceof Map,
              hasHttp: typeof http.get === 'function',
              logged: report.messages,
            };

            yield* channelDays.map(({ channel: ch, day }) => some(day, ch));
          },
        },
      ],
      { cache, now: NOW, reporter: report.reporter },
    );

    expect(seen?.sameState).toBe(true);
    expect(seen?.hasHttp).toBe(true);
    // A stream's own messages go where the run's do, prefixed with the site.
    expect(report.messages).toContain('[stream.example] one pass, and here is a warning');
    // And what it remembered is kept, as any site's is.
    expect(cache.state.get('stream.example|state')?.data).toEqual([['passes', 1]]);
  });

  // A pass holds no queue slot of its own, so `paced` can take one. The test is
  // that this finishes at all: a slot held for the length of the pass would have
  // this waiting for itself, and the default concurrency of 1 has no second one.
  it('paces a request of its own, without waiting for a slot it is holding', async () => {
    const cache = new MemoryCache();
    const at: number[] = [];

    const startedAt = Date.now();
    const summary = await grab(
      [
        {
          ...streamSite(() => []),
          rateLimit: { requests: 1, perMs: 20 },
          async *stream({ channelDays, paced }) {
            for (const { channel: ch, day } of channelDays) {
              const found = await paced(async ({ signal }) => {
                at.push(Date.now());

                return { day, ch, aborted: signal?.aborted === true };
              });

              expect(found.aborted).toBe(false);

              yield some(found.day, found.ch);
            }
          },
        },
      ],
      { cache, now: NOW },
    );

    expect(summary.fetched).toBe(4);
    expect(at).toHaveLength(4);
    // And they went through the site's queue rather than around it: four tasks
    // at one per 20ms cannot have run inside one window. From the start of the
    // run, since a busy machine can start the first of them late in its own.
    expect(at[at.length - 1]! - startedAt).toBeGreaterThanOrEqual(55);
  });

  it('is refused when it defines both a stream and a request', async () => {
    // Two answers to one question: `stream` would win and `request` would never
    // be called, which is the kind of thing that looks like a working site.
    const cache = new MemoryCache();
    const report = collect();
    const summary = await grab(
      [
        {
          site: 'stream.example',
          channels: [channel('a')],
          days: 1,
          async *stream() {
            // eslint-disable-next-line no-empty-function
          },
          async request() {
            return {};
          },
          parseDay: () => [],
        } as unknown as StreamSiteConfig,
      ],
      { cache, now: NOW, reporter: report.reporter },
    );

    expect(summary.sitesFailed).toBe(1);
    expect((report.of('site:failed')[0]!.error as Error).message).toContain(
      'defines both stream and request',
    );
  });

  it('is refused without a stream or a request, and named either way', async () => {
    const cache = new MemoryCache();
    const report = collect();
    const summary = await grab(
      [
        {
          site: 'stream.example',
          channels: [channel('a')],
          days: 1,
        } as unknown as StreamSiteConfig,
      ],
      { cache, now: NOW, reporter: report.reporter },
    );

    expect(summary.sitesFailed).toBe(1);

    const { message } = report.of('site:failed')[0]!.error as Error;

    expect(message).toContain('must define request: a function fetching one request');
    expect(message).toContain('or stream');
  });
});

describe('asking whether anything has changed', () => {
  /** A site that fetches one channel-day, from `url`, and says what it got. */
  function conditional(url: string, overrides: Partial<SiteConfig<unknown>> = {}) {
    return makeConfig({
      conditionalGet: true,
      // Today is stale every run (`alwaysRefetchDays`) and cached after the
      // first — which is exactly the position a conditional request is for.
      staleness: { maxAgeDays: 7 },
      ky: { prefix: url, retry: 0 },
      async request({ http }) {
        return http.get('guide').json();
      },
      parseDay({ day }) {
        return [programme(`${day}T06:00:00.000Z`)];
      },
      ...overrides,
    });
  }

  /** A cache holding yesterday's entry for the one channel-day under test. */
  function cacheWithEntry(grabbedAt = NOW.toISOString()): MemoryCache {
    const cache = new MemoryCache();

    cache.seed(
      { site: 'example.com', channelId: 'one.example', day: TODAY },
      {
        grabbedAt,
        programmeCount: 3,
      },
      [programme(`${TODAY}T20:00:00.000Z`, 'one.example')],
    );

    return cache;
  }

  it('asks outright the first time, and conditionally once it has an ETag', async () => {
    const source = await server((request, response) => {
      if (request.headers['if-none-match'] === 'W/"v1"') {
        response.writeHead(304, { etag: 'W/"v1"' });
        response.end();
        return;
      }

      response.writeHead(200, { etag: 'W/"v1"', 'content-type': 'application/json' });
      response.end('{"ok":true}');
    });

    try {
      const cache = new MemoryCache();
      const config = conditional(source.url);

      // Nothing cached, so nothing to keep: asked outright, whatever is stored.
      const first = await grab([config], { cache, now: NOW });

      expect(first.fetched).toBe(1);
      expect(first.unchanged).toBe(0);
      expect(source.asked[0]!.headers['if-none-match']).toBeUndefined();

      // Now there is an entry and an ETag, so the second run asks conditionally
      // — and keeps what it has when the answer is 304.
      const second = await grab([config], { cache, now: NOW });

      expect(source.asked[1]!.headers['if-none-match']).toBe('W/"v1"');
      expect(second.unchanged).toBe(1);
      expect(second.fetched).toBe(0);
      expect(second.failed).toBe(0);
    } finally {
      await source.close();
    }
  });

  it('asks a token every request shares outright, whichever request asks first', async () => {
    const source = await server((request, response) => {
      if (
        request.headers['if-none-match'] !== undefined ||
        request.headers['if-modified-since'] !== undefined
      ) {
        response.writeHead(304);
        response.end();
        return;
      }

      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
    });

    try {
      const report = collect();
      // One channel cached, so its request may ask conditionally, and one not.
      const summary = await grab(
        [
          conditional(source.url, {
            concurrency: 2,
            channels: [channel('one.example'), channel('two.example')],
            async request({ channel, http, remember }) {
              // The cached one asks first; the other waits on its ask.
              if (channel.xmltvId === 'two.example') {
                await new Promise((resolve) => setTimeout(resolve, 5));
              }

              await remember('token', { until: NOW.getTime() + 86_400_000 }, () =>
                http.get('token').json(),
              );

              return http.get('guide').json();
            },
          }),
        ],
        { cache: cacheWithEntry(), now: NOW, reporter: report.reporter },
      );

      const tokens = source.asked.filter((request) => request.url === '/token');

      expect(tokens).toHaveLength(1);
      expect(tokens[0]!.headers['if-modified-since']).toBeUndefined();
      // The cached one is asked conditionally, and kept; the other fetched.
      expect(summary).toMatchObject({ unchanged: 1, fetched: 1, failed: 0 });
    } finally {
      await source.close();
    }
  });

  it('asks a request’s own outright, whatever its request may ask conditionally', async () => {
    const source = await server((request, response) => {
      if (
        request.headers['if-none-match'] !== undefined ||
        request.headers['if-modified-since'] !== undefined
      ) {
        response.writeHead(304, { etag: 'W/"v1"' });
        response.end();
        return;
      }

      response.writeHead(200, { etag: 'W/"v1"', 'content-type': 'application/json' });
      response.end('{"ok":true}');
    });

    try {
      const cache = cacheWithEntry();
      const config = conditional(source.url, {
        async request({ http, paced }) {
          await paced(({ signal }) => http.get('detail', { signal }).json());

          return http.get('guide').json();
        },
      });

      // Twice: the first stores what a second would ask with.
      await grab([config], { cache, now: NOW });
      const second = await grab([config], { cache, now: NOW });

      // The guide was asked conditionally, and kept; its detail never was.
      const details = source.asked.filter((request) => request.url === '/detail');

      expect(details).toHaveLength(2);
      expect(details.map((request) => request.headers['if-none-match'])).toEqual([
        undefined,
        undefined,
      ]);
      expect(details.map((request) => request.headers['if-modified-since'])).toEqual([
        undefined,
        undefined,
      ]);
      expect(second.unchanged).toBe(1);
    } finally {
      await source.close();
    }
  });

  it('leaves the entry and its grabbedAt exactly as they were', async () => {
    const source = await server((request, response) => {
      response.writeHead(304, { etag: 'W/"v1"' });
      response.end();
    });

    try {
      const grabbedAt = '2026-07-16T09:00:00.000Z';
      const cache = cacheWithEntry(grabbedAt);

      cache.seedState('example.com', 'validators', [
        ['url', { etag: 'W/"v1"', seenAt: grabbedAt, lastDay: TODAY }],
      ]);

      const summary = await grab([conditional(source.url)], { cache, now: NOW });

      expect(summary.unchanged).toBe(1);
      // Untouched: the same programmes, and the same grabbedAt, so it ages as it
      // was already ageing and the next run asks the same cheap question.
      expect(
        cache.get({ site: 'example.com', channelId: 'one.example', day: TODAY }),
      ).toMatchObject({ meta: { grabbedAt, programmeCount: 3 } });
    } finally {
      await source.close();
    }
  });

  it('sends nothing when a channel-day it covers has nothing cached', async () => {
    const source = await server((request, response) => {
      response.writeHead(200, { etag: 'W/"v1"', 'content-type': 'application/json' });
      response.end('{}');
    });

    try {
      // Two days in one request, one of them never grabbed: a 304 would leave a
      // hole in the guide, so it goes out unconditionally.
      const cache = cacheWithEntry();

      cache.seedState('example.com', 'validators', [
        [`${source.url}guide`, { etag: 'W/"v1"', seenAt: NOW.toISOString(), lastDay: TOMORROW }],
      ]);

      const spanning: SiteConfig<unknown, DaysBatching> = {
        site: 'example.com',
        channels: [channel('one.example')],
        days: 2,
        batching: { mode: 'days' },
        conditionalGet: true,
        staleness: { maxAgeDays: 7 },
        ky: { prefix: source.url, retry: 0 },
        async request({ http }) {
          return http.get('guide').json();
        },
        parseDay: ({ day }) => [programme(`${day}T06:00:00.000Z`)],
      };

      await grab([spanning], { cache, now: NOW });

      expect(source.asked[0]!.headers['if-none-match']).toBeUndefined();
      expect(source.asked[0]!.headers['if-modified-since']).toBeUndefined();
    } finally {
      await source.close();
    }
  });

  it('sends nothing for an entry already past maxAgeDays', async () => {
    const source = await server((request, response) => {
      response.writeHead(200, { etag: 'W/"v1"', 'content-type': 'application/json' });
      response.end('{}');
    });

    try {
      // Eight days old under a seven-day policy: it is stale on age, and a source
      // with a lying Last-Modified must not be able to keep it for ever.
      const cache = cacheWithEntry(new Date(NOW.getTime() - 8 * 86_400_000).toISOString());

      await grab([conditional(source.url)], { cache, now: NOW });

      expect(source.asked[0]!.headers['if-modified-since']).toBeUndefined();
    } finally {
      await source.close();
    }
  });

  it('sends nothing under --refresh, however fresh the entry', async () => {
    const source = await server((request, response) => {
      response.writeHead(200, { etag: 'W/"v1"', 'content-type': 'application/json' });
      response.end('{}');
    });

    try {
      const cache = cacheWithEntry();

      await grab([conditional(source.url)], {
        cache,
        now: NOW,
        staleness: { refetchAll: true },
      });

      // Asking the source is what the flag means.
      expect(source.asked[0]!.headers['if-none-match']).toBeUndefined();
      expect(source.asked[0]!.headers['if-modified-since']).toBeUndefined();
    } finally {
      await source.close();
    }
  });

  it("asks with the entry's own grabbedAt when nothing is stored about the url", async () => {
    const source = await server((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });

    try {
      const grabbedAt = '2026-07-16T09:00:00.000Z';

      await grab([conditional(source.url)], { cache: cacheWithEntry(grabbedAt), now: NOW });

      // No ETag was ever offered, but the entries themselves say when they were
      // known to be right — which is a fair thing to ask "changed since?" with.
      expect(source.asked[0]!.headers['if-modified-since']).toBe(new Date(grabbedAt).toUTCString());
    } finally {
      await source.close();
    }
  });

  it('keeps asking conditionally through a run of 304s', async () => {
    const source = await server((request, response) => {
      if (request.headers['if-none-match'] === 'W/"v1"') {
        response.writeHead(304);
        response.end();
        return;
      }

      response.writeHead(200, { etag: 'W/"v1"', 'content-type': 'application/json' });
      response.end('{}');
    });

    try {
      const cache = new MemoryCache();
      const config = conditional(source.url);

      await grab([config], { cache, now: NOW });

      // Three runs of 304s. A url that is never modified only ever gets them, so
      // if a 304 did not touch what is stored, the record would age out of the
      // window and earn a full download for a document nothing changed in.
      for (let run = 0; run < 3; run++) {
        const summary = await grab([config], { cache, now: NOW });

        expect(summary.unchanged).toBe(1);
      }

      expect(source.asked.slice(1).every((request) => request.headers['if-none-match'])).toBe(true);
      expect(source.asked).toHaveLength(4);
    } finally {
      await source.close();
    }
  });

  it('forgets a validator whose download did not finish', async () => {
    let version = 'W/"v1"';
    const heard = Promise.withResolvers<void>();
    const source = await server((request, response) => {
      response.writeHead(200, { etag: version, 'content-type': 'application/json' });

      if (version === 'W/"v1"') {
        response.end('{"ok":true}');
        return;
      }

      // Headers and an ETag arrive — so the hook remembers v2 — and then the
      // body stops half way.
      response.write('{"ok":');
      void heard.promise.then(() => response.destroy());
    });

    try {
      const cache = new MemoryCache();
      const config = conditional(source.url, {
        async request({ http }) {
          const response = await http.get('guide');

          if (response.headers.get('etag') === 'W/"v2"') {
            heard.resolve();
          }

          return response.json();
        },
      });

      await grab([config], { cache, now: NOW });
      expect(cache.state.get('example.com|validators')?.data).toMatchObject([
        [expect.any(String), { etag: 'W/"v1"' }],
      ]);

      // The entries still hold what v1 said, because v2 never arrived in full.
      // Remembering v2 would earn a 304 next run and keep v1's programmes for
      // ever under a name that says they are v2's.
      version = 'W/"v2"';
      const summary = await grab([config], { cache, now: NOW });

      expect(summary.failed).toBe(1);
      expect(cache.state.get('example.com|validators')?.data).toEqual([]);
    } finally {
      await source.close();
    }
  });

  describe('after one channel-day of an answer failed by itself', () => {
    /** Whether the run is the one it fails in. */
    let broken = false;

    /** A site whose one document covers its window, read by a stream. */
    function streaming(url: string): StreamSiteConfig {
      return {
        site: 'example.com',
        channels: [channel('one.example')],
        days: 1,
        conditionalGet: true,
        ky: { prefix: url, retry: 0 },
        async *stream({ channelDays, http }) {
          await http.get('guide').json();

          for (const { channel: ch, day } of channelDays) {
            yield { channel: ch, day, programmes: [programme(`${day}T06:00:00.000Z`)] };
          }
        },
      };
    }

    it.each<[string, (url: string, cache: MemoryCache) => SiteConfig<unknown> | StreamSiteConfig]>([
      [
        'its parse threw',
        (url) =>
          conditional(url, {
            parseDay({ day }) {
              if (broken) {
                throw new Error('cannot be read');
              }

              return [programme(`${day}T06:00:00.000Z`)];
            },
          }),
      ],
      [
        'the stream yielded an error for it',
        (url) => ({
          ...streaming(url),
          async *stream(ctx) {
            for await (const emission of streaming(url).stream(ctx)) {
              const { channel: ch, day } = emission;

              yield broken ? { channel: ch, day, error: new Error('cannot be read') } : emission;
            }
          },
        }),
      ],
      [
        'what the stream yielded for it could not be written',
        (url, cache) => {
          const write = cache.write.bind(cache);

          vi.spyOn(cache, 'write').mockImplementation(async (...entry) => {
            if (broken) {
              throw new Error('disk full');
            }

            return write(...entry);
          });

          return streaming(url);
        },
      ],
    ])('asks for it outright, not whether it has changed: %s', async (_how, siteOf) => {
      let etag = 'W/"v1"';
      const source = await server((request, response) => {
        const held = request.headers['if-none-match'] === etag;

        response.writeHead(held ? 304 : 200, { etag, 'content-type': 'application/json' });
        response.end(held ? undefined : '{}');
      });

      try {
        const cache = new MemoryCache();
        const config = siteOf(source.url, cache);

        broken = false;
        await grab([config], { cache, now: NOW });

        etag = 'W/"v2"';
        broken = true;
        expect(await grab([config], { cache, now: NOW })).toMatchObject({ failed: 1 });

        // What is cached is v1's still. Told that v2 has not changed since, it
        // would be kept until the source had a v3.
        broken = false;
        expect(await grab([config], { cache, now: NOW })).toMatchObject({
          fetched: 1,
          unchanged: 0,
        });
        // And v2, once it is cached, is asked about as any other.
        expect(await grab([config], { cache, now: NOW })).toMatchObject({ unchanged: 1 });
      } finally {
        await source.close();
      }
    });
  });

  it('is off unless the site asks, and adds no headers when it has not', async () => {
    const source = await server((request, response) => {
      response.writeHead(200, { etag: 'W/"v1"', 'content-type': 'application/json' });
      response.end('{}');
    });

    try {
      const cache = cacheWithEntry();
      const config = conditional(source.url, { conditionalGet: false });

      await grab([config], { cache, now: NOW });
      await grab([config], { cache, now: NOW });

      expect(source.asked.every((request) => !request.headers['if-none-match'])).toBe(true);
      expect(source.asked.every((request) => !request.headers['if-modified-since'])).toBe(true);
      // Nothing remembered either: the group is never even read.
      expect(cache.state.get('example.com|validators')).toBeUndefined();
    } finally {
      await source.close();
    }
  });

  it('never revalidates a request made from inside parseDay', async () => {
    const source = await server((request, response) => {
      response.writeHead(200, { etag: 'W/"v1"', 'content-type': 'application/json' });
      response.end('{}');
    });

    try {
      const cache = cacheWithEntry();

      cache.seedState('example.com', 'validators', [
        [`${source.url}detail`, { etag: 'W/"d1"', seenAt: NOW.toISOString(), lastDay: TODAY }],
      ]);

      await grab(
        [
          conditional(source.url, {
            async parseDay({ http, paced, day }) {
              await paced(({ signal }) =>
                http.get('detail', { ...(signal ? { signal } : {}) }).json(),
              );

              return [programme(`${day}T06:00:00.000Z`)];
            },
          }),
        ],
        { cache, now: NOW },
      );

      // A 304 on a detail page could not mean "keep this channel-day" — the
      // channel-day itself was just refetched — so the store never reaches it.
      const detail = source.asked.find((request) => request.url === '/detail');

      expect(detail).toBeDefined();
      expect(detail!.headers['if-none-match']).toBeUndefined();
    } finally {
      await source.close();
    }
  });

  it('never revalidates a parse’s request that waited behind another request’s calls', async () => {
    // Started by the queue as one of the other request's calls ends — in that
    // call's context, were p-queue not to run each task in its own `add`'s.
    const source = await server((request, response) => {
      const answer = (): void => {
        response.writeHead(200, { etag: 'W/"v1"', 'content-type': 'application/json' });
        response.end('{}');
      };

      if (request.url!.startsWith('/guide/two')) {
        setTimeout(answer, 150);
      } else {
        answer();
      }
    });

    try {
      const cache = cacheWithEntry();

      cache.seed(
        { site: 'example.com', channelId: 'two.example', day: TODAY },
        { grabbedAt: NOW.toISOString(), programmeCount: 1 },
        [programme(`${TODAY}T20:00:00.000Z`, 'two.example')],
      );
      cache.seedState('example.com', 'validators', [
        [`${source.url}detail`, { etag: 'W/"d1"', seenAt: NOW.toISOString(), lastDay: TODAY }],
      ]);

      await grab(
        [
          conditional(source.url, {
            channels: [channel('one'), channel('two')].map((one) => ({
              ...one,
              xmltvId: `${one.xmltvId}.example`,
            })),
            concurrency: 2,
            async request({ channel: asked, http }) {
              return asked.xmltvId === 'one.example'
                ? http.get('guide/one').json()
                : Promise.all([http.get('guide/two/a').json(), http.get('guide/two/b').json()]);
            },
            async parseDay({ channel: parsed, http, paced, day }) {
              if (parsed.xmltvId === 'one.example') {
                await paced(({ signal }) =>
                  http.get('detail', { ...(signal ? { signal } : {}) }).json(),
                );
              }

              return [programme(`${day}T06:00:00.000Z`, parsed.xmltvId)];
            },
          }),
        ],
        { cache, now: NOW },
      );

      const order = source.asked.map((request) => request.url);
      const detail = source.asked.find((request) => request.url === '/detail');

      // Asked once both of the other request's calls were under way.
      expect(order.indexOf('/detail')).toBeGreaterThan(order.indexOf('/guide/two/b'));
      expect(detail!.headers['if-none-match']).toBeUndefined();
    } finally {
      await source.close();
    }
  });

  it('lets one request opt out while the site is asking on the rest', async () => {
    const source = await server((request, response) => {
      response.writeHead(200, {
        etag: `W/"${request.url}"`,
        'content-type': 'application/json',
      });
      response.end('{}');
    });

    try {
      const cache = cacheWithEntry();

      cache.seedState('example.com', 'validators', [
        [`${source.url}guide`, { etag: 'W/"v1"', seenAt: NOW.toISOString(), lastDay: TODAY }],
      ]);

      await grab(
        [
          conditional(source.url, {
            async request({ http }) {
              const index = await http.get('guide').json();

              // A page after the first: a 304 on one of these says nothing
              // about the channel-day, which is what the flag denies.
              await http.get('page/2', { context: { revalidate: false } }).json();

              return index;
            },
          }),
        ],
        { cache, now: NOW },
      );

      const [index, page] = source.asked;

      expect(index!.headers['if-none-match']).toBe('W/"v1"');
      expect(page!.headers['if-none-match']).toBeUndefined();

      // And nothing was remembered about the page either. The opt-out used to be
      // honoured on the way out and ignored on the way back, so a paginated
      // site's page urls filled the group it was told to stay out of — and
      // evicted, under MAX_VALIDATORS, the one validator worth keeping.
      const stored = (await cache.getState('example.com', 'validators'))?.data as [
        string,
        unknown,
      ][];

      expect(stored.map(([url]) => url)).toEqual([`${source.url}guide`]);
    } finally {
      await source.close();
    }
  });
});

describe('a stream that says nothing has changed', () => {
  function site(
    stream: StreamSiteConfig['stream'],
    overrides: Partial<StreamSiteConfig> = {},
  ): StreamSiteConfig {
    return {
      site: 'stream.example',
      channels: [channel('a'), channel('b')],
      days: 1,
      stream,
      ...overrides,
    };
  }

  /** A cache holding an entry for each of the site's channel-days. */
  function cacheWithBoth(): MemoryCache {
    const cache = new MemoryCache();

    for (const channelId of ['a', 'b']) {
      cache.seed(
        { site: 'stream.example', channelId, day: TODAY },
        { grabbedAt: '2026-07-16T09:00:00.000Z', programmeCount: 2 },
        [programme(`${TODAY}T20:00:00.000Z`, channelId)],
      );
    }

    return cache;
  }

  it('keeps a channel-day it says is unchanged, and writes nothing', async () => {
    const cache = cacheWithBoth();
    const summary = await grab(
      [
        site(async function* ({ channelDays }) {
          for (const { channel: ch, day } of channelDays) {
            yield { channel: ch, day, unchanged: true };
          }
        }),
      ],
      { cache, now: NOW },
    );

    expect(summary.unchanged).toBe(2);
    expect(summary.fetched).toBe(0);
    expect(summary.empty).toBe(0);
    expect(summary.failed).toBe(0);
    // Untouched, grabbedAt and all — so it ages as it was already ageing.
    expect(cache.get({ site: 'stream.example', channelId: 'a', day: TODAY })?.meta).toEqual({
      grabbedAt: '2026-07-16T09:00:00.000Z',
      programmeCount: 2,
    });
  });

  it('fails a channel-day it yields an error for alone, keeping what is cached for it', async () => {
    const cache = cacheWithBoth();
    const events: EpgEvent[] = [];
    const summary = await grab(
      [
        site(async function* ({ channelDays }) {
          const [first, second] = channelDays;

          yield { channel: first!.channel, day: first!.day, error: new Error('no listing for a') };
          yield {
            channel: second!.channel,
            day: second!.day,
            programmes: [programme(`${TODAY}T06:00:00.000Z`, second!.channel.siteId)],
          };
        }),
      ],
      { cache, now: NOW, reporter: (event) => events.push(event) },
    );

    expect(summary.failed).toBe(1);
    expect(summary.fetched).toBe(1);
    // That channel-day's own failure, not the pass's: no request:failed.
    expect(events.filter((event) => event.type === 'request:failed')).toEqual([]);
    expect(
      events.flatMap((event) =>
        event.type === 'entry:failed'
          ? [[event.channelId, event.day, errorMessage(event.error)]]
          : [],
      ),
    ).toEqual([['a', TODAY, 'no listing for a']]);
    // Untouched, as a channel-day whose parse throws is.
    expect(cache.get({ site: 'stream.example', channelId: 'a', day: TODAY })?.meta).toEqual({
      grabbedAt: '2026-07-16T09:00:00.000Z',
      programmeCount: 2,
    });
  });

  it('fails a channel-day it yields an error for after writing it, keeping what it wrote', async () => {
    const cache = cacheWithBoth();
    const events: EpgEvent[] = [];
    const summary = await grab(
      [
        site(async function* ({ channelDays }) {
          const [first] = channelDays;

          // A document not grouped by channel, whose second part for `a` breaks.
          yield {
            channel: first!.channel,
            day: first!.day,
            programmes: [programme(`${TODAY}T06:00:00.000Z`, 'a')],
          };
          yield {
            channel: first!.channel,
            day: first!.day,
            error: new Error('second half broken'),
          };
          // And nothing after the error unsays it.
          yield {
            channel: first!.channel,
            day: first!.day,
            programmes: [programme(`${TODAY}T09:00:00.000Z`, 'a')],
          };
        }),
      ],
      { cache, now: NOW, reporter: (event) => events.push(event) },
    );

    expect(summary.failed).toBe(1);
    expect(
      events.flatMap((event) =>
        event.type === 'entry:failed' ? [[event.channelId, errorMessage(event.error)]] : [],
      ),
    ).toEqual([['a', 'second half broken']]);
    // What it wrote before the error stays, as when a stream throws after it.
    expect(
      cache.get({ site: 'stream.example', channelId: 'a', day: TODAY })?.meta.programmeCount,
    ).toBe(1);
  });

  it('fails a channel-day it yields an error for after saying it is unchanged', async () => {
    const cache = cacheWithBoth();
    const summary = await grab(
      [
        site(async function* ({ channelDays }) {
          const [first, second] = channelDays;

          yield { channel: first!.channel, day: first!.day, unchanged: true };
          yield { channel: first!.channel, day: first!.day, error: new Error('it was not') };
          yield { channel: second!.channel, day: second!.day, unchanged: true };
        }),
      ],
      { cache, now: NOW },
    );

    expect(summary.failed).toBe(1);
    expect(summary.unchanged).toBe(1);
    // Untouched, as keeping it would have left it too.
    expect(cache.get({ site: 'stream.example', channelId: 'a', day: TODAY })?.meta).toEqual({
      grabbedAt: '2026-07-16T09:00:00.000Z',
      programmeCount: 2,
    });
  });

  it('mixes kept and written channel-days in one pass', async () => {
    const cache = cacheWithBoth();
    const summary = await grab(
      [
        site(async function* ({ channelDays }) {
          const [first, second] = channelDays;

          yield { channel: first!.channel, day: first!.day, unchanged: true };
          yield {
            channel: second!.channel,
            day: second!.day,
            programmes: [programme(`${TODAY}T06:00:00.000Z`, second!.channel.siteId)],
          };
        }),
      ],
      { cache, now: NOW },
    );

    expect(summary.unchanged).toBe(1);
    expect(summary.fetched).toBe(1);
    expect(
      cache.get({ site: 'stream.example', channelId: 'a', day: TODAY })?.meta.programmeCount,
    ).toBe(2);
    expect(
      cache.get({ site: 'stream.example', channelId: 'b', day: TODAY })?.meta.programmeCount,
    ).toBe(1);
  });

  it('refuses to keep a channel-day with nothing cached', async () => {
    // Nothing seeded: "unchanged" cannot mean anything here, and quietly
    // agreeing would leave a hole in the guide that nothing else would report.
    const cache = new MemoryCache();
    const report = collect();
    const summary = await grab(
      [
        site(async function* ({ channelDays }) {
          for (const { channel: ch, day } of channelDays) {
            yield { channel: ch, day, unchanged: true };
          }
        }),
      ],
      { cache, now: NOW, reporter: report.reporter },
    );

    expect(summary.unchanged).toBe(0);
    expect(summary.failed).toBe(2);
    expect((report.of('entry:failed')[0]!.error as Error).message).toContain(
      'nothing is cached for it',
    );
  });

  it('keeps everything when the whole document is unchanged', async () => {
    const cache = cacheWithBoth();
    const summary = await grab(
      [
        site(
          // eslint-disable-next-line require-yield
          async function* () {
            // What the hooks do on a 304, and what a site may do itself: one
            // throw for a pass that covers the lot.
            throw new UnchangedError('https://example.test/guide.xml');
          },
        ),
      ],
      { cache, now: NOW },
    );

    expect(summary.unchanged).toBe(2);
    expect(summary.failed).toBe(0);
    expect(cache.get({ site: 'stream.example', channelId: 'b', day: TODAY })?.meta).toMatchObject({
      grabbedAt: '2026-07-16T09:00:00.000Z',
    });
  });

  it('keeps what a broken pass had already vouched for', async () => {
    const cache = cacheWithBoth();
    const report = collect();
    const summary = await grab(
      [
        site(async function* ({ channelDays }) {
          yield { channel: channelDays[0]!.channel, day: channelDays[0]!.day, unchanged: true };

          throw new Error('the connection went away');
        }),
      ],
      { cache, now: NOW, reporter: report.reporter },
    );

    // The one it vouched for is still cached and still counted; the one it never
    // reached is short rather than empty.
    expect(summary.unchanged).toBe(1);
    expect(summary.failed).toBe(1);
    // One channel-day lost, of a request that covered both — which is what
    // `entries` says and the span it names does not.
    expect(report.failures).toEqual([
      expect.objectContaining({ type: 'request:failed', entries: 1 }),
    ]);
    expect(
      cache.get({ site: 'stream.example', channelId: 'b', day: TODAY })?.programmes,
    ).toHaveLength(1);
  });
});

describe('what a site remembers between runs', () => {
  const LATER = new Date(NOW.getTime() + 3_600_000);
  const UNTIL = NOW.getTime() + 86_400_000;

  /** A site asking for one programme's details through `remember`, saying how often it asked. */
  function detailed(
    asked: string[],
    answer: () => unknown = () => ({ desc: 'Details' }),
    options: Partial<RememberOptions> = {},
  ): SiteConfig<unknown> {
    return makeConfig({
      async parseDay({ day, remember }) {
        const details = await remember(`detail:${day}`, { until: UNTIL, ...options }, () => {
          asked.push(day);

          return answer();
        });

        return [
          {
            ...programme(`${day}T06:00:00.000Z`),
            ...(details === null ? {} : { desc: [{ value: JSON.stringify(details) }] }),
          },
        ];
      },
    });
  }

  it('asks once, and the next run is handed what it kept', async () => {
    const cache = new MemoryCache();
    const asked: string[] = [];

    await grab([detailed(asked)], { cache, now: NOW });
    // Today is fetched again every run, and parsed again with it.
    await grab([detailed(asked)], { cache, now: LATER });

    expect(asked).toEqual([TODAY]);
    expect(
      cache.get({ site: 'example.com', channelId: 'one.example', day: TODAY })?.programmes,
    ).toMatchObject([{ desc: [{ value: '{"desc":"Details"}' }] }]);
  });

  it('keeps it in a group of its own, leaving the site’s state alone', async () => {
    const cache = new MemoryCache();

    await grab([detailed([])], { cache, now: NOW });

    expect(cache.stateWrites).toEqual(['example.com|remembered']);
    expect(cache.state.get('example.com|remembered')?.data).toEqual([
      [`detail:${TODAY}`, { until: UNTIL, value: { desc: 'Details' } }],
    ]);
  });

  it('keeps a failure `miss` matches as null, and asks again after one it does not', async () => {
    const cache = new MemoryCache();
    const asked: string[] = [];
    const missing = Object.assign(new Error('404'), { status: 404 });
    const miss = (error: unknown) => (error as { status?: number }).status === 404;

    await grab([detailed(asked, () => Promise.reject(missing), { miss })], { cache, now: NOW });
    await grab([detailed(asked, () => Promise.reject(missing), { miss })], { cache, now: LATER });

    // Answered "none" once, and remembered as that.
    expect(asked).toEqual([TODAY]);

    const failing = new MemoryCache();
    const tried: string[] = [];
    const down = () => Promise.reject(new Error('the source is down'));

    const first = await grab([detailed(tried, down, { miss })], { cache: failing, now: NOW });
    await grab([detailed(tried, down, { miss })], { cache: failing, now: LATER });

    expect(first.failed).toBe(1);
    expect(tried).toEqual([TODAY, TODAY]);
  });

  it('forgets a value once its until has passed', async () => {
    const cache = new MemoryCache();
    const asked: string[] = [];
    const until = NOW.getTime() + 60_000;

    await grab([detailed(asked, undefined, { until })], { cache, now: NOW });
    await grab([detailed(asked, undefined, { until })], { cache, now: LATER });

    expect(asked).toEqual([TODAY, TODAY]);
  });

  it('drops what has passed from what it stores, though nothing is asked', async () => {
    const cache = new MemoryCache();

    cache.seedState('example.com', 'remembered', [
      ['old', { until: NOW.getTime() - 1, value: 'gone' }],
      ['current', { until: UNTIL, value: 'kept' }],
    ]);

    // A site that no longer remembers anything.
    await grab([makeConfig()], { cache, now: NOW });

    expect(cache.state.get('example.com|remembered')?.data).toEqual([
      ['current', { until: UNTIL, value: 'kept' }],
    ]);
  });

  it('asks once for two asks of one key at the same time', async () => {
    const cache = new MemoryCache();
    let asked = 0;
    const answers: unknown[] = [];

    await grab(
      [
        makeConfig({
          async parseDay({ day, remember }) {
            // A broadcast past midnight is in both days' listings, and both
            // ask about it while the first answer is still on its way.
            const ask = () =>
              remember('shared', { until: UNTIL }, async () => {
                asked++;
                await new Promise((resolve) => setTimeout(resolve, 20));

                return 'once';
              });

            answers.push(...(await Promise.all([ask(), ask()])));

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache, now: NOW },
    );

    expect(asked).toBe(1);
    expect(answers).toEqual(['once', 'once']);
  });

  it('refuses a value JSON would bring back as something else', async () => {
    const cache = new MemoryCache();
    const report = collect();

    await grab([detailed([], () => new Date(NOW))], { cache, now: NOW, reporter: report.reporter });

    expect(errorMessage(report.of('entry:failed')[0]?.error)).toContain(
      'remember("detail:2026-07-17") was answered with an instance of Date at value',
    );
  });

  it('refuses to keep anything without an until', async () => {
    const cache = new MemoryCache();
    const report = collect();

    await grab([detailed([], undefined, { until: undefined as unknown as number })], {
      cache,
      now: NOW,
      reporter: report.reporter,
    });

    expect(errorMessage(report.of('entry:failed')[0]?.error)).toContain(
      'remember("detail:2026-07-17") needs an until',
    );
  });

  it('keeps what it was answered, not what a caller made of it afterwards', async () => {
    // A store that keeps state as JSON, as every real one does.
    const cache = new CacheManager({ driver: new MemoryCacheDriver() });
    const seen: unknown[] = [];
    const site = () =>
      makeConfig({
        async parseDay({ day, remember }) {
          // An answer the site holds on to, and a copy it was handed: changing
          // either afterwards changes neither what is kept nor the next answer.
          const answer = { cast: ['Ann'], year: 2001 };
          const ask = () => remember('details', { until: UNTIL }, () => answer);
          const first = await ask();

          answer.year = 1999;
          first.cast.push('changed by the parse');
          seen.push(await ask());

          return [programme(`${day}T06:00:00.000Z`)];
        },
      });

    await grab([site()], { cache, now: NOW });
    await grab([site()], { cache, now: LATER });

    expect(seen).toEqual([
      { cast: ['Ann'], year: 2001 },
      { cast: ['Ann'], year: 2001 },
    ]);
  });

  it('reads nothing kept by an earlier run under --refresh, and still keeps', async () => {
    const cache = new MemoryCache();
    const asked: string[] = [];
    const site = () =>
      makeConfig({
        async parseDay({ day, remember }) {
          for (const _ of [1, 2]) {
            await remember('details', { until: UNTIL }, () => {
              asked.push(day);

              return 'fresh';
            });
          }

          return [programme(`${day}T06:00:00.000Z`)];
        },
      });

    await grab([site()], { cache, now: NOW });
    await grab([site()], { cache, now: LATER, staleness: { refetchAll: true } });

    // Asked again under --refresh, once: what this run asked it may read.
    expect(asked).toEqual([TODAY, TODAY]);
  });

  it('hands a kept "none" only to an ask that takes a failure for one', async () => {
    const cache = new MemoryCache();
    const missing = Object.assign(new Error('404'), { status: 404 });
    const miss = (error: unknown) => (error as { status?: number }).status === 404;
    let asked = 0;
    const answers: unknown[] = [];

    await grab(
      [
        makeConfig({
          async parseDay({ day, remember }) {
            const task = () => {
              asked++;

              return Promise.reject(missing);
            };

            // Both at once: the second joins the first, and reads its failure
            // with its own options.
            const both = await Promise.allSettled([
              remember('details', { until: UNTIL, miss }, task),
              remember('details', { until: UNTIL }, task),
            ]);

            answers.push(...both.map((one) => (one.status === 'fulfilled' ? one.value : 'thrown')));
            // And after: kept as "none", which this ask does not take for an answer.
            answers.push(await remember('details', { until: UNTIL }, () => 'its own'));

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache, now: NOW },
    );

    expect(answers).toEqual([null, 'thrown', 'its own']);
    expect(asked).toBe(1);
  });

  it('keeps a value whose until has already passed for this run only, and says so', async () => {
    const cache = new MemoryCache();
    const report = collect();
    let asked = 0;

    await grab(
      [
        makeConfig({
          async parseDay({ day, remember }) {
            for (const key of ['one', 'one', 'two']) {
              // In seconds, where milliseconds were meant.
              await remember(key, { until: UNTIL / 1000 }, () => ++asked);
            }

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache, now: NOW, reporter: report.reporter },
    );

    expect(asked).toBe(2);
    expect(cache.stateWrites).toEqual([]);
    expect(
      report.of('site:warning').filter(({ message }) => message.includes('already past')),
    ).toHaveLength(1);
  });

  it.each([
    ['a Date', new Date(UNTIL)],
    ['an XmltvDate, as a context’s `at` gives one', XmltvDate.from(new Date(UNTIL))],
  ])('takes an until given as %s', async (_form, until) => {
    const cache = new MemoryCache();

    await grab([detailed([], undefined, { until })], { cache, now: NOW });

    expect(cache.state.get('example.com|remembered')?.data).toEqual([
      [`detail:${TODAY}`, { until: UNTIL, value: { desc: 'Details' } }],
    ]);
  });

  it('names the site and the key when the options are not ones', async () => {
    const cache = new MemoryCache();
    const report = collect();

    await grab(
      [
        makeConfig({
          channels: [channel('one.example'), channel('two.example')],
          async parseDay({ channel: { xmltvId }, day, remember }) {
            await (xmltvId === 'one.example'
              ? remember('a', { until: '2026-07-18' as unknown as number }, () => 1)
              : (
                  remember as (key: string, options: unknown, task: () => number) => Promise<number>
                )('b', undefined, () => 1));

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache, now: NOW, reporter: report.reporter },
    );

    expect(report.of('entry:failed').map(({ error }) => errorMessage(error))).toEqual([
      'Site "example.com": remember("a") needs an until, an XmltvDate, a Date or epoch milliseconds (got "2026-07-18")',
      'Site "example.com": remember("b") needs an until, an XmltvDate, a Date or epoch milliseconds (got none)',
    ]);
  });

  it('asks again after a read of what it kept failed, and finishes the run', async () => {
    const cache = new MemoryCache();
    const report = collect();
    const read = cache.getState.bind(cache);
    let failures = 1;

    cache.getState = async (site, key) => {
      if (key === 'remembered' && failures-- > 0) {
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      }

      return read(site, key);
    };

    const summary = await grab(
      [
        makeConfig({
          channels: [channel('one.example'), channel('two.example')],
          async parseDay({ day, remember }) {
            await remember('details', { until: UNTIL }, () => 'answer');

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache, now: NOW, reporter: report.reporter, localConcurrency: 1 },
    );

    // The first channel-day met the failed read; the second asked again.
    expect(summary).toMatchObject({ fetched: 1, failed: 1, sitesFailed: 0 });
    expect(report.of('site:done')).toHaveLength(1);
    expect(report.of('site:failed')).toHaveLength(0);
  });

  it('lets a parse waiting on another parse’s ask give up its slot meanwhile', async () => {
    // One local slot, and one request covering two days whose listings both
    // name a broadcast past midnight: the second day's parse waits on the
    // first's ask, whose detail request needs the slot back to finish.
    const cache = new MemoryCache();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    let asked = 0;

    try {
      const summary = await grab(
        [
          makeDaysConfig({
            days: 2,
            async parseDay({ day, remember, paced }) {
              await remember('past midnight', { until: UNTIL }, () =>
                paced(async () => {
                  asked++;
                  await new Promise((resolve) => setTimeout(resolve, 20));

                  return 'details';
                }),
              );

              return [programme(`${day}T06:00:00.000Z`)];
            },
          }),
        ],
        { cache, now: NOW, localConcurrency: 1, signal: controller.signal },
      );

      expect(controller.signal.aborted).toBe(false);
      expect(summary.fetched).toBe(2);
      expect(asked).toBe(1);
    } finally {
      clearTimeout(timer);
    }
  });

  it('types an answer as possibly null only where a failure may be one', () => {
    // Typechecked, never run: what each way of asking is promised.
    const typed = (remember: Remember, held: RememberOptions) => {
      expectTypeOf(remember('k', { until: 1 }, () => 1)).toEqualTypeOf<Promise<number>>();
      expectTypeOf(remember('k', { until: 1, miss: () => true }, () => 1)).toEqualTypeOf<
        Promise<number | null>
      >();
      expectTypeOf(remember('k', held, () => 1)).toEqualTypeOf<Promise<number | null>>();
    };

    expect(typed).toBeTypeOf('function');
  });

  it('is there for a request too', async () => {
    const cache = new MemoryCache();
    const asked: string[] = [];
    const site = () =>
      makeConfig({
        async request({ day, remember }) {
          return remember(`token:${day}`, { until: UNTIL }, () => {
            asked.push(day);

            return 'token';
          });
        },
      });

    await grab([site()], { cache, now: NOW });
    await grab([site()], { cache, now: LATER });

    expect(asked).toEqual([TODAY]);
  });
});

describe('what a run reports', () => {
  const types = (events: EpgEvent[]): string[] => events.map((event) => event.type);

  it('says what a site is about to do before it does it', async () => {
    const report = collect();
    const { events, reporter } = report;
    const config = makeConfig({
      channels: [channel('one.example'), channel('two.example')],
      days: 2,
      async request() {
        return {};
      },
    });

    await grab([config], { cache: new MemoryCache(), now: NOW, reporter });

    // The planner has already run, so the numbers are what will actually happen
    // rather than what was asked for — which is what a progress line needs.
    expect(events.find((event) => event.type === 'site:started')).toEqual({
      type: 'site:started',
      site: 'example.com',
      channels: 2,
      days: 2,
      entries: 4,
      requests: 4,
      level: 'info',
      phase: 'grab',
    });
    expect(types(events).indexOf('site:started')).toBeLessThan(
      types(events).indexOf('entry:fetched'),
    );
  });

  it('counts each site on its own, and the run as a whole', async () => {
    const report = collect();
    const { events, reporter } = report;
    const good = makeConfig({
      site: 'good.example',
      async request() {
        return {};
      },
    });
    const bad = makeConfig({
      site: 'bad.example',
      async request() {
        throw new Error('down');
      },
    });

    const summary = await grab([good, bad], { cache: new MemoryCache(), now: NOW, reporter });

    // A run's total says nothing about which of six sources was the one that
    // failed; a per-site count is the only thing that does.
    expect(events.filter((event) => event.type === 'site:done')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ site: 'good.example', fetched: 1, failed: 0 }),
        expect.objectContaining({ site: 'bad.example', fetched: 0, failed: 1 }),
      ]),
    );
    expect(events.at(-1)).toMatchObject({
      type: 'grab:done',
      fetched: 1,
      failed: 1,
      level: 'info',
    });
    expect(summary.failed).toBe(1);
  });

  it('says a failed request once, however many channel-days it took down', async () => {
    const report = collect();
    const { events, reporter } = report;
    const config: SiteConfig<unknown, ChannelsDaysBatching> = {
      site: 'example.com',
      channels: [channel('one.example'), channel('two.example')],
      batching: { mode: 'both' },
      async request() {
        throw new Error('the whole thing');
      },
      parseDay() {
        return [];
      },
    };

    const summary = await grab([config], { cache: new MemoryCache(), now: NOW, days: 3, reporter });

    // Six channel-days lost, one event about it — which is the difference
    // between one line and six thousand for a site that is down.
    expect(summary.failed).toBe(6);
    expect(events.filter((event) => event.type === 'entry:failed')).toEqual([]);
    expect(events.filter((event) => event.type === 'request:failed')).toEqual([
      expect.objectContaining({
        type: 'request:failed',
        site: 'example.com',
        channels: ['one.example', 'two.example'],
        entries: 6,
        level: 'error',
      }),
    ]);
  });

  it('does not lose programmes when one channel-day is said twice at once', async () => {
    // Append-on-repeat is a read-modify-write, and `localWork` runs sixteen
    // tasks at once — so two emissions of one channel-day landing together used
    // to have the second read before the first's write landed, and overwrite
    // it. A store whose writes take a turn is what a real one does.
    const cache = new MemoryCache();
    const slow = cache.write.bind(cache);

    cache.write = async (key, programmes, meta) => {
      await new Promise((resolve) => setTimeout(resolve, 5));

      return slow(key, programmes, meta);
    };

    const report = collect();
    const site: StreamSiteConfig = {
      site: 'stream.example',
      channels: [channel('a')],
      days: 1,
      async *stream({ channelDays }) {
        const { channel: ch, day } = channelDays[0]!;

        yield { channel: ch, day, programmes: [programme(`${TODAY}T06:00:00.000Z`)] };
        yield { channel: ch, day, programmes: [programme(`${TODAY}T07:00:00.000Z`)] };
      },
    };

    const summary = await grab([site], { cache, now: NOW, reporter: report.reporter });

    expect(summary.failed).toBe(0);
    // Both, in order — and counted as one channel-day however often it was said.
    expect(
      cache.get({ site: 'stream.example', channelId: 'a', day: TODAY })?.programmes,
    ).toHaveLength(2);
    expect(summary.fetched).toBe(1);
    expect(report.of('entry:appended')).toEqual([
      expect.objectContaining({ channelId: 'a', day: TODAY, added: 1, total: 2 }),
    ]);
  });

  it('lets go of its pacing timer when the channel list is what failed', async () => {
    // A 429 sets a hold with a `setTimeout` that is deliberately *not* unref'd,
    // so a site that is never disposed holds the process open for the rest of
    // it. The channel list is a network call like any other, and it used to sit
    // outside the `try` that disposes.
    const server = createServer((_request, response) => {
      response.writeHead(429, { 'retry-after': '30' });
      response.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    // Watched rather than counted. `process.getActiveResourcesInfo()` was the
    // obvious way and the wrong one — it is process-wide, and this test makes
    // real HTTP calls, so Node's own client and server timers came and went
    // between the two readings and failed it about one run in ten under load.
    // `vi.getTimerCount()` has the same trouble for the same reason.
    //
    // A hold is identified by its duration, which is the one thing no other
    // timer here shares: `ky`'s own default timeout is ten seconds, this is
    // thirty. So: was one set, and does it hold the process.
    const HOLD_MS = 30_000;
    const set = vi.spyOn(globalThis, 'setTimeout');

    try {
      const report = collect();
      const config = makeConfig({
        backoff: { fallbackMs: 30_000, maxMs: 30_000 },
        async channels({ http }) {
          await http.get(`http://127.0.0.1:${port}/channels`, { retry: 0 }).json();

          return [channel('one.example')];
        },
      });

      const summary = await grab([config], {
        cache: new MemoryCache(),
        now: NOW,
        reporter: report.reporter,
      });

      // A hold really was set — otherwise this test proves nothing — and
      // nothing is left counting down towards its release. Measured outside a
      // test runner, the leak held the process open for the whole
      // `Retry-After`: 20,039ms to exit against 45ms.
      expect(report.of('pacing:held')).toEqual([
        expect.objectContaining({ site: 'example.com', status: 429 }),
      ]);
      const holds = set.mock.calls
        .map((call, index) => ({ ms: call[1], handle: set.mock.results[index]?.value }))
        .filter((call) => call.ms === HOLD_MS);

      // One was set — without this the test would pass by holding nothing —
      // and it holds the process no longer: still counting down, so it lets go
      // of whatever waits behind it, but kept alive by nothing.
      expect(holds).toHaveLength(1);
      expect((holds[0]!.handle as NodeJS.Timeout).hasRef()).toBe(false);
      expect(summary).toMatchObject({ failed: 0, sitesFailed: 1 });
      expect(report.of('site:failed')).toHaveLength(1);
      expect(report.of('site:done')).toEqual([
        expect.objectContaining({ site: 'example.com', fetched: 0, failed: 0, sitesFailed: 1 }),
      ]);
    } finally {
      set.mockRestore();
      server.close();
    }
  });

  it('says what a request cost, timed from inside its slot', async () => {
    const report = collect();
    const config = makeConfig({
      // Paced to one request per 40ms, so a naive timing would report the wait
      // for the slot as the request's own.
      rateLimit: { requests: 1, perMs: 40 },
      channels: [channel('one.example'), channel('two.example')],
      async request() {
        return {};
      },
    });

    await grab([config], { cache: new MemoryCache(), now: NOW, reporter: report.reporter });

    const timed = report.of('request:done');

    expect(timed).toHaveLength(2);
    expect(report.of('request:started')).toHaveLength(2);
    // Nothing here waits, so both are near-instant — the point being that the
    // second one is not charged for the window it sat out.
    for (const event of timed) {
      expect(event.ms).toBeLessThan(30);
    }
  });

  it('lets any site say something, not only one that streams', async () => {
    const report = collect();
    const { events, reporter } = report;
    const config = makeConfig({
      async request({ log, warn }) {
        log('asked the index');
        warn('the source renamed a channel');

        return {};
      },
      parseDay({ log }) {
        log('parsed it');

        return [];
      },
    });

    await grab([config], { cache: new MemoryCache(), now: NOW, reporter });

    // `parseDay` had no way at all to speak before this, and no `console` to
    // reach for either — there is not one in the package.
    expect(events.filter((event) => event.type === 'site:note')).toEqual([
      expect.objectContaining({ message: 'asked the index', level: 'info' }),
      expect.objectContaining({ message: 'parsed it', level: 'info' }),
    ]);
    expect(events.filter((event) => event.type === 'site:warning')).toEqual([
      expect.objectContaining({ message: 'the source renamed a channel', level: 'warn' }),
    ]);
  });
});

describe('what a run makes of what its reporter does not want', () => {
  it('asks once it is under way, so what listens from as it is started is heard', async () => {
    const events = new EventEmitter<EpgEventMap>();
    let fetched = 0;
    const running = grab([makeConfig()], {
      cache: new MemoryCache(),
      now: NOW,
      reporter: emitterReporter(events),
    });

    events.on('entry:fetched', () => {
      fetched++;
    });
    await running;

    expect(fetched).toBe(1);
  });

  it('makes none of it, of a site that requests or one that streams', async () => {
    const unwanted = new Set<EpgEvent['type']>([
      'site:note',
      'request:started',
      'request:done',
      'entry:fetched',
      'entry:appended',
      'entry:cached',
      'pacing:rateLimit',
    ]);
    const said = makeConfig({
      // Two days, one request a window: its second waits on its rateLimit.
      days: 2,
      rateLimit: { requests: 1, perMs: 250 },
      // Its days from the cache, the second time.
      staleness: { alwaysRefetchDays: 0 },
      parseDay({ day, log }) {
        log('parsed it');

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });
    // A document not grouped by channel: its one channel-day said twice.
    const streamed: StreamSiteConfig = {
      site: 'stream.example',
      channels: [channel('a')],
      days: 1,
      async *stream({ channels, days }) {
        for (const at of ['06', '09']) {
          yield {
            channel: channels[0]!,
            day: days[0]!,
            programmes: [programme(`${days[0]}T${at}:00:00.000Z`, 'site-a')],
          };
        }
      },
    };
    /** The kinds two runs make, the second from the cache, for a reporter wanting what `wants` does. */
    const kinds = async (wants?: (type: EpgEvent['type']) => boolean): Promise<Set<string>> => {
      const heard = new Set<string>();
      const reporter = Object.assign(
        (event: EpgEvent) => void heard.add(event.type),
        wants === undefined ? {} : { wants },
      );
      const cache = new MemoryCache();

      await grab([said, streamed], { cache, now: NOW, reporter });
      await grab([said], { cache, now: NOW, reporter });

      return heard;
    };

    // Each of them made, where it is wanted.
    const all = await kinds();

    expect([...unwanted].filter((type) => !all.has(type))).toEqual([]);

    // And none of them where it is not — each left out on its own, so that the
    // kind a run asks about and the kind it then makes cannot part unseen.
    await Promise.all(
      [...unwanted].map(async (type) => {
        const some = await kinds((kind) => kind !== type);

        expect(some.has(type), type).toBe(false);
        expect(some).toContain('site:done');
      }),
    );
  });
});

describe('a request that asks for one of its own', () => {
  const UNTIL = NOW.getTime() + 86_400_000;
  /** A moment's wait, so what overlaps can be seen to. */
  const moment = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  it('sends it through the site’s queue, waiting on nothing that waits on it', async () => {
    const report = collect();

    // At the default concurrency of 1: a call of its own, then one it asks for.
    const summary = await grab(
      [
        makeConfig({
          async request({ http, paced }) {
            await http.get(`${ANSWERING}listing`).json();

            return paced(async () => ({ canned: true }), { label: 'channel' });
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(summary.fetched).toBe(1);
    expect(report.of('site:done')[0]!.requestsBy).toMatchObject({
      request: { requests: 1 },
      channel: { requests: 1 },
    });
  });

  it('ends at once on a cancel, though its own work is not listening', async () => {
    const stop = new AbortController();
    const began = Date.now();
    let doneAt: number | undefined;
    const report = collect();
    const reporter = (event: EpgEvent): void => {
      if (event.type === 'site:done') {
        doneAt = Date.now();
      }

      report.reporter(event);
    };

    await grab(
      [
        makeConfig({
          async request() {
            // Cancelled under way, with work that hears nothing of it.
            stop.abort(new Error('run cancelled'));
            await moment(500);

            return {};
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, signal: stop.signal, reporter },
    );

    // The site said it was done once the cancel came, not once its work was.
    expect(report.of('site:done')).toHaveLength(1);
    expect(doneAt! - began).toBeLessThan(300);
  });

  it('keeps to the site’s concurrency, however many it asks for at once', async () => {
    let out = 0;
    let most = 0;

    await grab(
      [
        makeConfig({
          days: 2,
          async request({ paced }) {
            await Promise.all(
              Array.from({ length: 5 }, () =>
                paced(async () => {
                  most = Math.max(most, ++out);
                  await moment();
                  out--;
                }),
              ),
            );

            return {};
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(most).toBe(1);
  });

  it('keeps to it after the request is done, with what it asked for still on its way', async () => {
    let out = 0;
    let most = 0;
    /** What each request asked for, which outlives a request that fails part way. */
    const asked: Promise<unknown>[] = [];

    await grab(
      [
        makeConfig({
          days: 2,
          // A source answering after 20ms — a 404 for what is missing —
          // counting how many calls it has at once.
          ky: {
            retry: 0,
            fetch: async (input) => {
              most = Math.max(most, ++out);
              await moment(20);
              out--;

              return new Response('{}', {
                status: (input as Request).url.includes('missing') ? 404 : 200,
                headers: { 'content-type': 'application/json' },
              });
            },
          },
          async request({ http, paced }) {
            await http.get(`${ANSWERING}listing`).json();
            // The first refused: the request fails with the rest out.
            const these = [0, 1, 2, 3].map((index) =>
              paced(({ signal }) =>
                http.get(`${ANSWERING}${index === 0 ? 'missing' : 'detail'}`, { signal }).json(),
              ),
            );

            asked.push(...these);
            await Promise.all(these);

            return {};
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );
    // Its last ones still out as the run ends: watched to the end.
    await Promise.allSettled(asked);

    expect(asked).toHaveLength(8);
    expect(most).toBe(1);
  });

  it('waits on no request of its own’s slot, slowed down while several are under way', async () => {
    // The first answer a 429: two requests at once, taken down to one, each
    // asking for one of its own.
    let answered = 0;
    const source = await server((_request, response) => {
      response.writeHead(answered++ === 0 ? 429 : 200, { 'content-type': 'application/json' });
      response.end('{}');
    });

    try {
      const summary = await grab(
        [
          makeConfig({
            concurrency: 2,
            channels: [channel('one.example'), channel('two.example')],
            backoff: { fallbackMs: 10 },
            ky: { prefix: source.url, retry: 0, throwHttpErrors: false },
            async request({ http, paced }) {
              await http.get('listing');

              return paced(({ signal }) => http.get('detail', { signal }).json());
            },
          }),
        ],
        { cache: new MemoryCache(), now: NOW },
      );

      expect(summary.fetched).toBe(2);
    } finally {
      await source.close();
    }
  });

  it('gives its own fetch to the source, and the waits of what it asks for to them', async () => {
    const report = collect();

    await grab(
      [
        makeConfig({
          rateLimit: { requests: 1, perMs: 100 },
          async request({ paced }) {
            // Three of its own, each spaced a window apart by the rateLimit.
            for (let index = 0; index < 3; index++) {
              await paced(async () => {});
            }

            return {};
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    const { msBy } = report.of('site:done')[0]!;

    // Its own spaced two windows apart from the first, by the rateLimit.
    expect(msBy.rateLimit).toBeGreaterThanOrEqual(150);
    expect(msBy.source).toBeLessThan(100);
  });

  /** A server answering each request a moment later — a 404 for `missing` — counting how many it has at once. */
  async function counted(): Promise<{
    url: string;
    close: () => Promise<void>;
    most: () => number;
  }> {
    let out = 0;
    let most = 0;
    const source = await server((request, response) => {
      most = Math.max(most, ++out);
      setTimeout(() => {
        out--;
        response.writeHead(request.url!.includes('missing') ? 404 : 200, {
          'content-type': 'application/json',
        });
        response.end('{}');
      }, 20);
    });

    return { ...source, most: () => most };
  }

  it('paces each call it makes, before a wait and after, one start of the rate each', async () => {
    const began = Date.now();
    const at: Record<string, number> = {};
    const source = await server((request, response) => {
      at[request.url!] = Date.now() - began;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });

    try {
      await grab(
        [
          makeConfig({
            rateLimit: { requests: 1, perMs: 200 },
            ky: { prefix: source.url, retry: 0 },
            async request({ http, paced }) {
              await paced(({ signal }) => http.get('detail', { signal }).json());

              return http.get('listing').json();
            },
          }),
        ],
        { cache: new MemoryCache(), now: NOW },
      );

      // Its detail at once, and its listing the window after.
      expect(at['/detail']).toBeLessThan(100);
      expect(at['/listing']).toBeGreaterThanOrEqual(150);
    } finally {
      await source.close();
    }
  });

  it('counts a failure of its own request’s once, under the label it was asked with', async () => {
    const source = await counted();
    const report = collect();

    try {
      await grab(
        [
          makeConfig({
            ky: { prefix: source.url, retry: 0 },
            async request({ http, paced }) {
              await http.get('listing').json();

              return paced(({ signal }) => http.get('missing', { signal }).json(), {
                label: 'detail',
              });
            },
          }),
        ],
        { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
      );

      const { requestsBy } = report.of('site:done')[0]!;

      expect(requestsBy.request!.failed).toEqual({});
      expect(requestsBy.detail!.failed).toEqual({ 404: 1 });
    } finally {
      await source.close();
    }
  });

  it('counts a failure of its own request’s once, though the request throws one of its own for it', async () => {
    const source = await counted();
    const report = collect();

    try {
      await grab(
        [
          makeConfig({
            ky: { prefix: source.url, retry: 0 },
            async request({ http, paced }) {
              try {
                return await paced(({ signal }) => http.get('missing', { signal }).json(), {
                  label: 'detail',
                });
              } catch (error) {
                throw new Error('its channel is missing', { cause: error });
              }
            },
          }),
        ],
        { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
      );

      const { requestsBy } = report.of('site:done')[0]!;

      // It made no call of its own: what failed was its detail.
      expect(requestsBy.request).toBeUndefined();
      expect(requestsBy.detail!.failed).toEqual({ 404: 1 });
    } finally {
      await source.close();
    }
  });

  it('counts a call that failed once, however many requests throw what it failed with', async () => {
    const report = collect();
    let token: Promise<string> | undefined;

    await grab(
      [
        makeConfig({
          channels: [channel('one.example'), channel('two.example'), channel('three.example')],
          async request({ paced }) {
            // Asked by the first, and refused; the rest throw what it did.
            await (token ??= paced(async () => {
              throw new Error('the token was refused');
            }));

            return {};
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    const { requestsBy } = report.of('site:done')[0]!;

    expect(requestsBy.paced!.failed).toEqual({ error: 1 });
    expect(requestsBy.request).toBeUndefined();
    expect(report.of('request:failed')).toHaveLength(3);
  });

  it('counts only what is asked of the source: a request that throws, asking nothing, counts none', async () => {
    const report = collect();

    await grab(
      [
        makeConfig({
          async request() {
            throw new Error('nothing to ask with');
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(report.of('site:done')[0]!.requestsBy).toEqual({});
    expect(report.of('request:failed')).toHaveLength(1);
  });

  it('says when it was answered, the waits of what it asked for included', async () => {
    const report = collect();

    await grab(
      [
        makeConfig({
          rateLimit: { requests: 1, perMs: 100 },
          async request({ paced }) {
            for (let index = 0; index < 3; index++) {
              await paced(async () => {});
            }

            return {};
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    // Answered after its own, each a window apart.
    expect(report.of('request:done')[0]!.ms).toBeGreaterThanOrEqual(150);
  });

  it('waits on another request’s ask of remember, rather than asking again', async () => {
    let asked = 0;

    const summary = await grab(
      [
        makeConfig({
          // Both requests under way at once, and both asking for one thing.
          concurrency: 2,
          channels: [channel('one.example'), channel('two.example')],
          async request({ remember, paced }) {
            return remember('token', { until: UNTIL }, () =>
              paced(async () => {
                asked++;
                await moment();

                return 'token';
              }),
            );
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(summary.fetched).toBe(2);
    expect(asked).toBe(1);
  });
});

describe('every call through a site’s client', () => {
  const moment = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const json = { 'content-type': 'application/json' };

  it('paces a parse’s own call, as one of its paced, ahead of the planned requests', async () => {
    const report = collect();
    const order: string[] = [];

    await grab(
      [
        makeConfig({
          days: 2,
          concurrency: 2,
          rateLimit: { requests: 1, perMs: 50 },
          ky: {
            retry: 0,
            fetch: async (input) => {
              order.push(new URL((input as Request).url).pathname);

              return new Response('{}', { headers: json });
            },
          },
          async request({ http, day }) {
            return http.get(`${ANSWERING}epg/${day}`).json();
          },
          async parseDay({ http, day }) {
            await http.get(`${ANSWERING}detail/${day}`).json();

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    const { requestsBy } = report.of('site:done')[0]!;

    expect(requestsBy.request!.requests).toBe(2);
    expect(requestsBy.paced!.requests).toBe(2);
    // The first day's detail ahead of the second day's listing, one a window.
    expect(order.indexOf(`/detail/${TODAY}`)).toBeLessThan(order.indexOf(`/epg/${TOMORROW}`));
  });

  it('names a call by ky’s context.label, as a paced one is named', async () => {
    const report = collect();

    await grab(
      [
        makeConfig({
          async parseDay({ http, day }) {
            await http.get(`${ANSWERING}detail`, { context: { label: 'detail' } }).json();

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(Object.keys(report.of('site:done')[0]!.requestsBy)).toEqual(['request', 'detail']);
  });

  it('keeps a call’s label and its retries apart, whatever Request a hook hands ky', async () => {
    const report = collect();
    const failedOnce = new Set<string>();
    // A token refreshed as a call is retried, the way ky's own docs do it.
    const copying = {
      hooks: {
        beforeRequest: [({ request }: { request: Request }) => new Request(request)],
        beforeRetry: [({ request }: { request: Request }) => new Request(request)],
      },
    };

    await grab(
      [
        makeConfig({
          ky: {
            retry: { limit: 1, delay: () => 0 },
            fetch: async (input) => {
              const { pathname } = new URL((input as Request).url);

              if (pathname !== '/epg' && !failedOnce.has(pathname)) {
                failedOnce.add(pathname);

                return new Response('{}', { status: 500 });
              }

              return new Response('{}', { headers: json });
            },
          },
          async parseDay({ http, day }) {
            await http
              .get(`${ANSWERING}detail`, { ...copying, context: { label: 'detail' } })
              .json();
            await http.extend({ context: { label: 'episodes' } }).get(`${ANSWERING}episodes`);

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    const { requestsBy } = report.of('site:done')[0]!;

    expect(failedOnce.size).toBe(2);
    expect(Object.keys(requestsBy)).toEqual(['request', 'detail', 'episodes']);
    expect(requestsBy.detail!.requests).toBe(1);
    expect(requestsBy.episodes!.requests).toBe(1);
  });

  it('counts nothing of a call its own hook gave up before it was sent', async () => {
    const report = collect();

    await grab(
      [
        makeConfig({
          async parseDay({ http, day }) {
            await http
              .get(`${ANSWERING}detail`, {
                context: { label: 'detail' },
                hooks: {
                  beforeRequest: [
                    () => {
                      throw new Error('no token to sign it with');
                    },
                  ],
                },
              })
              .json()
              .catch(() => undefined);

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(Object.keys(report.of('site:done')[0]!.requestsBy)).toEqual(['request']);
  });

  it('fails a call whose label is no label, and says so once', async () => {
    const report = collect();
    const caught: unknown[] = [];

    await grab(
      [
        makeConfig({
          async parseDay({ http, day }) {
            for (const id of ['1', '2']) {
              await http
                .get(`${ANSWERING}detail/${id}`, { context: { label: '404' } })
                .json()
                .catch((error: unknown) => caught.push(error));
            }

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(caught).toHaveLength(2);
    expect(caught[0]).toBeInstanceOf(TypeError);
    expect(report.of('site:warning')).toHaveLength(1);
    // Nothing sent with it, so nothing counted under it.
    expect(Object.keys(report.of('site:done')[0]!.requestsBy)).toEqual(['request']);
  });

  it('counts a call once, its retries each spending the rate as the source sees them', async () => {
    const report = collect();
    let attempts = 0;

    await grab(
      [
        makeConfig({
          ky: {
            retry: { limit: 1, delay: () => 0 },
            fetch: async () =>
              new Response('{}', { status: attempts++ === 0 ? 500 : 200, headers: json }),
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(attempts).toBe(2);
    expect(report.of('site:done')[0]!.requestsBy.request).toMatchObject({
      requests: 1,
      failed: {},
    });
  });

  it('times a call out from its turn, never from its wait for one', async () => {
    const summary = await grab(
      [
        makeConfig({
          // A timeout shorter than the wait the rateLimit makes the second.
          rateLimit: { requests: 1, perMs: 200 },
          ky: { ...answering(), timeout: 100 },
          async request({ http }) {
            return Promise.all([
              http.get(`${ANSWERING}first`).json(),
              http.get(`${ANSWERING}second`).json(),
            ]);
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(summary).toMatchObject({ fetched: 1, failed: 0 });
  });

  it('times a call out by its own timeout, from its turn, and not at all by false', async () => {
    const report = collect();

    await grab(
      [
        makeConfig({
          // The site's is shorter than either call takes.
          rateLimit: { requests: 1, perMs: 200 },
          ky: {
            ...answering(),
            timeout: 50,
            // Answering after a while, or not at all once its signal aborts.
            fetch: (input, init) =>
              new Promise((resolve, reject) => {
                const signal = init?.signal ?? (input as Request).signal;
                const answer = setTimeout(
                  () => resolve(new Response('{}', { headers: json })),
                  (input as Request).url.includes('slow') ? 120 : 0,
                );

                signal.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(answer);
                    reject(signal.reason);
                  },
                  { once: true },
                );
              }),
          },
          async request({ http }) {
            return Promise.all([
              http.get(`${ANSWERING}slow/1`, { timeout: false }).json(),
              // Its wait for the rateLimit window longer than its own timeout.
              http.get(`${ANSWERING}slow/2`, { timeout: 150 }).json(),
            ]);
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(report.of('site:done')[0]!).toMatchObject({ fetched: 1, failed: 0 });
  });

  it('gives a body read up once it has waited out the timeout on the source, however it is read', async () => {
    const report = collect();
    const caught: unknown[] = [];

    await grab(
      [
        makeConfig({
          ky: {
            ...answering(),
            timeout: 50,
            // Headers at once. A body that trickles in, a part every 20ms for
            // well past the timeout, or one that stalls past it — and either
            // cut off should the call's signal abort, as a real one is.
            fetch: async (input, init) => {
              const signal = init?.signal ?? (input as Request).signal;
              const stalls = (input as Request).url.includes('stall');
              const body = new ReadableStream<Uint8Array>({
                async start(controller) {
                  signal.addEventListener('abort', () => controller.error(signal.reason), {
                    once: true,
                  });

                  for (const part of ['{', '"a":', '1', '}']) {
                    await moment(stalls ? 120 : 20);

                    if (signal.aborted) {
                      return;
                    }

                    controller.enqueue(new TextEncoder().encode(part));
                  }

                  controller.close();
                },
              });

              return new Response(body, { headers: json });
            },
          },
          async request({ http }) {
            // Read well after its answer came: nothing waits until it is read.
            const answered = await http.get(`${ANSWERING}trickle/late`);

            await moment(80);
            await answered.json();

            // Arriving for longer than the timeout, but never waited on for it.
            await http.get(`${ANSWERING}trickle/json`).json();

            const streamed = await http.get(`${ANSWERING}trickle/stream`);

            for await (const _chunk of streamed.body!) {
              // Read to the end.
            }

            // Stalled: through ky's `.json()`, the site's own, and a body ky
            // wraps for a `maxResponseSize`.
            // Each caught as it is asked for: they fail in no set order.
            await Promise.all(
              [
                http.get(`${ANSWERING}stall/ky`).json(),
                http.get(`${ANSWERING}stall/own`).then((response) => response.json()),
                http.get(`${ANSWERING}stall/sized`, { maxResponseSize: 1_000 }).json(),
              ].map((one) => one.catch((error: unknown) => caught.push(error))),
            );

            return {};
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(caught).toEqual(Array(3).fill(expect.objectContaining({ name: 'TimeoutError' })));
    expect(report.of('site:done')[0]!.requestsBy.request).toMatchObject({
      requests: 6,
      failed: { timeout: 3 },
    });
  });

  it('times a call out all the same once its turn has come, and does not retry it', async () => {
    const report = collect();
    let attempts = 0;

    await grab(
      [
        makeConfig({
          ky: {
            timeout: 50,
            retry: { limit: 2, delay: () => 0 },
            fetch: (input, init) => {
              attempts++;

              // Answering nothing until the call is given up — by the signal
              // `fetch` is handed, as a real one reads it over the request's.
              return new Promise((_resolve, reject) => {
                const signal = init?.signal ?? (input as Request).signal;

                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
              });
            },
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(attempts).toBe(1);
    expect(report.of('site:done')[0]!.requestsBy.request!.failed).toEqual({ timeout: 1 });
  });

  it('times a call out inside a paced task as well', async () => {
    const report = collect();
    const caught: unknown[] = [];

    await grab(
      [
        makeConfig({
          ky: {
            ...answering(),
            timeout: 50,
            // The detail answers nothing until the call is given up.
            fetch: (input, init) =>
              (input as Request).url.includes('detail')
                ? new Promise((_resolve, reject) => {
                    const signal = init?.signal ?? (input as Request).signal;

                    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                  })
                : answering().fetch!(input, init),
          },
          async parseDay({ http, paced, day }) {
            await paced(({ signal }) => http.get(`${ANSWERING}detail`, { signal }).json(), {
              label: 'detail',
            }).catch((error: unknown) => caught.push(error));

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(caught).toEqual([expect.objectContaining({ name: 'TimeoutError' })]);
    expect(report.of('site:done')[0]!.requestsBy.detail!.failed).toEqual({ timeout: 1 });
  });

  it('finishes a request under way before another request is begun', async () => {
    const sent: string[] = [];

    await grab(
      [
        makeConfig({
          channels: [channel('one'), channel('two')],
          concurrency: 2,
          // The rate, not the slots, is what both requests wait on.
          rateLimit: { requests: 1, perMs: 30 },
          ky: {
            retry: 0,
            fetch: async (input) => {
              sent.push(new URL((input as Request).url).pathname);

              return new Response('{}', { headers: json });
            },
          },
          async request({ channel: asked, http }) {
            await http.get(`${ANSWERING}${asked.xmltvId}/1`).json();

            return http.get(`${ANSWERING}${asked.xmltvId}/2`).json();
          },
          parseDay: ({ channel: parsed, day }) => [
            programme(`${day}T06:00:00.000Z`, parsed.xmltvId),
          ],
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(sent).toEqual(['/one/1', '/one/2', '/two/1', '/two/2']);
  });

  it('asks what others may wait on ahead of the planned requests, whoever asked it', async () => {
    const sent: string[] = [];

    await grab(
      [
        makeConfig({
          channels: [channel('one'), channel('two'), channel('three')],
          concurrency: 3,
          rateLimit: { requests: 1, perMs: 30 },
          ky: {
            retry: 0,
            fetch: async (input) => {
              sent.push(new URL((input as Request).url).pathname);

              return new Response('{}', { headers: json });
            },
          },
          async request({ channel: asked, http, remember }) {
            if (asked.xmltvId !== 'one') {
              return http.get(`${ANSWERING}${asked.xmltvId}`).json();
            }

            // Asked once the others' requests are waiting on the rate.
            await moment(5);

            return remember('token', { until: NOW.getTime() + 86_400_000 }, () =>
              http.get(`${ANSWERING}token`).json(),
            );
          },
          parseDay: ({ channel: parsed, day }) => [
            programme(`${day}T06:00:00.000Z`, parsed.xmltvId),
          ],
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(sent).toEqual(['/two', '/token', '/three']);
  });

  it('keeps the first place for calls a request asks for together', async () => {
    const sent: string[] = [];

    await grab(
      [
        makeConfig({
          channels: [channel('zero'), channel('one')],
          concurrency: 2,
          rateLimit: { requests: 1, perMs: 30 },
          ky: {
            retry: 0,
            fetch: async (input) => {
              sent.push(new URL((input as Request).url).pathname);

              return new Response('{}', { headers: json });
            },
          },
          async request({ channel: asked, http }) {
            if (asked.xmltvId === 'zero') {
              return http.get(`${ANSWERING}zero`).json();
            }

            // All three wait behind zero's turn, none ahead of another.
            return Promise.all(
              ['a', 'b', 'c'].map((id) => http.get(`${ANSWERING}one/${id}`).json()),
            );
          },
          parseDay: ({ channel: parsed, day }) => [
            programme(`${day}T06:00:00.000Z`, parsed.xmltvId),
          ],
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(sent).toEqual(['/zero', '/one/a', '/one/b', '/one/c']);
  });

  it('leaves a call with a fetch of its own to ky, timeout and all', async () => {
    const report = collect();
    const caught: unknown[] = [];

    await grab(
      [
        makeConfig({
          ky: { ...answering(), timeout: 50 },
          async request({ http }) {
            await http
              .get(`${ANSWERING}own`, {
                context: { label: 'own' },
                // Answering nothing until the call is given up.
                fetch: (input, init) =>
                  new Promise((_resolve, reject) => {
                    const signal = init?.signal ?? (input as Request).signal;

                    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                  }),
              })
              .json()
              .catch((error: unknown) => caught.push(error));

            return http.get(`${ANSWERING}epg`).json();
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(caught).toEqual([expect.objectContaining({ name: 'TimeoutError' })]);
    // Sent by its own fetch, it is the site's own business: nothing counted.
    expect(report.of('site:done')[0]!.requestsBy).toEqual({
      request: expect.objectContaining({ requests: 1, failed: {} }),
    });
  });

  it('hands a hook a clone that says where the answer came from', async () => {
    const seen: { url: string; redirected: boolean }[] = [];

    await grab(
      [
        makeConfig({
          ky: {
            ...answering(),
            fetch: async (input) => {
              const response = new Response('{}', { headers: json });

              // As a real fetch says it, which no constructor can.
              return Object.defineProperties(response, {
                url: { value: (input as Request).url },
                redirected: { value: true },
              });
            },
            hooks: {
              afterResponse: [
                ({ response }) => {
                  seen.push({ url: response.url, redirected: response.redirected });
                },
              ],
            },
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(seen).toEqual([{ url: `${ANSWERING}epg`, redirected: true }]);
  });

  it('never gives a turn to a call given up while it waited for one', async () => {
    const report = collect();
    const caught: unknown[] = [];

    await grab(
      [
        makeConfig({
          rateLimit: { requests: 1, perMs: 200 },
          async request({ http }) {
            const first = await http.get(`${ANSWERING}epg`).json();

            // Given up long before the window it waits for opens.
            await http
              .get(`${ANSWERING}late`, { totalTimeout: 30 })
              .json()
              .catch((error: unknown) => caught.push(error));
            // Asked after it, so its turn comes first, before the site is done.
            await http.get(`${ANSWERING}after`).json();

            return first;
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(caught).toHaveLength(1);
    // Nor any failure counted for it: it asked the source nothing.
    expect(report.of('site:done')[0]!.requestsBy.request).toMatchObject({ requests: 2 });
    expect(report.of('site:done')[0]!.requestsBy.request!.failed).toEqual({});
  });

  it('times out a call made with a request ky uses as it is, not a Request of its own', async () => {
    const caught: unknown[] = [];

    await grab(
      [
        makeConfig({
          ky: {
            retry: 0,
            timeout: 50,
            // Answering nothing until the call is given up.
            fetch: (_input, init) =>
              new Promise((_resolve, reject) => {
                const signal = init!.signal!;

                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
              }),
          },
          async request({ http }) {
            await http
              .get(`${ANSWERING}like`, {
                // As a copy of undici of a hook's own would hand it over.
                hooks: {
                  beforeRequest: [
                    ({ request }) =>
                      ({
                        [Symbol.toStringTag]: 'Request',
                        url: request.url,
                        method: request.method,
                        headers: request.headers,
                        signal: request.signal,
                        body: null,
                      }) as unknown as Request,
                  ],
                },
              })
              .json()
              .catch((error: unknown) => caught.push(error));

            return {};
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(caught).toEqual([expect.objectContaining({ name: 'TimeoutError' })]);
  });

  it('hears a 429 a call with a fetch of its own was answered with', async () => {
    const report = collect();

    await grab(
      [
        makeConfig({
          backoff: { fallbackMs: 20, maxMs: 20 },
          async request({ http }) {
            await http
              .get(`${ANSWERING}own`, {
                fetch: async () => new Response('', { status: 429 }),
                retry: 0,
              })
              .catch(() => undefined);

            return http.get(`${ANSWERING}epg`).json();
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(report.of('pacing:held')).toHaveLength(1);
  });

  it('refuses a call’s label that is no label inside a paced task too', async () => {
    const caught: unknown[] = [];

    await grab(
      [
        makeConfig({
          async parseDay({ http, paced, day }) {
            await paced(() =>
              http.get(`${ANSWERING}detail`, { context: { label: '404' } }).json(),
            ).catch((error: unknown) => caught.push(error));

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(caught).toEqual([expect.any(TypeError)]);
  });

  it('counts a call answered with an error once, its body stalled or not', async () => {
    const report = collect();

    await grab(
      [
        makeConfig({
          backoff: false,
          ky: {
            retry: 0,
            timeout: 50,
            // A 503 whose body never comes: ky reads it for its HTTPError.
            fetch: async () => new Response(new ReadableStream({ start() {} }), { status: 503 }),
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(report.of('site:done')[0]!.requestsBy.request).toMatchObject({ requests: 1 });
    expect(report.of('site:done')[0]!.requestsBy.request!.failed).toEqual({ '503': 1 });
  });

  it('counts what failed a call whose hooks were replaced, attempt by attempt', async () => {
    const report = collect();

    await grab(
      [
        makeConfig({
          ky: {
            retry: 0,
            fetch: async () => {
              throw new TypeError('fetch failed');
            },
          },
          async request({ http }) {
            return http.get(`${ANSWERING}epg`, { hooks: replaceOption({}) }).json();
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(report.of('site:done')[0]!.requestsBy.request).toMatchObject({
      requests: 1,
      failed: { network: 1 },
    });
  });

  it('asks a site’s throwHttpErrors of an answer once, as ky does', async () => {
    const asked: number[] = [];

    await grab(
      [
        makeConfig({
          ky: { retry: 0, fetch: async () => new Response('', { status: 404 }) },
          async parseDay({ http, day }) {
            await http
              .get(`${ANSWERING}detail`, {
                throwHttpErrors: (status) => {
                  asked.push(status);

                  return true;
                },
              })
              .catch(() => undefined);

            return [programme(`${day}T06:00:00.000Z`)];
          },
          async request() {
            return {};
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(asked).toEqual([404]);
  });

  it('is back on its slot after an answer a site’s throwHttpErrors hands on', async () => {
    let inside = 0;
    let most = 0;

    await grab(
      [
        makeBatchConfig({
          channels: [channel('one'), channel('two')],
          ky: {
            retry: 0,
            fetch: async () => new Response('', { status: 404 }),
            // Not thrown for: ky hands the 404 on, and no hook of ours hears.
            throwHttpErrors: (status) => status !== 404,
          },
          async parseDay({ channel: parsed, http, day }) {
            await http.get(`${ANSWERING}detail`);

            // Its own work after the call: on its slot, one parse at a time.
            inside++;
            most = Math.max(most, inside);
            await moment(20);
            inside--;

            return [programme(`${day}T06:00:00.000Z`, parsed.siteId)];
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, localConcurrency: 1 },
    );

    expect(most).toBe(1);
  });

  it('never spends a turn of the rate on a call given up while it waited', async () => {
    const sent: Record<string, number> = {};

    await grab(
      [
        makeConfig({
          rateLimit: { requests: 1, perMs: 200 },
          ky: {
            retry: 0,
            fetch: async (input) => {
              sent[new URL((input as Request).url).pathname] = Date.now();

              return new Response('{}', { headers: json });
            },
          },
          async request({ http }) {
            await http.get(`${ANSWERING}first`).json();
            await Promise.all([
              // Given up long before the next window: it leaves the queue.
              http
                .get(`${ANSWERING}given-up`, { signal: AbortSignal.timeout(30) })
                .json()
                .catch(() => undefined),
              http.get(`${ANSWERING}after`).json(),
            ]);

            return {};
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(sent['/given-up']).toBeUndefined();
    // The next window's, not the one after it.
    expect(sent['/after']! - sent['/first']!).toBeLessThan(350);
  });

  describe('given a timeout by something other than the site or the call', () => {
    /** Answered after 300 ms, by a client whose timeout is 100. */
    async function slow(
      call: (http: KyInstance) => Promise<unknown>,
    ): Promise<{ summary: GrabSummary; failed: Record<string, number> }> {
      const report = collect();
      const source = await server((_request, response) => {
        setTimeout(() => {
          response.writeHead(200, json);
          response.end('{}');
        }, 300);
      });

      try {
        const summary = await grab(
          [
            makeConfig({
              ky: { prefix: source.url, retry: 0, timeout: 100 },
              request: ({ http }) => call(http),
            }),
          ],
          { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
        );

        return { summary, failed: report.of('site:done')[0]!.requestsBy.request!.failed };
      } finally {
        await source.close();
      }
    }

    it.each<[string, (http: KyInstance) => Promise<unknown>]>([
      [
        'an init hook of the call',
        (http) =>
          http
            .get('guide', {
              hooks: {
                init: [
                  (options) => {
                    options.timeout = 2000;
                  },
                ],
              },
            })
            .json(),
      ],
      [
        'a beforeRetry, for its retry',
        (http) =>
          http
            .get('guide', {
              retry: { limit: 1, retryOnTimeout: true, delay: () => 0 },
              hooks: { beforeRetry: [() => ({ options: { timeout: 2000 } })] },
            })
            .json(),
      ],
    ])('waits as long as it says: %s', async (_who, call) => {
      expect((await slow(call)).summary).toMatchObject({ fetched: 1, failed: 0 });
    });

    it('keeps the timeout of a client extended with all its parent has, counted once', async () => {
      const { summary, failed } = await slow((http) =>
        http
          .extend((parent) => ({ ...parent, headers: { 'x-own': '1' } }))
          .get('guide')
          .json(),
      );

      expect(summary).toMatchObject({ fetched: 0, failed: 1 });
      expect(failed).toEqual({ timeout: 1 });
    });
  });

  it('reads a body that came while the loop was busy for longer than its timeout', async () => {
    let guide: ServerResponse;
    const source = await server((request, response) => {
      response.writeHead(200, json);

      if (request.url === '/guide') {
        guide = response;
        response.write('{"ok":');
        return;
      }

      // All of it sent, and then the loop held, as by another site's parse:
      // from a socket's callback, after which a timer is heard before a socket.
      response.end('{}');
      guide.end('true}');

      const until = performance.now() + 400;

      while (performance.now() < until);
    });

    try {
      const summary = await grab(
        [
          makeConfig({
            ky: { prefix: source.url, retry: 0, timeout: 200 },
            async request({ http }) {
              const body = (await http.get('guide')).json();

              await Promise.all([body, fetch(`${source.url}busy`)]);

              return body;
            },
          }),
        ],
        { cache: new MemoryCache(), now: NOW },
      );

      expect(summary).toMatchObject({ fetched: 1, failed: 0 });
    } finally {
      await source.close();
    }
  });

  it('reads a body whose source keeps its parts, and one with a part of no bytes', async () => {
    const kept = new TextEncoder().encode('{"kept":true}');
    const caught: unknown[] = [];
    const read: unknown[] = [];

    await grab(
      [
        makeConfig({
          ky: {
            retry: 0,
            fetch: async () =>
              new Response(ReadableStream.from([kept.subarray(0, 0), kept, kept.subarray(0, 0)]), {
                headers: json,
              }),
          },
          async request({ http }) {
            for (let time = 0; time < 2; time++) {
              await http
                .get(`${ANSWERING}epg`)
                .json()
                .then(
                  (body) => read.push(body),
                  (error: unknown) => caught.push(error),
                );
            }
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(caught).toEqual([]);
    expect(read).toEqual([{ kept: true }, { kept: true }]);
    // Not taken over by the stream it was read through.
    expect(kept.byteLength).toBe(13);
  });

  it('lets a site read a body with a BYOB reader of its own, to the end', async () => {
    let read = 0;

    await grab(
      [
        makeConfig({
          ky: {
            retry: 0,
            fetch: async () =>
              new Response(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode('x'.repeat(5_000)));
                    controller.close();
                  },
                }),
              ),
          },
          async request({ http }) {
            const reader = (await http.get(`${ANSWERING}epg`)).body!.getReader({ mode: 'byob' });
            let buffer = new ArrayBuffer(1_024);

            for (;;) {
              const { done, value } = await reader.read(new Uint8Array(buffer));

              if (done) {
                break;
              }

              read += value.byteLength;
              buffer = value.buffer;
            }

            return {};
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(read).toBe(5_000);
  });

  it('writes on the slot it took back, a call ky ended without a word or not', async () => {
    class CountingCache extends MemoryCache {
      writing = 0;
      maxWriting = 0;

      override async write(key: ChannelDayKey, programmes: XmltvProgramme[]): Promise<void> {
        this.writing++;
        this.maxWriting = Math.max(this.maxWriting, this.writing);
        await moment(20);
        this.writing--;

        return super.write(key, programmes);
      }
    }

    const cache = new CountingCache();

    await grab(
      [
        makeBatchConfig({
          channels: [channel('one'), channel('two')],
          ky: {
            retry: 0,
            fetch: async (input) =>
              (input as Request).url.includes('detail')
                ? new Response('', { status: 404 })
                : new Response('{}', { headers: json }),
            // A 404 handed on as an answer of the site's own: ky ends the
            // call there, and no hook of the session's hears of it.
            hooks: {
              afterResponse: [
                ({ response }) =>
                  response.status === 404 ? new Response('{}', { headers: json }) : undefined,
              ],
            },
          },
          async parseDay({ channel: parsed, http, day }) {
            await http.get(`${ANSWERING}detail`).json();

            return [programme(`${day}T06:00:00.000Z`, parsed.siteId)];
          },
        }),
      ],
      { cache, now: NOW, localConcurrency: 1 },
    );

    expect(cache.maxWriting).toBe(1);
  });

  it('lets a parse’s slot go for the whole of its call, ky’s wait before a retry included', async () => {
    const at: Record<string, number> = {};
    let detailAsked = 0;

    await grab(
      [
        makeConfig({
          site: 'retrying.example',
          // A 503 retried by ky alone, with no hold of the site's to wait out.
          backoff: false,
          ky: {
            retry: { limit: 1, delay: () => 300 },
            fetch: async (input) => {
              if ((input as Request).url.includes('detail') && detailAsked++ === 1) {
                at.retried = Date.now();
              }

              return (input as Request).url.includes('detail') && detailAsked === 1
                ? new Response('', { status: 503 })
                : new Response('{}', { headers: json });
            },
          },
          async parseDay({ http, day }) {
            await http.get(`${ANSWERING}detail`).json();

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
        makeConfig({
          site: 'waiting.example',
          async request() {
            // Answered once the other's detail call has failed its first go.
            await moment(100);

            return {};
          },
          parseDay({ day }) {
            at.parsed = Date.now();

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, localConcurrency: 1 },
    );

    // Parsed in the other's wait for its retry, not after it.
    expect(at.parsed).toBeLessThan(at.retried!);
  });

  it('times out a call whose fetch never hears its signal', async () => {
    const caught: unknown[] = [];

    await grab(
      [
        makeConfig({
          // Leaves `init` aside, signal and all, and never answers.
          ky: { retry: 0, timeout: 50, fetch: () => new Promise<Response>(() => undefined) },
          async request({ http }) {
            await http
              .get(`${ANSWERING}deaf`)
              .json()
              .catch((error: unknown) => caught.push(error));

            return {};
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(caught).toEqual([expect.objectContaining({ name: 'TimeoutError' })]);
  });

  it('keeps a reason phrase no new Response could be made with', async () => {
    let statusText: string | undefined;

    await grab(
      [
        makeConfig({
          ky: {
            ...answering(),
            // As undici decodes one a source sent in UTF-8.
            fetch: async () =>
              Object.defineProperty(new Response('{}', { headers: json }), 'statusText', {
                value: 'ОК',
              }),
          },
          async request({ http }) {
            const response = await http.get(`${ANSWERING}epg`);

            statusText = response.statusText;

            return response.json();
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(statusText).toBe('ОК');
  });

  it('counts a stalled body once, whatever the site’s own beforeError makes of it', async () => {
    const report = collect();

    await grab(
      [
        makeConfig({
          ky: {
            retry: 0,
            timeout: 50,
            // Headers at once, and a body that never comes.
            fetch: async () => new Response(new ReadableStream({ start() {} }), { headers: json }),
            hooks: {
              beforeError: [({ error }) => new Error('the site’s own', { cause: error })],
            },
          },
          async request({ http }) {
            return http
              .get(`${ANSWERING}epg`)
              .json()
              .catch(() => ({}));
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(report.of('site:done')[0]!.requestsBy.request!.failed).toEqual({ timeout: 1 });
  });

  it('leaves a timeout ky refuses for ky to refuse', async () => {
    const caught: unknown[] = [];

    await grab(
      [
        makeConfig({
          ky: answering(),
          async request({ http }) {
            await http
              .get(`${ANSWERING}epg`, { timeout: null as unknown as number })
              .json()
              .catch((error: unknown) => caught.push(error));

            return {};
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(caught).toEqual([expect.any(TypeError)]);
  });

  it('holds the site on a 429 before the next call can take the slot', async () => {
    const sent: { path: string; at: number }[] = [];

    await grab(
      [
        makeConfig({
          backoff: { fallbackMs: 100, maxMs: 100 },
          ky: {
            retry: 0,
            fetch: async (input) => {
              const { pathname } = new URL((input as Request).url);

              sent.push({ path: pathname, at: Date.now() });

              return pathname === '/first'
                ? new Response('', { status: 429 })
                : new Response('{}', { headers: json });
            },
          },
          async request({ http }) {
            // Both asked at once: the second waits on the first's slot.
            const [, second] = await Promise.all([
              http
                .get(`${ANSWERING}first`)
                .json()
                .catch(() => undefined),
              http.get(`${ANSWERING}second`).json(),
            ]);

            return second;
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );

    expect(sent.map((one) => one.path)).toEqual(['/first', '/second']);
    // Not on the first's heels: after the hold it earned.
    expect(sent[1]!.at - sent[0]!.at).toBeGreaterThanOrEqual(90);
  });

  it('never waits inside a paced task on an ask whose calls need its slot', async () => {
    const until = NOW.getTime() + 86_400_000;
    const token = (http: KyInstance): Promise<unknown> => http.get(`${ANSWERING}token`).json();
    let stuck: NodeJS.Timeout | undefined;

    const run = grab(
      [
        // One response for both channels, so both parse at once.
        makeBatchConfig({
          channels: [channel('one'), channel('two')],
          ky: answering(),
          async parseDay({ channel: parsed, http, paced, remember, day }) {
            if (parsed.xmltvId === 'one') {
              // Asked once two's turn is under way: its call waits for it.
              await moment(10);
              await remember('token', { until }, () => token(http));
            } else {
              await paced(async ({ signal }) => {
                await moment(40);
                await remember('token', { until }, () => token(http));

                return http.get(`${ANSWERING}detail`, { signal }).json();
              });
            }

            return [programme(`${day}T06:00:00.000Z`, parsed.xmltvId)];
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW },
    );
    // Waiting on the other's ask from inside the turn would wait for ever.
    const summary = await Promise.race([
      run,
      new Promise<'stuck'>((resolve) => {
        stuck = setTimeout(() => resolve('stuck'), 2000);
      }),
    ]);

    clearTimeout(stuck);
    expect(summary).toMatchObject({ fetched: 2, failed: 0 });
  });

  it('lets go of a request a cancel beat to its first await, unheard', async () => {
    const controller = new AbortController();
    const unheard: unknown[] = [];
    const listen = (reason: unknown): void => {
      unheard.push(reason);
    };

    process.on('unhandledRejection', listen);

    try {
      await grab(
        [
          makeConfig({
            async request({ http }) {
              // Cancelled before the request has awaited anything: its call,
              // dropped from the queue, rejects with nobody waiting on it.
              controller.abort();

              return http.get(`${ANSWERING}epg`).json();
            },
          }),
        ],
        { cache: new MemoryCache(), now: NOW, signal: controller.signal },
      ).catch(() => undefined);

      await moment(20);
    } finally {
      process.off('unhandledRejection', listen);
    }

    expect(unheard).toEqual([]);
  });

  it('runs a paced task’s calls under the slot it holds, counted as one', async () => {
    const report = collect();

    // At concurrency 1: the task's calls would otherwise wait on its own slot.
    const summary = await grab(
      [
        makeConfig({
          async parseDay({ http, paced, day }) {
            await paced(
              async ({ signal }) => {
                await http.get(`${ANSWERING}page/1`, { signal }).json();
                await moment();

                return http.get(`${ANSWERING}page/2`, { signal }).json();
              },
              { label: 'pages' },
            );

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
    );

    expect(summary.fetched).toBe(1);
    expect(report.of('site:done')[0]!.requestsBy.pages!.requests).toBe(1);
  });
});

describe('what a run says its requests were for', () => {
  /** An error as ky throws one for a status, shaped rather than made. */
  const status = (code: number): Error =>
    Object.assign(new Error(`Request failed with status code ${code}`), {
      name: 'HTTPError',
      response: { status: code },
    });

  const doneOf = (events: EpgEvent[]) =>
    events.find((event) => event.type === 'site:done') as Extract<EpgEvent, { type: 'site:done' }>;

  it('counts each kind of request apart, with what failed them', async () => {
    const report = collect();
    const config = makeConfig({
      requestLabel: 'listings',
      async parseDay({ day, paced }) {
        // Three details, one the source has none of — which the parse goes on
        // to catch, and is counted all the same.
        await Promise.all(
          ['a', 'b', 'gone'].map((id) =>
            paced(
              async () => {
                if (id === 'gone') {
                  throw status(404);
                }

                return id;
              },
              { label: 'detail' },
            ).catch(() => undefined),
          ),
        );
        await paced(
          async () => {
            throw Object.assign(new Error('took too long'), { name: 'TimeoutError' });
          },
          { label: 'detail' },
        ).catch(() => undefined);
        await paced(async () => 'unnamed');

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    await grab([config], { cache: new MemoryCache(), now: NOW, reporter: report.reporter });

    const done = doneOf(report.events);

    expect(done.requests).toBe(6);
    expect(done.requestsBy).toEqual({
      listings: {
        requests: 1,
        requestMs: expect.any(Number),
        waitedMs: expect.any(Number),
        failed: {},
      },
      detail: {
        requests: 4,
        requestMs: expect.any(Number),
        waitedMs: expect.any(Number),
        failed: { 404: 1, timeout: 1 },
      },
      paced: {
        requests: 1,
        requestMs: expect.any(Number),
        waitedMs: expect.any(Number),
        failed: {},
      },
    });
    // In the order each was first asked for.
    expect(Object.keys(done.requestsBy)).toEqual(['listings', 'detail', 'paced']);
    expect(Object.values(done.requestsBy).every(({ requestMs }) => requestMs >= 0)).toBe(true);
    expect(
      Object.values(done.requestsBy).reduce((total, { requestMs }) => total + requestMs, 0),
    ).toBe(done.requestMs);
  });

  it('names a fetched channel list, planned requests and a stream by default', async () => {
    const report = collect();
    const listed = makeConfig({
      site: 'listed.example',
      channels: async () => [channel('one.example')],
    });
    const streamed: StreamSiteConfig = {
      site: 'stream.example',
      channels: [channel('a')],
      days: 1,
      async *stream({ channels, days, paced }) {
        await paced(async () => 'page');
        yield { channel: channels[0]!, day: days[0]!, programmes: [] };
      },
    };

    await grab([listed, streamed], {
      cache: new MemoryCache(),
      now: NOW,
      reporter: report.reporter,
    });

    const by = (site: string) =>
      (
        report.events.find((event) => event.type === 'site:done' && event.site === site) as Extract<
          EpgEvent,
          { type: 'site:done' }
        >
      ).requestsBy;

    expect(Object.keys(by('listed.example'))).toEqual(['channels', 'request']);
    expect(by('stream.example')).toEqual({
      stream: {
        requests: 1,
        requestMs: expect.any(Number),
        waitedMs: expect.any(Number),
        failed: {},
      },
    });
  });

  it('does not wait on a request a parse let go of, which may never settle', async () => {
    const report = collect();
    const config = makeConfig({
      parseDay({ day, paced }) {
        // Asked for, not waited on — and never answered.
        void paced(() => new Promise(() => {}), { label: 'prefetch' });

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    // Done, rather than held by it for ever.
    const summary = await grab([config], {
      cache: new MemoryCache(),
      now: NOW,
      reporter: report.reporter,
    });

    expect(summary.fetched).toBe(1);
    expect(report.events.filter((event) => event.type === 'site:done')).toHaveLength(1);
  });

  it('says a site failed whose state could not be saved, with what it did', async () => {
    const report = collect();
    const cache = new MemoryCache();

    cache.setState = async () => {
      throw new Error('the disk is full');
    };

    const config = makeConfig({
      parseDay({ day, state }) {
        state.set('cursor', day);

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    const summary = await grab([config], { cache, now: NOW, reporter: report.reporter });

    // Failed once, and said so — and done, with what it fetched and asked.
    expect(summary).toMatchObject({ fetched: 1, sitesFailed: 1 });
    expect(report.events.filter((event) => event.type === 'site:failed')).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ message: 'the disk is full' }) }),
    ]);
    expect(report.events.filter((event) => event.type === 'site:done')).toEqual([
      expect.objectContaining({ fetched: 1, sitesFailed: 1, requests: 1 }),
    ]);
  });

  it('counts a site that failed, and could not save its state either, once', async () => {
    const report = collect();
    const cache = new MemoryCache();

    cache.setState = async () => {
      throw new Error('the disk is full');
    };

    const config = makeConfig({
      // Its list fetched, remembered — and then refused.
      channels: async ({ state }) => {
        state.set('token', 'abc');

        throw new Error('the list is gone');
      },
    });

    const summary = await grab([config], { cache, now: NOW, reporter: report.reporter });

    expect(summary.sitesFailed).toBe(1);
    expect(report.events.filter((event) => event.type === 'site:failed')).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ message: 'the list is gone' }) }),
    ]);
    expect(report.events).toContainEqual(
      expect.objectContaining({
        type: 'site:warning',
        message: 'what it remembered could not be saved either: the disk is full',
      }),
    );
    expect(report.events.filter((event) => event.type === 'site:done')).toHaveLength(1);
  });

  it("names a stream's fetches after its requestLabel, where a fetch names none", async () => {
    const report = collect();
    const streamed: StreamSiteConfig = {
      site: 'stream.example',
      channels: [channel('a')],
      days: 1,
      requestLabel: 'pages',
      async *stream({ channels, days, paced }) {
        await paced(async () => 'page 1');
        await paced(async () => 'page 2');
        await paced(async () => 'an episode', { label: 'episodes' });
        yield { channel: channels[0]!, day: days[0]!, programmes: [] };
      },
    };

    await grab([streamed], { cache: new MemoryCache(), now: NOW, reporter: report.reporter });

    expect(doneOf(report.events).requestsBy).toEqual({
      pages: {
        requests: 2,
        requestMs: expect.any(Number),
        waitedMs: expect.any(Number),
        failed: {},
      },
      episodes: {
        requests: 1,
        requestMs: expect.any(Number),
        waitedMs: expect.any(Number),
        failed: {},
      },
    });
  });

  it("sums every site's for the run", async () => {
    const report = collect();
    const sites = ['a.example', 'b.example', 'c.example'].map((site) =>
      makeConfig({ site, ...(site === 'a.example' ? {} : { ky: answering(503) }) }),
    );

    await grab(sites, { cache: new MemoryCache(), now: NOW, reporter: report.reporter });

    expect(report.events.at(-1)).toMatchObject({ type: 'grab:done' });
    expect((report.events.at(-1) as Extract<EpgEvent, { type: 'grab:done' }>).requestsBy).toEqual({
      request: {
        requests: 3,
        requestMs: expect.any(Number),
        waitedMs: expect.any(Number),
        failed: { 503: 2 },
      },
    });
  });

  it('fails the grab, rather than saying it of the site, should a site’s turn throw', async () => {
    const report = collect();
    const fault = new Error('a fault in the package');
    const run = SiteRun.prototype.run;
    const slow = makeConfig({
      site: 'slow.example',
      async request() {
        await new Promise((resolve) => setTimeout(resolve, 30));

        return {};
      },
    });
    // The first site's turn throws; the other is still going.
    const running = vi.spyOn(SiteRun.prototype, 'run').mockImplementation(function (this: SiteRun) {
      return running.mock.calls.length === 1 ? Promise.reject(fault) : run.call(this);
    });

    try {
      await expect(
        grab([makeConfig(), slow], {
          cache: new MemoryCache(),
          now: NOW,
          reporter: report.reporter,
        }),
      ).rejects.toBe(fault);
      // Nothing made up for the site: what it did is not knowable. And the run
      // went on to its end, the other site with it.
      expect(report.events.filter((event) => event.type === 'site:failed')).toEqual([]);
      expect(report.events.filter((event) => event.type === 'site:done')).toEqual([
        expect.objectContaining({ site: 'slow.example', fetched: 1 }),
      ]);
      // Nor said to have finished as it should: it rejects instead.
      expect(report.events.filter((event) => event.type === 'grab:done')).toEqual([]);
    } finally {
      running.mockRestore();
    }
  });

  it('fails the grab with a fault in a site’s turn, though the run was cancelled', async () => {
    const stop = new AbortController();
    const fault = new Error('a fault in the package');
    const running = vi.spyOn(SiteRun.prototype, 'run').mockImplementation(async () => {
      stop.abort(new Error('run cancelled'));

      throw fault;
    });

    try {
      await expect(
        grab([makeConfig()], { cache: new MemoryCache(), now: NOW, signal: stop.signal }),
      ).rejects.toBe(fault);
    } finally {
      running.mockRestore();
    }
  });

  it('lets a cancelled site on this thread wind down before the run answers', async () => {
    const stop = new AbortController();
    const report = collect();
    const slow = new MemoryCache();
    const save = slow.setState.bind(slow);

    // A save that takes a while, as a store across a network does.
    slow.setState = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 50));

      return save(...args);
    };

    await grab(
      [
        makeConfig({
          parseDay({ day, state }) {
            state.set('last', day);
            stop.abort(new Error('run cancelled'));

            return [programme(`${day}T06:00:00.000Z`)];
          },
        }),
      ],
      { cache: slow, now: NOW, signal: stop.signal, reporter: report.reporter },
    );

    // Its turn said to the end, and what it remembered saved, before the run
    // said it was cancelled.
    expect(
      report.events
        .filter((event) => event.type === 'site:done' || event.type === 'run:cancelled')
        .map((event) => event.type),
    ).toEqual(['site:done', 'run:cancelled']);
    expect(await slow.getState('example.com', StateKey.SITE)).toBeDefined();
  });

  it('counts no request a cancel dropped before its turn', async () => {
    const stop = new AbortController();
    const report = collect();
    const config = makeConfig({
      async parseDay({ day, paced }) {
        // Three at once, at a concurrency of one: the first cancels the run,
        // and the other two never get their turn.
        await Promise.allSettled(
          [1, 2, 3].map((n) =>
            paced(
              async () => {
                if (n === 1) {
                  stop.abort(new Error('run cancelled'));
                }

                return n;
              },
              { label: 'detail' },
            ),
          ),
        );

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    await grab([config], {
      cache: new MemoryCache(),
      now: NOW,
      signal: stop.signal,
      reporter: report.reporter,
    });

    expect(doneOf(report.events).requestsBy.detail).toEqual({
      requests: 1,
      requestMs: expect.any(Number),
      waitedMs: expect.any(Number),
      failed: {},
    });
  });

  it('counts a request under way when the cancel came, though it ends after the site does', async () => {
    const stop = new AbortController();
    const report = collect();
    const config = makeConfig({
      // Sent, and still going when the run is cancelled — and when the site
      // says it is done: its source answers after 30ms, cancel or no cancel.
      ky: {
        retry: 0,
        fetch: async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));

          return new Response('{}', { headers: { 'content-type': 'application/json' } });
        },
      },
      async request({ http }) {
        const answer = http.get(`${ANSWERING}epg`).json();

        await new Promise((resolve) => setTimeout(resolve, 5));
        stop.abort(new Error('run cancelled'));

        return answer;
      },
    });

    await grab([config], {
      cache: new MemoryCache(),
      now: NOW,
      signal: stop.signal,
      reporter: report.reporter,
    });

    expect(doneOf(report.events)).toMatchObject({
      requests: 1,
      requestsBy: { request: { requests: 1 } },
    });
  });

  it('lists the labels in the order each was first sent, whichever answered first', async () => {
    const report = collect();
    const config = makeConfig({
      concurrency: 2,
      async parseDay({ day, paced }) {
        await Promise.all([
          paced(() => new Promise((resolve) => setTimeout(resolve, 30)), { label: 'md5' }),
          paced(async () => 'at once', { label: 'programs' }),
        ]);

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    await grab([config], { cache: new MemoryCache(), now: NOW, reporter: report.reporter });

    expect(Object.keys(doneOf(report.events).requestsBy)).toEqual(['request', 'md5', 'programs']);
    expect(
      Object.keys((report.events.at(-1) as Extract<EpgEvent, { type: 'grab:done' }>).requestsBy),
    ).toEqual(['request', 'md5', 'programs']);
  });

  it('refuses a label that is no name', async () => {
    const report = collect();
    const unnamed = makeConfig({ site: 'unnamed.example', requestLabel: '' });
    const numbered = makeConfig({
      site: 'numbered.example',
      async parseDay({ day, paced }) {
        await paced(async () => 'detail', { label: 7 as never });

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    const summary = await grab([unnamed, numbered], {
      cache: new MemoryCache(),
      now: NOW,
      reporter: report.reporter,
    });

    // The site's setting fails the site, as any of its settings would; a call's
    // fails what it was called for.
    expect(report.events).toContainEqual(
      expect.objectContaining({
        type: 'site:failed',
        site: 'unnamed.example',
        error: expect.objectContaining({
          message:
            'Site "unnamed.example": requestLabel names what requests are for, as a word — ' +
            'letters and digits, a letter among them, joined by . _ / or - (got an empty string)',
        }),
      }),
    );
    // As a site that never ran: its `site:done` too, with nothing done.
    expect(report.events).toContainEqual({
      type: 'site:done',
      level: 'info',
      phase: 'grab',
      site: 'unnamed.example',
      requests: 0,
      ms: 0,
      requestMs: 0,
      msBy: { source: 0, held: 0, rateLimit: 0, working: 0, queued: 0, other: 0 },
      requestsBy: {},
      fetched: 0,
      empty: 0,
      fromCache: 0,
      unchanged: 0,
      failed: 0,
      sitesFailed: 1,
    });
    expect(report.events).toContainEqual(
      expect.objectContaining({
        type: 'entry:failed',
        site: 'numbered.example',
        error: expect.objectContaining({
          message: expect.stringMatching(/a request's label names .*\(got a number\)$/),
        }),
      }),
    );
    expect(summary).toMatchObject({ sitesFailed: 1, failed: 1 });
  });

  it('says the whole run though a reporter throws, and rejects with what it threw once done', async () => {
    const fellOver = new Error('the reporter fell over');
    /** A run whose reporter throws at every event of `type`, after keeping it. */
    const throwingAt = async (
      type: EpgEvent['type'],
      config: SiteConfig<unknown>,
      cache: CacheStore = new MemoryCache(),
    ) => {
      const events: EpgEvent[] = [];
      const rejected = await grab([config], {
        cache,
        now: NOW,
        reporter: (event) => {
          events.push(event);

          if (event.type === type) {
            throw fellOver;
          }
        },
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      const done = events.at(-1) as Extract<EpgEvent, { type: 'grab:done' }>;

      return {
        rejected,
        done,
        said: events
          .filter((event) => event.type === 'site:failed' || event.type === 'site:done')
          .map((event) => event.type),
      };
    };

    // At the failure it said: counted, and said, once — its `site:done` after.
    const failing = await throwingAt(
      'site:failed',
      makeConfig({
        channels: () => {
          throw new Error('no lineup');
        },
      }),
    );

    // What it threw, once, with how often and at what.
    expect(failing.rejected).toBeInstanceOf(ReporterError);
    expect((failing.rejected as ReporterError).errors).toEqual([fellOver]);
    expect((failing.rejected as ReporterError).thrown).toEqual([
      { error: fellOver, times: 1, at: { 'site:failed': 1 } },
    ]);
    expect(failing.said).toEqual(['site:failed', 'site:done']);
    expect(failing.done).toMatchObject({ type: 'grab:done', sitesFailed: 1 });

    // At every `site:done`, of a site that did not fail: not made one.
    const finished = await throwingAt('site:done', makeConfig());

    expect((finished.rejected as ReporterError).thrown).toEqual([
      { error: fellOver, times: 1, at: { 'site:done': 1 } },
    ]);
    expect(finished.said).toEqual(['site:done']);
    expect(finished.done).toMatchObject({ type: 'grab:done', fetched: 1, sitesFailed: 0 });

    // At a failure said as it let go — what it remembered could not be saved —
    // which still has its `site:done` said after it.
    const unsaving = new MemoryCache();

    unsaving.setState = async () => {
      throw new Error('the disk is full');
    };

    const unsaved = await throwingAt(
      'site:failed',
      makeConfig({
        parseDay({ day, state }) {
          state.set('last', day);

          return [programme(`${day}T06:00:00.000Z`)];
        },
      }),
      unsaving,
    );

    expect((unsaved.rejected as ReporterError).errors).toEqual([fellOver]);
    expect(unsaved.said).toEqual(['site:failed', 'site:done']);
    expect(unsaved.done).toMatchObject({ fetched: 1, sitesFailed: 1 });

    // At a warning said inside a request's turn: the request sent, and counted.
    const warned = await throwingAt(
      'site:warning',
      makeConfig({
        async parseDay({ day, paced }) {
          for (let id = 0; id <= MANY_LABELS; id++) {
            await paced(async () => id, { label: `item-${id}` });
          }

          return [programme(`${day}T06:00:00.000Z`)];
        },
      }),
    );

    expect((warned.rejected as ReporterError).thrown).toEqual([
      { error: fellOver, times: 1, at: { 'site:warning': 1 } },
    ]);
    expect(warned.done).toMatchObject({ fetched: 1, failed: 0 });
    expect(Object.keys(warned.done.requestsBy)).toHaveLength(MANY_LABELS + 2);
  });

  it('rejects with what a reporter threw at grab:done, though one joined to it is async', async () => {
    const sinkBroke = new Error('sink broke');

    await expect(
      grab([makeConfig()], {
        cache: new MemoryCache(),
        now: NOW,
        reporter: combineReporters(
          async () => {},
          (event) => {
            if (event.type === 'grab:done') {
              throw sinkBroke;
            }
          },
        ),
      }),
    ).rejects.toMatchObject({ thrown: [{ error: sinkBroke, at: { 'grab:done': 1 } }] });
  });

  it('says a site whose error cannot be read, rather than failing the run for it', async () => {
    const { proxy, revoke } = Proxy.revocable(new Error('gone'), {});

    revoke();

    const lines: string[] = [];
    // The JSON reporter, which reads an error's fields.
    const summary = await grab(
      [
        makeConfig({
          channels: () => {
            throw proxy;
          },
        }),
      ],
      {
        cache: new MemoryCache(),
        now: NOW,
        reporter: jsonReporter({
          stream: new Writable({
            write(chunk, _encoding, done) {
              lines.push(String(chunk));
              done();
            },
          }),
        }),
      },
    );

    expect(summary.sitesFailed).toBe(1);
    expect(lines.join('')).toContain('[something that cannot be read]');
  });

  it('names each site its config named nothing, so no reporter is handed none — and two, two', async () => {
    const report = collect();
    const nameless = (): SiteConfig<unknown> => ({ ...makeConfig(), site: undefined as never });

    // An empty name is none either, as it is refused as none.
    const summary = await grab([nameless(), { ...makeConfig(), site: '' }], {
      cache: new MemoryCache(),
      now: NOW,
      reporter: report.reporter,
    });

    expect(
      report.events
        .filter((event) => event.type === 'site:failed' || event.type === 'site:done')
        .map((event) => `${event.type} ${(event as { site: string }).site}`),
    ).toEqual([
      'site:failed a site with no name (1)',
      'site:done a site with no name (1)',
      'site:failed a site with no name (2)',
      'site:done a site with no name (2)',
    ]);
    expect(summary.sitesFailed).toBe(2);
  });

  it('refuses a list handed where its options go, as it does a label', async () => {
    const report = collect();
    const config = makeConfig({
      async parseDay({ day, paced }) {
        await paced(async () => 'detail', ['detail'] as never);

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    await grab([config], { cache: new MemoryCache(), now: NOW, reporter: report.reporter });

    expect(report.events).toContainEqual(
      expect.objectContaining({
        type: 'site:warning',
        message: expect.stringContaining(
          "options are an object, such as { label: 'detail' } (got an array)",
        ),
      }),
    );
    expect(doneOf(report.events).requestsBy.paced).toBeUndefined();
  });

  it('refuses a label handed where its options go, rather than counting it as none', async () => {
    const report = collect();
    const config = makeConfig({
      channels: [channel('one.example'), channel('two.example')],
      async parseDay({ channel: { siteId }, day, paced }) {
        // A different one each time, as a label made from the request would be.
        await paced(async () => 'detail', `detail-${siteId}` as never);

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    const summary = await grab([config], {
      cache: new MemoryCache(),
      now: NOW,
      reporter: report.reporter,
    });
    const message =
      'Site "example.com": a paced request\'s options are an object, such as ' +
      "{ label: 'detail' } (got a string)";

    expect(report.events).toContainEqual(
      expect.objectContaining({
        type: 'entry:failed',
        error: expect.objectContaining({ message }),
      }),
    );
    // Said once for the site, though each was another string.
    expect(report.events.filter((event) => event.type === 'site:warning')).toEqual([
      expect.objectContaining({ message: `${message} — no request is sent with it` }),
    ]);
    expect(summary.failed).toBe(2);
  });

  it('names a label after what is on every object, and counts it as any other', async () => {
    const report = collect();
    const config = makeConfig({
      requestLabel: 'constructor',
      async parseDay({ day, paced }) {
        await paced(
          async () => {
            throw status(404);
          },
          { label: 'toString' },
        ).catch(() => undefined);

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    await grab([config], { cache: new MemoryCache(), now: NOW, reporter: report.reporter });

    expect(doneOf(report.events).requestsBy).toEqual({
      constructor: {
        requests: 1,
        requestMs: expect.any(Number),
        waitedMs: expect.any(Number),
        failed: {},
      },
      toString: {
        requests: 1,
        requestMs: expect.any(Number),
        waitedMs: expect.any(Number),
        failed: { 404: 1 },
      },
    });
    expect((report.events.at(-1) as Extract<EpgEvent, { type: 'grab:done' }>).requestsBy).toEqual(
      doneOf(report.events).requestsBy,
    );
    // Nothing every object has was written to.
    expect(({} as { requests?: unknown }).requests).toBeUndefined();
  });

  it('counts a word written composed and with a combining mark as one label', async () => {
    const report = collect();
    const config = makeConfig({
      requestLabel: 'rela\u0301cie',
      async parseDay({ day, paced }) {
        await paced(async () => 'detail', { label: 'relácie' });
        await paced(async () => 'detail', { label: 'rela\u0301cie' });

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    await grab([config], { cache: new MemoryCache(), now: NOW, reporter: report.reporter });

    expect(doneOf(report.events).requestsBy).toEqual({
      relácie: {
        requests: 3,
        requestMs: expect.any(Number),
        waitedMs: expect.any(Number),
        failed: {},
      },
    });
  });

  it('refuses a label that would not read as one name, or would be the list fetch', async () => {
    for (const [label, said] of [
      [' ', '(got " ")'],
      ['detail: 404', '(got "detail: 404")'],
      ['detail calls', '(got "detail calls")'],
      ['channels', 'cannot be "channels"'],
      // Read as a status beside the ones it is printed with, and put first.
      ['404', '(got "404")'],
      ['2024', '(got "2024")'],
    ] as const) {
      const report = collect();

      await grab([makeConfig({ requestLabel: label })], {
        cache: new MemoryCache(),
        now: NOW,
        reporter: report.reporter,
      });

      expect(report.events).toContainEqual(
        expect.objectContaining({
          type: 'site:failed',
          error: expect.objectContaining({ message: expect.stringContaining(said) }),
        }),
      );
    }

    // What one name may be: words joined, in any script — a letter's marks
    // with it, as a vowel sign or a decomposed accent is.
    for (const label of [
      'detail',
      'detail-page',
      'v2/episodes',
      'podrobnosti_relácie',
      'podrobnosti_rela\u0301cie',
      'विवरण',
      'รายละเอียด',
      'api.1',
    ]) {
      const report = collect();

      await grab([makeConfig({ requestLabel: label })], {
        cache: new MemoryCache(),
        now: NOW,
        reporter: report.reporter,
      });

      // Counted composed, however it was written.
      expect(Object.keys(doneOf(report.events).requestsBy)).toEqual([label.normalize('NFC')]);
    }
  });

  it('throws a paced label that is no name where it is called, past a catch meant for a 404', async () => {
    const report = collect();
    const config = makeConfig({
      async parseDay({ day, paced }) {
        // As a parse does for details: a missing one is no reason to fail.
        await paced(async () => 'detail', { label: '' }).catch(() => undefined);

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    const summary = await grab([config], {
      cache: new MemoryCache(),
      now: NOW,
      reporter: report.reporter,
    });

    // Said, rather than every detail quietly missing.
    expect(summary.failed).toBe(1);
    expect(report.events).toContainEqual(
      expect.objectContaining({
        type: 'entry:failed',
        error: expect.objectContaining({
          message: expect.stringContaining("a request's label names what requests are for"),
        }),
      }),
    );
  });

  it('says a paced label that is no name once for the site, past a try around the await', async () => {
    const report = collect();
    const config = makeConfig({
      channels: [channel('one.example'), channel('two.example')],
      async parseDay({ day, paced }) {
        let detail: string | undefined;

        // As a parse may write it — which catches what is thrown as well.
        try {
          detail = await paced(async () => 'detail', { label: 'detail calls' });
        } catch {
          detail = undefined;
        }

        return [
          { ...programme(`${day}T06:00:00.000Z`), title: [{ value: detail ?? 'no detail' }] },
        ];
      },
    });

    await grab([config], { cache: new MemoryCache(), now: NOW, reporter: report.reporter });

    // Two channel-days that swallowed it, and one warning of the site's.
    expect(
      report.events.filter(
        (event) => event.type === 'site:warning' && event.message.includes('detail calls'),
      ),
    ).toEqual([
      expect.objectContaining({
        site: 'example.com',
        message: expect.stringContaining('— no request is sent with it'),
      }),
    ]);
  });

  it('says a label that is no name once for each kind of mistake, not for each value', async () => {
    const report = collect();
    let calls = 0;
    const config = makeConfig({
      channels: [channel('one.example'), channel('two.example')],
      async parseDay({ day, paced }) {
        calls++;
        // Built afresh for each channel-day, as a parse building its label from
        // what each request is for would: an object, and a url.
        try {
          await paced(async () => 'detail', { label: ['detail'] as never });
        } catch {
          // Thrown where it is called, as a label that is none is.
        }

        await paced(async () => 'detail', { label: `https://example.tv/detail/${calls}` });

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    await grab([config], { cache: new MemoryCache(), now: NOW, reporter: report.reporter });

    // Two channel-days that failed for it, and one warning for each kind.
    expect(report.events.filter((event) => event.type === 'entry:failed')).toHaveLength(2);
    expect(
      report.events
        .filter((event) => event.type === 'site:warning')
        .map((event) => (event as { message: string }).message.match(/\(got (.*)\)/)?.[1]),
    ).toEqual(['an array', '"https://example.tv/detail/1"']);
  });

  it('counts what a site threw that cannot be read as an error, and hands it back as it was', async () => {
    const report = collect();
    // What a site may throw: a value whose every property throws.
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('no reading this');
        },
      },
    );
    let caught: unknown;
    const config = makeConfig({
      async parseDay({ day, paced }) {
        try {
          await paced(
            async () => {
              throw hostile;
            },
            { label: 'detail' },
          );
        } catch (error) {
          caught = error;
        }

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    await grab([config], { cache: new MemoryCache(), now: NOW, reporter: report.reporter });

    expect(caught).toBe(hostile);
    expect(doneOf(report.events).requestsBy.detail).toEqual({
      requests: 1,
      requestMs: expect.any(Number),
      waitedMs: expect.any(Number),
      failed: { error: 1 },
    });
  });

  it('says what a session settled before the run says as the run it joins says it', async () => {
    const hears = new Set(EVENT_TYPES);
    const before: EpgEvent['type'][] = [];
    const after: EpgEvent['type'][] = [];
    // Paced, so its queue says when it is held as well.
    const session = openSession(
      makeConfig({ rateLimit: { requests: MANY_LABELS, perMs: 250 } }),
      new MemoryCache(),
      // Wanting nothing — what the run it joins wants is what it then makes.
      {
        emit: Object.assign((event: EpgEventInput) => void before.push(event.type), {
          hears: new Set<EpgEvent['type']>(),
        }),
      },
    );

    try {
      session.joinRun({
        requested: () => {},
        emit: Object.assign((event: EpgEventInput) => void after.push(event.type), { hears }),
      });

      for (let id = 0; id <= MANY_LABELS; id++) {
        await session.send(async () => id, { label: `item-${id}` });
      }
    } finally {
      session.pacing.dispose();
    }

    expect(before).toEqual([]);
    expect(after).toContain('site:warning');
    expect(after).toContain('pacing:rateLimit');
  });

  it('counts no failure for a cancelled run, nor for a source saying nothing changed', async () => {
    const stop = new AbortController();
    const cancelled = collect();
    const waiting = makeConfig({
      // A source that answers nothing until the call is given up.
      ky: {
        retry: 0,
        fetch: (input) =>
          new Promise((_resolve, reject) => {
            const { signal } = input as Request;

            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            stop.abort(new Error('run cancelled'));
          }),
      },
    });

    await grab([waiting], {
      cache: new MemoryCache(),
      now: NOW,
      signal: stop.signal,
      reporter: cancelled.reporter,
    });

    expect(doneOf(cancelled.events).requestsBy).toEqual({
      request: {
        requests: 1,
        requestMs: expect.any(Number),
        waitedMs: expect.any(Number),
        failed: {},
      },
    });

    const unchanged = collect();

    await grab(
      [
        makeConfig({
          // Answered, and found by the site to say nothing new.
          async request({ http }) {
            await http.get(`${ANSWERING}epg`).json();

            throw new UnchangedError('https://example.com/epg');
          },
        }),
      ],
      { cache: new MemoryCache(), now: NOW, reporter: unchanged.reporter },
    );

    expect(doneOf(unchanged.events).requestsBy).toEqual({
      request: {
        requests: 1,
        requestMs: expect.any(Number),
        waitedMs: expect.any(Number),
        failed: {},
      },
    });
  });

  it('warns a site once whose requests come under many labels, and counts every one', async () => {
    /** A run whose parse sends `n` detail calls, each labelled as one request rather than a kind. */
    const labelled = async (n: number) => {
      const report = collect();

      await grab(
        [
          makeConfig({
            async parseDay({ day, paced }) {
              for (let id = 0; id < n; id++) {
                await paced(async () => id, { label: `item-${id}` });
              }

              return [programme(`${day}T06:00:00.000Z`)];
            },
          }),
        ],
        { cache: new MemoryCache(), now: NOW, reporter: report.reporter },
      );

      return {
        warned: report.events.filter((event) => event.type === 'site:warning'),
        labels: Object.keys(doneOf(report.events).requestsBy),
      };
    };

    // With the planned request's own: as many as a site may have, then one over.
    expect((await labelled(MANY_LABELS - 1)).warned).toEqual([]);
    expect((await labelled(MANY_LABELS)).warned).toEqual([
      expect.objectContaining({
        site: 'example.com',
        message:
          'its requests have come under more than 64 labels — a label names a kind of request, ' +
          'such as detail, not one request: each is counted apart, in site:done and on its line',
      }),
    ]);

    // Once, however many more — and none of them left out.
    const many = await labelled(MANY_LABELS + 20);

    expect(many.warned).toHaveLength(1);
    expect(many.labels).toHaveLength(MANY_LABELS + 21);
  });

  it('counts what a source answered as the cancel came, and not the cancel however it is wrapped', async () => {
    /** What one request failed with, thrown once the run is cancelled. */
    const failedWith = async (
      thrown: (reason: unknown) => unknown,
    ): Promise<Record<string, number> | undefined> => {
      const stop = new AbortController();
      const report = collect();

      await grab(
        [
          makeConfig({
            async parseDay({ paced }) {
              await paced(
                async () => {
                  stop.abort(new Error('run cancelled'));

                  throw thrown(stop.signal.reason);
                },
                { label: 'detail' },
              ).catch(() => {});

              return [];
            },
          }),
        ],
        { cache: new MemoryCache(), now: NOW, signal: stop.signal, reporter: report.reporter },
      );

      return doneOf(report.events).requestsBy.detail?.failed;
    };
    const aborted = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });

    // The source's answer, which the cancel happened to come with.
    expect(await failedWith(() => status(503))).toEqual({ 503: 1 });
    // The cancel, as it is — and beneath what a site made of it.
    expect(await failedWith((reason) => reason)).toEqual({});
    expect(await failedWith((reason) => new Error('gave up', { cause: reason }))).toEqual({});
    expect(await failedWith(() => new Error('gave up', { cause: aborted }))).toEqual({});
  });
});

describe('where a run says a site’s time went', () => {
  const doneOf = (events: EpgEvent[], site = 'example.com') =>
    events.find((event) => event.type === 'site:done' && event.site === site) as Extract<
      EpgEvent,
      { type: 'site:done' }
    >;
  const whole = (msBy: TimeSpent): number => Object.values(msBy).reduce((sum, ms) => sum + ms, 0);
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('gives it to its requests and its own work, and adds up to ms', async () => {
    const report = collect();
    const config = makeConfig({
      // A source that takes 60ms to answer.
      ky: {
        retry: 0,
        fetch: async () => {
          await sleep(60);

          return new Response('{}', { headers: { 'content-type': 'application/json' } });
        },
      },
      parseDay({ day }) {
        // Thirty milliseconds of work of its own, on this thread.
        const until = performance.now() + 30;

        while (performance.now() < until) {
          // Working.
        }

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    await grab([config], { cache: new MemoryCache(), now: NOW, reporter: report.reporter });

    const { ms, msBy } = doneOf(report.events);

    expect(msBy.source).toBeGreaterThanOrEqual(50);
    expect(msBy.working).toBeGreaterThanOrEqual(25);
    expect(whole(msBy)).toBe(ms);
  });

  it('says its work waited for a slot another site held', async () => {
    const report = collect();
    // The run's one slot, held a while by a parse waiting on no request.
    const holding = makeConfig({
      site: 'holding.example',
      async parseDay({ day }) {
        await sleep(120);

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });
    const waiting = makeConfig({
      site: 'waiting.example',
      async request() {
        await sleep(20);

        return {};
      },
    });

    await grab([holding, waiting], {
      cache: new MemoryCache(),
      now: NOW,
      localConcurrency: 1,
      reporter: report.reporter,
    });

    const { ms, msBy } = doneOf(report.events, 'waiting.example');

    expect(msBy.queued).toBeGreaterThanOrEqual(60);
    expect(whole(msBy)).toBe(ms);
  });

  it('times a list settled before the grab only while its request is out', async () => {
    const session = openSession(makeConfig(), new MemoryCache());

    try {
      await session.send(
        async () => {
          await sleep(30);

          return [];
        },
        { label: 'channels' },
      );
      // Settled: a hold now, waiting for the turn, is no time of its.
      session.clock.held(true);
      await sleep(30);

      expect(session.clock.spent().source).toBeGreaterThanOrEqual(25);
      expect(session.clock.spent().held).toBe(0);
    } finally {
      session.pacing.dispose();
    }
  });

  it('says how long each kind of request waited for its turn', async () => {
    const report = collect();
    const config = makeConfig({
      channels: [channel('one.example'), channel('two.example')],
      // The second planned request waits for the window.
      rateLimit: { requests: 1, perMs: 80 },
      async parseDay({ day, paced }) {
        // Three at once, one at a time: the second and third wait their turn.
        await Promise.all(
          ['a', 'b', 'c'].map((id) =>
            paced(
              async () => {
                await sleep(30);

                return id;
              },
              { label: 'detail' },
            ),
          ),
        );

        return [programme(`${day}T06:00:00.000Z`)];
      },
    });

    await grab([config], { cache: new MemoryCache(), now: NOW, reporter: report.reporter });

    const { request, detail } = doneOf(report.events).requestsBy;

    expect(request!.waitedMs).toBeGreaterThanOrEqual(30);
    // Each channel-day's three: the second waits one, the third two — and
    // the window, which every request is under.
    expect(detail!.waitedMs).toBeGreaterThanOrEqual(150);
  });
});

describe('what a site can say, and from where', () => {
  it('lets a fetched channel list speak, which it had no way to before', async () => {
    // `request` and `parseDay` always had `log`/`warn`; `channels` was handed
    // nothing but `http` and a signal, so an author debugging a lineup had
    // console.log and nothing else.
    const cache = new MemoryCache();
    const report = collect();

    await grab(
      [
        {
          site: 'example.com',
          channels: ({ log, warn }) => {
            log('read the lineup', { page: 1, of: 2 });
            warn('a channel moved', { from: 'old', to: 'new' });

            return [channel('a')];
          },
          request: async () => ({}),
          parseDay: () => [],
        } as SiteConfig<unknown>,
      ],
      { cache, now: NOW, days: 1, reporter: report.reporter },
    );

    expect(report.of('site:note')).toContainEqual(
      expect.objectContaining({
        site: 'example.com',
        message: 'read the lineup',
        data: { page: 1, of: 2 },
      }),
    );
    expect(report.of('site:warning')).toContainEqual(
      expect.objectContaining({ message: 'a channel moved', data: { from: 'old', to: 'new' } }),
    );
  });

  it('carries the fields from a request and a parse too', async () => {
    const cache = new MemoryCache();
    const report = collect();

    await grab(
      [
        {
          site: 'example.com',
          channels: [channel('a')],
          request: async ({ log }) => {
            log('asking', { attempt: 1 });

            return {};
          },
          parseDay: ({ warn }) => {
            warn('short day', { programmes: 0 });

            return [];
          },
        } as SiteConfig<unknown>,
      ],
      { cache, now: NOW, days: 1, reporter: report.reporter },
    );

    expect(report.of('site:note')).toContainEqual(
      expect.objectContaining({ message: 'asking', data: { attempt: 1 } }),
    );
    expect(report.of('site:warning')).toContainEqual(
      expect.objectContaining({ message: 'short day', data: { programmes: 0 } }),
    );
  });

  it('says nothing at all when a caller has nowhere to put it', async () => {
    // `--list-channels` writes a document to stdout and has no room for a
    // commentary in the middle of it, so a caller without a reporter drops
    // them rather than the site having to know who is asking.
    let said = 0;
    const channels = await resolveChannels({
      site: 'example.com',
      channels: ({ log, warn }) => {
        log('read the lineup');
        warn('and a warning');
        said += 2;

        return [channel('a')];
      },
      request: async () => ({}),
      parseDay: () => [],
    } as SiteConfig<unknown>);

    // Called, and dropped — not refused, which would make a site crash for
    // saying something.
    expect(said).toBe(2);
    expect(channels).toHaveLength(1);
  });
});

describe('how much of a guide may be missing', () => {
  /** A summary of `failed` losses out of `total` channel-days accounted for. */
  function summary(failed: number, total: number, sitesFailed = 0): GrabSummary {
    return {
      fetched: total - failed,
      empty: 0,
      fromCache: 0,
      unchanged: 0,
      failed,
      sitesFailed,
    };
  }

  it('counts nothing missing as a success, and anything missing as a failure by default', () => {
    expect(fellShort(summary(0, 100))).toBe(false);
    expect(fellShort(summary(1, 100))).toBe(true);
  });

  it('allows up to a count of channel-days, inclusive', () => {
    expect(fellShort(summary(19, 100), 20)).toBe(false);
    // Exactly the allowance passes, which is how "up to 20" reads.
    expect(fellShort(summary(20, 100), 20)).toBe(false);
    expect(fellShort(summary(21, 100), 20)).toBe(true);

    // A count from a command line arrives as a string, and means the same.
    expect(fellShort(summary(20, 100), '20')).toBe(false);
  });

  it('allows up to a share of what the run accounted for', () => {
    expect(fellShort(summary(5, 100), '5%')).toBe(false);
    expect(fellShort(summary(6, 100), '5%')).toBe(true);

    // The same share of a much larger guide is a much larger number of days —
    // which is the point of asking for it as a share.
    expect(fellShort(summary(300, 10_000), '5%')).toBe(false);
    expect(fellShort(summary(600, 10_000), '5%')).toBe(true);
  });

  it('counts what came from the cache or was unchanged towards the total', () => {
    // A run that fetched almost nothing because the cache was fresh has not
    // therefore lost most of its guide: the denominator is everything the run
    // has an answer about, not just what it asked the network for.
    const mostlyCached: GrabSummary = {
      fetched: 10,
      empty: 0,
      fromCache: 900,
      unchanged: 80,
      failed: 10,
      sitesFailed: 0,
    };

    expect(fellShort(mostlyCached, '5%')).toBe(false);
    // 10 of the 1,000 it accounted for, so exactly 1% — inclusive, as a count is.
    expect(fellShort(mostlyCached, '1%')).toBe(false);
    // And a share may be fractional, since 1% of a large guide is a lot of days.
    expect(fellShort(mostlyCached, '0.5%')).toBe(true);
  });

  it('does not count a day that came back empty as missing', () => {
    // A channel with nothing on is an answer, and `empty` is already part of
    // `fetched` — counting it again would say the run went better than it did.
    const quiet: GrabSummary = {
      fetched: 100,
      empty: 40,
      fromCache: 0,
      unchanged: 0,
      failed: 0,
      sitesFailed: 0,
    };

    expect(fellShort(quiet)).toBe(false);
    expect(fellShort(quiet, 0)).toBe(false);
  });

  it('never forgives a site that answered nothing, whatever the allowance', () => {
    // There is no grid to weigh it against, so a source that is entirely down
    // would otherwise score as one lost channel-day in thousands.
    expect(fellShort(summary(0, 1000, 1), '50%')).toBe(true);
    expect(fellShort(summary(0, 1000, 1), 1000)).toBe(true);
    expect(fellShort(summary(0, 1000, 1))).toBe(true);
  });

  it('says what is wrong with a value that is not an allowance', () => {
    expect(() => resolveAllowance('', '--allow-missing')).toThrow(/expected a number/);
    expect(() => resolveAllowance('lots', '--allow-missing')).toThrow(/expected a number/);
    expect(() => resolveAllowance('-1', '--allow-missing')).toThrow(/expected a number/);
    expect(() => resolveAllowance('101%', '--allow-missing')).toThrow(/cannot exceed 100%/);
    // The likeliest slip of all, and the one worth naming: a share written as
    // a fraction would otherwise be a count of zero-point-something days.
    expect(() => resolveAllowance('0.05', '--allow-missing')).toThrow(/did you mean 0.05%/);
  });

  it('reads both forms the way they are written', () => {
    expect(resolveAllowance(20, 'allowMissing')).toEqual({ of: 'days', value: 20 });
    expect(resolveAllowance('20', 'allowMissing')).toEqual({ of: 'days', value: 20 });
    expect(resolveAllowance(' 5% ', 'allowMissing')).toEqual({ of: 'share', value: 0.05 });
    expect(resolveAllowance('100%', 'allowMissing')).toEqual({ of: 'share', value: 1 });
  });
});
