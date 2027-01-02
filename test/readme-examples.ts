/**
 * The documentation's examples, compiled.
 *
 * Not a test — nothing here runs. It is typechecked with everything else, so a
 * change to the API that would make the documentation wrong fails the build
 * instead of being found by whoever copies it out.
 *
 * Keep it in step with the code blocks in README.md and docs/*.md. The banners
 * below name the page each group of examples comes from.
 */

import { createServer } from 'node:http';
import ky, { HTTPError } from 'ky';
import { createSecureServer } from 'node:http2';
import { createServer as createHttpsServer } from 'node:https';
import Fastify from 'fastify';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  build,
  CacheManager,
  CODECS,
  CorruptEntryError,
  createGuideHandler,
  grabEvery,
  defineConfig,
  defineCommandSite,
  defineGridSite,
  defineSchedulesDirectSite,
  defineSiteConfig,
  defineTvGrabCommandSite,
  defineStreamSiteConfig,
  defineXmltvSite,
  guideStream,
  schedulesDirectAccount,
  SiteStateHandle,
  textReporter,
} from '../src/main.js';
import type {
  GrabberChannel,
  GridSlot,
  CacheCodec,
  CacheDriver,
  CacheDriverFactory,
  CachedKey,
  CacheStore,
  ChannelDayKey,
  OutputProfile,
  XmltvProgramme,
  FoundEntry,
  FoundMeta,
  FoundState,
  StoredEntryMeta,
  StoredStateMeta,
} from '../src/main.js';
import { XmltvDate } from '../src/xmltv/date.js';
import { envReader } from '../src/core/answers.js';
import {
  parseXmltvFile,
  parseXmltvString,
  xmltvZone,
  writeXmltvStream,
  ProgrammeBuilder,
  XmltvDocumentBuilder,
  parseTitleNumbering,
  stripTitleSeason,
} from '../src/xmltv/main.js';
import type {
  ParseContext,
  ProgrammeBuilder as GrabberProgrammeBuilder,
} from '../src/grabber/main.js';
import {
  defineCapability,
  defineStages,
  DEFAULT_CAPABILITIES,
  GrabberError,
  runXmltvGrabber,
  lineupsCapability,
  lineupsFromSites,
} from '../src/tv-grab/main.js';

// --- README: Quick start ---------------------------------------------------
const example = defineSiteConfig({
  site: 'example.tv',
  channels: [{ xmltvId: 'one.example.tv', siteId: '101', name: 'Example One' }],
  concurrency: 2,
  rateLimit: { requests: 8, perMs: 1_000 },
  ky: { prefix: 'https://api.example.tv', headers: { 'x-api-key': 'k' }, retry: 2 },
  async request({ channel, date, http }) {
    return http
      .post('epg', { json: { channel_id: channel.siteId, date: date.toISOString() } })
      .json<{ items: { start: string; end: string; title: string }[] }>();
  },
  parseDay({ payload, programme }) {
    return payload.items.map((item) =>
      programme(new Date(item.start), item.title).stop(new Date(item.end)),
    );
  },
});

export const quickStart = defineConfig({ sites: [example], days: 14, output: 'public/epg.xml' });

// --- docs/site-config.md: Batching ----------------------------------------
interface RawProgramme {
  start: string;
  title: string;
}

const byChannels = defineSiteConfig({
  site: 'example.tv',
  channels: [{ xmltvId: 'one.example.tv', siteId: '101' }],
  batching: { mode: 'channels', channelsPerRequest: 50 },
  async request({ channels, date, http }) {
    return http
      .get('epg', {
        searchParams: { ids: channels.map((c) => c.siteId).join(','), date: date.toISOString() },
      })
      .json<{ items: { channelId: string; programmes: RawProgramme[] }[] }>();
  },
  parseDay({ payload, channel }) {
    const item = payload.items.find((i) => i.channelId === channel.siteId);
    return (item?.programmes ?? []).map((p) => ({
      channel: channel.xmltvId,
      start: XmltvDate.from(new Date(p.start)),
      title: [{ value: p.title }],
    }));
  },
});

const byDays = defineSiteConfig({
  site: 'example.tv',
  channels: [{ xmltvId: 'one.example.tv', siteId: '101' }],
  batching: { mode: 'days', daysPerRequest: 7 },
  async request({ channel, from, to, http }) {
    return http
      .get('epg', {
        searchParams: { id: channel.siteId, from: from.toISOString(), to: to.toISOString() },
      })
      .json<{ items: { day: string; programmes: RawProgramme[] }[] }>();
  },
  parseDay({ payload, day, channel }) {
    const item = payload.items.find((i) => i.day === day);
    return (item?.programmes ?? []).map((p) => ({
      channel: channel.xmltvId,
      start: XmltvDate.from(new Date(p.start)),
      title: [{ value: p.title }],
    }));
  },
});

// Every mode also gets `channelDays` — what the request is for, pair by pair.
const byPairs = defineSiteConfig({
  site: 'example.tv',
  channels: [{ xmltvId: 'one.example.tv', siteId: '101' }],
  batching: { mode: 'both', channelsPerRequest: 50, daysPerRequest: 7 },
  async request({ channelDays, http }) {
    return http
      .post('epg', {
        json: { queries: channelDays.map(({ channel, day }) => ({ id: channel.siteId, day })) },
      })
      .json<{ items: { channelId: string; day: string; programmes: RawProgramme[] }[] }>();
  },
  parseDay({ payload, channel, day }) {
    const item = payload.items.find((i) => i.channelId === channel.siteId && i.day === day);
    return (item?.programmes ?? []).map((p) => ({
      channel: channel.xmltvId,
      start: XmltvDate.from(new Date(p.start)),
      title: [{ value: p.title }],
    }));
  },
});

