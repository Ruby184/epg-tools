/**
 * The guide mounted on a server that is not this package's.
 *
 * `serveGuide`'s own suite covers the answering — this covers the seam: that
 * the same answer comes out of a route in somebody's app, that the transports
 * carry it faithfully, and that a handler nobody closes is a handler still
 * holding a cache.
 */

import { EventEmitter } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { connect, constants, createSecureServer } from 'node:http2';
import { createServer as createHttpsServer, get as httpsGet } from 'node:https';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { XmltvDate } from '../src/xmltv/date.js';
import { CacheManager, MemoryCacheDriver } from '../src/cache/main.js';
import type { CacheStore } from '../src/cache/types.js';
import type { EpgConfig } from '../src/config.js';
import type { EpgEventMap } from '../src/core/events.js';
import type { GrabberChannel } from '../src/grabber/types.js';
import { createGuideHandler, serveGuide, type GuideHandler } from '../src/serve/main.js';
import type { XmltvProgramme, XmltvTextValue } from '../src/xmltv/types.js';
import { CERT, KEY } from './fixtures/self-signed.js';
import { collect } from './reporting.js';

const NOW = new Date('2026-09-03T05:00:00.000Z');
const DAY = '2026-09-03';

function programme(channel: string, hour: number): XmltvProgramme {
  return {
    channel,
    start: XmltvDate.from(new Date(`${DAY}T0${hour}:00:00.000Z`)),
    title: [{ value: 'Show' }],
  };
}

function configFor(channels: string[], serve: EpgConfig['serve'] = {}): EpgConfig {
  return {
    sites: [
      {
        site: 'example.tv',
        channels: channels.map((id) => ({ xmltvId: id, siteId: id, name: id })),
        request: async () => ({}),
        parseDay: () => [],
      },
    ],
    days: 1,
    output: 'guide.xml',
    serve,
  };
}

async function cacheWith(entries: Record<string, XmltvProgramme[]>): Promise<CacheStore> {
  const cache = new CacheManager({ driver: new MemoryCacheDriver() });

  for (const [channelId, programmes] of Object.entries(entries)) {
    await cache.write({ site: 'example.tv', channelId, day: DAY }, programmes, {
      grabbedAt: '2026-09-03T04:00:00.000Z',
    });
  }

  return cache;
}

