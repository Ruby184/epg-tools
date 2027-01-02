import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { XmltvDate } from '../src/xmltv/date.js';
import { CacheManager, MemoryCacheDriver } from '../src/cache/main.js';
import type { CacheStore } from '../src/cache/types.js';
import { guideStream, runGrab } from '../src/build.js';
import type { EpgConfig } from '../src/config.js';
import type { EpgEventMap } from '../src/core/events.js';
import type { SiteConfig } from '../src/grabber/types.js';
import { outputFingerprint, serveGuide, type GuideServer } from '../src/serve/main.js';
import { grabEvery, type GuideCached, type NextGrab } from '../src/serve/schedule.js';
import { parseXmltvString } from '../src/xmltv/main.js';
import type { XmltvProgramme } from '../src/xmltv/types.js';
import { toDayString } from '../src/core/days.js';
import { collect } from './reporting.js';

const NOW = new Date('2026-09-03T05:00:00.000Z');
const DAY = '2026-09-03';

function programme(channel: string, hour: number, title = 'Show'): XmltvProgramme {
  return {
    channel,
    start: XmltvDate.from(new Date(`${DAY}T0${hour}:00:00.000Z`)),
    title: [{ value: title }],
  };
}

/** A config over a cache held in memory, so a test needs nothing on disk. */
function configFor(channels: string[]): EpgConfig {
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
  };
}

let servers: GuideServer[] = [];
let dirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(servers.map((server) => server.close()));
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  servers = [];
  dirs = [];
});

async function serve(
  config: EpgConfig,
  cache: CacheStore,
  options: Parameters<typeof serveGuide>[1] = {},
): Promise<GuideServer> {
  // Port 0: the OS picks a free one, so tests never collide.
  const server = await serveGuide(config, { port: 0, now: NOW, cache, ...options });

  servers.push(server);

  return server;
}

type SeededCache = CacheManager & { seed: (grabbedAt: string) => Promise<void> };

function cacheWith(entries: Record<string, XmltvProgramme[]>): SeededCache {
  const cache = new CacheManager({ driver: new MemoryCacheDriver() });

  return Object.assign(cache, {
    seed: async (grabbedAt: string) => {
      for (const [channelId, programmes] of Object.entries(entries)) {
        await cache.write({ site: 'example.tv', channelId, day: DAY }, programmes, { grabbedAt });
      }
    },
  });
}