export const batched = defineConfig({ sites: [byChannels, byDays, byPairs], output: 'guide.xml' });

// --- docs/site-config.md: Building programmes -----------------------------
interface RawItem {
  start: string;
  end: string;
  title: string;
  summary: string;
  genre: string;
  episode: number;
  season: number;
  rating: string;
}

export const built = defineSiteConfig({
  site: 'example.tv',
  channels: [{ xmltvId: 'one.example.tv', siteId: '101', lang: 'sk' }],
  async request({ http }) {
    return http.get('epg').json<{ items: RawItem[] }>();
  },
  parseDay({ payload, programme }) {
    return payload.items.map((item) =>
      programme(new Date(item.start), item.title)
        .stop(new Date(item.end))
        .desc(item.summary)
        .category(item.genre)
        .episode(item.episode, item.season)
        .video({ quality: 'HDTV' })
        .rating(item.rating, { system: 'SK' }),
    );
  },
});

export const numberedSite = defineSiteConfig({
  site: 'example.tv',
  channels: [{ xmltvId: 'one.example.tv', siteId: '101' }],
  async request({ http }) {
    return http.get('epg').json<{ items: RawItem[] }>();
  },
  parseDay({ payload, programme }) {
    return payload.items.map((item) =>
      programme(new Date(item.start), item.title, { numbered: true }).episode(item.episode),
    );
  },
});

// --- docs/site-config.md: Rate limits and backoff --------------------------
export const paced = defineSiteConfig({
  site: 'example.tv',
  channels: [{ xmltvId: 'one.example.tv', siteId: '101' }],
  rateLimit: { requests: 20, perMs: 60_000 },
  backoff: { statuses: [429, 503], fallbackMs: 5_000, maxMs: 60_000, adapt: true },
  async request() {
    return {};
  },
  parseDay: () => [],
});

// --- docs/site-config.md: HTTP settings and proxies -------------------------
const authenticated = ky.create({ prefix: 'https://api.a.example.tv' });

export const broughtClient = defineSiteConfig({
  site: 'a.example.tv',
  ky: authenticated,
  channels: [],
  async request() {
    return {};
  },
  parseDay: () => [],
});

export const behindProxy = defineSiteConfig({
  site: 'a.example.tv',
  ky: { prefix: 'https://api.a.example.tv' },
  connection: { proxy: 'http://user:pass@proxy.local:3128' },
  channels: [],
  async request() {
    return {};
  },
  parseDay: () => [],
});

export const oldTls = defineSiteConfig({
  site: 'tvprogram.cz',
  ky: { prefix: 'https://www.tvprogram.cz' },
  connection: { tls: { ciphers: 'DEFAULT:@SECLEVEL=0' } },
  channels: [],
  async request() {
    return {};
  },
  parseDay: () => [],
});

// --- docs/site-config.md: A channel list that has to be fetched ------------
const fetchedChannels = defineSiteConfig({
  site: 'example.tv',
  ky: { prefix: 'https://api.example.tv', headers: { 'x-api-key': 'k' } },
  async channels({ http }) {
    const { items } = await http.get('channels').json<{
      items: {
        id: string;
        titles: { text: string; lang: string }[];
        logo: string;
        number: number;
      }[];
    }>();

    return items.map((item) => ({
      xmltvId: `${item.id}.example.tv`,
      siteId: item.id,
      data: { names: item.titles, logo: item.logo, lcn: item.number },
    }));
  },
  channelInfo({ data }, element) {
    const channel = element();

    for (const name of data?.names ?? []) {
      channel.displayName(name.text, name.lang);
    }

    return data?.lcn ? channel.extra({ name: 'lcn', value: String(data.lcn) }) : channel;
  },
  async request({ channel, date, http }) {
    return http
      .get('epg', { searchParams: { id: channel.siteId, date: date.toISOString() } })
      .json<{ items: RawProgramme[] }>();
  },
  parseDay({ channel, payload }) {
    return payload.items.map((p) => ({
      channel: channel.xmltvId,
      start: XmltvDate.from(new Date(p.start)),
      title: [{ value: p.title }],
    }));
  },
});

export const fetched = defineConfig({ sites: [fetchedChannels], output: 'guide.xml' });

// --- docs/site-config.md: A channel list that has to be fetched (its state) --
interface Listing {
  token: string;
  zone: string;
  items: { id: string }[];
}

export const channelsWithState = defineSiteConfig({
  site: 'example.tv',
  async channels({ http, state }) {
    const { token, zone, items } = await http.get('channels').json<Listing>();

    state.set('token', token); // every request that follows has it
    state.set('zone', zone);

    return items.map((item) => ({ xmltvId: `${item.id}.example.tv`, siteId: item.id }));
  },
  async request({ channel, http, state }) {
    return http
      .get(`epg/${channel.siteId}`, {
        headers: { authorization: `Bearer ${String(state.get('token'))}` },
      })
      .json<{ items: RawProgramme[] }>();
  },
  parseDay({ payload, programme }) {
    return payload.items.map((p) => programme(new Date(p.start), p.title));
  },
});

// --- docs/site-config.md: Keeping a fetched list ----------------------------
export const keepingAListItAlreadyHas = defineSiteConfig({
  site: 'example.tv',
  cacheChannels: { maxAgeDays: 7 },
  async channels({ http, state, cached }) {
    const { modified } = await http.get('lineup/status').json<{ modified: string }>();

    // Nothing has moved, and the list that was built from it is still right.
    if (cached !== undefined && modified === state.get('modified')) {
      return [...cached.channels];
    }

    const channels = await http.get('lineup').json<GrabberChannel[]>();

    state.set('modified', modified);

    return channels;
  },
  request: ({ channel, day, http }) => http.get(`epg/${channel.siteId}/${day}`).text(),
  parseDay: () => [],
});