let handlers: GuideHandler[] = [];
let listening: Server[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    listening.map(
      async (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(handlers.map((handler) => handler.close()));
  handlers = [];
  listening = [];
});

async function handlerFor(
  config: EpgConfig,
  cache: CacheStore,
  options: Parameters<typeof createGuideHandler>[1] = {},
): Promise<GuideHandler> {
  const handler = await createGuideHandler(config, { now: NOW, cache, ...options });

  handlers.push(handler);

  return handler;
}

/** One request for the guide, by a client that has the one `etag` names, or none. */
async function poll(handler: GuideHandler, etag?: string) {
  const answer = await handler.answer({
    headers: etag === undefined ? {} : { 'if-none-match': etag },
    route: 'guide',
  });
  let xml = '';

  for await (const chunk of (answer.body ?? []) as AsyncIterable<Uint8Array>) {
    xml += Buffer.from(chunk).toString();
  }

  return { status: answer.status, etag: answer.headers['etag']!, xml };
}

describe('a guide’s validators', () => {
  it('change when merge.union does, though it is carried settled', async () => {
    const cache = await cacheWith({ one: [programme('one', 6)] });
    const etag = async (merge: EpgConfig['merge']) => {
      const handler = await handlerFor(
        { ...configFor(['one']), ...(merge ? { merge } : {}) },
        cache,
      );

      return (await handler.answer({ headers: {}, route: 'guide' })).headers['etag'];
    };

    const categories = await etag({ union: { category: 'exact' } });

    // Two unions a server would write differently from, which a fingerprint of
    // the settled union's own keys could not tell apart.
    expect(await etag({ union: { desc: 'exact' } })).not.toBe(categories);
    expect(await etag({ union: { category: 'exact' } })).toBe(categories);
  });

  it('change when the date its meta says does', async () => {
    const cache = await cacheWith({ one: [programme('one', 6)] });
    const etag = async (date: string) => {
      const handler = await handlerFor(
        { ...configFor(['one']), meta: { date: XmltvDate.parse(date) } },
        cache,
      );

      return (await handler.answer({ headers: {}, route: 'guide' })).headers['etag'];
    };

    const september = await etag('20260901');

    expect(await etag('20260902')).not.toBe(september);
    expect(await etag('20260901')).toBe(september);
  });

  const site = configFor(['one']).sites[0]!;
  const other = { ...site, site: 'other.tv' };

  // What a server started again may make of the same cache.
  it.each<[string, Partial<EpgConfig>]>([
    ['the order of the sites', { sites: [other, site] }],
    [
      'a site’s transform',
      { sites: [{ ...site, transform: (each) => ({ ...each, new: true }) }, other] },
    ],
    [
      'a site’s channelInfo',
      { sites: [{ ...site, channelInfo: (_channel, element) => element('One') }, other] },
    ],
    ['the time zone', { timeZone: 'Europe/Bratislava' }],
    ['what is derived', { derived: [{ xmltvId: 'one.late', from: 'one', offset: 120 }] }],
    // It is written out of its source's entries, and asks for none of its own.
    ['a derived channel that is not selected', { channels: ['one'] }],
  ])('change with %s', async (_what, changed) => {
    const cache = await cacheWith({ one: [programme('one', 6)] });
    // As many programmes as the first site has, and from the same grab.
    await cache.write({ site: 'other.tv', channelId: 'one', day: DAY }, [programme('one', 7)], {
      grabbedAt: '2026-09-03T04:00:00.000Z',
    });
    const config: EpgConfig = {
      ...configFor([]),
      sites: [site, other],
      timeZone: 'UTC',
      derived: [{ xmltvId: 'one.late', from: 'one', offset: 60 }],
      channels: ['one', 'one.late'],
    };
    const { etag } = await poll(await handlerFor(config, cache));

    expect((await poll(await handlerFor({ ...config, ...changed }, cache), etag)).status).toBe(200);
    expect((await poll(await handlerFor(config, cache), etag)).status).toBe(304);
  });

  // An hour apart, and the same two days for the guide's one: only what a
  // `transform` is told by the clock differs.
  it('change with the zone a site’s days are in', async () => {
    const cache = await cacheWith({ one: [programme('one', 6)] });
    const etag = async (dayZone: string) => {
      const config = { ...configFor([]), sites: [{ ...site, dayZone }], timeZone: 'UTC' };

      return (await poll(await handlerFor(config, cache))).etag;
    };

    expect(await etag('Europe/London')).not.toBe(await etag('Europe/Bratislava'));
    expect(await etag('Europe/London')).toBe(await etag('Europe/London'));
  });

  // Nothing is grabbed in any of these: the cache is as it was, and the guide
  // is not.
  it.each<[string, Partial<GrabberChannel>, Partial<GrabberChannel>, string]>([
    ['name', { name: 'One HD' }, {}, '<display-name>One HD</display-name>'],
    ['logo', { logo: 'https://example.tv/one.png' }, {}, 'https://example.tv/one.png'],
    ['number, which its channelInfo writes', { data: { lcn: 7 } }, {}, '<lcn>7</lcn>'],
    // Not in the guide itself, and what its `derived` goes by.
    ['neighbour, which a derived channel goes by', {}, { data: { shift: 60 } }, 'id="one.late"'],
  ])('change with a channel’s %s', async (_what, one, two, says) => {
    const cache = await cacheWith({ one: [programme('one', 6)] });
    let channels: GrabberChannel[] = [
      { xmltvId: 'one', siteId: '1', name: 'One' },
      { xmltvId: 'two', siteId: '2', name: 'Two' },
    ];
    const handler = await handlerFor(
      {
        ...configFor([]),
        sites: [
          {
            ...site,
            channels: () => channels,
            channelInfo: (channel, element) => {
              const { lcn } = (channel.data ?? {}) as { lcn?: number };

              return lcn === undefined
                ? element()
                : element().extra({ name: 'lcn', value: String(lcn) });
            },
          },
        ],
        channels: ['one', 'one.late'],
        derived: ({ channels: all }) =>
          all.flatMap(({ data }) => {
            const { shift } = (data ?? {}) as { shift?: number };

            return shift ? [{ xmltvId: 'one.late', from: 'one', offset: shift }] : [];
          }),
      },
      cache,
      { revalidateMs: 0, sitesMaxAgeMs: 0 },
    );

    const before = await poll(handler);
    expect(before.xml).not.toContain(says);
    expect((await poll(handler, before.etag)).status).toBe(304);

    channels = [
      { ...channels[0]!, ...one },
      { ...channels[1]!, ...two },
    ];

    const after = await poll(handler, before.etag);
    expect(after.status).toBe(200);
    expect(after.xml).toContain(says);
    expect((await poll(handler, after.etag)).status).toBe(304);
  });

  it('stay where a list has something new that the guide does not say', async () => {
    let asked = 0;
    const handler = await handlerFor(
      {
        ...configFor([]),
        sites: [
          {
            ...site,
            channels: () => {
              asked++;

              return [
                {
                  xmltvId: 'one',
                  siteId: '1',
                  data: {
                    // As a playlist that signs its urls has it, each time it is fetched.
                    url: `https://example.tv/1?key=${asked}`,
                    // As a list has it before it was in the cache, and after.
                    names: [{ value: 'One', ...(asked === 1 ? { lang: undefined } : {}) }],
                  },
                },
                // And one that is not selected.
                { xmltvId: 'two', siteId: '2', data: { names: [{ value: `Two ${asked}` }] } },
              ];
            },
            channelInfo: ({ xmltvId, data }) => ({
              id: xmltvId,
              displayName: (data as { names: XmltvTextValue[] }).names,
            }),
          },
        ],
        channels: ['one'],
      },
      await cacheWith({ one: [programme('one', 6)] }),
      { revalidateMs: 0, sitesMaxAgeMs: 0 },
    );
    const { etag } = await poll(handler);

    expect((await poll(handler, etag)).status).toBe(304);
    expect(asked).toBe(2);
  });

  it.each([
    ['a grab has been', 'grab', 'never'],
    ['a grab has been, which a health check saw first', 'grab', 'before'],
    ['a grab has been, which a health check is looking at', 'grab', 'meanwhile'],
    ['it is to be read again, whatever a health check saw since', 'reload', 'before'],
    ['it is to be read again, though a health check is looking', 'reload', 'meanwhile'],
  ])('change with a list as soon as %s', async (_what, event, checked) => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });

    let asked = 0;
    let name = 'One';
    const cache = await cacheWith({ one: [programme('one', 6)] });
    const handler = await handlerFor(
      {
        ...configFor([]),
        sites: [
          {
            ...site,
            channels: () => {
              asked++;

              return [{ xmltvId: 'one', siteId: '1', name }];
            },
          },
        ],
      },
      cache,
      // Neither of which waits for them to be old.
      { sitesMaxAgeMs: Infinity },
    );
    const { etag } = await poll(handler);

    name = 'One HD';
    vi.advanceTimersByTime(60_000);
    expect((await poll(handler, etag)).status).toBe(304);

    if (event === 'grab') {
      await cache.write({ site: 'example.tv', channelId: 'one', day: DAY }, [programme('one', 6)], {
        grabbedAt: '2026-09-03T04:30:00.000Z',
      });
    } else {
      handler.reload();
    }

    vi.advanceTimersByTime(60_000);

    const check =
      checked === 'never' ? undefined : handler.answer({ headers: {}, route: 'health' });

    // A moment before the poll, or not done yet as that comes: it is not to
    // make do with what the check sees.
    if (checked === 'before') {
      await check;
      expect(asked).toBe(1);
    }

    expect((await poll(handler, etag)).xml).toContain('<display-name>One HD</display-name>');
    await check;

    // Once for that, and not again by the polls after it.
    vi.advanceTimersByTime(60_000);
    await poll(handler);
    expect(asked).toBe(2);
  });

  it.each([
    ['an hour between two looks at that', { revalidateMs: 3_600_000 }, 3_600_000],
    ['lists that are never to be old', { sitesMaxAgeMs: 0 }, 1000],
  ])('have no list read more often than the cache, with %s', async (_what, options, apart) => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });

    let asked = 0;
    const handler = await handlerFor(
      {
        ...configFor([]),
        sites: [
          {
            ...site,
            channels: () => {
              asked++;

              return [{ xmltvId: 'one', siteId: '1' }];
            },
          },
        ],
      },
      await cacheWith({ one: [programme('one', 6)] }),
      options,
    );

    await poll(handler);
    vi.advanceTimersByTime(apart - 1);
    await poll(handler);
    expect(asked).toBe(1);

    vi.advanceTimersByTime(1);
    await poll(handler);
    expect(asked).toBe(2);
  });

  it('have no poll read the lists for a function that never says the same', async () => {
    let asked = 0;
    let said = 0;
    const handler = await handlerFor(
      {
        ...configFor([]),
        sites: [
          {
            ...site,
            channels: () => {
              asked++;

              return [{ xmltvId: 'one', siteId: '1' }];
            },
            channelInfo: (_channel, element) => element().displayName(`One ${++said}`),
          },
        ],
        derived: () => [{ xmltvId: 'two', from: 'one', offset: 60, name: `Two ${++said}` }],
      },
      await cacheWith({ one: [programme('one', 6)] }),
      { revalidateMs: 0 },
    );
    const { etag } = await poll(handler);

    expect((await poll(handler, etag)).status).toBe(304);
    expect((await poll(handler, etag)).status).toBe(304);
    expect(asked).toBe(1);
  });

  it('leave a channelInfo that throws to the guide, which may not ask it', async () => {
    let name = 'One';
    const handler = await handlerFor(
      {
        ...configFor([]),
        sites: [
          { ...site, channels: () => [{ xmltvId: 'one', siteId: '1', name }] },
          {
            ...other,
            channelInfo: () => {
              throw new Error('no such field');
            },
          },
        ],
        merge: { channelStrategy: 'first-wins' },
      },
      await cacheWith({ one: [programme('one', 6)] }),
      { revalidateMs: 0, sitesMaxAgeMs: 0 },
    );
    const before = await poll(handler);

    expect(before.xml).toContain('<display-name>One</display-name>');
    expect((await poll(handler, before.etag)).status).toBe(304);
    expect((await handler.answer({ headers: {}, route: 'health' })).status).toBe(200);

    name = 'One HD';
    expect((await poll(handler, before.etag)).xml).toContain('<display-name>One HD</display-name>');
  });
});