describe('serveGuide', () => {
  it('tells the config’s own emitter that it started, as well as the caller', async () => {
    // What a process manager waiting for readiness listens for, from the one
    // place a config file can listen: pm2's `wait_ready` on `serve:started`.
    const heard: string[] = [];
    const events = new EventEmitter<EpgEventMap>();
    const run = collect();

    events.on('serve:started', (event) => heard.push(event.url));

    await serve({ ...configFor(['one']), events }, cacheWith({}), { reporter: run.reporter });

    expect(heard).toEqual([expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/guide\.xml$/)]);
    expect(run.of('serve:started')).toHaveLength(1);
  });

  it('answers a poll that has the guide already with 304 and no body', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one']), cache);
    const first = await fetch(server.url);
    const body = await first.text();

    expect(first.status).toBe(200);
    expect(body).toContain('<channel id="one">');
    expect(first.headers.get('etag')).toMatch(/^W\//);

    const again = await fetch(server.url, {
      headers: { 'if-none-match': first.headers.get('etag')! },
    });

    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
    // A 304 sends no body, so nothing may describe one.
    expect(again.headers.get('content-type')).toBeNull();
    // But it does carry the validators, which is how the next poll asks again.
    expect(again.headers.get('etag')).toBe(first.headers.get('etag'));
  });

  it('picks up a channel added by a grab that refreshed nothing else', async () => {
    // The fingerprint is taken over the grid already in hand, so a grab that
    // writes *only* a new channel touches no key it names and the etag does not
    // move. Ageing the resolved list out is what catches it; without that the
    // channel stayed invisible until the day window rolled at midnight.
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    // A fetched list, so that resolving again is what produces a new one — a
    // plain array would be the same object the snapshot already holds, and
    // mutating it would hide the very staleness this is about.
    let lineup = ['one'];
    const config: EpgConfig = {
      ...configFor([]),
      sites: [
        {
          site: 'example.tv',
          channels: () => lineup.map((id) => ({ xmltvId: id, siteId: id, name: id })),
          request: async () => ({}),
          parseDay: () => [],
        },
      ],
    };

    const server = await serve(config, cache, { revalidateMs: 0, sitesMaxAgeMs: 0 });

    expect(await (await fetch(server.url)).text()).not.toContain('<channel id="two">');

    // A targeted grab: the new channel only, nothing rewritten for `one`, so
    // every key the held grid names still has the `grabbedAt` it had.
    lineup = ['one', 'two'];
    await cache.write({ site: 'example.tv', channelId: 'two', day: DAY }, [programme('two', 6)], {
      grabbedAt: '2026-09-03T04:00:00.000Z',
    });

    expect(await (await fetch(server.url)).text()).toContain('<channel id="two">');
  });

  it('derives a shift for a channel that arrived after it started', async () => {
    // The reason `derived` takes a function: a server reads its configuration
    // once, so a `+1` written out by hand can only ever describe the lineup as
    // it was. Asked against the lists each snapshot resolves, it follows.
    const cache = cacheWith({ one: [programme('one', 6)] });

    await cache.seed('2026-09-03T04:00:00.000Z');

    let lineup = ['one'];
    const config: EpgConfig = {
      ...configFor([]),
      sites: [
        {
          site: 'example.tv',
          channels: () => lineup.map((id) => ({ xmltvId: id, siteId: id, name: id })),
          request: async () => ({}),
          parseDay: () => [],
        },
      ],
      derived: ({ channels }) =>
        channels.map((channel) => ({
          xmltvId: `${channel.xmltvId}.plus1`,
          from: channel.xmltvId,
          offset: 60,
        })),
    };

    const server = await serve(config, cache, { revalidateMs: 0, sitesMaxAgeMs: 0 });
    const first = await (await fetch(server.url)).text();

    expect(first).toContain('<channel id="one.plus1">');
    expect(first).not.toContain('<channel id="two.plus1">');

    lineup = ['one', 'two'];
    await cache.write({ site: 'example.tv', channelId: 'two', day: DAY }, [programme('two', 6)], {
      grabbedAt: '2026-09-03T04:00:00.000Z',
    });

    expect(await (await fetch(server.url)).text()).toContain('<channel id="two.plus1">');
  });

  it('names the document after the lineup, once per snapshot rather than per request', async () => {
    // `meta` is asked what `derived` is asked, at the pace the lists are
    // re-read — a poll every few seconds is not a reason to ask again what the
    // document should call itself.
    const cache = cacheWith({ one: [programme('one', 6)] });

    await cache.seed('2026-09-03T04:00:00.000Z');

    let asked = 0;
    let lineup = ['one'];
    const config: EpgConfig = {
      ...configFor([]),
      sites: [
        {
          site: 'example.tv',
          channels: () => lineup.map((id) => ({ xmltvId: id, siteId: id, name: id })),
          request: async () => ({}),
          parseDay: () => [],
        },
      ],
      meta: ({ channels }) => {
        asked += 1;

        return { sourceInfoName: `${String(channels.length)} channels` };
      },
    };

    const server = await serve(config, cache, { revalidateMs: 60_000, sitesMaxAgeMs: 60_000 });

    expect(await (await fetch(server.url)).text()).toContain('source-info-name="1 channels"');
    // The second request serves the snapshot the first took.
    expect(await (await fetch(server.url)).text()).toContain('source-info-name="1 channels"');
    expect(asked).toBe(1);

    lineup = ['one', 'two'];
    await cache.write({ site: 'example.tv', channelId: 'two', day: DAY }, [programme('two', 6)], {
      grabbedAt: '2026-09-03T04:00:00.000Z',
    });

    const server2 = await serve(config, cache, { revalidateMs: 0, sitesMaxAgeMs: 0 });

    expect(await (await fetch(server2.url)).text()).toContain('source-info-name="2 channels"');
  });

  it('asks the config’s functions what a merge asks them, and serves its guide', async () => {
    const asked: string[] = [];
    const site = (name: string, hour: string, ids: string[]): SiteConfig<unknown> => ({
      site: name,
      channels: ids.map((id) => ({ xmltvId: id, siteId: id, name: id })),
      request: async () => ({}),
      parseDay: ({ at, programme: airing }) => [airing(at(hour), name)],
    });
    const config: EpgConfig = {
      ...configFor([]),
      timeZone: 'UTC',
      sites: [
        site('a.example', '06:00', ['one', 'two']),
        site('b.example', '09:00', ['one']),
        site('c.example', '12:00', ['one']),
      ],
      channels: ['one', 'one.plus1'],
      merge: {
        // Two of them, which asked about in turn would come out as one.
        cover: ({ offers }) => {
          asked.push(`cover of ${String(offers.length)}`);

          return offers.slice(0, -1);
        },
      },
      // By a channel that is not selected, which is one of those there are.
      derived: ({ channels }) => {
        asked.push(`derived of ${String(channels.length)}`);

        return channels.some(({ xmltvId }) => xmltvId === 'two')
          ? [{ xmltvId: 'one.plus1', from: 'one', offset: 60 }]
          : [];
      },
      meta: ({ channels }) => {
        asked.push(`meta of ${String(channels.length)}`);

        return { sourceInfoName: `${String(channels.length)} channels` };
      },
    };
    const cache = new CacheManager({ driver: new MemoryCacheDriver() });

    await runGrab(config, { now: NOW, cache });

    const merged = await text(guideStream(config, { now: NOW, cache }));
    const { programmes, meta } = parseXmltvString(merged);

    expect(meta?.sourceInfoName).toBe('3 channels');
    expect(
      programmes.map(({ channel, start }) => `${channel} ${start.toISOString().slice(11, 16)}`),
    ).toEqual(['one 06:00', 'one 09:00', 'one.plus1 07:00', 'one.plus1 10:00']);

    asked.length = 0;

    const server = await serve(config, cache, { revalidateMs: 0 });

    expect(await (await fetch(server.url)).text()).toBe(merged);
    expect(asked).toEqual(['cover of 3', 'derived of 3', 'meta of 3']);

    // Taken again over the lists in hand, with nothing left to choose.
    expect(await (await fetch(server.url)).text()).toBe(merged);
    expect(asked.slice(3)).toEqual(['derived of 3', 'meta of 3']);
  });

  it('writes urls for the host that asked, when told to', async () => {
    // The case this exists for: a box reachable by two names, whose pictures
    // are served by whatever is serving the guide.
    const cache = cacheWith({ one: [programme('one', 6)] });

    await cache.seed('2026-09-03T04:00:00.000Z');

    const config: EpgConfig = {
      ...configFor([]),
      sites: [
        {
          site: 'example.tv',
          channels: [{ xmltvId: 'one', siteId: 'one', name: 'One', logo: '/logos/one.png' }],
          request: async () => ({}),
          parseDay: () => [],
        },
      ],
      serve: { baseUrl: true },
    };

    const server = await serve(config, cache);
    // Whatever this client addressed the server as. `fetch` sends the `Host`
    // and will not let a test forge it, which is the real path anyway.
    const direct = await fetch(server.url);
    const host = new URL(server.url).host;

    expect(await direct.text()).toContain(`<icon src="http://${host}/logos/one.png"/>`);
    // A cache in between has to be told the document depends on who asked.
    expect(direct.headers.get('vary')).toContain('Host');

    // What something in front says it terminated is believed over the
    // connection this server actually got.
    const forwarded = await fetch(server.url, {
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'epg.example' },
    });

    expect(await forwarded.text()).toContain('<icon src="https://epg.example/logos/one.png"/>');

    // Another name for the same box is another document, and says so in the
    // validator — a consumer polling with the first one's etag is not told 304.
    expect(forwarded.headers.get('etag')).not.toBe(direct.headers.get('etag'));

    const again = await fetch(server.url, {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'epg.example',
        'if-none-match': forwarded.headers.get('etag') ?? '',
      },
    });

    // The same host asking again with what it was given: nothing changed.
    expect(again.status).toBe(304);
  });

  it('refuses to build a base out of a header that is not one', async () => {
    // Both halves of it are somebody else's words. An empty or invented
    // `X-Forwarded-Proto` used to go straight into the base — `://host/`, a url
    // that throws where it is read, which is half way through a guide whose
    // 200 has already gone out.
    const cache = cacheWith({ one: [programme('one', 6)] });

    await cache.seed('2026-09-03T04:00:00.000Z');

    const config: EpgConfig = {
      ...configFor([]),
      sites: [
        {
          site: 'example.tv',
          channels: [{ xmltvId: 'one', siteId: 'one', name: 'One', logo: '/logos/one.png' }],
          request: async () => ({}),
          parseDay: () => [],
        },
      ],
      serve: { baseUrl: true },
    };

    const report = collect();
    const server = await serve(config, cache, { reporter: report.reporter });

    for (const headers of [
      { 'x-forwarded-proto': '' },
      { 'x-forwarded-proto': 'nonsense' },
      { 'x-forwarded-host': 'not a host' },
    ]) {
      const answered = await fetch(server.url, { headers });

      expect(answered.status).toBe(200);

      const body = await answered.text();

      // Either the connection's own scheme and host, or the url left as it came
      // — never a url built out of what the header said.
      expect(body).toContain('<icon src=');
      expect(body).not.toContain('://not a host/');
      expect(body).not.toContain('"://');
      expect(body).not.toContain('nonsense://');
    }

    // And nothing failed along the way, which is the point: this used to be a
    // guide destroyed mid-send, once per request.
    expect(report.of('serve:failed')).toHaveLength(0);
  });

  it('says the guide varies on who asked, even when an origin is allowed', async () => {
    // `corsHeaders` names `Origin` for a named origin, and used to be spread
    // over the `vary` that named the forwarded host. A shared cache reading
    // that one would hand one host the guide written for another.
    const cache = cacheWith({ one: [programme('one', 6)] });

    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(
      { ...configFor(['one']), serve: { baseUrl: true, cors: 'https://dash.example' } },
      cache,
    );
    const answered = await fetch(server.url);
    const vary = answered.headers.get('vary') ?? '';

    expect(vary).toContain('Host');
    expect(vary).toContain('X-Forwarded-Host');
    expect(vary).toContain('Origin');
    expect(vary).toContain('Accept-Encoding');
  });

  it('moves the validator when what the document says about itself changes', async () => {
    // A changed `source-info-name` is a changed document that no cache entry
    // knows anything about — the keys are the same, the grid is the same, and
    // a poller holding the old tag would be told 304 until the next grab.
    const cache = cacheWith({ one: [programme('one', 6)] });

    await cache.seed('2026-09-03T04:00:00.000Z');

    const tagFor = async (meta: EpgConfig['meta']): Promise<string> => {
      const server = await serve({ ...configFor(['one']), ...(meta ? { meta } : {}) }, cache);
      const answered = await fetch(server.url);

      await answered.text();
      await server.close();

      return answered.headers.get('etag') ?? '';
    };

    const named = await tagFor({ sourceInfoName: 'Before' });

    expect(named).not.toBe(await tagFor({ sourceInfoName: 'After' }));
    expect(named).not.toBe(await tagFor(undefined));
    // Same config, same answer: a restart must not invalidate every client for
    // nothing, which is the other half of what a validator is for.
    expect(named).toBe(await tagFor({ sourceInfoName: 'Before' }));

    // A function is hashed by what it says rather than by what it answers —
    // so changing its body moves the tag…
    const counts = await tagFor(({ channels }) => ({
      sourceInfoName: `${String(channels.length)} channels`,
    }));

    expect(counts).not.toBe(
      await tagFor(({ channels }) => ({ sourceInfoName: `${String(channels.length)} ch` })),
    );
  });

  it('keeps a poll cheap for a meta that answers differently every time', async () => {
    // The reason the declaration is hashed and not the answer: `<tv date>` is
    // the generation time by definition, and a validator that moved with it
    // would turn every poll into a full merge — which is the whole thing this
    // server exists not to do.
    const cache = cacheWith({ one: [programme('one', 6)] });

    await cache.seed('2026-09-03T04:00:00.000Z');

    let asked = 0;
    const server = await serve(
      {
        ...configFor(['one']),
        meta: () => {
          asked += 1;

          return { sourceInfoName: `run ${String(asked)}` };
        },
      },
      cache,
      // No held snapshot: every request asks again, which is the worst case.
      { revalidateMs: 0, sitesMaxAgeMs: 0 },
    );

    const first = await fetch(server.url);

    await first.text();

    const again = await fetch(server.url, {
      headers: { 'if-none-match': first.headers.get('etag')! },
    });

    expect(asked).toBeGreaterThan(1);
    expect(again.status).toBe(304);
  });

  it('moves the validator for a derived channel nobody grabbed', async () => {
    // A derived channel is written out of its source's entries and has none of
    // its own, so declaring one adds a channel to the document that the cache
    // sweep cannot see at all.
    const cache = cacheWith({ one: [programme('one', 6)] });

    await cache.seed('2026-09-03T04:00:00.000Z');

    const tagFor = async (derived: EpgConfig['derived']): Promise<string> => {
      const server = await serve({ ...configFor(['one']), ...(derived ? { derived } : {}) }, cache);
      const answered = await fetch(server.url);

      await answered.text();
      await server.close();

      return answered.headers.get('etag') ?? '';
    };

    const plain = await tagFor(undefined);
    const shifted = await tagFor([{ xmltvId: 'one.plus1', from: 'one', offset: 60 }]);

    expect(plain).not.toBe(shifted);
    expect(shifted).not.toBe(await tagFor([{ xmltvId: 'one.plus1', from: 'one', offset: 120 }]));
  });

  it('picks the channel up at once when told to reload, ceiling or no ceiling', async () => {
    // The ceiling is a guess at how long a new channel may stay invisible; this
    // is the operator saying they know. `sitesMaxAgeMs` is an hour here, so
    // nothing but the reload can be what produced the second channel.
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    let lineup = ['one'];
    const config: EpgConfig = {
      ...configFor([]),
      sites: [
        {
          site: 'example.tv',
          channels: () => lineup.map((id) => ({ xmltvId: id, siteId: id, name: id })),
          request: async () => ({}),
          parseDay: () => [],
        },
      ],
    };

    const reloadOn = new EventTarget();
    const server = await serve(config, cache, {
      revalidateMs: 0,
      sitesMaxAgeMs: 3_600_000,
      reloadOn,
    });

    expect(await (await fetch(server.url)).text()).not.toContain('<channel id="two">');

    lineup = ['one', 'two'];
    await cache.write({ site: 'example.tv', channelId: 'two', day: DAY }, [programme('two', 6)], {
      grabbedAt: '2026-09-03T04:00:00.000Z',
    });

    // Still nothing: the ceiling is an hour away and the fingerprint cannot see
    // a key the grid never named.
    expect(await (await fetch(server.url)).text()).not.toContain('<channel id="two">');

    const event = new Event('reload', { cancelable: true });

    // Cancelled, which is how the bin learns the reload was taken and that
    // SIGHUP should not fall through to ending the process.
    expect(reloadOn.dispatchEvent(event)).toBe(false);
    expect(await (await fetch(server.url)).text()).toContain('<channel id="two">');

    // And the method behind it, which is what the event target drives.
    lineup = ['one', 'two', 'three'];
    await cache.write({ site: 'example.tv', channelId: 'three', day: DAY }, [programme('two', 6)], {
      grabbedAt: '2026-09-03T04:00:00.000Z',
    });
    server.reload();

    expect(await (await fetch(server.url)).text()).toContain('<channel id="three">');
  });

  it('asks the cache in bounded batches, not all at once', async () => {
    // A batch is one piece of work by the store's contract, and the caller is
    // what decides how many to have in flight — so a store cannot multiply
    // somebody else's bound into a descriptor storm. This is the caller with
    // thousands of keys, so it is where that decision belongs.
    const ids = Array.from({ length: 200 }, (_, i) => `c-${i}`);
    const cache = cacheWith(Object.fromEntries(ids.map((id) => [id, [programme(id, 6)]])));
    await cache.seed('2026-09-03T04:00:00.000Z');

    const asked: number[] = [];
    let open = 0;
    let mostOpenAtOnce = 0;
    const counted: CacheStore = {
      getMeta: (key) => cache.getMeta(key),
      getMetas: async (keys) => {
        asked.push(keys.length);
        open++;
        mostOpenAtOnce = Math.max(mostOpenAtOnce, open);

        try {
          return await cache.getMetas(keys);
        } finally {
          open--;
        }
      },
      read: (key) => cache.read(key),
      write: (key, programmes, meta) => cache.write(key, programmes, meta),
      delete: (key) => cache.delete(key),
      prune: (options) => cache.prune(options),
      getState: (site, key) => cache.getState(site, key),
      setState: (site, key, data, meta) => cache.setState(site, key, data, meta),
      close: () => cache.close(),
    };

    const server = await serve(configFor(ids), counted, { revalidateMs: 0 });

    await (await fetch(server.url)).text();

    // 200 keys over one day, and as many of the day before for what is on as it
    // begins, so several questions rather than one of 400.
    expect(asked.length).toBeGreaterThan(1);
    expect(Math.max(...asked)).toBeLessThanOrEqual(64);
    // And bounded: not every batch started at once.
    expect(mostOpenAtOnce).toBeLessThanOrEqual(8);
    // Every key still answered for, in order — the fingerprint depends on it.
    expect(asked.reduce((sum, n) => sum + n, 0)).toBe(2 * ids.length);
  });

  it('does not settle the validator until the whole window has', async () => {
    // A grab stamps every entry it writes with one `grabbedAt`, taken once at
    // the start. So a validator built from the *newest* of those reaches its
    // final, post-grab value the moment the first entry lands — and a poll in
    // that window would be handed a half-updated guide wearing the finished
    // grab's etag, then told 304 against it until the next grab moved it again.
    const cache = cacheWith({ one: [programme('one', 6)], two: [programme('two', 7)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one', 'two']), cache, { revalidateMs: 0 });
    const before = await fetch(server.url);

    await before.text();

    // One channel of two refreshed, as a grab part way through looks.
    await cache.write({ site: 'example.tv', channelId: 'one', day: DAY }, [programme('one', 6)], {
      grabbedAt: '2026-09-03T05:00:00.000Z',
    });

    const midway = await fetch(server.url, {
      headers: { 'if-none-match': before.headers.get('etag')! },
    });

    await midway.text();
    expect(midway.status).toBe(200);

    const half = midway.headers.get('etag');

    // And the second half must move it again, or a consumer that polled during
    // the grab is pinned to what it got.
    await cache.write({ site: 'example.tv', channelId: 'two', day: DAY }, [programme('two', 7)], {
      grabbedAt: '2026-09-03T05:00:00.000Z',
    });

    const after = await fetch(server.url, { headers: { 'if-none-match': half! } });

    await after.text();
    expect(after.status).toBe(200);
    expect(after.headers.get('etag')).not.toBe(half);
  });

  it('does not re-send a guide for a reload that changed nothing', async () => {
    // A stray signal must not cost every consumer a full guide: reloading asks
    // a question, and an unchanged answer keeps the etag it had.
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one']), cache, { revalidateMs: 0 });
    const first = await fetch(server.url);

    await first.text();
    server.reload();

    const again = await fetch(server.url, {
      headers: { 'if-none-match': first.headers.get('etag')! },
    });

    expect(again.status).toBe(304);
  });

  it('lets go of a reload target it was given when it closes', async () => {
    // The target is the caller's and may outlive the server — a listener left
    // on one would hold the whole closure, cache and all.
    const cache = cacheWith({});
    const reloadOn = new EventTarget();
    const server = await serve(configFor(['one']), cache, { reloadOn });

    await server.close();

    // Nothing is listening, so nothing cancels it.
    expect(reloadOn.dispatchEvent(new Event('reload', { cancelable: true }))).toBe(true);
  });

  it('calls a consumer hanging up a disconnect rather than a failure', async () => {
    // A reader that has seen enough, a proxy that timed out, a tab that closed.
    // Reported as a 500 it is an alarm about the ordinary — and a dashboard
    // that pages somebody for a browser refresh gets muted, which is worse.
    const ids = Array.from({ length: 2000 }, (_, i) => `c-${i}`);
    const cache = cacheWith(
      Object.fromEntries(
        ids.map((id) => [
          id,
          Array.from({ length: 20 }, (_, h) => ({
            channel: id,
            start: XmltvDate.from(
              new Date(new Date(`${DAY}T00:00:00.000Z`).getTime() + h * 3600000),
            ),
            title: [{ value: `Show ${h} ${'x'.repeat(200)}` }],
          })),
        ]),
      ),
    );
    await cache.seed('2026-09-03T04:00:00.000Z');

    const report = collect();
    const server = await serve(configFor(ids), cache, { reporter: report.reporter });
    const url = new URL(server.url);

    // A raw socket that never reads, cut mid-guide.
    await new Promise<void>((resolve, reject) => {
      const socket = connect(Number(url.port), url.hostname, () => {
        socket.write(`GET ${url.pathname} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 150);
      });

      socket.on('error', reject);
    });

    await vi.waitFor(() => expect(report.of('serve:disconnected')).toHaveLength(1));

    expect(report.of('serve:failed')).toEqual([]);
    // And no 500 pinned on it either.
    expect(report.of('serve:response').map((event) => event.status)).not.toContain(500);
  });

  it('says nothing to a browser unless asked to', async () => {
    // Loopback is not the boundary it looks like: a page open in a browser on
    // this machine can reach 127.0.0.1, so allowing every origin by default
    // would publish the channel list the loopback default declines to.
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const shut = await serve(configFor(['one']), cache);

    expect((await fetch(shut.url)).headers.get('access-control-allow-origin')).toBeNull();
    expect((await fetch(shut.url, { method: 'OPTIONS' })).status).toBe(405);
  });

  it('lets a browser read the guide, validators and all, when it is', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one']), cache, { cors: true });
    const first = await fetch(server.url);

    await first.text();

    expect(first.headers.get('access-control-allow-origin')).toBe('*');
    // Without this a browser hides the ETag from the page, and the conditional
    // GET this server exists for cannot be made at all.
    expect(first.headers.get('access-control-expose-headers')).toContain('ETag');

    // `If-None-Match` is not a safelisted header, so a conditional GET from a
    // page is preflighted — answered 405 before, which failed the fetch.
    const preflight = await fetch(server.url, { method: 'OPTIONS' });

    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-headers')).toContain('If-None-Match');

    // And the 304 carries it too, or every revalidation reads as a failure.
    const again = await fetch(server.url, {
      headers: { 'if-none-match': first.headers.get('etag')! },
    });

    expect(again.status).toBe(304);
    expect(again.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('names one origin, and varies on it', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one']), cache, { cors: 'https://tv.example' });
    const response = await fetch(server.url);

    await response.text();

    expect(response.headers.get('access-control-allow-origin')).toBe('https://tv.example');
    // The answer now depends on who asked, so a cache between must not hand it
    // to somebody else.
    expect(response.headers.get('vary')).toContain('Origin');
  });

  it('holds an idle connection for as long as it was told to', async () => {
    // The default is above the sixty seconds nginx and Traefik keep, because
    // Node's own five is *below* them — and that ordering is what produces the
    // intermittent 502 nobody can reproduce, when the proxy sends a request
    // down a pooled socket at the moment Node is tearing it down. Asserted
    // through a short one, since waiting out the real default is a minute.
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one']), cache, { keepAliveMs: 250 });
    const url = new URL(server.url);

    const closedAfter = await new Promise<number>((resolve, reject) => {
      const socket = connect(Number(url.port), url.hostname, () => {
        socket.write(`GET ${url.pathname} HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n`);
      });

      let answered = 0;

      socket.on('data', () => {
        answered ||= Date.now();
      });
      // Held open after the response, then dropped by the server rather than
      // by us — which is the setting doing its work.
      socket.on('close', () => resolve(Date.now() - answered));
      socket.on('error', reject);
    });

    expect(closedAfter).toBeGreaterThanOrEqual(200);
    expect(closedAfter).toBeLessThan(5000);
  });

  it('brackets a literal IPv6 host in the url it advertises', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    let server: GuideServer;

    try {
      server = await serve(configFor(['one']), cache, { host: '::1' });
    } catch {
      // A machine with no IPv6 loopback has nothing to say about this.
      return;
    }

    // `http://::1:8080/...` is not a url anything can parse — only `::` used to
    // be bracketed, and every other literal went out bare.
    expect(server.url).toContain('[::1]');
    expect(new URL(server.url).hostname).toBe('[::1]');
    expect((await fetch(server.url)).status).toBe(200);
  });

  it('does not compress for a client that refused it with q=0', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one']), cache);
    // `gzip;q=0` names the format only to refuse it, which the token alone
    // reads as the opposite of what it says.
    const refused = await fetch(server.url, { headers: { 'accept-encoding': 'gzip;q=0' } });

    expect(refused.headers.get('content-encoding')).toBeNull();
    expect(await refused.text()).toContain('<channel id="one">');

    const asked = await fetch(server.url, { headers: { 'accept-encoding': 'gzip;q=1.0' } });

    expect(asked.headers.get('content-encoding')).toBe('gzip');
  });

  it('closes while a consumer is part way through a guide', async () => {
    // Big enough that the body cannot fit in the socket buffers, which on
    // loopback hold megabytes — at 2.5MB the write still completed and the
    // connection went idle, which `close` handles on its own. This is about the
    // one it does not: a write that is still going.
    const ids = Array.from({ length: 2000 }, (_, i) => `c-${i}`);
    const cache = cacheWith(
      Object.fromEntries(
        ids.map((id) => [
          id,
          Array.from({ length: 20 }, (_, h) => ({
            channel: id,
            start: XmltvDate.from(
              new Date(new Date(`${DAY}T00:00:00.000Z`).getTime() + h * 3600000),
            ),
            title: [{ value: `Show ${h} ${'x'.repeat(200)}` }],
          })),
        ]),
      ),
    );
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(ids), cache);

    // A raw socket rather than an http client: nothing here ever reads, so the
    // response is guaranteed to still be in flight. `server.close` calls back
    // only once the last one has ended, so cutting the connections *after*
    // awaiting it meant `close()` never resolved and `epg serve` hung until a
    // second Ctrl-C.
    const socket = connect(server.port, '127.0.0.1');

    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    socket.write(`GET ${new URL(server.url).pathname} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
    // Long enough for the server to have started writing and filled the buffers.
    await new Promise<void>((resolve) => setTimeout(resolve, 300));

    try {
      await expect(
        Promise.race([
          server.close().then(() => 'closed'),
          new Promise((resolve) => setTimeout(() => resolve('hung'), 3000)),
        ]),
      ).resolves.toBe('closed');
    } finally {
      socket.destroy();
    }
  });

  it('serves a guide with its channels in it on the poll right after a grab', async () => {
    // The regression this exists for: the fingerprint and the resolved channel
    // lists were once separate, and invalidating the lists on a changed
    // fingerprint left *this* request serving an empty document — once, right
    // after every grab, which is when a consumer is most likely to be asking.
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one']), cache, { revalidateMs: 0 });
    const before = await fetch(server.url);

    expect(await before.text()).toContain('<programme');

    // A grab lands: newer entries, so a new fingerprint.
    await cache.write({ site: 'example.tv', channelId: 'one', day: DAY }, [
      programme('one', 6),
      programme('one', 7, 'Later'),
    ]);

    const after = await fetch(server.url);
    const body = await after.text();

    expect(after.status).toBe(200);
    expect(after.headers.get('etag')).not.toBe(before.headers.get('etag'));
    expect(body).toContain('<channel id="one">');
    expect(body.match(/<programme/g)).toHaveLength(2);

    // And the one after it, which is the request that used to be fine.
    expect(await (await fetch(server.url)).text()).toBe(body);
  });

  it('tells a consumer holding an old validator to take the guide again', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one']), cache, { revalidateMs: 0 });
    const first = await fetch(server.url);
    const stale = first.headers.get('etag')!;

    await cache.write({ site: 'example.tv', channelId: 'one', day: DAY }, [programme('one', 8)]);

    const asked = await fetch(server.url, { headers: { 'if-none-match': stale } });

    expect(asked.status).toBe(200);
    // XMLTV's own date form, which is what a guide carries.
    expect(await asked.text()).toContain('start="20260903080000');
  });

  it('answers If-Modified-Since as well, to the second', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one']), cache);
    const first = await fetch(server.url);
    const lastModified = first.headers.get('last-modified')!;

    expect(
      (await fetch(server.url, { headers: { 'if-modified-since': lastModified } })).status,
    ).toBe(304);
    expect(
      (
        await fetch(server.url, {
          headers: { 'if-modified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' },
        })
      ).status,
    ).toBe(200);
  });

  it('compresses when the client says it can, and not otherwise', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one']), cache);

    // `fetch` decodes gzip itself, which is the assertion worth making: a real
    // client is handed a guide, and the header it did that on says gzip.
    const gzipped = await fetch(server.url, { headers: { 'accept-encoding': 'gzip' } });

    expect(gzipped.headers.get('content-encoding')).toBe('gzip');
    expect(await gzipped.text()).toContain('<programme');

    // And that the bytes on the wire really were compressed, which a decoding
    // client cannot show: read them without one.
    const raw = await new Promise<Buffer>((resolve, reject) => {
      get(server.url, { headers: { 'accept-encoding': 'gzip' } }, (response) => {
        const parts: Buffer[] = [];

        response.on('data', (part: Buffer) => parts.push(part));
        response.on('end', () => resolve(Buffer.concat(parts)));
        response.on('error', reject);
      }).on('error', reject);
    });

    expect(gunzipSync(raw).toString('utf8')).toContain('<programme');

    const plain = await fetch(server.url, { headers: { 'accept-encoding': 'identity' } });

    expect(plain.headers.get('content-encoding')).toBeNull();
    expect(await plain.text()).toContain('<programme');
  });

  it('answers HEAD with the headers and no guide', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one']), cache);
    const head = await fetch(server.url, { method: 'HEAD' });

    expect(head.status).toBe(200);
    expect(head.headers.get('etag')).toMatch(/^W\//);
    expect(await head.text()).toBe('');
  });

  it('refuses another method and another path, saying which are allowed', async () => {
    const cache = cacheWith({});
    const server = await serve(configFor(['one']), cache);

    const posted = await fetch(server.url, { method: 'POST' });

    expect(posted.status).toBe(405);
    expect(posted.headers.get('allow')).toBe('GET, HEAD');

    const elsewhere = await fetch(new URL('/somewhere', server.url));

    expect(elsewhere.status).toBe(404);
  });

  it('serves a path of its own when asked for one', async () => {
    const cache = cacheWith({});
    const server = await serve(configFor(['one']), cache, { path: '/xmltv' });

    expect(server.url.endsWith('/xmltv')).toBe(true);
    expect((await fetch(server.url)).status).toBe(200);
    expect((await fetch(new URL('/guide.xml', server.url))).status).toBe(404);
  });

  it('says what it answered, and tells a 304 from a 200 in the saying', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const report = collect();
    const server = await serve(configFor(['one']), cache, { reporter: report.reporter });
    const first = await fetch(server.url);

    await first.text();
    await fetch(server.url, { headers: { 'if-none-match': first.headers.get('etag')! } });

    expect(report.of('serve:started')[0]).toMatchObject({ url: server.url });
    expect(report.of('serve:response').map((event) => event.status)).toEqual([200, 304]);
  });

  it('counts a guide that failed half way, rather than only naming it', async () => {
    // The headers went out as a 200 and the socket is destroyed, so there is no
    // status on the wire to count — which is exactly why it has to be said
    // here. A reporter that sees every other request end and not this one
    // under-counts by the ones worth knowing about.
    const cache = cacheWith({ one: [programme('one', 6)] });

    await cache.seed('2026-09-03T04:00:00.000Z');

    // Only the payload read, and only for the second channel: the metadata
    // sweep behind the ETag has to get through, or this is a 500 decided before
    // a byte went out, which is the other path entirely.
    //
    // A `Proxy` rather than an object over it, so that every call it passes
    // through keeps `this` on the real store — `CacheManager` holds its driver
    // in a private field, and a stand-in that is not one cannot read it.
    const falling = new Proxy(cache, {
      get(store, name) {
        if (name === 'read') {
          return async (key: Parameters<CacheStore['read']>[0]) => {
            if (key.channelId === 'two') {
              throw new Error('the cache went away mid-guide');
            }

            return store.read(key);
          };
        }

        const held = Reflect.get(store, name, store) as unknown;

        return typeof held === 'function' ? held.bind(store) : held;
      },
    }) as CacheStore;

    const report = collect();
    const server = await serve(configFor(['one', 'two']), falling, {
      reporter: report.reporter,
    });

    // Destroyed part way through, which is what tells a consumer the document
    // it received is not whole.
    // Destroyed part way through, which is what tells a consumer the document
    // it received is not whole.
    await expect(fetch(server.url).then(async (answered) => answered.text())).rejects.toThrow();

    expect(report.of('serve:failed')).toHaveLength(1);
    expect(report.of('serve:response').map((event) => event.status)).toEqual([500]);
  });

  it('says it reloaded, so an app can reload what it keeps beside the guide', async () => {
    // The point of saying it rather than only doing it: a consumer sharing
    // this server's `SIGHUP` hears about the reload instead of adding a second
    // handler for the same signal — and the same event is where a supervisor
    // readiness ping belongs, which is why this package sends none itself.
    const cache = cacheWith({ one: [programme('one', 6)] });

    await cache.seed('2026-09-03T04:00:00.000Z');

    const report = collect();
    const reloadOn = new EventTarget();

    await serve(configFor(['one']), cache, { reporter: report.reporter, reloadOn });

    reloadOn.dispatchEvent(new Event('reload', { cancelable: true }));

    expect(report.of('serve:reloaded')).toHaveLength(1);
    expect(report.messages).toContain('Reloading the channel lists on the next request');
  });

  it('stops when its signal fires, and again is not an error', async () => {
    const cache = cacheWith({});
    const controller = new AbortController();
    const server = await serve(configFor(['one']), cache, { signal: controller.signal });

    controller.abort();
    await server.closed;

    // Closing a closed server is what a caller does when it is not sure, and
    // must not be a second thing to handle.
    await expect(server.close()).resolves.toBeUndefined();
    await expect(fetch(server.url)).rejects.toThrow();
  });

  it('stops at once for a signal that had already fired', async () => {
    // `addEventListener('abort')` never fires for a signal that has already
    // aborted, so this used to bind a port and serve for good on a run that had
    // been called off. Node's own `listen({ signal })` is not the answer: all
    // it does is `server.close()`, which cuts no connection and releases no
    // cache.
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const controller = new AbortController();

    controller.abort();

    const report = collect();
    const server = await serve(configFor(['one']), cache, {
      signal: controller.signal,
      reporter: report.reporter,
    });

    // Resolved already, rather than waiting on an event long since gone.
    await expect(server.closed).resolves.toBeUndefined();
    await expect(fetch(server.url)).rejects.toThrow();
    // And said so in the order it happened, rather than stopping before it
    // started.
    expect(report.of('serve:started')).toHaveLength(1);
    expect(report.of('serve:stopped')).toHaveLength(1);
  });

  it('leaves a cache it was handed open, and closes the one it opened', async () => {
    const cache = cacheWith({});
    const server = await serve(configFor(['one']), cache);

    await server.close();

    // Still usable: it was the caller's, and nothing here closes what it did
    // not open — the same rule a run keeps.
    await expect(
      cache.write({ site: 'example.tv', channelId: 'one', day: DAY }, [programme('one', 6)]),
    ).resolves.toBeUndefined();
  });

  it('reads the cache once for a burst of polls', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    let sweeps = 0;
    // Written out rather than spread: a `CacheManager`'s methods live on its
    // prototype, so `{ ...cache }` would copy none of them — which typechecking
    // says and a test exercising only two of them would not.
    const counted: CacheStore = {
      getMeta: (key) => cache.getMeta(key),
      getMetas: async (keys) => {
        sweeps++;

        return cache.getMetas(keys);
      },
      read: (key) => cache.read(key),
      write: (key, programmes, meta) => cache.write(key, programmes, meta),
      delete: (key) => cache.delete(key),
      prune: (options) => cache.prune(options),
      getState: (site, key) => cache.getState(site, key),
      setState: (site, key, data, meta) => cache.setState(site, key, data, meta),
      close: () => cache.close(),
    };

    const server = await serve(configFor(['one']), counted, { revalidateMs: 10_000 });

    await Promise.all(Array.from({ length: 8 }, async () => (await fetch(server.url)).text()));

    // One sweep, not eight: what the polls arriving together would each have
    // started is the storm the in-flight promise exists to prevent.
    expect(sweeps).toBe(1);
  });

  it('serves only the channels the config asks for', async () => {
    // `--channels` is accepted for `serve` and sets `config.channels`, so a
    // guide carrying every channel anyway is the flag doing nothing.
    const cache = cacheWith({ one: [programme('one', 6)], two: [programme('two', 7)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve({ ...configFor(['one', 'two']), channels: ['one'] }, cache);
    const body = await (await fetch(server.url)).text();

    expect(body).toContain('<channel id="one">');
    expect(body).not.toContain('<channel id="two">');
    expect(body).not.toContain('channel="two"');
  });

  it('shapes the served guide for the configured profile', async () => {
    const cache = cacheWith({
      one: [{ ...programme('one', 6), category: [{ value: 'Movie', lang: 'en' }] }],
    });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve({ ...configFor(['one']), profile: 'tvheadend' }, cache);
    const body = await (await fetch(server.url)).text();

    expect(body).toContain('Movie / Drama');
    expect(body).toContain('eit="0x10"');
  });

  it('moves the etag when the profile changes, rather than answering 304 forever', async () => {
    // The fingerprint is built from cache metadata, which knows nothing about
    // the shape a guide is written in — so without the shape in the validator,
    // switching profile and restarting leaves every consumer holding the old
    // document and being told it is current.
    const entries = {
      one: [{ ...programme('one', 6), category: [{ value: 'Movie', lang: 'en' }] }],
    };
    const plain = cacheWith(entries);
    await plain.seed('2026-09-03T04:00:00.000Z');

    const first = await serve(configFor(['one']), plain);
    const before = await fetch(first.url);

    await before.text();

    const shaped = cacheWith(entries);
    await shaped.seed('2026-09-03T04:00:00.000Z');

    const second = await serve({ ...configFor(['one']), profile: 'tvheadend' }, shaped);
    const after = await fetch(second.url, {
      headers: { 'if-none-match': before.headers.get('etag')! },
    });

    expect(after.status).toBe(200);
    expect(after.headers.get('etag')).not.toBe(before.headers.get('etag'));
    expect(await after.text()).toContain('Movie / Drama');
  });

  it('does not move the etag when a channel it does not serve changes', async () => {
    // The snapshot is fingerprinted over the resolved channels, so resolving
    // the unselected ones too would let a grab of `two` expire every consumer's
    // copy of a guide that has never contained it.
    const cache = cacheWith({ one: [programme('one', 6)], two: [programme('two', 7)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const config = { ...configFor(['one', 'two']), channels: ['one'] };
    const server = await serve(config, cache, { revalidateMs: 0, sitesMaxAgeMs: 0 });
    const first = await fetch(server.url);

    await first.text();

    await cache.write({ site: 'example.tv', channelId: 'two', day: DAY }, [
      programme('two', 7),
      programme('two', 8, 'Later'),
    ]);

    const again = await fetch(server.url, {
      headers: { 'if-none-match': first.headers.get('etag')! },
    });

    expect(again.status).toBe(304);
  });
});

/** A fingerprint of a profile carrying one category mapper. */
function withMapper(categories: (value: { value: string }) => string): string {
  return outputFingerprint({ profile: { categories: categories as never } });
}

describe('outputFingerprint', () => {
  it('is the same for two options that mean the same thing', () => {
    // Deterministic across restarts is the whole requirement: key order is
    // insertion order, so `JSON.stringify` would give these different answers
    // and a restart would invalidate every client for nothing.
    expect(outputFingerprint({ indent: 2, extensions: false })).toBe(
      outputFingerprint({ extensions: false, indent: 2 }),
    );
    // A list of extension names is a set, so its order is not part of it.
    expect(outputFingerprint({ extensions: ['lcn', 'uniqueID'] })).toBe(
      outputFingerprint({ extensions: ['uniqueID', 'lcn'] }),
    );
    expect(outputFingerprint({ profile: { drop: ['programme/review'] } })).toBe(
      outputFingerprint({ profile: { drop: ['programme/review'] } }),
    );
  });

  it('tells apart every option that changes the document', () => {
    const of = outputFingerprint;

    expect(of({})).not.toBe(of({ indent: 2 }));
    expect(of({ indent: 2 })).not.toBe(of({ indent: '\t' }));
    expect(of({})).not.toBe(of({ profile: 'tvheadend' }));
    expect(of({ profile: 'tvheadend' })).not.toBe(of({ profile: 'jellyfin' }));
    // Two different allowlists, which a truthiness check would have collapsed
    // into one — and then answered 304 on a guide that had changed.
    expect(of({ extensions: ['lcn'] })).not.toBe(of({ extensions: ['uniqueID'] }));
    expect(of({ extensions: true })).not.toBe(of({ extensions: ['lcn'] }));
    expect(of({ extensions: true })).not.toBe(of({ extensions: false }));
    // Where the urls point is part of the document too — a base changed in the
    // config between two runs of the server would otherwise leave every poller
    // on a validator that still matched.
    expect(of({})).not.toBe(of({ baseUrl: 'https://pi.local/' }));
    expect(of({ baseUrl: 'https://pi.local/' })).not.toBe(of({ baseUrl: 'https://box.lan/' }));
    // However it was spelled: `URL` and string are the same base.
    expect(of({ baseUrl: new URL('https://pi.local/') })).toBe(
      of({ baseUrl: 'https://pi.local/' }),
    );
  });

  it('notices a function’s body changing, which JSON cannot see at all', () => {
    // `JSON.stringify` drops a function entirely, so a category mapper or a
    // keep picker would vanish from the validator and its change go unnoticed.
    const upper = withMapper((value) => value.value.toUpperCase());
    const lower = withMapper((value) => value.value.toLowerCase());

    expect(upper).not.toBe(lower);
    expect(upper).not.toBe(outputFingerprint({}));
  });
});

describe('serveGuide health', () => {
  /** What the health document says, as far as a test asserts on it. */
  interface Health {
    ok: boolean;
    grabbedAt: string | null;
    ageSeconds: number | null;
    window: { startDay: string; days: number };
    counts: { present: number; expected: number };
    shape: string;
  }

  async function health(
    server: GuideServer,
    path = '/health',
  ): Promise<{ response: Response; body: Health }> {
    const response = await fetch(new URL(path, server.url));

    return { response, body: (await response.json()) as Health };
  }

  it('reports the window, its age and how much of it is there', async () => {
    // Two channels of one day, one of which was never grabbed: coverage is the
    // thing a bare count cannot say.
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one', 'two']), cache);
    const { response, body } = await health(server);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    // Never cached: the body is a different document every second, so a
    // validator on it could not match and a store would only serve stale ones.
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('etag')).toBeNull();

    expect(body).toMatchObject({
      ok: true,
      grabbedAt: '2026-09-03T04:00:00.000Z',
      window: { startDay: DAY, days: 1 },
      counts: { present: 1, expected: 2 },
    });
    // An hour, against the frozen `NOW` — as a number, so it is a fact and not
    // a sentence to parse.
    expect(typeof body.ageSeconds).toBe('number');
    expect(body.shape).toEqual(expect.any(String));
  });

  it('never asks a source for its channel list, however overdue the lists are', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    let asked = 0;
    const config: EpgConfig = {
      ...configFor([]),
      sites: [
        {
          site: 'example.tv',
          channels: () => {
            asked++;

            return [{ xmltvId: 'one', siteId: 'one', name: 'one' }];
          },
          request: async () => ({}),
          parseDay: () => [],
        },
      ],
    };

    // Nothing held and nothing allowed to age: every sweep here would resolve.
    const server = await serve(config, cache, { revalidateMs: 0, sitesMaxAgeMs: 0 });

    // The first one has no grid to count, so it resolves like any first
    // request would. What matters is that the next ten do not.
    expect((await health(server)).body.ok).toBe(true);
    expect(asked).toBe(1);

    for (let poll = 0; poll < 10; poll++) {
      await health(server);
    }

    expect(asked).toBe(1);

    // And a request for the guide still gets lists as fresh as it asked for,
    // which is the thing a health check must not be able to take away.
    await fetch(server.url);

    expect(asked).toBe(2);
  });

  it('says nothing about which sites or channels they are', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['sky-atlantic.uk']), cache);
    const text = await (await fetch(new URL('/health', server.url))).text();

    // The same line `DEFAULT_SERVE_HOST` draws: a guide is not a secret, but
    // which sites you grab and what you watch is not nothing. Aggregates only.
    expect(text).not.toContain('example.tv');
    expect(text).not.toContain('sky-atlantic');
  });

  it('fails, with no date it does not have, until something is cached', async () => {
    const cache = cacheWith({});
    const server = await serve(configFor(['one']), cache);
    const { response, body } = await health(server);

    // 503, so a container healthcheck fails until the first grab lands.
    expect(response.status).toBe(503);
    expect(body).toMatchObject({ ok: false, counts: { present: 0, expected: 1 } });
    // Not 1970, which is what the newest of no timestamps comes to.
    expect(body.grabbedAt).toBeNull();
    expect(body.ageSeconds).toBeNull();
  });

  it('answers HEAD with the headers and no body', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one']), cache);
    const response = await fetch(new URL('/health', server.url), { method: 'HEAD' });

    expect(response.status).toBe(200);
    // The method gate sits above the routing, so HEAD reaches here — and a body
    // on one is a protocol error rather than a waste.
    expect(await response.text()).toBe('');
    expect(response.headers.get('content-type')).toContain('application/json');
  });

  it('answers the method gate before the path, as the guide does', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const server = await serve(configFor(['one']), cache);
    const response = await fetch(new URL('/health', server.url), { method: 'POST' });

    expect(response.status).toBe(405);
  });

  it('moves where it is asked to, and goes away when told false', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const moved = await serve(configFor(['one']), cache, { health: '/-/ready' });

    expect((await health(moved, '/-/ready')).response.status).toBe(200);
    expect((await fetch(new URL('/health', moved.url))).status).toBe(404);

    const off = await serve(configFor(['one']), cache, { health: false });

    expect((await fetch(new URL('/health', off.url))).status).toBe(404);
  });

  it('leaves the guide where it is when the two paths collide', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    // A path named explicitly beats one that defaulted.
    const server = await serve(configFor(['one']), cache, { path: '/health' });
    const response = await fetch(new URL('/health', server.url));

    expect(response.headers.get('content-type')).toContain('application/xml');
    expect(await response.text()).toContain('<channel id="one">');
  });

  it('answers while a guide is being merged, which is the point of it', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    // One slot, and it is held for the whole response — so a health check that
    // queued behind a merge would be useless exactly when it was needed.
    const server = await serve(configFor(['one']), cache, { concurrency: 1 });
    const guide = fetch(server.url);
    const { response } = await health(server);

    expect(response.status).toBe(200);
    expect((await guide).status).toBe(200);
  });
});

describe('serveGuide over a cache on disk', () => {
  it('opens and closes a cache of its own when handed none', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'epg-serve-'));

    dirs.push(dir);

    const config: EpgConfig = { ...configFor(['one']), cache: { dir: join(dir, 'cache') } };
    const server = await serveGuide(config, { port: 0, now: NOW });

    servers.push(server);

    const response = await fetch(server.url);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<channel id="one">');
  });
});

describe('serveGuide grabbing on a schedule', () => {
  /**
   * A config whose grab actually produces something, so a run that happened is
   * visible in the guide rather than only in the events.
   */
  function grabbable(): EpgConfig {
    return {
      ...configFor(['one']),
      sites: [
        {
          site: 'example.tv',
          channels: [{ xmltvId: 'one', siteId: 'one', name: 'one' }],
          request: async () => ({}),
          parseDay: ({ day }) => [
            {
              channel: 'one',
              start: XmltvDate.from(new Date(`${day}T06:00:00.000Z`)),
              title: [{ value: 'Grabbed' }],
            },
          ],
        },
      ],
    };
  }

  /** A schedule that runs once, at startup, and then stops. */
  const once: NextGrab = ({ from, runs }) => (runs === 0 ? from : undefined);

  /**
   * On the wall clock, unlike every other test here.
   *
   * A scheduled grab is deliberately *not* handed the server's `now`: that is a
   * fixed instant, and a grab that took one would fetch the same window for as
   * long as the process ran. So the window it fills is today's, and the server
   * has to be looking at today's for the two to meet.
   */
  async function serveNow(
    config: EpgConfig,
    cache: CacheStore,
    options: Parameters<typeof serveGuide>[1],
  ): Promise<GuideServer> {
    return serve(config, cache, { ...options, now: new Date() });
  }

  /** A clock the test moves. */
  const byHand = () =>
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });

  it('grabs at startup when the schedule asks for now, into the served cache', async () => {
    const cache = cacheWith({});
    const log = collect();
    const server = await serveNow(grabbable(), cache, { grab: once, reporter: log.reporter });

    await vi.waitFor(() => expect(log.of('grab:done')).toHaveLength(1));

    // The point of sharing the store: what the grab wrote is what is served.
    expect(await (await fetch(server.url)).text()).toContain('Grabbed');
  });

  it('is off unless a schedule says otherwise', async () => {
    const cache = cacheWith({});
    const log = collect();
    const server = await serveNow(grabbable(), cache, { reporter: log.reporter });

    expect(await (await fetch(server.url)).text()).not.toContain('Grabbed');
    expect(log.of('grab:done')).toHaveLength(0);
  });

  it('takes the schedule from the config when no option overrides it', async () => {
    const cache = cacheWith({});
    const log = collect();
    const config: EpgConfig = { ...grabbable(), serve: { grab: once } };

    await serveNow(config, cache, { reporter: log.reporter });

    await vi.waitFor(() => expect(log.of('grab:done')).toHaveLength(1));
  });

  it('tells the schedule what is cached, which it cannot see from outside', async () => {
    // The cache *file* exists from the moment the server opens it, so this is
    // the only way to ask "is there anything to serve?".
    const cache = cacheWith({});
    const log = collect();
    const seen: GuideCached[] = [];
    const grab: NextGrab = async ({ from, runs, cached }) => {
      seen.push(await cached());

      return runs === 0 ? from : undefined;
    };

    await serveNow(grabbable(), cache, { grab, reporter: log.reporter });

    await vi.waitFor(() => expect(seen).toHaveLength(2));

    expect(seen[0]).toMatchObject({ present: 0 });
    expect(seen[0]!.expected).toBeGreaterThan(0);
    expect(seen[0]!.grabbedAt).toBeUndefined();
    // And after the run it reports what that run wrote, so a schedule can tell
    // a cold start from a failed grab.
    expect(seen[1]!.present).toBeGreaterThan(0);
    expect(seen[1]!.grabbedAt).toBeInstanceOf(Date);
  });

  it('serves the date of the last grab though a schedule counted on from it', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const grab = vi.fn<NextGrab>(async ({ cached }) => {
      const { grabbedAt } = await cached();

      return grabbedAt!.setHours(28);
    });
    const server = await serve(configFor(['one']), cache, { grab });

    await grab.mock.results[0]!.value;

    const { headers } = await fetch(server.url);

    expect(headers.get('last-modified')).toBe('Thu, 03 Sep 2026 04:00:00 GMT');
  });

  it('asks again after each run, with the count of those already finished', async () => {
    const cache = cacheWith({});
    const log = collect();
    const seen: number[] = [];
    const grab: NextGrab = ({ from, runs }) => {
      seen.push(runs);

      // A tiny interval rather than fake timers, as `pacing.test.ts` does.
      return runs < 3 ? from.getTime() + 5 : undefined;
    };

    await serveNow(grabbable(), cache, { grab, reporter: log.reporter });

    await vi.waitFor(() => expect(log.of('grab:done')).toHaveLength(3), { timeout: 5000 });
    // Asked once at startup and once after each run — never while one is running,
    // which is what makes an overlap check unnecessary.
    expect(seen).toEqual([0, 1, 2, 3]);
  });

  // `null` is what croner's `nextRun` says when there is no next time. Types
  // would refuse it.
  it.each([undefined, null])('stops scheduling when the schedule answers %s', async (nothing) => {
    byHand();

    const log = collect();
    const grab = (() => nothing) as NextGrab;

    await serveNow(grabbable(), cacheWith({}), { grab, reporter: log.reporter });

    expect(vi.getTimerCount()).toBe(0);
    expect(log.of('serve:grabFailed')).toHaveLength(0);
  });

  it.each([false, null])('has no schedule in a config that says %s', async (off) => {
    byHand();

    const log = collect();
    const config = { ...grabbable(), serve: { grab: off as unknown as NextGrab } };

    await serveNow(config, cacheWith({}), { reporter: log.reporter });

    expect(vi.getTimerCount()).toBe(0);
    expect(log.of('serve:grabFailed')).toHaveLength(0);
  });

  it('keeps serving when a grab throws, and reports it', async () => {
    const cache = cacheWith({ one: [programme('one', 6)] });
    await cache.seed('2026-09-03T04:00:00.000Z');

    const log = collect();

    // The post-grab prune, which `runGrab` awaits outside everything that counts
    // a site failure — so this rejects the whole run, the case a scheduler has
    // nowhere else to report.
    cache.prune = async () => {
      throw new Error('disk gone');
    };

    const server = await serveNow(grabbable(), cache, { grab: once, reporter: log.reporter });

    await vi.waitFor(() => expect(log.of('serve:grabFailed')).toHaveLength(1));
    expect(log.messages.join('\n')).toContain('disk gone');

    const response = await fetch(server.url);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<channel id="one">');
  });

  it.each<[string, NextGrab]>([
    ['whose next is tomorrow', ({ from }) => from.getTime() + 86_400_000],
    ['whose next is far away', ({ from }) => from.getTime() + 60 * 86_400_000],
    [
      'that failed',
      () => {
        throw new Error('no answer');
      },
    ],
  ])('leaves no timer once closed, after a schedule %s', async (_what, grab) => {
    byHand();

    const server = await serveNow(grabbable(), cacheWith({}), { grab });

    expect(vi.getTimerCount()).toBe(1);
    await server.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['answers', 'fails'])('plans nothing once closed, when its schedule %s', async (then) => {
    byHand();

    const log = collect();
    const { promise, resolve, reject } = Promise.withResolvers<Date>();
    const server = await serveNow(grabbable(), cacheWith({}), {
      grab: () => promise,
      reporter: log.reporter,
    });

    await server.close();

    if (then === 'answers') {
      resolve(new Date(NOW.getTime() + 60_000));
    } else {
      reject(new Error('the cache is closed'));
    }

    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBe(0);
    expect(log.of('serve:grabFailed')).toHaveLength(0);
  });

  it('plans nothing when it is closed by whoever is told that its schedule failed', async () => {
    byHand();

    const { promise, reject } = Promise.withResolvers<Date>();
    const server = await serveNow(grabbable(), cacheWith({}), {
      grab: () => promise,
      reporter: ({ type }) => {
        if (type === 'serve:grabFailed') {
          void server.close();
        }
      },
    });

    reject(new Error('no answer'));
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops a grab in flight rather than waiting it out', async () => {
    const cache = cacheWith({});
    const log = collect();
    let asked: (() => void) | undefined;
    const reached = new Promise<void>((resolve) => {
      asked = resolve;
    });

    const config: EpgConfig = {
      ...grabbable(),
      sites: [
        {
          site: 'example.tv',
          channels: [{ xmltvId: 'one', siteId: 'one', name: 'one' }],
          // Never answers on its own: only the abort ends this, so a `close`
          // that failed to abort would hang here rather than fail an assertion.
          request: async ({ signal }) => {
            asked?.();

            return new Promise((_, reject) => {
              signal?.addEventListener('abort', () => reject(new Error('stopped')));
            });
          },
          parseDay: () => [],
        },
      ],
    };

    const server = await serveNow(config, cache, { grab: once, reporter: log.reporter });

    await reached;
    // The controller is published before the dynamic import that loads
    // `runGrab`, so there is no window in which this aborts nothing.
    await server.close();

    expect(log.of('serve:stopped')).toHaveLength(1);
  });

  it('leaves a handed-in cache open, having grabbed into it', async () => {
    const cache = cacheWith({});
    const log = collect();
    const server = await serveNow(grabbable(), cache, { grab: once, reporter: log.reporter });

    await vi.waitFor(() => expect(log.of('grab:done')).toHaveLength(1));
    await server.close();

    // Still usable, and still holding what the grab put there: closing a store
    // this server did not open would make the read throw.
    const grabbed = await cache.read({
      site: 'example.tv',
      channelId: 'one',
      day: toDayString(new Date()),
    });

    expect(grabbed).toHaveLength(1);
  });

  it('spaces runs when the schedule keeps answering with the past', async () => {
    const cache = cacheWith({});
    const log = collect();

    await serveNow(grabbable(), cache, { grab: () => 0, reporter: log.reporter });

    // The first is free — a schedule asking for "now" at startup is honoured —
    // and the floor holds the rest a second apart, so only one lands here.
    await vi.waitFor(() => expect(log.of('grab:done')).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(log.of('grab:done')).toHaveLength(1);
  });

  it.each<[string, () => unknown, string]>([
    [
      'throws',
      () => {
        throw new Error('no answer');
      },
      'no answer',
    ],
    ['answers with an invalid date', () => new Date('soon'), 'Invalid grab answer: Invalid Date'],
    ['answers with Infinity', () => Infinity, 'Invalid grab answer: Infinity'],
    ['answers with false', () => false, 'Invalid grab answer: false'],
  ])('asks again, a minute later, a schedule that %s', async (_what, fails, said) => {
    byHand();

    const log = collect();
    const grab = vi.fn<NextGrab>().mockImplementationOnce(fails as NextGrab);

    await serveNow(grabbable(), cacheWith({}), { grab, reporter: log.reporter });
    expect(log.messages.join('\n')).toContain(`asked again in a minute: ${said}`);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(grab).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    // From the moment it is asked again, and with no grab counted.
    expect(grab).toHaveBeenCalledTimes(2);
    expect(grab.mock.lastCall![0]).toMatchObject({ from: new Date(), runs: 0 });
  });

  it('fills an empty cache though it could not be read as the server started', async () => {
    byHand();

    const cache = cacheWith({});
    const log = collect();

    vi.spyOn(cache, 'getMetas').mockRejectedValueOnce(new Error('database is locked'));
    await serveNow(grabbable(), cache, {
      grab: grabEvery('1d', { at: '04:00', timeZone: 'UTC' }),
      reporter: log.reporter,
    });
    expect(log.of('serve:grabFailed')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(log.of('grab:done')).toHaveLength(1));
  });

  it.each<[string, number, (from: Date, wait: number) => number]>([
    ['further off than one timer can', 60 * 86_400_000, (from, wait) => from.getTime() + wait],
    // Which moves the date it was given as well.
    [
      'set on the date it was given',
      3_600_000,
      (from, wait) => from.setTime(from.getTime() + wait),
    ],
  ])('waits for a time %s', async (_what, wait, next) => {
    byHand();

    const log = collect();
    const grab = vi.fn<NextGrab>(({ from, runs }) => (runs === 0 ? next(from, wait) : undefined));

    await serveNow(grabbable(), cacheWith({}), { grab, reporter: log.reporter });
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(log.of('grab:done')).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(grab).toHaveBeenCalledTimes(2));
    expect(log.of('grab:done')).toHaveLength(1);
    // And the one after is asked for from there.
    expect(grab.mock.lastCall![0].from.getTime()).toBeGreaterThanOrEqual(NOW.getTime() + wait);
  });
});