export const keptChannels = defineSiteConfig({
  site: 'example.tv',
  cacheChannels: true, // a day; { maxAgeDays: 7 } for longer
  async channels({ http }) {
    return (await http.get('channels').json<{ id: string }[]>()).map((item) => ({
      xmltvId: `${item.id}.example.tv`,
      siteId: item.id,
    }));
  },
  async request() {
    return {};
  },
  parseDay: () => [],
});

// --- README.md / docs/site-config.md: A published guide as a source ---------
export const fromPublishedGuide = defineConfig({
  sites: [defineXmltvSite({ site: 'published.example', url: 'https://example.test/guide.xml.gz' })],
  output: 'public/epg.xml',
});

// --- docs/site-config.md: From a program that writes XMLTV ------------------
export const fromAProgram = defineCommandSite({
  site: 'mine',
  command: 'python3',
  // The window, spelled the way this program wants to hear it.
  args: ({ days, span, startDay }) => [
    'scrape.py',
    '--from',
    startDay,
    '--for',
    String(span),
    '--wanted',
    String(days.length),
  ],
  // One cheap run for the channel list, where a program offers one.
  channelsArgs: ['scrape.py', '--channels'],
});

// --- docs/site-config.md: An XMLTV grabber ----------------------------------
export const fromAGrabber = defineTvGrabCommandSite({
  site: 'fi.tv_grab',
  command: 'tv_grab_fi',
  configFile: 'fi.conf',
});

// --- docs/site-config.md: A weekly timetable as a source --------------------
export const fromATimetable = defineGridSite({
  site: 'loop',
  channels: [{ siteId: 'promo', xmltvId: 'Promo.sk', name: 'Promo' }],
  grid: ({ weekday }) =>
    weekday <= 5
      ? [
          { at: '06:00', minutes: 960, title: 'Weekday loop' },
          { at: '22:00', minutes: 480, title: 'Night loop', rerun: true },
        ]
      : [{ at: '08:00', minutes: 960, title: 'Weekend loop', desc: 'Highlights of the week.' }],
});

// --- docs/site-config.md: A timetable the site publishes --------------------
declare function parseWeek(html: string): Record<number, GridSlot[]>;

export const fromAPublishedTimetable = defineGridSite({
  site: 'tvr.sk',
  channels: [{ siteId: 'tvr', xmltvId: 'TVR.sk' }],
  ky: { prefix: 'https://www.tvr.sk' },
  async request({ http }) {
    // Whatever shape suits the grid: here, each weekday's slots.
    return parseWeek(await http.get('program').text());
  },
  grid: ({ weekday, payload }) => payload[weekday] ?? [],
});

// --- docs/site-config.md: From Schedules Direct -----------------------------
export const fromSchedulesDirect = defineConfig({
  sites: [
    defineSchedulesDirectSite({
      site: 'schedulesdirect',
      username: process.env.SD_USERNAME!,
      password: process.env.SD_PASSWORD!,
      days: 14,
    }),
  ],
  output: 'guide.xml',
});

// What one consumer wants of it, decided where it can be changed without a refetch.
export const schedulesDirectProfile: OutputProfile = {
  keep: {
    'programme/rating': (all) => all.filter((one) => one.extraAttributes?.country === 'GBR'),
    'programme/desc': 1,
    'programme/credits/actor': 8,
  },
};

// The questions that come before a config, on one token between them.
export async function schedulesDirectDiscovery(): Promise<void> {
  const account = schedulesDirectAccount({
    username: process.env.SD_USERNAME!,
    password: process.env.SD_PASSWORD!,
  });

  for (const one of await account.lineups()) {
    console.log(one.lineup, one.name);
  }

  await account.headends({ country: 'GBR', postalCode: 'W1A' });
  await account.stations('GBR-1000014-DEFAULT');
}

// --- docs/site-config.md: Asking only when it is worth it -------------------
export const revalidating = defineSiteConfig({
  site: 'example.tv',
  conditionalGet: true,
  channels: [],
  async request({ channel, day, http }) {
    return http.get(`epg/${channel.siteId}/${day}`).json(); // unchanged
  },
  parseDay: () => [],
});

interface Index {
  pages: string[];
}

interface Page {
  items: RawProgramme[];
}

export const paginated = defineSiteConfig({
  site: 'example.tv',
  conditionalGet: true,
  channels: [],
  async request({ channel, day, http }) {
    const index = await http.get(`epg/${channel.siteId}/${day}`).json<Index>();
    const pages = await Promise.all(
      index.pages.map((page) =>
        // A 304 here would say nothing about the channel-day as a whole.
        http.get(page, { context: { revalidate: false } }).json<Page>(),
      ),
    );

    return { index, pages };
  },
  parseDay: () => [],
});

// --- docs/site-config.md: Sites that answer in one pass ---------------------

/** Stands in for whatever splits the document — the real one is the parser. */
async function* splitByChannelDay(
  response: Response,
  log: (message: string) => void,
): AsyncGenerator<{ channel: string; day: string; programmes: XmltvProgramme[] }> {
  log(`splitting ${response.url}`);
  yield { channel: '1', day: '2026-08-28', programmes: [] };
}