/** An app of somebody's own: a few routes, one of which is the guide. */
async function mount(handler: GuideHandler, routes: (handler: GuideHandler) => Server) {
  const server = routes(handler);

  listening.push(server);

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('createGuideHandler', () => {
  it('answers a route of an app’s own with the guide, and leaves its other routes alone', async () => {
    const handler = await handlerFor(
      configFor(['one']),
      await cacheWith({ one: [programme('one', 6)] }),
    );
    const guideRoute = handler.node('guide');
    const healthRoute = handler.node('health');
    const url = await mount(handler, () =>
      createServer((request, response) => {
        if (request.url === '/epg.xml') {
          void guideRoute(request, response);

          return;
        }

        if (request.url === '/healthz') {
          void healthRoute(request, response);

          return;
        }

        response.writeHead(200, { 'content-type': 'text/plain' }).end('mine\n');
      }),
    );

    const guide = await fetch(`${url}/epg.xml`);

    expect(guide.status).toBe(200);
    expect(await guide.text()).toContain('<channel id="one">');
    // The same validators as the server's: it is the same answer.
    expect(guide.headers.get('etag')).toMatch(/^W\//);

    // Named `route`, so the path is the app's business rather than the
    // config's — `/healthz` is nowhere in `serve.health`.
    const health = await fetch(`${url}/healthz`);

    expect(health.status).toBe(200);
    expect(((await health.json()) as { ok: boolean }).ok).toBe(true);

    // And nothing of the app's was swallowed.
    expect(await (await fetch(`${url}/whatever`)).text()).toBe('mine\n');
  });

  it('routes for itself when nobody says which answer they want', async () => {
    const handler = await handlerFor(
      configFor(['one'], { path: '/g.xml', health: '/h' }),
      await cacheWith({ one: [programme('one', 6)] }),
    );
    const url = await mount(handler, ({ node }) => createServer(node()));

    expect(handler.guidePath).toBe('/g.xml');
    expect(handler.healthPath).toBe('/h');
    expect(await (await fetch(`${url}/g.xml`)).text()).toContain('<channel id="one">');
    expect((await fetch(`${url}/h`)).status).toBe(200);
    // Which is the half that makes it a whole server, and the half that makes
    // `app.use(handler.node())` wrong for an app with routes of its own.
    expect((await fetch(`${url}/anything`)).status).toBe(404);
  });

  it('reads a path out of a request target or a whole url, and routes nothing else', async () => {
    const handler = await handlerFor(
      configFor(['one']),
      await cacheWith({ one: [programme('one', 6)] }),
    );

    const statusOf = async (url: string | undefined): Promise<number> =>
      (await handler.answer({ headers: {}, ...(url === undefined ? {} : { url }) })).status;

    // What Node and fastify hand over, and what a `Request` carries.
    expect(await statusOf('/guide.xml?days=3')).toBe(200);
    expect(await statusOf('https://pi.local/guide.xml')).toBe(200);
    expect(await statusOf('/health')).toBe(200);
    expect(await statusOf('/nope')).toBe(404);
    expect(await statusOf(undefined)).toBe(404);
    // A target nothing can parse routes nowhere — and does not throw where
    // every answer is decided, which would be a 500 anyone could ask for.
    expect(await statusOf('http://[')).toBe(404);
  });

  it('answers the health check as the object it is', async () => {
    // What an app with a `/status` of its own needs: the state to put inside
    // it, rather than the JSON of a response it asked itself for and then has
    // to parse back.
    const handler = await handlerFor(
      configFor(['one']),
      await cacheWith({ one: [programme('one', 6)] }),
    );

    const { status, headers, body } = await handler.answer({ headers: {}, route: 'health' });

    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, counts: { present: 1, expected: 1 } });
    expect(headers['content-type']).toBe('application/json; charset=utf-8');
    // The bytes are the sender's business, and so is their length, which is
    // only knowable once they exist.
    expect(headers['content-length']).toBeUndefined();

    // Which every transport then supplies, each in its own way.
    const overHttp = await handler.fetch('health')(new Request('https://pi.local/h'));

    expect(await overHttp.json()).toEqual(body);
  });

  it('answers health checks while guide requests wait for a source', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });

    const list = [{ xmltvId: 'one', siteId: 'one', name: 'one' }];
    const asked = Promise.withResolvers<void>();
    const source = Promise.withResolvers<typeof list>();
    // At once for the first request, and then only when the test lets it.
    const channels = vi
      .fn(() => {
        asked.resolve();

        return source.promise;
      })
      .mockResolvedValueOnce(list);
    const cache = await cacheWith({ one: [programme('one', 6)] });
    const looks = vi.spyOn(cache, 'getMetas');
    const config = configFor([]);
    const handler = await handlerFor(
      { ...config, sites: config.sites.map((site) => ({ ...site, channels })) },
      cache,
    );
    const check = async () => (await handler.answer({ headers: {}, route: 'health' })).body;

    await poll(handler);
    await cache.write({ site: 'example.tv', channelId: 'one', day: DAY }, [programme('one', 6)], {
      grabbedAt: '2026-09-03T04:30:00.000Z',
    });
    vi.advanceTimersByTime(1000);

    // Which sees the grab, and so has the lists read again.
    const first = poll(handler);

    await asked.promise;

    // By a look a second, as at any other time.
    for (const times of [2, 3]) {
      for (const health of [await check(), await check()]) {
        expect(health).toMatchObject({ ok: true, grabbedAt: '2026-09-03T04:30:00.000Z' });
      }

      expect(looks).toHaveBeenCalledTimes(times);
      vi.advanceTimersByTime(1000);
    }

    // And another guide request waits with the first, with no look of its own
    // at a cache that is read as the lists come.
    const second = poll(handler);

    source.resolve(list);
    expect(await second).toEqual(await first);
    expect(looks).toHaveBeenCalledTimes(4);
    expect(channels).toHaveBeenCalledTimes(2);
  });

  it('keeps what a guide request read, though a health check begun before it ends later', async () => {
    const cache = await cacheWith({ one: [programme('one', 6)], two: [programme('two', 6)] });
    const looked = Promise.withResolvers<void>();
    let ids = ['one'];
    const config = configFor([]);
    const handler = await handlerFor(
      {
        ...config,
        sites: config.sites.map((site) => ({
          ...site,
          channels: () => ids.map((id) => ({ xmltvId: id, siteId: id })),
        })),
      },
      cache,
      { revalidateMs: 0 },
    );
    const counts = async () =>
      (await handler.answer({ headers: {}, route: 'health' })).body?.counts.expected;

    expect(await counts()).toBe(1);

    ids = ['one', 'two'];
    handler.reload();

    const getMetas = cache.getMetas.bind(cache);

    vi.spyOn(cache, 'getMetas').mockImplementationOnce(async (keys) => {
      await looked.promise;

      return getMetas(keys);
    });

    const check = counts();

    expect((await poll(handler)).xml).toContain('<channel id="two">');
    looked.resolve();
    expect(await check).toBe(1);
    expect(await counts()).toBe(2);
  });

  it('sees what its own grab has brought, though a health check was looking as that ended', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });

    const cache = await cacheWith({});
    const getMetas = cache.getMetas.bind(cache);
    const ended = Promise.withResolvers<void>();
    let check: Promise<number | undefined> | undefined;
    const config = configFor(['one']);
    const handler = await handlerFor(
      {
        ...config,
        sites: config.sites.map((site) => ({
          ...site,
          request: async () => {
            vi.advanceTimersByTime(60_000);
            vi.spyOn(cache, 'getMetas').mockImplementationOnce(async (keys) => {
              const metas = await getMetas(keys);

              await ended.promise;

              return metas;
            });
            check = present();

            return {};
          },
          parseDay: () => [programme('one', 6)],
        })),
      },
      cache,
      {
        grab: async ({ from, runs, cached }) => {
          if (runs > 0) {
            ended.resolve();

            return undefined;
          }

          // The lists are in hand before it starts, for the check to look over.
          await cached();

          return from;
        },
      },
    );
    const present = async () =>
      (await handler.answer({ headers: {}, route: 'health' })).body?.counts.present;

    await ended.promise;
    expect(await check).toBe(0);
    expect(await present()).toBe(1);
  });

  it('reads the cache once for the polls and health checks that arrive together', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });

    const cache = await cacheWith({ one: [programme('one', 6)] });
    const asked = vi.spyOn(cache, 'getMetas');
    const handler = await handlerFor(configFor(['one']), cache, { revalidateMs: 60_000 });
    const all = async () =>
      Promise.all(
        Array.from({ length: 8 }, async (_, each) =>
          handler.answer({ headers: {}, route: each % 2 === 0 ? 'guide' : 'health' }),
        ),
      );

    // As the lists are read, and then over the ones in hand.
    for (const times of [1, 2]) {
      await all();
      expect(asked).toHaveBeenCalledTimes(times);

      vi.advanceTimersByTime(59_999);
      await all();
      expect(asked).toHaveBeenCalledTimes(times);

      vi.advanceTimersByTime(1);
    }
  });

  it('asks the cache again after it failed', async () => {
    const cache = await cacheWith({ one: [programme('one', 6)] });
    const asked = vi.spyOn(cache, 'getMetas');
    const handler = await handlerFor(configFor(['one']), cache, { revalidateMs: 0 });
    const check = async () => (await handler.answer({ headers: {}, route: 'health' })).status;

    // As the lists are read, and then over those.
    for (let each = 0; each < 2; each++) {
      asked.mockRejectedValueOnce(new Error('database is locked'));
      expect(await check()).toBe(500);
      expect(await check()).toBe(200);
    }
  });

  it('keeps a site’s last list while fetching it again fails, and serves the rest', async () => {
    let asked = 0;
    const run = collect();
    const config: EpgConfig = {
      ...configFor(['one']),
      sites: [
        ...configFor(['one']).sites,
        {
          site: 'flaky.tv',
          channels: async () => {
            asked += 1;

            if (asked > 1) {
              throw new Error('Request failed with status code 429');
            }

            return [{ xmltvId: 'two', siteId: 'two', name: 'two' }];
          },
          request: async () => ({}),
          parseDay: () => [],
        },
        {
          site: 'down.tv',
          channels: async () => {
            throw new Error('Request failed with status code 503');
          },
          request: async () => ({}),
          parseDay: () => [],
        },
      ],
    };
    // The lists read again on every request, as they are once the default ten
    // minutes have passed.
    const handler = await handlerFor(config, await cacheWith({ one: [programme('one', 6)] }), {
      sitesMaxAgeMs: 0,
      revalidateMs: 0,
      reporter: run.reporter,
    });

    const channelsServed = async (): Promise<string[]> => {
      const answer = await handler.answer({ headers: {}, route: 'guide' });
      let xml = '';

      expect(answer.status).toBe(200);

      for await (const chunk of answer.body as AsyncIterable<Uint8Array>) {
        xml += Buffer.from(chunk).toString();
      }

      return [...xml.matchAll(/<channel id="([^"]+)"/g)].map((match) => match[1]!);
    };

    expect(await channelsServed()).toEqual(['one', 'two']);
    // Refused this time, and still in the guide: one `429` while a consumer
    // polls is no reason to take a site's channels away from it.
    expect(await channelsServed()).toEqual(['one', 'two']);
    expect(asked).toBe(2);
    expect((await handler.answer({ headers: {}, route: 'health' })).status).toBe(200);
    expect(
      run
        .of('site:warning')
        .map((event) => `${event.site}: ${event.message}`)
        .sort(),
    ).toEqual([
      'down.tv: could not resolve its channel list, so the guide has none of its channels ' +
        'until it can: Request failed with status code 503',
      'down.tv: could not resolve its channel list, so the guide has none of its channels ' +
        'until it can: Request failed with status code 503',
      `flaky.tv: could not resolve its channel list, so the one from ${NOW.toISOString()} ` +
        'stays in the guide: Request failed with status code 429',
    ]);
  });

  it('serves what is on as the day begins, and moves its tag with the day before that has it', async () => {
    const cache = await cacheWith({ one: [programme('one', 6)] });
    const before = { site: 'example.tv', channelId: 'one', day: '2026-09-02' };
    const late = (title: string): XmltvProgramme => ({
      channel: 'one',
      start: XmltvDate.from(new Date('2026-09-02T22:00:00.000Z')),
      stop: XmltvDate.from(new Date('2026-09-03T06:00:00.000Z')),
      title: [{ value: title }],
    });
    const handler = await handlerFor(configFor(['one']), cache, { revalidateMs: 0 });
    const poll = async (etag?: string) => {
      const answer = await handler.answer({
        headers: etag === undefined ? {} : { 'if-none-match': etag },
        route: 'guide',
      });
      let xml = '';

      for await (const chunk of (answer.body ?? []) as AsyncIterable<Uint8Array>) {
        xml += Buffer.from(chunk).toString();
      }

      return {
        status: answer.status,
        etag: answer.headers.etag,
        lastModified: answer.headers['last-modified'],
        titles: [...xml.matchAll(/<title[^>]*>([^<]*)/g)].map(([, title]) => title),
      };
    };

    const without = await poll();
    expect(without.titles).toEqual(['Show']);

    // Grabbed last, as by a run with a negative offset.
    await cache.write(before, [late('Night loop')], { grabbedAt: '2026-09-03T04:30:00.000Z' });

    const withIt = await poll(without.etag);
    expect(withIt).toMatchObject({
      status: 200,
      lastModified: 'Thu, 03 Sep 2026 04:30:00 GMT',
      titles: ['Night loop', 'Show'],
    });
    expect((await poll(withIt.etag)).status).toBe(304);
  });

  it('asks for every entry once, of a site on another calendar too', async () => {
    const cache = await cacheWith({});
    const asked = vi.spyOn(cache, 'getMetas');
    const config = configFor(['one']);
    const handler = await handlerFor(
      {
        ...config,
        sites: config.sites.map((site) => ({ ...site, dayZone: 'America/New_York' })),
        timeZone: 'UTC',
      },
      cache,
    );

    await handler.answer({ headers: {}, route: 'health' });

    // The days that cover the window there, and the one before them.
    expect(asked.mock.calls.flatMap(([keys]) => keys.map(({ day }) => day))).toEqual([
      '2026-09-02',
      '2026-09-03',
      '2026-09-01',
    ]);
  });

  it('counts no day before the window as something to serve', async () => {
    // All that is left of yesterday's one-day window: nothing for a guide of
    // today, so the health check fails and an empty server's grab is due.
    const cache = await cacheWith({});
    await cache.write(
      { site: 'example.tv', channelId: 'one', day: '2026-09-02' },
      [
        {
          ...programme('one', 6),
          start: XmltvDate.from(new Date('2026-09-02T06:00:00.000Z')),
          stop: XmltvDate.from(new Date('2026-09-02T07:00:00.000Z')),
        },
      ],
      { grabbedAt: '2026-09-02T04:00:00.000Z' },
    );

    const handler = await handlerFor(configFor(['one']), cache);
    const { status, body } = await handler.answer({ headers: {}, route: 'health' });

    expect(status).toBe(503);
    expect(body).toMatchObject({ ok: false, counts: { present: 0, expected: 1 } });
  });

  it('serves the window that starts on the zone’s today', async () => {
    // Half past midnight on the 3rd in Bratislava, still the 2nd in UTC.
    const late = new Date('2026-09-02T22:30:00.000Z');
    const windowFor = async (config: EpgConfig) => {
      const handler = await handlerFor(config, await cacheWith({}), { now: late });
      const { body } = await handler.answer({ headers: {}, route: 'health' });

      return body?.window.startDay;
    };

    expect(await windowFor({ ...configFor(['one']), timeZone: 'Europe/Bratislava' })).toBe(
      '2026-09-03',
    );
    expect(await windowFor(configFor(['one']))).toBe('2026-09-02');
  });

  it('answers a conditional poll out of the answer itself, with no transport in it', async () => {
    const handler = await handlerFor(
      configFor(['one']),
      await cacheWith({ one: [programme('one', 6)] }),
    );

    const first = await handler.answer({ headers: {}, route: 'guide' });

    expect(first.status).toBe(200);
    expect(typeof first.body).not.toBe('string');

    const etag = first.headers.etag!;
    let bytes = 0;

    for await (const chunk of first.body as AsyncIterable<Uint8Array>) {
      bytes += chunk.length;
    }

    expect(bytes).toBeGreaterThan(0);

    const again = await handler.answer({
      headers: { 'if-none-match': etag },
      route: 'guide',
    });

    expect(again.status).toBe(304);
    expect(again.body).toBeUndefined();
  });

  it('serves the same guide through a fetch-style app', async () => {
    const handler = await handlerFor(
      configFor(['one']),
      await cacheWith({ one: [programme('one', 6)] }),
    );

    const answered = await handler.fetch()(new Request('https://pi.local/guide.xml'));

    expect(answered.status).toBe(200);
    expect(answered.headers.get('content-type')).toBe('application/xml; charset=utf-8');
    expect(await answered.text()).toContain('<channel id="one">');

    // The path it routes by is the url's, as it is anywhere else.
    expect((await handler.fetch()(new Request('https://pi.local/nope'))).status).toBe(404);
    // And a `route` overrides it here too.
    expect((await handler.fetch('health')(new Request('https://pi.local/nope'))).status).toBe(200);
  });

  it('reads the base off a request whichever transport it arrived on', async () => {
    // `baseUrl: true` wants the scheme, and no header can say it truthfully —
    // so a fetch-style request answers from its own url rather than guessing.
    const handler = await handlerFor(
      configFor(['one'], { baseUrl: true }),
      await cacheWith({ one: [programme('one', 6)] }),
    );

    const config = configFor(['one'], { baseUrl: true });

    config.sites[0]!.channels = [
      { xmltvId: 'one', siteId: 'one', name: 'One', logo: '/logos/one.png' },
    ];

    const withLogo = await handlerFor(config, await cacheWith({ one: [programme('one', 6)] }));
    const answered = await withLogo.fetch()(new Request('https://pi.local/guide.xml'));

    expect(await answered.text()).toContain('<icon src="https://pi.local/logos/one.png"/>');
    expect(handler.guidePath).toBe('/guide.xml');
  });

  it('stops cleanly with a guide still waiting for a slot', async () => {
    // p-queue 10 rejects what `clear()` drops rather than leaving it pending
    // for ever, so a body that never got a slot now hears about it. Closing
    // must still resolve, and the rejection must not escape as an unhandled
    // one — which is what this asserts by failing the run if it does.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason);

    process.on('unhandledRejection', onUnhandled);

    const cache = await cacheWith({ one: [programme('one', 6)] });
    /** Holds the first guide's slot until the test lets go. */
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = new Proxy(cache, {
      get(store, name) {
        if (name === 'read') {
          return async (key: Parameters<CacheStore['read']>[0]) => {
            await held;

            return store.read(key);
          };
        }

        const found = Reflect.get(store, name, store) as unknown;

        return typeof found === 'function' ? found.bind(store) : found;
      },
    }) as CacheStore;

    // One guide at a time, so the second request's body waits in the queue.
    const handler = await createGuideHandler(configFor(['one']), {
      now: NOW,
      cache: slow,
      concurrency: 1,
    });
    const responses: ServerResponse[] = [];
    const url = await mount(handler, ({ node }) =>
      createServer((request, response) => {
        responses.push(response);
        void node()(request, response);
      }),
    );

    try {
      const guide = `${url}${handler.guidePath}`;
      const first = fetch(guide).then(async (answered) => answered.text());
      const second = fetch(guide).then(async (answered) => answered.text());

      // Both are answered — the headers cost nothing — and both bodies are
      // then waiting: the first on the cache, the second on the slot.
      await vi.waitFor(() => {
        expect(responses.map((response) => response.headersSent)).toEqual([true, true]);
      });

      await handler.close();

      // Neither finishes, which is the point of cutting them off.
      await expect(Promise.all([first, second])).rejects.toThrow();
    } finally {
      release();
      process.off('unhandledRejection', onUnhandled);
    }

    // The one assertion this test exists for.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(unhandled).toEqual([]);
  });

  it('tells the config’s own emitter, not only the command', async () => {
    // The field is in the config because that is where a program says what it
    // wants told, so every way of starting a run honours it — not only the
    // command that happens to read the config file.
    const heard: string[] = [];
    const events = new EventEmitter<EpgEventMap>();

    events.on('serve:reloaded', () => heard.push('reloaded'));

    const handler = await createGuideHandler(
      { ...configFor(['one']), events },
      { now: NOW, cache: await cacheWith({ one: [programme('one', 6)] }) },
    );

    handlers.push(handler);
    handler.reload();

    expect(heard).toEqual(['reloaded']);
  });

  it('stops once, however many ways the stopping arrives', async () => {
    // The shape that caught this: `shutdown` is where a server of one's own
    // stops listening, and what it stops may abort the very signal this
    // handler is closing for. A second `close` arriving inside the first used
    // to find nothing published yet and stop everything twice — two
    // `serve:stopped`, two `cache.close()`.
    const report = collect();
    const stopping = new AbortController();
    const handler = await createGuideHandler(configFor(['one']), {
      now: NOW,
      cache: await cacheWith({ one: [programme('one', 6)] }),
      signal: stopping.signal,
      reporter: report.reporter,
      shutdown: () => stopping.abort(),
    });

    await handler.close();
    await handler.close();

    expect(report.of('serve:stopped')).toHaveLength(1);
  });

  it('calls off the lists it is still reading, once its server has shut down', async () => {
    const report = collect();
    const config = configFor(['one']);
    const reading = Promise.withResolvers<AbortSignal>();
    let shutWhile: boolean | undefined;

    const handler = await handlerFor(
      {
        ...config,
        sites: [
          {
            ...config.sites[0]!,
            channels: async ({ signal }) => {
              const called = Promise.withResolvers<never>();

              signal!.addEventListener('abort', () => called.reject(signal!.reason));
              reading.resolve(signal!);

              return called.promise;
            },
          },
        ],
      },
      await cacheWith({}),
      {
        reporter: report.reporter,
        // Looks at the cache as the handler starts, which reads the lists.
        grab: async ({ cached }) => {
          await cached();

          return undefined;
        },
        // Where requests waiting for the same lists may still be answered.
        shutdown: async () => {
          shutWhile = (await reading.promise).aborted;
        },
      },
    );
    const signal = await reading.promise;

    await handler.close();
    await new Promise((resolve) => setImmediate(resolve));

    expect(shutWhile).toBe(false);
    expect(signal.aborted).toBe(true);
    // Not a source that failed: nobody is told of one.
    expect(report.events.map(({ type }) => type)).toEqual(['serve:stopped']);
  });
});