export const published = defineStreamSiteConfig({
  site: 'published.example',
  channels: [{ xmltvId: 'one.published.example', siteId: '1' }],
  async *stream({ channelDays, http, log }) {
    const byChannel = new Map(
      channelDays.map(({ channel, day }) => [`${channel.siteId}|${day}`, channel]),
    );
    const response = await http.get('guide.xml');

    for await (const { channel, day, programmes } of splitByChannelDay(response, log)) {
      const known = byChannel.get(`${channel}|${day}`);

      if (known) {
        yield { channel: known, day, programmes };
      }
    }
  },
});

// --- docs/site-config.md: Remembering something between runs ----------------
export const remembering = defineSiteConfig({
  site: 'example.tv',
  channels: [],
  async request({ channel, day, http, state }) {
    let token = state.get('token') as string | undefined;

    if (token === undefined) {
      token = (await http.post('session').json<{ token: string }>()).token;
      state.set('token', token); // synchronous; saved once, for next time
    }

    return http
      .get(`epg/${channel.siteId}/${day}`, { headers: { authorization: `Bearer ${token}` } })
      .json();
  },
  parseDay: () => [],
});

// --- docs/site-config.md: A programme's details, asked once -----------------
interface Detail {
  description: string;
  cast: string[];
}

export const askedOnce = defineSiteConfig<{
  items: { id: string; start: string; end: string; title: string }[];
}>({
  site: 'example.tv',
  channels: [],
  async request({ channel, day, http }) {
    return http.get(`epg/${channel.siteId}/${day}`).json();
  },
  async parseDay({ payload, http, paced, remember, programme }) {
    return Promise.all(
      payload.items.map(async (item) => {
        const details = await remember(
          `detail:${item.id}|${item.start}`,
          {
            // Asked about while its day can be fetched again, and no longer.
            until: Date.parse(item.end) + 86_400_000,
            // "This one has no details" is an answer, and worth keeping.
            miss: (error) => error instanceof HTTPError && error.response.status === 404,
          },
          async () => {
            const full = await paced(({ signal }) =>
              http.get(`detail/${item.id}`, { signal }).json<Detail>(),
            );

            return { desc: full.description, cast: full.cast }; // only what the parse uses
          },
        );

        const p = programme(new Date(item.start), item.title);
        return details ? p.desc(details.desc) : p;
      }),
    );
  },
});

// --- docs/site-config.md: A parse that needs another request ----------------
export const labelled = defineSiteConfig<{ items: { id: string; start: string; title: string }[] }>(
  {
    site: 'example.tv',
    channels: [],
    requestLabel: 'listings',
    async request({ channel, day, http }) {
      return http.get(`epg/${channel.siteId}/${day}`).json();
    },
    async parseDay({ payload, http, paced, programme }) {
      return Promise.all(
        payload.items.map(async (item) => {
          const detail = await paced(
            ({ signal }) => http.get(`detail/${item.id}`, { signal }).json<Detail>(),
            { label: 'detail' },
          );

          return programme(new Date(item.start), item.title).desc(detail.description);
        }),
      );
    },
  },
);

// --- docs/site-config.md: A request that needs another ----------------------
export const batchWithFollowUps = defineSiteConfig({
  site: 'example.tv',
  channels: [],
  batching: 'channels',
  async request({ channels, day, http, paced }) {
    const batch = await http.get('epg', { searchParams: { day } }).json<Record<string, unknown>>();

    const missing = channels.filter((channel) => !(channel.siteId in batch));
    const found = await Promise.all(
      missing.map((channel) =>
        paced(
          ({ signal }) =>
            http.get(`epg/${channel.siteId}`, { searchParams: { day }, signal }).json(),
          { label: 'channel' },
        ),
      ),
    );

    missing.forEach((channel, index) => {
      batch[channel.siteId] = found[index];
    });

    return batch;
  },
  parseDay: () => [],
});

// The mode decides which caps are accepted, and the shape of the context.
export const wrongCap = defineSiteConfig({
  site: 'example.tv',
  channels: [],
  // @ts-expect-error — 'channels' batches one day at a time; there is nothing to cap.
  batching: { mode: 'channels', daysPerRequest: 7 },
  async request() {
    return {};
  },
  parseDay: () => [],
});

// --- docs/tv-grab.md: Asking for more than channels -----------------------
export const stages = defineStages([
  {
    name: 'start',
    next: 'select-channels',
    fields: [
      { type: 'string', id: 'username', title: 'Username', description: 'Your account name.' },
      { type: 'secretstring', id: 'password', title: 'Password', description: 'Not echoed.' },
    ],
  },
]);

export const shared = defineConfig(
  (ctx) => ({
    sites: [example],
    days: 7,
    output: 'guide.xml',
    meta: { sourceInfoName: `${ctx.require('username')}:${ctx.require('password')}` },
  }),
  { stages, env: 'TV_GRAB_SK_EXAMPLE_' },
);

export const envFirst = defineConfig(
  (ctx) => ({ sites: [example], output: 'guide.xml', days: Number(ctx.get('days') ?? 7) }),
  { readers: (supplied) => [envReader('TV_GRAB_SK_EXAMPLE_'), ...supplied] },
);

// --- docs/tv-grab.md: Capabilities of your own ----------------------------
declare function myLineupsXml(): string;
declare function myLineupXml(id: string | undefined): string;

const myLineups = defineCapability({
  name: 'my-lineups',
  options: { 'list-lineups': { type: 'boolean' }, 'get-lineup': { type: 'boolean' } },
  usage: {
    modes: [
      ['list-lineups', 'output'],
      ['get-lineup', 'config-file', 'output'],
    ],
  },
  async run(ctx) {
    if (ctx.values['list-lineups']) {
      await ctx.emit(myLineupsXml());
      return 0;
    }

    if (ctx.values['get-lineup']) {
      ctx.onConfigLoaded(async (conf) => {
        if (conf === undefined) {
          throw new GrabberError('You need to configure the grabber first.');
        }

        await ctx.emit(myLineupXml(conf.lineup?.[0]));
        return 0;
      });
    }
  },
});

export const withCapability = (): Promise<number> =>
  runXmltvGrabber(shared, {
    description: '…',
    version: '0.1.0',
    capabilities: [...DEFAULT_CAPABILITIES, myLineups],
  });

// --- docs/tv-grab.md: Channel lineups -------------------------------------
export const withLineups = (): Promise<number> =>
  runXmltvGrabber(shared, {
    description: 'Slovakia (tv_grab_sk_example)',
    version: '0.1.0',
    capabilities: [...DEFAULT_CAPABILITIES, lineupsCapability(lineupsFromSites)],
  });

export const handWritten = lineupsCapability([
  {
    id: 'dvbt-west',
    type: 'DTV',
    displayName: [{ value: 'DVB-T West', lang: 'en' }],
    availability: [{ value: 'SK', area: 'country' }],
    entries: [
      {
        preset: '1',
        station: { xmltvId: 'one.example.tv', name: 'One', type: 'TV' },
        dvb: [{ originalNetworkId: 8442, transportId: 2049, serviceId: 4351, lcn: '1' }],
      },
    ],
  },
]);

// What `defineStages` is for: a bare array literal widens `type` to `string`,
// so a misspelt one compiles and becomes a question no renderer ever asks.
export const typo = defineStages([
  {
    name: 'start',
    next: 'select-channels',
    // @ts-expect-error — caught here, rather than at the first --configure.
    fields: [{ type: 'strng', id: 'username', title: 'U', description: 'D' }],
  },
]);

// --- docs/configuration.md: EpgConfig reference -----------------------------
export const configured = defineConfig({
  sites: [example],
  output: 'public/epg.xml',
  days: 14,
  siteConcurrency: 2,
  localConcurrency: 16,
  indent: 2,
  cache: {
    dir: '.epg-cache',
    driver: 'ndjson',
    staleness: { alwaysRefetchDays: 1, maxAgeDays: 7 },
    prune: true,
  },
  merge: { channelStrategy: 'merge-programmes', programmeStrategy: 'merge' },
  meta: {
    generatorInfoName: 'epg-tools',
    generatorInfoUrl: 'https://github.com/Ruby184/epg-tools',
    sourceInfoName: 'Example TV',
    sourceInfoUrl: 'https://example.tv',
    sourceDataUrl: 'https://api.example.tv/epg',
  },
});

// --- docs/configuration.md: Root <tv> attributes, asked per run ------------
export const namedAfterTheLineup = defineConfig({
  sites: [example],
  output: 'public/epg.xml',
  meta: ({ channels, now }) => ({
    generatorInfoName: 'epg-tools',
    sourceInfoName: `Example TV — ${String(channels.length)} channels`,
    date: XmltvDate.from(now),
  }),
});

// --- docs/api.md: epg-tools/cache ------------------------------------------
export const looked = async (cache: CacheManager): Promise<string> => {
  const found = await cache.inspect({ site: 'example.tv', channelId: 'one', day: '2026-07-17' });

  return found === undefined
    ? 'nothing cached'
    : found.status === 'readable'
      ? `${found.programmes.length} of ${found.meta.programmeCount}`
      : found.status;
};

// --- docs/api.md: A driver of your own -------------------------------------

export const gzipped: CacheCodec = {
  encode: (programmes) => gzipSync(CODECS.json.encode(programmes)),
  decode(body, meta) {
    let json: Uint8Array;

    try {
      json = gunzipSync(body);
    } catch (error) {
      // Bytes that are not gzip are an entry damaged, not a codec.
      throw new CorruptEntryError('An entry of the gzipped codec is not gzip', { cause: error });
    }

    // Which says so itself of records it cannot read, or fewer than `meta` says.
    return CODECS.json.decode(json, meta);
  },
};

/**
 * The store behind the example driver. A real one is a client — Redis,
 * Postgres, a bucket — and stands in here as a `Map`, since what the
 * documentation is promising is the shape of the driver rather than the client.
 */
const rows = new Map<string, { key: ChannelDayKey; meta: StoredEntryMeta; body: Uint8Array }>();
const groups = new Map<
  string,
  { site: string; key: string; meta: StoredStateMeta; data: unknown }
>();

class KeyValueCacheDriver implements CacheDriver {
  // What an entry's bytes are: the records' array, as JSON. A site in a thread
  // of its own makes them itself, and the main thread only hands them to `write`.
  readonly codec = 'json';

  readonly #prefix: string;

  constructor(options: { prefix: string; signal?: AbortSignal | undefined }) {
    this.#prefix = options.prefix;
  }