describe('on fastify', () => {
  it('writes through the reply, so the app’s hooks see the guide', async () => {
    // The reason this exists rather than a `reply.hijack()` recipe: a hijacked
    // reply runs none of fastify's `onSend`/`onResponse` hooks, so a plugin
    // that logs, times or counts responses stops seeing the guide at all.
    const handler = await handlerFor(
      configFor(['one']),
      await cacheWith({ one: [programme('one', 6)] }),
    );
    const seen: { status: number; url: string }[] = [];
    const app = Fastify();

    app.addHook('onResponse', async (request, reply) => {
      seen.push({ status: reply.statusCode, url: request.url });
    });
    app.get('/epg.xml', handler.fastify('guide'));
    app.get('/healthz', handler.fastify('health'));

    await app.listen({ port: 0, host: '127.0.0.1' });

    try {
      const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
      const guide = await fetch(`${url}/epg.xml`);
      const body = await guide.text();

      expect(guide.status).toBe(200);
      expect(guide.headers.get('content-type')).toBe('application/xml; charset=utf-8');
      expect(guide.headers.get('etag')).toMatch(/^W\//);
      expect(body).toContain('<channel id="one">');

      // A conditional poll is answered as a conditional poll, through fastify.
      const again = await fetch(`${url}/epg.xml`, {
        headers: { 'if-none-match': guide.headers.get('etag')! },
      });

      expect(again.status).toBe(304);
      expect(await again.text()).toBe('');

      expect((await fetch(`${url}/healthz`)).status).toBe(200);

      // Waited for rather than asserted outright: `onResponse` runs after the
      // response is on its way, so a client holding the whole body is no proof
      // that the hook has been called yet.
      await vi.waitFor(() => expect(seen).toHaveLength(3));

      // Which is the assertion this test is for.
      expect(seen).toEqual([
        { status: 200, url: '/epg.xml' },
        { status: 304, url: '/epg.xml' },
        { status: 200, url: '/healthz' },
      ]);
    } finally {
      await app.close();
    }
  });
});

describe('serve.server', () => {
  it('runs a close of its own, before the cache it serves from goes', async () => {
    // What fastify needs: `app.close()` is where its `onClose` hooks run, and
    // closing the socket underneath it would skip every one of them. It has to
    // happen while the cache is still there, too — a hook that answers one last
    // request is answering it from somewhere.
    const said: string[] = [];
    const driver = new MemoryCacheDriver();
    const seeded = new CacheManager({ driver });

    await seeded.write({ site: 'example.tv', channelId: 'one', day: DAY }, [programme('one', 6)], {
      grabbedAt: '2026-09-03T04:00:00.000Z',
    });

    const watched = new Proxy(driver, {
      get(store, name) {
        if (name === 'close') {
          return async () => {
            said.push('cache closed');
          };
        }

        const held = Reflect.get(store, name, store) as unknown;

        return typeof held === 'function' ? held.bind(store) : held;
      },
    });

    const config: EpgConfig = {
      ...configFor(['one'], {
        server: ({ node }, where) => {
          const app = createServer(node());

          app.listen(where.port, where.host);

          // A method that wants its own object, which is what a framework's
          // close is: lifted off the listener, its `this` would be gone.
          const listener = {
            server: app,
            name: 'app',
            close() {
              said.push(`${this.name} closed`);
            },
          };

          return listener;
        },
      }),
      // Opened by the server rather than handed to it, so that closing it is
      // this server's to do and the order is observable.
      cache: { driver: () => watched },
    };

    const server = await serveGuide(config, { port: 0, host: '127.0.0.1', now: NOW });

    expect(await (await fetch(server.url)).text()).toContain('<channel id="one">');

    await server.close();

    expect(said).toEqual(['app closed', 'cache closed']);
  });

  it('listens over TLS, and writes https urls without being told', async () => {
    // The seam is the whole answer to "can it serve HTTPS": this package does
    // not manage certificates, and an `https.Server` is a server like any
    // other — except that it is not `instanceof http.Server`, which is why the
    // listener is taken by what it has rather than by what it is.
    const cache = await cacheWith({ one: [programme('one', 6)] });
    const config = configFor(['one'], {
      baseUrl: true,
      server: ({ node }, where) =>
        createHttpsServer({ key: KEY, cert: CERT }, node()).listen(where.port, where.host),
    });

    config.sites[0]!.channels = [
      { xmltvId: 'one', siteId: 'one', name: 'One', logo: '/logos/one.png' },
    ];

    const server = await serveGuide(config, {
      port: 0,
      host: '127.0.0.1',
      now: NOW,
      cache,
    });

    try {
      expect(server.port).toBeGreaterThan(0);

      // `https.get` rather than `fetch`, which has no way to be told that a
      // self-signed certificate is the point of the test rather than a problem.
      const answered = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        httpsGet(
          `https://localhost:${server.port}/guide.xml`,
          { rejectUnauthorized: false },
          (response) => {
            const parts: Buffer[] = [];

            response.on('data', (part: Buffer) => parts.push(part));
            response.on('end', () =>
              resolve({
                status: response.statusCode ?? 0,
                body: Buffer.concat(parts).toString('utf8'),
              }),
            );
          },
        ).on('error', reject);
      });

      expect(answered.status).toBe(200);
      // `https` off the connection itself, which is the one thing
      // `X-Forwarded-Proto` cannot be trusted about.
      expect(answered.body).toContain(
        `<icon src="https://localhost:${server.port}/logos/one.png"/>`,
      );
    } finally {
      await server.close();
    }
  });

  it('writes https urls over HTTP/2, which has no Host header to build them from', async () => {
    // Two things differ there and both are easy to miss: the authority is a
    // pseudo-header rather than `Host`, so a base had nothing to be built from
    // at all, and the scheme is said by `:scheme` where HTTP/1 says
    // `X-Forwarded-Proto` — with the socket underneath as the fallback for
    // both, which is what answers here.
    const cache = await cacheWith({ one: [programme('one', 6)] });
    const config = configFor(['one'], {
      baseUrl: true,
      server: ({ node }, where) =>
        createSecureServer({ key: KEY, cert: CERT }, node()).listen(where.port, where.host),
    });

    config.sites[0]!.channels = [
      { xmltvId: 'one', siteId: 'one', name: 'One', logo: '/logos/one.png' },
    ];

    const server = await serveGuide(config, { port: 0, host: '127.0.0.1', now: NOW, cache });
    const client = connect(`https://localhost:${server.port}`, { rejectUnauthorized: false });

    try {
      const body = await new Promise<string>((resolve, reject) => {
        const request = client.request({ [constants.HTTP2_HEADER_PATH]: '/guide.xml' });
        let text = '';

        request.setEncoding('utf8');
        request.on('data', (part: string) => (text += part));
        request.on('end', () => resolve(text));
        request.on('error', reject);
      });

      expect(body).toContain(`<icon src="https://localhost:${server.port}/logos/one.png"/>`);
    } finally {
      client.destroy();
      await server.close();
    }
  });

  it('refuses a scheme or an authority that is not one, pseudo-header or not', async () => {
    // At the answer rather than through a transport, because this is a request
    // no transport will carry: Node refuses an HTTP/1 request with a `:scheme`
    // header outright, and an HTTP/2 client cannot send a pseudo-header that
    // is not one. What is left is somebody calling `answer` directly, and the
    // same rule has to hold there — a scheme is one of two words.
    const config = configFor(['one'], { baseUrl: true });

    config.sites[0]!.channels = [
      { xmltvId: 'one', siteId: 'one', name: 'One', logo: '/logos/one.png' },
    ];

    const handler = await handlerFor(config, await cacheWith({ one: [programme('one', 6)] }));
    const guideWith = async (headers: Record<string, string>): Promise<string> => {
      const { body } = await handler.answer({ headers, route: 'guide' });
      let text = '';

      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        text += Buffer.from(chunk).toString('utf8');
      }

      return text;
    };

    // The authority stands in for `Host`, and the scheme for
    // `X-Forwarded-Proto` — both read, neither trusted to be anything.
    expect(await guideWith({ ':authority': 'pi.local', ':scheme': 'https' })).toContain(
      '<icon src="https://pi.local/logos/one.png"/>',
    );
    expect(await guideWith({ ':authority': 'pi.local', ':scheme': 'javascript' })).toContain(
      '<icon src="http://pi.local/logos/one.png"/>',
    );

    const refused = await guideWith({ ':authority': 'not an authority' });

    expect(refused).toContain('<icon src="/logos/one.png"/>');

    // Outermost first, all the way down: what a proxy says the client asked
    // for beats what this request says about itself, which beats `Host` — the
    // one a client sending `:authority` is told not to send at all.
    expect(
      await guideWith({
        'x-forwarded-host': 'epg.example',
        'x-forwarded-proto': 'https',
        ':authority': 'pi.local',
        ':scheme': 'http',
        host: 'box.lan',
      }),
    ).toContain('<icon src="https://epg.example/logos/one.png"/>');
    expect(await guideWith({ ':authority': 'pi.local', host: 'box.lan' })).toContain(
      '<icon src="http://pi.local/logos/one.png"/>',
    );
  });

  it('serves over HTTP/2, and stops on a guide still being sent', async () => {
    // HTTP/2's compatibility API is the same request in everything answering it
    // needs — and a different class, holding sessions where HTTP/1 holds
    // connections. Node closes an idle session itself, but a session with a
    // stream in flight it waits for: without cutting those, a stop would wait
    // out whatever guide was still being written.
    const cache = await cacheWith({ one: [programme('one', 6)] });
    /** Releases the merge, so nothing is left hanging when the test ends. */
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The second channel never arrives, so the guide is still being written
    // when the stop comes.
    const slow = new Proxy(cache, {
      get(store, name) {
        if (name === 'read') {
          return async (key: Parameters<CacheStore['read']>[0]) => {
            if (key.channelId === 'two') {
              await held;
            }

            return store.read(key);
          };
        }

        const found = Reflect.get(store, name, store) as unknown;

        return typeof found === 'function' ? found.bind(store) : found;
      },
    }) as CacheStore;

    const config = configFor(['one', 'two'], {
      server: ({ node }, where) =>
        createSecureServer({ key: KEY, cert: CERT }, node()).listen(where.port, where.host),
    });

    const server = await serveGuide(config, {
      port: 0,
      host: '127.0.0.1',
      now: NOW,
      cache: slow,
    });
    const client = connect(`https://localhost:${server.port}`, { rejectUnauthorized: false });

    try {
      const request = client.request({ [constants.HTTP2_HEADER_PATH]: '/guide.xml' });

      request.resume();

      // Answered, and not finished: the headers are out and the body is
      // waiting on a channel that never comes.
      await new Promise<void>((resolve, reject) => {
        request.once('response', () => resolve());
        request.once('error', reject);
      });

      // These resolving at all is the assertion.
      await server.close();
      await server.closed;
    } finally {
      release();
      client.destroy();
    }
  });

  it('lets the config hand `epg serve` a server of its own', async () => {
    const cache = await cacheWith({ one: [programme('one', 6)] });
    let given: { port: number; host: string } | undefined;

    const config = configFor(['one'], {
      server: ({ node, guidePath }, where) => {
        given = where;

        const guide = node('guide');
        const app = createServer((request, response) => {
          if (request.url === guidePath) {
            void guide(request, response);

            return;
          }

          response.writeHead(200).end('mine\n');
        });

        // Listening already, which is the contract: `app.listen()` returns the
        // server it is listening on, and this is what that returns.
        return app.listen(where.port, where.host);
      },
    });

    const server = await serveGuide(config, { port: 0, host: '127.0.0.1', now: NOW, cache });

    try {
      // Where the command was told to listen, which is what keeps `--port`
      // meaning something when the listening is somebody else's.
      expect(given).toEqual({ port: 0, host: '127.0.0.1' });
      // And the url it reports is the port that was actually bound.
      expect(server.port).toBeGreaterThan(0);
      expect(server.url).toContain('/guide.xml');

      expect(await (await fetch(server.url)).text()).toContain('<channel id="one">');
      expect(await (await fetch(`http://127.0.0.1:${server.port}/mine`)).text()).toBe('mine\n');
    } finally {
      await server.close();
    }

    // Stopped means stopped, whoever was listening.
    await expect(fetch(server.url)).rejects.toThrow();
  });
});