  #id(key: ChannelDayKey): string {
    return `${this.#prefix}:${key.site}:${key.channelId}:${key.day}`;
  }

  /** Whether a row or a group is this cache's, and of the site asked about. */
  #holds(id: string, site: string, only: string | undefined): boolean {
    return id.startsWith(`${this.#prefix}:`) && (only === undefined || site === only);
  }

  async readMeta(key: ChannelDayKey): Promise<FoundMeta | undefined> {
    const row = rows.get(this.#id(key));

    return row && { meta: row.meta };
  }

  async read(key: ChannelDayKey): Promise<FoundEntry | undefined> {
    return rows.get(this.#id(key));
  }

  // A copy of the view: the bytes may sit in a buffer with room to spare.
  async write(key: ChannelDayKey, body: Uint8Array, meta: StoredEntryMeta): Promise<void> {
    rows.set(this.#id(key), { key, meta, body: new Uint8Array(body) });
  }

  async delete(key: ChannelDayKey): Promise<void> {
    rows.delete(this.#id(key));
  }

  async prune(options: { before: string }): Promise<number> {
    let removed = 0;

    for (const [id, row] of rows) {
      if (this.#holds(id, row.key.site, undefined) && row.key.day < options.before) {
        rows.delete(id);
        removed++;
      }
    }

    return removed;
  }

  // What a site remembers between runs: one row per (site, key), opaque to the
  // driver. A store that cannot keep it answers `undefined` and ignores writes.
  async readState(site: string, key: string): Promise<FoundState | undefined> {
    return groups.get(`${this.#prefix}:${site}:${key}`);
  }

  async writeState(site: string, key: string, data: unknown, meta: StoredStateMeta): Promise<void> {
    groups.set(`${this.#prefix}:${site}:${key}`, { site, key, meta, data });
  }

  async deleteState(site: string, key: string): Promise<void> {
    groups.delete(`${this.#prefix}:${site}:${key}`);
  }

  // What `epg cache` looks inside a store with: every key it holds, from the
  // key each row keeps beside it rather than picked back out of its id — a
  // site called `example.com:8080` has a colon of its own.
  async *list(options?: { site?: string }): AsyncIterable<CachedKey> {
    for (const [id, row] of rows) {
      if (this.#holds(id, row.key.site, options?.site)) {
        yield { kind: 'entry', key: row.key };
      }
    }

    for (const [id, group] of groups) {
      if (this.#holds(id, group.site, options?.site)) {
        yield { kind: 'state', site: group.site, key: group.key };
      }
    }
  }

  async close(): Promise<void> {}
}

// --- docs/api.md: What a site remembers between runs ------------------------
export const siteState = async (cache: CacheStore): Promise<void> => {
  const state = SiteStateHandle.open(cache, 'example.tv');

  (await state.channels()).fresh(86_400_000, new Date()); // the list, while it lasts
  (await state.bag()).set('cursor', 42); // the site's own Map
  await state.save(); // the changed groups only
};

/** The builder the documentation recommends exporting, rather than the class. */
export function keyValueCache(options: { prefix?: string }): CacheDriverFactory {
  return async ({ signal }) => new KeyValueCacheDriver({ prefix: options.prefix ?? 'epg', signal });
}

export const cachedElsewhere = defineConfig({
  sites: [example],
  output: 'public/epg.xml',
  cache: { driver: keyValueCache({ prefix: 'epg' }) },
});

// --- docs/configuration.md: Compressing the guide --------------------------
export const compressed = defineConfig({
  sites: [example],
  output: 'public/epg.xml.gz', // gzip, because the name says so
  // compress: { format: 'zstd', level: 12 },
});

// --- docs/api.md: Running a build ------------------------------------------
export const run = async (): Promise<number> => {
  const summary = await build(configured, {
    reporter: textReporter({ stream: process.stdout }),
  });

  return summary.fetched + summary.fromCache + summary.failed;
};

// --- docs/api.md: Naming one in a config ------------------------------------
export const reporting = defineConfig({
  sites: [example],
  output: 'guide.xml',
  reporter: 'json',
});

export const reportingInline = defineConfig({
  sites: [example],
  output: 'guide.xml',
  reporter: ({ stdout, level }) => textReporter({ stream: stdout, level, failures: 'inline' }),
});

// --- docs/api.md: Reporting what a run is doing -----------------------------
export const reported = async (): Promise<void> => {
  await build(configured, { reporter: textReporter({ stream: process.stdout, level: 'debug' }) });
};

export const counted = async (): Promise<number> => {
  let failed = 0;

  await build(configured, {
    reporter: (event) => {
      if (event.type === 'entry:failed') {
        failed++;
      }
    },
  });

  return failed;
};

export const streamed = async (): Promise<string> => {
  let out = '';

  for await (const chunk of guideStream(configured, { offset: 1 })) {
    out += chunk;
  }

  return out;
};

// --- docs/xmltv.md: Parsing -------------------------------------------------
export const parseEvents = async (): Promise<number> => {
  let programmes = 0;

  for await (const event of parseXmltvFile('guide.xml')) {
    if (event.type === 'programme') {
      programmes += 1;
    } else if (event.type === 'warning') {
      console.warn(`${event.value.code} at line ${event.value.line}: ${event.value.message}`);
    }
  }

  return programmes;
};

// Every parse entry point takes the same options.
export const tolerant = (xml: string): number =>
  parseXmltvString(xml, {
    tolerateMissingId: true,
    rootScanLimit: 2 * 1024 * 1024,
    timezones: { BST: 60, CET: 60, CEST: 120 },
  }).warnings.length;

// --- docs/xmltv.md: Serializing ---------------------------------------------
export const pretty = writeXmltvStream({ meta: {}, channels: [], programmes: [] }, { indent: 2 });

// --- docs/xmltv.md: Numbering in titles ------------------------------------
export const numberings = [
  parseTitleNumbering('Duel S01E99'),
  parseTitleNumbering('Komisár Rex III (13)'),
  parseTitleNumbering('Filter (6/12)'),
  parseTitleNumbering('Big Coast - Season 12 - Duncanby Lodge'),
  parseTitleNumbering('Spinal Tap II'),
];

const hungarian = [
  /^(?<title>.+?)(?:\s+-)?\s+(?<season>\d+)\.\s*évad$/u,
  /^(?<title>.+?)(?:\s+-)?\s+(?<season>\S+)\.\s*sorozat$/u,
];

export const sorozat = parseTitleNumbering('Magyar népmesék - I. sorozat', {
  patterns: hungarian,
});

export const soap = parseTitleNumbering('Ulice (1999)', {
  patterns: [/(?<title>.+?)\s*\((?<episode>\d+)\)/u],
});

export const stripped = [
  stripTitleSeason('Zločin III', 3),
  stripTitleSeason('Spinal Tap II', 1),
  stripTitleSeason('Duel S01E05', 1),
];

// --- docs/xmltv.md: Builders ------------------------------------------------
export const programme = new ProgrammeBuilder({
  channel: 'one.example.tv',
  start: '20260717200000 +0200',
  title: "The Nine O'Clock News",
  lang: 'en',
})
  .stop('20260717203000 +0200')
  .desc('The day in review.')
  .category('News')
  .episode(3, 2)
  .actor('Jane Doe', { role: 'Presenter' })
  .build();

export const numbered = ProgrammeBuilder.of(
  'one.example.tv',
  '20260717200000 +0200',
  'Duel - S01E02 - Pilot',
  { numbered: true },
).build();

export const notFromTitle = (item: { start: Date; title: string; episode: number }) => [
  ProgrammeBuilder.of('one.example.tv', item.start, item.title, {
    numbered: { fromTitle: false },
  }).episode(item.episode),
  ProgrammeBuilder.of('one.example.tv', item.start, item.title, { numbered: true }).episode(
    item.episode,
    null,
    { fromTitle: false },
  ),
];

export const document = new XmltvDocumentBuilder()
  .generatorInfo('epg-tools', 'https://github.com/Ruby184/epg-tools')
  .sourceInfo('Example TV', 'https://example.tv')
  .channel({ id: 'one.example.tv', displayName: 'One', lang: 'en' }, (c) =>
    c.displayName('Jeden', 'sk').icon('https://example.tv/one.png'),
  )
  .programme({ channel: 'one.example.tv', start: '20260717200000 +0200', title: 'News' }, (p) =>
    p.desc('Evening news').episode(3),
  );

export const bound = new XmltvDocumentBuilder()
  .addProgramme({ channel: 'one.example.tv', start: '20260717200000 +0200', title: 'News' })
  .desc('Evening news')
  .episode(3)
  .end()
  .addChannel({ id: 'one.example.tv', displayName: 'One' })
  .icon('https://example.tv/one.png')
  .end();

export const asXml = document.toXml({ indent: 2 });
export const asEvents = document.toEvents();
export const asStream = document.toStream();

// --- docs/xmltv.md: Dates ---------------------------------------------------
export const roundTripped = (): unknown[] => {
  const d = XmltvDate.parse('20260717 +0200'); // day precision, +02:00 kept

  return [
    d.text, // '20260717 +0200' — not normalized to UTC
    d.format({ precision: 14 }), // '20260717000000 +0200'
    JSON.stringify({ start: d }), // '{"start":"20260717 +0200"}'
    d.toZonedDateTime().day, // 17 — on the clock it was written on (Node.js 26)
  ];
};

// --- docs/site-config.md: Building programmes (a source's wall clock) -------
export const localStart = (
  programme: (start: XmltvDate, title: string) => ProgrammeBuilder,
  item: { start: string; title: string },
): ProgrammeBuilder => programme(XmltvDate.zoned(item.start, 'Europe/Bratislava'), item.title);

// --- docs/site-config.md: a parse helper of a site's own --------------------
/**
 * Split out of a `parseDay`, and written in the types that parse was handed —
 * all from the entry point the site already imports, which is the part that
 * did not work: `ParseContext` was on `epg-tools/grabber` while the builder it
 * hands over was only on `epg-tools/xmltv`.
 */
export function withDetail(
  programme: GrabberProgrammeBuilder,
  detail: { desc: string; year: number },
  warn: ParseContext<unknown>['warn'],
): GrabberProgrammeBuilder {
  if (detail.desc === '') {
    warn('the detail payload has no description');
  }

  return programme.desc(detail.desc).date(detail.year);
}

// --- docs/xmltv.md: Named zones ---------------------------------------------
export const zoned = (epochSeconds: number): XmltvDate[] => [
  XmltvDate.zoned('2026-07-17 20:00', 'Europe/Bratislava'), // 18:00Z, written +0200
  XmltvDate.zoned('20261225183000', 'Europe/Bratislava'), // 17:30Z, written +0100

  // A source that stamps every datetime `CET` means a place, not an offset: the
  // same three letters are +0200 in July and +0100 in December.
  XmltvDate.parse('20260717200000 CET', { CET: xmltvZone('Europe/Bratislava') }),

  // A source that gives an instant, where the guide should still read locally.
  XmltvDate.from(epochSeconds).inZone('Europe/Bratislava'),
];

// --- docs/configuration.md: Choosing per channel ---------------------------
export const coveredPerChannel = defineConfig({
  sites: [example],
  output: 'public/epg.xml',
  merge: {
    cover: ({ offers }) => {
      // Whoever has a picture for it, and the first site otherwise.
      const best = offers.find((offer) => offer.channel.logo !== undefined);

      return best ? [best] : offers.slice(0, 1);
    },
  },
});

// --- docs/configuration.md: Texts that say the same thing ------------------
export const unionedTexts = defineConfig({
  sites: [example],
  output: 'public/epg.xml',
  merge: {
    union: {
      // A source that signs off every description with its own note.
      desc: { contained: (value) => value.replace(/\s*\(skryté titulky\)$/, '') },
      // Two sources that number seasons differently: `Priatelia I.` and `Priatelia`.
      title: (value) => value.replace(/\s+[IVX]+\.?$/, '').toLowerCase(),
    },
  },
});

// --- docs/site-config.md: A source that is not UTF-8 ----------------------
export const notUtf8 = defineSiteConfig({
  site: 'cp1250.example.tv',
  channels: [{ xmltvId: 'one', siteId: '1' }],
  async request({ channel, day, http }) {
    const bytes = await http.get(`program/${channel.siteId}/${day}`).arrayBuffer();

    return new TextDecoder('windows-1250').decode(bytes);
  },
  parseDay: () => [],
});

// --- docs/site-config.md: A token that expires part way through ------------
const auth = ky.create({ prefix: 'https://api.example.tv' });

let session: { token: string; until: number } | undefined;

async function sessionToken(): Promise<string> {
  if (session === undefined || Date.now() > session.until - 60_000) {
    const fresh = await auth
      .post('login', { json: { user: 'u' } })
      .json<{ token: string; ttl: number }>();

    session = { token: fresh.token, until: Date.now() + fresh.ttl * 1000 };
  }

  return session.token;
}

export const renewing = defineSiteConfig({
  site: 'expiring.example.tv',
  channels: [{ xmltvId: 'one', siteId: '1' }],
  ky: {
    prefix: 'https://api.example.tv',
    hooks: {
      beforeRequest: [
        async ({ request }) => {
          request.headers.set('authorization', `Bearer ${await sessionToken()}`);
        },
      ],
      beforeRetry: [
        async ({ request, error }) => {
          if (error instanceof HTTPError && error.response.status === 401) {
            session = undefined;
            request.headers.set('authorization', `Bearer ${await sessionToken()}`);
          }
        },
      ],
    },
    retry: { limit: 2, statusCodes: [401, 429, 500, 502, 503, 504] },
  },
  async request() {
    return {};
  },
  parseDay: () => [],
});

// --- docs/api.md: On a server of your own ----------------------------------
/**
 * Express and hono are not dependencies of this package, so what the docs show
 * with them is shown here with `node:http` — the handler is the same object,
 * and these are the calls that would break if it changed.
 */
export async function mountedOnAnAppOfMyOwn(): Promise<void> {
  const handler = await createGuideHandler(configured, { grab: grabEvery('4h') });

  // One answer, wherever it is mounted — `app.get(path, handler.node('guide'))`.
  const guide = handler.node('guide');
  const health = handler.node('health');
  const asFetch = handler.fetch('guide');
  // Or routing by itself, which is what makes it a whole server.
  const server = createServer(handler.node());

  server.on('request', (request, response) => {
    void (request.url === handler.healthPath ? health : guide)(request, response);
  });

  const answered = await handler.answer({
    method: 'GET',
    url: handler.guidePath,
    headers: { 'if-none-match': 'W/"nope"' },
    route: 'guide',
    encrypted: true,
  });

  // Three shapes, told apart the way an adapter tells them apart.
  if (typeof answered.body === 'object' && Symbol.asyncIterator in answered.body) {
    for await (const chunk of answered.body) {
      void chunk.byteLength;
    }
  }

  // And the health check, which is data and says so in the type.
  const { body: state } = await handler.answer({ headers: {}, route: 'health' });

  void state?.ok;
  void state?.counts.present;

  // The guide as data, a few channels at a time.
  for await (const { channel, programmes } of handler.programmes({
    channels: ['jednotka.sk', 'dvojka.sk'],
    from: new Date(),
    to: new Date(Date.now() + 3 * 3_600_000),
  })) {
    void channel.displayName;
    void programmes[0]?.title;
  }

  void (await asFetch(new Request('https://pi.local/epg.xml'))).status;
  void answered.status;
  void handler.config.days;

  handler.reload();
  await handler.close();
}

// --- docs/configuration.md: Keep the command, over TLS ---------------------
export const servedOverTls = defineConfig({
  sites: [example],
  output: 'public/epg.xml',
  serve: {
    server: ({ node }, { port, host }) =>
      createHttpsServer({ key: 'KEY', cert: 'CERT' }, node()).listen(port, host),
  },
});

// --- docs/configuration.md: Keep the command, over HTTP/2 ------------------
export const servedOverHttp2 = defineConfig({
  sites: [example],
  output: 'public/epg.xml',
  serve: {
    server: ({ node }, { port, host }) =>
      createSecureServer({ key: 'KEY', cert: 'CERT' }, node()).listen(port, host),
  },
});

// --- docs/configuration.md: Keep the command, on fastify -------------------
/**
 * Where `return app` is the claim worth checking: a fastify instance is a
 * `server` and a `close()`, which is all `GuideListening` asks for — and
 * `fastify('guide')` has to be a fastify route handler, which only fastify's
 * own types can say.
 */
export const servedByFastify = defineConfig({
  sites: [example],
  output: 'public/epg.xml',
  serve: {
    server: async ({ fastify: route, guidePath, healthPath }, { port, host }) => {
      const app = Fastify({ forceCloseConnections: true });

      app.get(guidePath, route('guide'));

      if (healthPath !== false) {
        app.get(healthPath, route('health'));
      }

      await app.listen({ port, host });

      return app;
    },
  },
});

// --- docs/configuration.md: Keep the command, bring your own server --------
export const servedByMyOwnApp = defineConfig({
  sites: [example],
  output: 'public/epg.xml',
  serve: {
    server: ({ node, guidePath, healthPath }, { port, host }) => {
      const guide = node('guide');
      const health = healthPath === false ? undefined : node('health');

      return createServer((request, response) => {
        void (request.url === guidePath ? guide : (health ?? node()))(request, response);
      }).listen(port, host);
    },
  },
});