describe('a handler’s programmes()', () => {
  /**
   * A programme of `channel` from `hour` to `hour + 1`, with a description: UTC
   * hours, written at `+0200`, as a stretch is asked for by the instant.
   */
  function hourOf(
    channel: string,
    hour: number,
    title = `${channel} at ${String(hour)}`,
  ): XmltvProgramme {
    const two = String(hour).padStart(2, '0');
    const next = String(hour + 1).padStart(2, '0');

    return {
      channel,
      start: XmltvDate.from(new Date(`${DAY}T${two}:00:00.000Z`), { offset: 120 }),
      stop: XmltvDate.from(new Date(`${DAY}T${next}:00:00.000Z`), { offset: 120 }),
      title: [{ value: title }],
      desc: [{ value: 'What it is about.' }],
      icon: [{ src: '/stills/one.jpg' }],
      extraAttributes: { catchup: 'yes' },
    };
  }

  /** Every group it hands over, read through. */
  async function all(
    handler: GuideHandler,
    query: Parameters<GuideHandler['programmes']>[0],
  ): Promise<{ channel: string; titles: string[] }[]> {
    const groups: { channel: string; titles: string[] }[] = [];

    for await (const { channel, programmes } of handler.programmes(query)) {
      groups.push({ channel: channel.id, titles: programmes.map((p) => p.title[0]!.value) });
    }

    return groups;
  }

  it('hands over the channels asked about, in the guide’s order, with what the guide has for them', async () => {
    const handler = await handlerFor(
      configFor(['one', 'two', 'three']),
      await cacheWith({
        one: [hourOf('one', 6), hourOf('one', 8)],
        two: [hourOf('two', 7)],
        three: [hourOf('three', 9)],
      }),
    );

    // Asked in another order, and one twice: the guide's order, each once.
    expect(await all(handler, { channels: ['three', 'one', 'three'] })).toEqual([
      { channel: 'one', titles: ['one at 6', 'one at 8'] },
      { channel: 'three', titles: ['three at 9'] },
    ]);
  });

  it('hands over what is on at the start of the stretch, and nothing that starts at its end', async () => {
    const handler = await handlerFor(
      configFor(['one']),
      await cacheWith({ one: [hourOf('one', 5), hourOf('one', 6), hourOf('one', 7)] }),
    );

    // 06:30 to 07:00: the 06:00 programme is on; the 07:00 one starts at the end.
    expect(
      await all(handler, {
        channels: ['one'],
        from: new Date(`${DAY}T06:30:00.000Z`),
        to: new Date(`${DAY}T07:00:00.000Z`),
      }),
    ).toEqual([{ channel: 'one', titles: ['one at 6'] }]);
  });

  it('hands over the ends of a chain of shifts, without its middle', async () => {
    const handler = await handlerFor(
      {
        ...configFor(['one']),
        derived: [
          { xmltvId: 'early', from: 'one', offset: -720 },
          { xmltvId: 'middle', from: 'early', offset: 900 },
          // A day and six hours after `early`, and 18 hours after `one`.
          { xmltvId: 'late', from: 'middle', offset: 900 },
        ],
      },
      await cacheWith({ one: [hourOf('one', 1)] }),
    );

    expect(await all(handler, { channels: ['early', 'late'] })).toEqual([
      { channel: 'early', titles: ['one at 1'] },
      { channel: 'late', titles: ['one at 1'] },
    ]);
  });

  it('reads the window up to the day after the stretch, and no further', async () => {
    const days = [0, 1, 2, 3, 4, 5, 6].map((n) =>
      new Date(Date.parse(`${DAY}T00:00:00.000Z`) + n * 86_400_000).toISOString().slice(0, 10),
    );
    const cache = await cacheWith({});

    for (const day of days) {
      await cache.write({ site: 'example.tv', channelId: 'one', day }, [
        {
          channel: 'one',
          start: XmltvDate.from(new Date(`${day}T06:00:00.000Z`)),
          stop: XmltvDate.from(new Date(`${day}T07:00:00.000Z`)),
          title: [{ value: day }],
        },
      ]);
    }

    const read = new Set<string>();
    const counting = new Proxy(cache, {
      get(store, name) {
        const found = Reflect.get(store, name, store) as unknown;

        if (name === 'read') {
          return (key: Parameters<CacheStore['read']>[0]) => {
            read.add(key.day);

            return store.read(key);
          };
        }

        return typeof found === 'function' ? found.bind(store) : found;
      },
    }) as CacheStore;
    const handler = await handlerFor(
      { ...configFor(['one']), days: 7, timeZone: 'Europe/Bratislava' },
      counting,
    );

    expect(
      await all(handler, {
        channels: ['one'],
        from: new Date(`${days[0]}T05:30:00.000Z`),
        // Half past midnight of the fourth day there, still the third in UTC.
        to: new Date(`${days[2]}T22:30:00.000Z`),
      }),
    ).toEqual([{ channel: 'one', titles: days.slice(0, 3) }]);
    expect([...read].filter((day) => days.includes(day)).sort()).toEqual(days.slice(0, 5));
  });

  it.each(['from', 'to'])('refuses an invalid date for %s', async (name) => {
    const handler = await handlerFor(
      configFor(['one']),
      await cacheWith({ one: [hourOf('one', 6)] }),
    );

    await expect(all(handler, { channels: ['one'], [name]: new Date('soon') })).rejects.toThrow(
      `programmes() was given an invalid date for ${name}`,
    );
  });

  it('hands over a channel with nothing on in the stretch, and nothing of one the guide does not have', async () => {
    const handler = await handlerFor(
      configFor(['one', 'two']),
      await cacheWith({ one: [hourOf('one', 6)], two: [] }),
    );

    expect(await all(handler, { channels: ['two', 'nope'] })).toEqual([
      { channel: 'two', titles: [] },
    ]);
  });

  it('reads nothing for an empty list, or for channels outside the config’s own selection', async () => {
    let reads = 0;
    const cache = await cacheWith({ one: [hourOf('one', 6)] });
    const counting = new Proxy(cache, {
      get(store, name) {
        const found = Reflect.get(store, name, store) as unknown;

        if (name === 'read' && typeof found === 'function') {
          return (...args: unknown[]) => {
            reads++;

            return (found as (...a: unknown[]) => unknown).apply(store, args);
          };
        }

        return typeof found === 'function' ? found.bind(store) : found;
      },
    }) as CacheStore;
    const handler = await handlerFor({ ...configFor(['one', 'two']), channels: ['one'] }, counting);

    expect(await all(handler, { channels: [] })).toEqual([]);
    expect(await all(handler, { channels: ['two'] })).toEqual([]);
    expect(reads).toBe(0);
  });

  it('reads a derived channel’s source, and hands over only the channel asked about', async () => {
    const handler = await handlerFor(
      { ...configFor(['one']), derived: [{ xmltvId: 'one.plus1', from: 'one', offset: 60 }] },
      await cacheWith({ one: [hourOf('one', 6)] }),
    );
    const groups: { id: string; starts: string[] }[] = [];

    for await (const { channel, programmes } of handler.programmes({ channels: ['one.plus1'] })) {
      groups.push({ id: channel.id, starts: programmes.map((p) => p.start.toISOString()) });
    }

    expect(groups).toEqual([{ id: 'one.plus1', starts: [`${DAY}T07:00:00.000Z`] }]);
  });

  it('shapes them as the guide is shaped — its profile, extensions and base', async () => {
    const handler = await handlerFor(
      {
        ...configFor(['one']),
        profile: { drop: ['programme/desc'] },
        extensions: false,
        serve: { baseUrl: 'https://pi.local/' },
      },
      await cacheWith({ one: [hourOf('one', 6)] }),
    );
    const [group] = await (async () => {
      const groups = [];

      for await (const found of handler.programmes({ channels: ['one'] })) {
        groups.push(found);
      }

      return groups;
    })();
    const [shaped] = group!.programmes;

    expect(shaped!.desc).toBeUndefined();
    expect(shaped!.extraAttributes).toBeUndefined();
    expect(shaped!.icon).toEqual([{ src: 'https://pi.local/stills/one.jpg' }]);
    expect(group!.channel.displayName).toEqual([{ value: 'one' }]);
  });

  it('resolves against the base the guide has without a request: fixed, or none', async () => {
    const iconsWith = async (config: Partial<EpgConfig>): Promise<string[]> => {
      const handler = await handlerFor(
        { ...configFor(['one']), ...config },
        await cacheWith({ one: [hourOf('one', 6)] }),
      );
      const srcs: string[] = [];

      for await (const { programmes } of handler.programmes({ channels: ['one'] })) {
        srcs.push(...programmes.flatMap((p) => (p.icon ?? []).map((icon) => icon.src)));
      }

      return srcs;
    };

    // The config's own; a fixed `serve.baseUrl` before it; and a host's, which
    // there is no request here to read, leaves the config's or none.
    expect(await iconsWith({ baseUrl: 'https://cdn.example/' })).toEqual([
      'https://cdn.example/stills/one.jpg',
    ]);
    expect(
      await iconsWith({ baseUrl: 'https://cdn.example/', serve: { baseUrl: 'https://pi.local/' } }),
    ).toEqual(['https://pi.local/stills/one.jpg']);
    expect(await iconsWith({ serve: { baseUrl: true } })).toEqual(['/stills/one.jpg']);
    expect(
      await iconsWith({ baseUrl: 'https://cdn.example/', serve: { baseUrl: () => 'https://x/' } }),
    ).toEqual(['https://cdn.example/stills/one.jpg']);
  });

  it('hands over a derived channel’s source asked for alone, as the guide writes it', async () => {
    // The config selects only the `+1`; its source is in the guide all the same.
    const handler = await handlerFor(
      {
        ...configFor(['one', 'two']),
        channels: ['one.plus1'],
        derived: [{ xmltvId: 'one.plus1', from: 'one', offset: 60 }],
      },
      await cacheWith({ one: [hourOf('one', 6)], two: [hourOf('two', 6)] }),
    );

    expect(await all(handler, { channels: ['one'] })).toEqual([
      { channel: 'one', titles: ['one at 6'] },
    ]);
    // And nothing of a channel the selection leaves out of the guide.
    expect(await all(handler, { channels: ['two'] })).toEqual([]);
  });

  it('files every programme under its own channel, filler blocks at the edges included', async () => {
    const handler = await handlerFor(
      { ...configFor(['one', 'two']), merge: { fillGaps: { edges: true, title: 'Nothing on' } } },
      await cacheWith({ one: [hourOf('one', 6)], two: [hourOf('two', 7)] }),
    );
    const groups: { id: string; channels: string[]; titles: string[] }[] = [];

    for await (const { channel, programmes } of handler.programmes({ channels: ['one', 'two'] })) {
      groups.push({
        id: channel.id,
        channels: [...new Set(programmes.map((p) => p.channel))],
        titles: programmes.map((p) => p.title[0]!.value),
      });
    }

    expect(groups.map((group) => [group.id, group.channels])).toEqual([
      ['one', ['one']],
      ['two', ['two']],
    ]);
    // The last channel keeps its trailing blocks too.
    expect(groups[1]!.titles.at(-1)).toBe('Nothing on');
    expect(groups[0]!.titles.at(-1)).toBe('Nothing on');
  });

  it('shapes the channel as the guide shapes it', async () => {
    const config = configFor(['one']);
    const handler = await handlerFor(
      {
        ...config,
        sites: [
          {
            ...(config.sites[0] as object),
            channels: [{ xmltvId: 'one', siteId: 'one', name: 'One', logo: '/logos/one.png' }],
          } as EpgConfig['sites'][number],
        ],
        profile: { drop: ['channel/icon'] },
      },
      await cacheWith({ one: [hourOf('one', 6)] }),
    );

    for await (const { channel } of handler.programmes({ channels: ['one'] })) {
      expect(channel.icon).toBeUndefined();
      expect(channel.displayName).toEqual([{ value: 'One' }]);
    }
  });

  it('leaves out what ends as the stretch begins, and a stop-less programme that started before it', async () => {
    const handler = await handlerFor(
      // No stop filled in from the next start, so one of them keeps none.
      { ...configFor(['one']), merge: { fillStop: false } },
      await cacheWith({
        one: [
          hourOf('one', 5),
          {
            channel: 'one',
            start: XmltvDate.from(new Date(`${DAY}T06:00:00.000Z`)),
            title: [{ value: 'no stop, before' }],
          },
          {
            channel: 'one',
            start: XmltvDate.from(new Date(`${DAY}T08:00:00.000Z`)),
            title: [{ value: 'no stop, after' }],
          },
        ],
      }),
    );

    expect(
      await all(handler, {
        channels: ['one'],
        from: new Date(`${DAY}T06:00:00.000Z`),
        to: new Date(`${DAY}T09:00:00.000Z`),
      }),
    ).toEqual([{ channel: 'one', titles: ['no stop, after'] }]);
  });

  it('stops the merge when its signal is aborted part way through', async () => {
    const handler = await handlerFor(
      configFor(['one', 'two', 'three']),
      await cacheWith({
        one: [hourOf('one', 6)],
        two: [hourOf('two', 6)],
        three: [hourOf('three', 6)],
      }),
    );
    const stop = new AbortController();
    const read: string[] = [];

    await expect(
      (async () => {
        for await (const { channel } of handler.programmes({
          channels: ['one', 'two', 'three'],
          signal: stop.signal,
        })) {
          read.push(channel.id);
          stop.abort(new Error('called off'));
        }
      })(),
    ).rejects.toThrow('called off');

    expect(read).not.toContain('three');
  });

  it('says nothing a merge for the guide would', async () => {
    const run = collect();
    const handler = await handlerFor(
      configFor(['one']),
      await cacheWith({ one: [hourOf('one', 6)] }),
      { reporter: run.reporter },
    );

    await all(handler, { channels: ['one', 'nope'] });

    expect(run.events.filter((event) => event.type.startsWith('merge:'))).toEqual([]);
  });

  it('stops where its reader stops, and rejects when its signal is aborted', async () => {
    const handler = await handlerFor(
      configFor(['one', 'two']),
      await cacheWith({ one: [hourOf('one', 6)], two: [hourOf('two', 6)] }),
    );
    const read: string[] = [];

    for await (const { channel } of handler.programmes({ channels: ['one', 'two'] })) {
      read.push(channel.id);
      break;
    }

    expect(read).toEqual(['one']);

    const stop = new AbortController();

    stop.abort(new Error('called off'));

    await expect(all(handler, { channels: ['one'], signal: stop.signal })).rejects.toThrow(
      'called off',
    );
  });

  it('rejects where the guide would have answered 500', async () => {
    const cache = await cacheWith({ one: [hourOf('one', 6)] });
    const broken = new Proxy(cache, {
      get(store, name) {
        if (name === 'read') {
          return () => Promise.reject(new Error('the disk is gone'));
        }

        const found = Reflect.get(store, name, store) as unknown;

        return typeof found === 'function' ? found.bind(store) : found;
      },
    }) as CacheStore;
    const handler = await handlerFor(configFor(['one']), broken);

    await expect(all(handler, { channels: ['one'] })).rejects.toThrow('the disk is gone');
  });
});
