# Site configuration

A **site** is one source of programme data: where to fetch from, how much of
the channel × day grid a single request covers, and how to turn a response
into programmes. A config lists as many as you like, in priority order.

```ts
import { defineSiteConfig } from 'epg-tools';
```

Use `defineSiteConfig` rather than a bare object literal — it infers the
batching mode (which types `request`'s context and decides which size caps are
accepted) and the type of a channel's `data` from what `channels` returns.

While writing one, `epg try <site> <channel>` puts a single channel-day through
the whole path and shows the request that went out, the payload that came back
and the programmes it parsed to — see [trying one
channel-day](./configuration.md#trying-one-channel-day). It writes nothing, so
it cannot leave a half-built site's output in the cache.

- [Reference](#reference)
- [Channels](#channels)
  - [A channel list that has to be fetched](#a-channel-list-that-has-to-be-fetched)
- [Requests and parsing](#requests-and-parsing)
  - [Building programmes](#building-programmes)
  - [The `<channel>` element](#the-channel-element)
  - [Saying something](#saying-something)
- [Batching](#batching-how-much-one-request-covers)
- [Asking only when it is worth it](#asking-only-when-it-is-worth-it)
- [A published guide as a source](#a-published-guide-as-a-source)
- [A weekly timetable as a source](#a-weekly-timetable-as-a-source)
- [Sites that answer in one pass](#sites-that-answer-in-one-pass)
- [HTTP settings and proxies](#http-settings-and-proxies)
- [Rate limits and backoff](#rate-limits-and-backoff)

## Reference

| field | type | default | what it is |
|---|---|---|---|
| `site` | `string` | **required** | Unique site identifier, e.g. `webtv.sk`. Used as the cache namespace. |
| `channels` | `GrabberChannel[]` or `(ctx) => GrabberChannel[] \| Promise<…>` | **required** | The channels to grab, written out or [fetched](#a-channel-list-that-has-to-be-fetched). |
| `cacheChannels` | `boolean \| { maxAgeDays? }` | off | Keep a **fetched** channel list in the cache, so the next command reads it instead of asking the source — see [keeping a fetched list](#keeping-a-fetched-list). `true` means a day. |
| `conditionalGet` | `boolean` | off | Ask the source whether anything has changed, and keep what is cached when it says no — see [asking only when it is worth it](#asking-only-when-it-is-worth-it). No code changes in the site. |
| `request` | `(ctx) => Promise<TRaw>` | **required**\* | Fetch one request's raw data. The context's shape comes from `batching`. |
| `requestLabel` | `string` | `'request'`, or `'stream'` | What the site's own requests are counted as in `site:done`'s [`requestsBy`](./api.md#what-a-run-cost-and-what-the-merge-made-of-it): `request`'s calls through `http`, beside what a parse's [calls](#a-parse-that-needs-another-request) are labelled — `'listings'` beside `'detail'` — or, for a [stream](#a-pass-paces-its-own-requests), which has no planned requests, its calls that give no label. |
| `parseDay` | `(ctx) => ParsedProgramme[] \| Promise<…>` | **required**\* | Turn part of a response into one channel-day's programmes. Called once per channel-day. May return builders, plain objects, or a mix. |
| `stream` | `(ctx) => AsyncIterable<StreamedChannelDay>` | — | \*Instead of `request` and `parseDay`: answer the whole window in one pass, yielding each channel-day as it is complete — see [sites that answer in one pass](#sites-that-answer-in-one-pass). Such a site is written with `defineStreamSiteConfig` rather than `defineSiteConfig`. |
| `channelInfo` | `(channel, element) => XmltvChannel \| ChannelBuilder` | `defaultChannelInfo` — id, display name and logo | Build the `<channel>` element for a channel. |
| `lineups` | `(channels, metadata) => LineupConfig[]` | one `List` lineup of every channel | How this site's channels divide into reception platforms, for a `tv_grab_*`'s [`lineups` capability](./tv-grab.md#channel-lineups). Handed the resolved list and the [metadata stored with it](#keeping-a-fetched-list), so it costs no request. |
| `transform` | `(programme, ctx) => XmltvProgramme \| null` | — | A last say over each of this site's programmes as the cache is **read** — see [fixing up one source](#fixing-up-one-source). |
| `days` | `number` | the config's `days`, then `7` | Override how many days this site grabs. |
| `dayZone` | `'source' \| 'run' \| 'utc' \| string` | `'source'` — the run's own calendar | Which calendar this site's channel-days are on: the run's (`'source'` or `'run'`), `'utc'` for a source keyed by UTC date, or an IANA zone — the one to name for a source whose times are on a fixed clock, so its contexts' [`at`](#requests-and-parsing) reads them there whatever the run's zone. A run on another calendar fetches the days of this one that cover its window and files their programmes into its own days as it merges — see [which day is today](./configuration.md#which-day-is-today). The XMLTV, Xtream and command adapters pass theirs through, so a zone there other than the run's is a calendar of the site's own rather than a way to move the guide's days: that is the run's [`timeZone`](./configuration.md#which-day-is-today). |
| `concurrency` | `number` | `1` | How many requests this site may have in flight at once: calls through its `http`, each until it is answered, and `paced` turns, each for all it does. |
| `rateLimit` | `{ requests, perMs, strict? }` | unset — no pacing | How often this site may be asked: each attempt of a call through its `http`, a retry included, is one. `strict` defaults to `true` (sliding window). |
| `backoff` | `false \| SiteBackoff` | on: `{ statuses: [429, 503], fallbackMs: 5000, maxMs: 60000, adapt: true }` | What to do when the source says slow down. |
| `batching` | `BatchMode` or `{ mode, channelsPerRequest?, daysPerRequest? }` | `'none'` | How much of the channel × day grid one `request` covers. |
| `ky` | ky `Options` or a ky **instance** | — | Base options for this site's own ky instance: `prefix`, `headers`, `hooks`, `retry`, `timeout`, `dispatcher`, … An instance a project already has is accepted in its place and extended rather than replaced. Its `timeout` is each attempt's, from when its [turn](#rate-limits-and-backoff) comes. |
| `connection` | `{ proxy?, tls? }` | — | What this site's connections are made with — a proxy, TLS options. Needs the optional peer `undici` — see [HTTP settings and proxies](#http-settings-and-proxies). |
| `staleness` | `Partial<StalenessPolicy>` | the config's policy | Per-site override of when a cached day is refetched — including `emptyMaxAgeDays`, worth raising for a source with genuinely empty channels in it. |

### `GrabberChannel`

| field | type | what it is |
|---|---|---|
| `xmltvId` | `string` | **Required.** The channel id used in the generated XMLTV output. |
| `siteId` | `string` | **Required.** The channel id the source site understands. |
| `name` | `string` | Display name, used by the default `channelInfo`. |
| `lang` | `string` | The language this channel broadcasts in. Used as the **default `lang` for every text element** the scoped [`programme` builder](#building-programmes) creates but `<country>`, so a site says it once here instead of on every title and description. |
| `logo` | `string` | Icon URL, used by the default `channelInfo`. |
| `preset` | `string` | The number this channel appears on. Written as a lineup entry's `<preset>` by the [`lineups` capability](./tv-grab.md#channel-lineups); ignored by the guide. |
| `data` | `TData` | Anything else the site knows about this channel, kept as it came and handed back to `channelInfo` and `parseDay`. Plain values only — see [below](#a-channel-list-that-has-to-be-fetched). Its type is inferred from what `channels` returns. |

## Channels

The simple form is a list:

```ts
const example = defineSiteConfig({
  site: 'example.tv',
  channels: [
    { xmltvId: 'one.example.tv', siteId: '101', name: 'Example One', lang: 'sk',
      logo: 'https://example.tv/one.png' },
  ],
  // …
});
```

### A channel list that has to be fetched

`channels` also takes a function, called with the site's own HTTP client — so
a site whose channels come from the source sets up nothing of its own: no
repeated prefix, no second copy of the credentials. Whatever else the source
said about a channel goes in `data`, and comes back in `channelInfo` and
`parseDay` with its type intact:

```ts
const example = defineSiteConfig({
  site: 'example.tv',
  ky: { prefix: 'https://api.example.tv', headers: { 'x-api-key': process.env.EXAMPLE_KEY! } },
  async channels({ http }) {
    const { items } = await http.get('channels').json<{
      items: { id: string; titles: { text: string; lang: string }[]; logo: string; number: number }[];
    }>();

    return items.map((item) => ({
      xmltvId: `${item.id}.example.tv`,
      siteId: item.id,
      data: { names: item.titles, logo: item.logo, lcn: item.number },
    }));
  },
  // …
});
```

`data` is per channel and so optional; read it as `data?.x` unless you know
every channel in your list carries one. The grabber never reads it, but it does
copy it: a list is stored as JSON when the site
[keeps it](#keeping-a-fetched-list), and handed to the site's worker under
[`threads`](./configuration.md#sites-in-threads-of-their-own). Neither copy says
what it changed — a `Date` comes back a string, a `Map` an empty object, a class
instance without its methods — so the run that fetched a list and every run
after it would see different data. So `data` must be **plain values**: strings,
finite numbers, booleans, `null`, arrays and plain objects. Anything else is
refused with a message naming the channel and where in its `data` — `Site
"example.tv": channel "one" holds an instance of Date at data.since` — and fails
that site, whether or not this run would have copied the list. A config means
the same thing however it is run.

Beside `http` the function is handed `log`, `warn`, `signal`, the run's
`timeZone` and the site's `dayZone`, and `state` — the site's own bag,
[the same one](#remembering-something-between-runs) every request and parse of
the run is given. Which is where what the *list* taught the
site goes, as opposed to what it taught you about a channel:

```ts
async channels({ http, state }) {
  const { token, zone, items } = await http.get('channels').json<Listing>();

  state.set('token', token);          // every request that follows has it
  state.set('zone', zone);

  return items.map((item) => ({ xmltvId: `${item.id}.example.tv`, siteId: item.id }));
}
```

The function is called only when channels are actually wanted, so
`--capabilities`, `--description` and `--version` still answer without touching
the network, and `--configure` resolves the list *after* asking for the
password — which is what lets the account decide what is on offer.

When a grab or a build fetches the list, it is a request to the same source as
the rest, so it goes through the site's own queue and client: `concurrency`
counts it, a `rateLimit` spaces the first day fetched after it instead of the
two landing together, and a `429` it meets holds the site. The same goes for a
list settled before the grab — by `build`, or by a grab with a `channels`
selection or a narrowing `cover` — since the grab carries on with the queue the
list went through. A list that sends nothing — written out in the config, or
still fresh in the cache — takes no slot, and is not counted among the
[`requests`](./api.md#what-a-run-cost-and-what-the-merge-made-of-it) the site
reports when it is done.

Two cases fall outside that. A site in a [worker
thread](./configuration.md#sites-in-threads-of-their-own) whose list was settled
before the grab has it fetched through a queue on the main thread, and starts a
queue of its own in the thread for its days, so the two are not spaced against
each other. And a command that wants only the list — `epg merge` on its own,
`--list-channels`, a server re-reading its lists — sends that one request on its
own, having no queue to put it in.

A build resolves it **once** and hands the same list to both halves, for the
reason it resolves a `defineConfig` factory once — the merge reads what the
grab wrote, and a list that changed in between would leave the guide describing
channels nothing went for. `runGrab` and `runMerge` on their own resolve for
themselves, as does `--list-channels`; [`resolveChannels` and
`resolveSites`](./api.md#epg-toolsgrabber) are exported for code of your own
that wants a site's channels without caring which form they came in.

### Keeping a fetched list

One process resolving once is not the same as one *machine* resolving once:
`epg grab` and then `epg merge` are two commands and each asks. `cacheChannels`
puts the list in the cache instead, [beside the
listings](./api.md#what-a-site-remembers-between-runs):

```ts
const example = defineSiteConfig({
  site: 'example.tv',
  cacheChannels: true,             // a day; { maxAgeDays: 7 } for longer
  async channels({ http }) { /* … */ },
  // …
});
```

Worth turning on when fetching the list is not free — a paginated API, a list of
thousands, a request that has to be paid for some other way — and worth leaving
off when it is, since a channel added to the source then turns up on the next run
rather than a day later. It applies to the function form only; a list written out
in the config is already there.

Two things to know. The list goes through JSON, which is one reason a channel's
`data` must be [plain values](#a-channel-list-that-has-to-be-fetched): a list
whose `data` holds anything else is refused before it is stored, rather than
read back different by every run after the one that fetched it. And `--refresh`
fetches the list whatever is cached, because asking the source is what that flag
means.

A merge or a server that may only read the cache uses a list it fetched without
saving it, and says so; whoever needs the list next fetches it again.

**When the source does not answer, the stored list is used, however old.** A
source that answers `429` or is down for an hour should not take the site's
whole lineup with it, so a site with a list stored is grabbed and merged with
that list, and says so: `could not fetch its channel list, so the one stored
<when> is used`. Not answering means a network error, a timeout, or a `408`,
`425`, `429` or `5xx` status, read down the error's `cause` chain — so a site
that wraps a failed request in an error of its own is still read for what
happened underneath. The list is not stored again, so the next command asks the
source as this one did. That goes for `--refresh` too, since asking is what it
wanted and asking is what failed. A cancelled run is not a failed source, and
stops rather than falling back.

An error the site throws about an answer it *did* get is different, and fails
the site whatever is stored: a lineup missing from the account, a service
saying it is offline, a `404`. That is the source telling you something, and a
list from before it said so would hide it.

A site left with no list — nothing stored, or an answer like those — costs what
the command makes of it. `epg grab` and `epg build` grab the other sites and
count this one as a site that failed, having answered nothing; `epg merge`
writes the guide without its channels, with a warning saying so; and `epg
serve` keeps the list it resolved last, or leaves the site's channels out until
it resolves one.

**When the list is past its age, the site is handed the old one.** Plenty of
sources can say cheaply that nothing has changed — a lineup with a `modified`
stamp, a document that answers `304`, an account that publishes a version — and
rebuilding an identical list is the expensive part, not finding out. So
`channels` is given what the last run stored, to hand straight back:

```ts
async channels({ http, state, cached }) {
  const { modified } = await http.get('lineup/status').json<{ modified: string }>();

  // Nothing has moved, and the list that was built from it is still right.
  if (cached !== undefined && modified === state.get('modified')) {
    return [...cached.channels];
  }

  const channels = await fetchTheWholeList(http);

  state.set('modified', modified);

  return channels;
}
```

What comes back is stored again either way, so handing the old list back renews
its age exactly as fetching one would — the next run inside `maxAgeDays` is
served from the cache without the site being asked at all. `cached.at` says when
it was stored, for a source that would rather ask "changed since?".

It is absent in the three cases that mean there is nothing to keep: no list
stored yet, no cache to store one in, and `--refresh`, where handing a site its
old list would be inviting it to hand the same one straight back. A site that
ignores `cached` fetches every time, which is what every site did before this
existed.

**A list can carry what describes it.** Answer with `{ channels, metadata }`
instead of the array, and the metadata is stored in the same cache entry and
handed back as `cached.metadata` — for what is true of the *list* rather than of
any one channel, and would otherwise cost a request to learn again:

```ts
async channels({ http, cached }) {
  const account = await http.get('account').json<Account>();

  return {
    channels: account.lineups.flatMap(toChannels),
    // One name and one transport per lineup, where a channel carries only the
    // id of the lineup it came from.
    metadata: { lineups: account.lineups.map(({ id, name, transport }) => …) },
  };
}
```

It travels with the list rather than in the site's own `state`, which is a
separate cache entry: either can be lost, copied or pruned without the other,
and something that describes *this* list has to travel with it. A
[`tv_grab_*`'s lineups](./tv-grab.md#channel-lineups) is what reads it — that is
how a Schedules Direct lineup keeps its name and its type on a run that fetched
nothing.

## Requests and parsing

`request` fetches, `parseDay` interprets. They are separate because one
request can cover many channel-days: `parseDay` runs **once per channel-day**,
each call handed the same shared response.

What a `parseDay` call is given:

| field | type | what it is |
| --- | --- | --- |
| `payload` | `TRaw` | Whatever `request` returned, whole and unchanged. Every channel-day of that request sees this same value, so pick out the part belonging to `channel` and `day`. |
| `channel` | `GrabberChannel<TData>` | The channel being parsed, as the site declared it — its `siteId`, `lang` and `data` included. |
| `day` | `string` | The day being parsed, as `YYYY-MM-DD`. |
| `date` | `Date` | The same day as UTC midnight. |
| `timeZone` | `string` | The run's zone, the guide's clock — see [which day is today](./configuration.md#which-day-is-today). |
| `dayZone` | `string` | The zone this site's days are on: `timeZone`, unless the site's `dayZone` names another. |
| `at` | `(time, day?) => XmltvDate` | A [time of day](#times-of-day) on `day`, or on the day given. |
| `programme` | `(start, title, options?) => ProgrammeBuilder` | A [builder bound to this channel-day](#building-programmes). |
| `http` | `KyInstance` | The site's client, as `request` was handed it, every call through it paced. See [a parse that needs another request](#a-parse-that-needs-another-request). |
| `paced` | `<T>(task) => Promise<T>` | Run a task as one turn of the site's queue — several calls counted as one, or a fetch that does not go through `http`. |
| `remember` | `(key, { until, miss? }, task) => Promise<T>` | What an earlier run kept under `key`, or `task`'s answer, kept until `until` — see [a programme's details, asked once](#a-programmes-details-asked-once). |
| `state` | `Map<string, unknown>` | What this site [remembers between runs](#remembering-something-between-runs). |
| `signal` | `AbortSignal \| undefined` | Already applied to `http`; here for work that does not go through it. |
| `log`, `warn` | `(message, fields?) => void` | Somewhere to [say something](#saying-something), under the site's name. |

```ts
const example = defineSiteConfig({
  site: 'example.tv',
  channels: [/* … */],
  async request({ channel, date, http }) {
    return http.post('epg', {
      json: { channel_id: channel.siteId, date: date.toISOString() },
    }).json<{ items: { start: string; end: string; title: string; desc?: string }[] }>();
  },
  parseDay({ payload, programme }) {
    // `programme` is the XMLTV builder, already bound to this channel-day —
    // no channel id, and text elements but `<country>` take the channel's `lang`.
    return payload.items.map((item) => {
      const p = programme(new Date(item.start), item.title).stop(new Date(item.end));
      return item.desc ? p.desc(item.desc) : p;
    });
  },
});
```

Afterwards each `programme.channel` is normalized to the channel's `xmltvId`
and the list is sorted by `start`.

`new Date(…)` there is right because that source gives instants, and
`programme` writes one in the run's offset — `20:00 +0200` in a Bratislava run
rather than `18:00 +0000`, the same instant either way. An
[`XmltvDate`](./xmltv.md#dates) that says its offset is written as it says.

### Times of day

When a source gives a wall clock instead — `20:00`, meaning eight in the
evening on the day asked for — `at` reads it on the clock of the site's days,
`dayZone`, and writes it in the run's offset:

```ts
parseDay({ payload, at, programme }) {
  return payload.items.map((item) => programme(at(item.time), item.title));
}
```

What it gives is an [`XmltvDate`](./xmltv.md#dates): `getTime()` and
`toISOString()` read as a `Date`'s do, and `toDate()` gives a `Date` to code
that takes one. In JSON and in a template string it is its XMLTV text, and put
onto a string with `+` its milliseconds, so a request that wants ISO is given
`at('00:00').toISOString()`.

It takes `20:00`, `6:05` or `20:00:30`, and is precise to the second only where
the time gives one. Hours past 23 run on into the next day, as listings that
carry a night past midnight write it: `25:30` is half past one the next morning.
A time on another day takes that day as well, `at('01:30', nextDay)`, and a
context covering several days always needs one. A day's bounds — its midnight
and the next, 23 or 25 hours apart when the clocks change — are `at('00:00')`
and `at('24:00')`.

`dayZone` is the run's zone unless the site says otherwise, so **a source whose
times are on a fixed clock names it**: `dayZone: 'Europe/Bratislava'` for a
Slovak broadcaster. In a Bratislava run that changes nothing — nor in one on
the same clock under another name, such as a machine set to Prague, since zones
are compared by their offsets rather than their names — and in any other run
`at` still reads the source's clock rather than the run's, as do the days the
site is asked for. A full local datetime, `2026-07-17 20:00`, is
[`XmltvDate.zoned`](./xmltv.md#named-zones)'s, given the same zone:

```ts
programme(XmltvDate.zoned(item.start, dayZone), item.title);
```

A failed `request` fails every channel-day it covered; one channel-day's
`parseDay` error only drops that channel-day. `programme` and `XmltvDate.from`
both throw on `new Date('')`, which is what a field the source left empty comes
to, so skip an item that may have no start before making its date. A [plain
object](#building-programmes) handed back without a `start` that is a real time
is left out of its channel-day, with a warning saying how many: no guide can
place it, and the cache could not keep it.

### Remembering something between runs

`request` and `parseDay` are both handed `state`, an ordinary `Map` the site can
put things in — read from the cache at the start of the site's run, written back
at the end if anything changed:

```ts
async request({ channel, day, http, state }) {
  let token = state.get('token') as string | undefined;

  if (token === undefined) {
    token = (await http.post('session').json<{ token: string }>()).token;
    state.set('token', token);          // synchronous; saved once, for next time
  }

  return http.get(`epg/${channel.siteId}/${day}`, {
    headers: { authorization: `Bearer ${token}` },
  }).json();
}
```

For what a site would otherwise fetch again to get back to where it was: a
token, a cursor, a page count, an id it has already dealt with. Five things are
worth knowing.

- It is **one `Map` per site for the whole run**, not one per channel-day. A
  value written by one request is there for every later request and for every
  `parseDay`, and two of this site's pipelines running at once share it. A
  fetched [channel list](#a-channel-list-that-has-to-be-fetched) is handed the
  same one, and goes first — so what it learns is there for all of them, a list
  settled before the grab included, even under a store that remembers nothing.
  The exception is a site in a [worker
  thread](./configuration.md#sites-in-threads-of-their-own) whose list was
  settled before the grab: the thread reads the bag back from the cache, so what
  the list taught it arrives only where the store keeps it.
- A list served from `cacheChannels` does **not** call `channels`, so whatever
  that function would have put there is not put there on that run. What an
  earlier run stored is still in the bag, which is usually the point; a value
  that has to exist belongs where it is needed rather than assumed.
- Whatever goes in must survive `JSON.stringify` — it is a cache file. A date
  kept there, `at('20:00')` say, reaches the next run as its text, which
  `XmltvDate.parse` reads.
- A store that remembers nothing, as `NoCacheDriver` does, hands over an empty
  `Map` at the start of every run. Nothing breaks; nothing carries over.
- Two `epg grab` processes over the same site do not queue behind each other, so
  the last one to finish is the one whose state is kept. It is a cache, not a
  database.

Nothing else in the package reads it, and it is stored [beside the
listings](./api.md#what-a-site-remembers-between-runs) — `state.json` in the
site's cache directory.

### A programme's details, asked once

A source that wants a request per programme for its details makes a nightly
refetch expensive: today is fetched again every run, and with it every detail
call for programmes already asked about. `remember` asks once and keeps the
answer for the runs after:

```ts
async parseDay({ payload, http, remember, programme }) {
  return Promise.all(payload.items.map(async (item) => {
    const details = await remember(
      `detail:${item.id}|${item.start}`,
      {
        // Asked about while its day can be fetched again, and no longer.
        until: Date.parse(item.end) + 86_400_000,
        // "This one has no details" is an answer, and worth keeping.
        miss: (error) => error instanceof HTTPError && error.response.status === 404,
      },
      async () => {
        const full = await http.get(`detail/${item.id}`).json<Detail>();

        return { desc: full.description, cast: full.cast };   // only what the parse uses
      },
    );

    const p = programme(new Date(item.start), item.title);
    return details ? p.desc(details.desc) : p;
  }));
}
```

It hands back what an earlier run kept under the key, or the task's answer,
kept until `until` — an `XmltvDate`, a `Date` or epoch milliseconds, always
given, since how long something is worth keeping is the site's to say. Only an
answer is kept: a failure `miss` matches is kept as `null`, and any other is
thrown and kept by nobody, so the next run asks again. A kept "none" is an
answer only to an ask with a `miss` of its own; one without asks again, and its
type has no `null` in it.

Two asks of one key while the first is still on its way are one task — a
broadcast past midnight is in two days' listings — and each reads what that
task came to with its own `miss`. A parse waiting on another's lets its slot of
local work go meanwhile, as it does for [a call of its
own](#a-parse-that-needs-another-request). Being every asker's,
the task is never asked [conditionally](#asking-only-when-it-is-worth-it) on
behalf of whichever request happened to ask first.

Each caller is handed a copy, so changing what it was given changes nothing
kept. Like `state`, a value must be plain; a `Date` or a `Map` is refused
rather than coming back as a string or `{}` on the next run. An `until` already
past keeps the value for this run only, and says so once — usually an `until`
in seconds where milliseconds were meant.

It is kept in a group of its own beside `state`, written whole when anything in
it changes, and what has passed its `until` is dropped at the end of every
run. So keep only what the parse uses, and pick keys that change when what they
are about does — a programme moved to another start is worth asking about
again. `--refresh` reads nothing an earlier run kept, as it reads no cached
listings, and still keeps what it is answered. Every context has it: a
request, a parse, and a pass over a whole document. A mark that lasts — "this
channel has no details, ask again in a week" — is a value remembered for a
week.

### A parse that needs another request

Plenty of sources put the schedule in one response and the description of each
programme behind its own, so `parseDay` gets the same `http` the request had:

```ts
async parseDay({ payload, programme, http }) {
  return Promise.all(payload.items.map(async (item) => {
    const detail = await http.get(`detail/${item.id}`).json<Detail>();

    return programme(new Date(item.start), item.title)
      .stop(new Date(item.end))
      .desc(detail.synopsis);
  }));
}
```

Every call through a site's `http` goes through its queue, wherever it is made,
so such a request is as polite as the grab around it: the site's `concurrency`
counts it, its `rateLimit` spaces it, and a `429` it meets holds the site like
any other. A parse's calls queue **ahead** of the planned requests, so a
channel-day already in hand is finished rather than joined by another. The
site's `timeout` is each attempt's, from when its turn comes until it is
answered, so a wait for a rate-limit window is not counted against it; so is
one given to a single call, `false` included. Reading the body is given up once
it has waited as long on the source for any more of it — a download still
arriving is never cut off. ky's `totalTimeout` is the call's whole budget, and
counts the wait for its turn.

While it waits, the parse gives up its share of the run's local work — the
[`localConcurrency`](./configuration.md#how-caching-works) slots that parsing
and writing take across every site — and takes it back when the answer comes,
ahead of work that has not started. Reading the answer's body is done on the
slot it took back. A site fetching a detail per programme
would otherwise fill every slot with parses waiting on its own pacing, and
leave every other site's parses queued behind them.

Give it a label, in ky's `context`, and the run's summary counts it apart from
the requests it came out of:

```ts
const detail = await http
  .get(`detail/${item.id}`, { context: { label: 'detail' } })
  .json<Detail>();
```

`site:done`'s [`requestsBy`](./api.md#what-a-run-cost-and-what-the-merge-made-of-it)
then says how many detail calls there were, how long they waited, and what
failed them — a `404` the parse goes on to catch included — and the text line
says it beside the rest:

```
5291 requests (request 49, detail 5242: 3242 × 404 and 3 × timeout) in 11m37s, 585s waiting
```

A call is one request however often ky retried it, though each attempt is a
start of the site's `rateLimit`. Without a label a parse's calls are `paced`; a
request's are `request`, or what the site's `requestLabel` calls them. A label
is a word with a letter in it, or words joined by `.`, `_`, `/` or `-`. One
that is not fails the call it was given to, and is said once as a warning of
the site's, for a `catch` meant for a missing detail that would swallow it.

A label names a kind of request — `detail`, `episodes` — not one request: each
is a key of `requestsBy` and a name on the site's line, so a label made from a
url or an id makes one of each. A site whose requests come under more than 64
labels is told so once, as a warning of its own, and every one is still
counted.

`paced` is for what a single call is not: a turn of several calls — a token
fetched and the call it unlocks, counted as one — and a fetch that does not go
through `http` at all, a client of its own or plain `fetch`, which nothing else
paces:

```ts
const detail = await paced(
  ({ signal }) => fetch(`https://details.example.tv/${item.id}`, { signal }).then((r) => r.json()),
  { label: 'detail' },
);
```

It takes the request rather than its result, because the queue has to own the
making of it, and goes ahead of the planned requests as a call does. Calls
through `http` inside it are made under its turn. A label given to `paced` that
is not one throws where `paced` is called, so a `.catch` on what it returns does
not swallow it.

How many responses a site holds while parsing them is its `concurrency`: one
per unit, so a site set to fetch two at a time never has a third in memory.

### A request that needs another

A request's own calls through `http` are paced the same way, each counted under
the site's `requestLabel`. The request holds no turn of the queue while its own
code runs, so a site at `concurrency: 1`, the default, is never waiting on
itself, and its `request:done` says when it was answered, every call and its
wait included.

One its answer calls for — a batch that left channels out, a page after the
first — is best asked for through `paced`:

```ts
async request({ channels, day, http, paced }) {
  const batch = await http.get('epg', { searchParams: { day } }).json<Record<string, unknown>>();

  const missing = channels.filter((channel) => !(channel.siteId in batch));
  const found = await Promise.all(
    missing.map((channel) =>
      paced(
        ({ signal }) => http.get(`epg/${channel.siteId}`, { searchParams: { day }, signal }).json(),
        { label: 'channel' },
      ),
    ),
  );

  missing.forEach((channel, index) => {
    batch[channel.siteId] = found[index];
  });

  return batch;
},
```

What it asks for goes ahead of the planned requests and is never asked
conditionally, as the request's own calls may be under
[`conditionalGet`](#asking-only-when-it-is-worth-it): a `304` to it would say
nothing of the channel-days the request is for. Without a label it is counted
as `paced`.

A fetch a request makes without `http` — a client of its own, plain `fetch`, a
command — is paced only inside `paced`. The site's `concurrency` still bounds
how many requests it has under way, but nothing else spaces it by `rateLimit`
or holds it on a `429`.

### A source that is not UTF-8

`response.text()` is UTF-8 and nothing else — `fetch` has no way to be told
otherwise, whatever the `Content-Type` says. A source in `windows-1250` or
`iso-8859-2` read that way comes out with replacement characters in every
accented word, which looks like a parsing bug and is not one.

Read the bytes and decode them yourself:

```ts
async request({ channel, day, http }) {
  const bytes = await http.get(`program/${channel.siteId}/${day}`).arrayBuffer();

  return new TextDecoder('windows-1250').decode(bytes);
},
```

`TextDecoder` is built into Node and knows every label the WHATWG encoding
standard does, so `windows-1250`, `iso-8859-2` and `cp1251` all work.
`parseM3uFile` takes a `charset` for the same reason, and does the same thing
with it.

### A token that expires part way through

A session that lasts half an hour is shorter than a grab of fourteen days
across several hundred channels, so the question is not whether it expires but
what happens when it does. Two halves, and both are worth having:

```ts
import ky, { HTTPError } from 'ky';

// A client of its own, and not the site's: logging in through the instance
// whose `beforeRequest` asks for a token is a hook calling itself.
const auth = ky.create({ prefix: 'https://api.example.tv' });

let session: { token: string; until: number } | undefined;

/** Renewed before it expires, with a minute to spare for a slow request. */
async function token(): Promise<string> {
  if (session === undefined || Date.now() > session.until - 60_000) {
    const fresh = await auth.post('login', { json: { … } }).json<{ token: string; ttl: number }>();

    session = { token: fresh.token, until: Date.now() + fresh.ttl * 1000 };
  }

  return session.token;
}

const example = defineSiteConfig({
  site: 'example.tv',
  ky: {
    prefix: 'https://api.example.tv',
    hooks: {
      beforeRequest: [
        // A state object rather than the request itself: ky 2 hands hooks
        // `{ request, options, retryCount }`.
        async ({ request }) => {
          request.headers.set('authorization', `Bearer ${await token()}`);
        },
      ],
      // The other half: what to do when it expired anyway. A clock a few
      // seconds out, a source that revokes early, a request that waited behind
      // a rate limit for longer than the token had left.
      beforeRetry: [
        async ({ request, error }) => {
          if (error instanceof HTTPError && error.response.status === 401) {
            session = undefined;
            request.headers.set('authorization', `Bearer ${await token()}`);
          }
        },
      ],
    },
    retry: { limit: 2, statusCodes: [401, 429, 500, 502, 503, 504] },
  },
  // …
});
```

Renewing on a `401` **and** before expiry rather than either alone: renewing
early keeps the grab from taking a failed request per expiry, and the retry is
what covers the times the early renewal was not early enough. `401` has to be
in `statusCodes` for ky to retry it at all — it is not there by default, since
for most sources a `401` means the credentials are wrong rather than stale.

Keep the session in module scope or in [the site's own
state](#remembering-something-between-runs), not in a closure per request: the
whole point is that one renewal serves every request that follows it.

### Fixing up one source

`transform` is for what is wrong with a *particular source* rather than with the
guide: a category vocabulary of its own, a title with the channel name stuck on
the front, the filler it pads an unpublished schedule with.

```ts
transform(programme, { channel, day }) {
  if (programme.title[0]?.value === 'Program dňa') return null;   // drop the filler

  return {
    ...programme,
    category: programme.category?.map((c) => ({ ...c, value: GENRES[c.value] ?? c.value })),
  };
}
```

`parseDay` could do the same, and should when the fix is really about reading
the response. The difference is *when*: `transform` runs as the cache is **read**,
so changing it takes effect on the next `epg merge` rather than after a
refetch — and it applies to everything already cached. It also runs before this
site's programmes meet another site's, so what it returns is what gets merged,
and before `fillStop` and `clipOverlaps`, so a gap it leaves behind is
[closed up](./configuration.md#cleaning-up-the-output) rather than left open.

Return the programme, a different one, or `null`/`undefined` to leave it out.
Build a new object rather than changing the one handed in: it may be a cache
store's own. Its context carries the same `timeZone`, `dayZone` and
[`at`](#times-of-day) a parse is given, for the day the programme was kept under.

### Building programmes

`parseDay` hands you `programme`, the [XMLTV builder](./xmltv.md#builders) with
the parts a parse should not have to repeat already filled in — the channel is
the one being parsed, and every text element defaults to its `lang` except
`<country>`, whose code reads the same in every language:

```ts
channels: [{ xmltvId: 'one.example.tv', siteId: '101', lang: 'sk' }],
parseDay({ payload, programme }) {
  return payload.items.map((item) => programme(new Date(item.start), item.title)
    .stop(new Date(item.end))
    .desc(item.summary)             // lang: 'sk', because the channel said so
    .category(item.genre)
    .episode(item.episode, item.season)   // either may be null: what is missing is left out
    .video({ quality: 'HDTV' })
    .rating(item.rating, { system: 'SK' }));
}
```

Hand the builders back as they are, or a plain `XmltvProgramme` object, or any
mix of the two — `parseDay` takes all three, and calls `.build()` for you.
`programme.channel` is normalized to the channel's `xmltvId` either way, so a
plain object need not repeat it.

Only the builder writes a bare instant in the run's offset — a `Date`, a unix
timestamp, or an [`XmltvDate`](./xmltv.md#dates) given no offset. A plain
object's dates are `XmltvDate`s written as they say, and one given no offset is
UTC: `XmltvDate.from(new Date(…)).inZone(timeZone)` writes it locally.

The types refuse anything else there, but a site in JavaScript can still hand it
back. A plain `Date` is written in the run's offset, as the builder would write
it, and `null` is no date. Anything else is left out with a warning — the whole
programme, where it is the `start`.

The channel's `lang` is only a *default*: pass a language to any text method
(`.desc(value, 'en')`) and that element carries it instead, for a programme
that is not in the channel's usual language.

`programme(start, title, options?)` takes the two required fields positionally
and the rest in `options`, a `ProgrammeOptions` — exported as a type from
`epg-tools/grabber`, beside `ProgrammeBuilder` and `ChannelBuilder`. `start` is
a `DateInput`: an `XmltvDate`, a `Date`, a `Temporal.Instant` or
`ZonedDateTime`, an XMLTV datetime string, or a number, which is unix
**seconds** except at four, six or eight digits — `2025`, `202503`, `20250102`
are read as the calendar date they spell, as the same string would be. A bare
ISO timestamp out of a JSON API is none of those and **throws
`XmltvDateError`** — it goes in as `new Date(item.start)`.

`start` is the only date that throws. An optional one the builder cannot read —
`stop`, `date`, `pdc-start`, `vps-start`, a previously-shown `start` — is left
out and said through the site's `warn`, since a programme short a `<date>` is
still a programme, and one lost over it is a hole in the listings. That is this
builder's doing: one made on its own, with nowhere to say so, throws instead.

Some sources write the episode into the title: "Duel S01E99", "Komisár Rex III
(13)". For those, pass `numbered`:

```ts
parseDay({ payload, programme }) {
  return payload.items.map((item) =>
    programme(new Date(item.start), item.title, { numbered: true }).episode(item.episode));
}
```

The title is written without its numbering, and the numbers and any sub-title
after them are written too. What the source gives in fields of its own wins,
and the title fills in the rest: `.episode(item.episode)` above writes the
source's episode in the season the title said. A source with its own words for a season passes them as
`{ numbered: { patterns } }`. See [Numbering in
titles](./xmltv.md#numbering-in-titles).

The whole builder is available, so the provider extensions the parser preserves
can be written back out the same way: `.extra()` for non-DTD child elements,
`.extraAttributes()` for attributes, and the trailing `extraAttributes`
argument on every element method.

### The `<channel>` element

`channelInfo` builds the `<channel>` element for one channel. Left out, the
default emits id, display name and logo.

Its second argument, `element`, is that default **as a builder** — the id, a
display name (the channel's `name`, or its id) and its `logo` as an icon, with
text elements defaulting to the channel's `lang`. So describing a channel more
fully is a matter of adding to it rather than restating it:

```ts
// Display names in every language the source had, and the channel number as
// an extension tvheadend can pick up.
channelInfo({ data }, element) {
  if (data === undefined) return element();   // `data` is optional per channel

  return element()
    .displayName(data.callSign)
    .url(data.page)
    .extra({ name: 'lcn', value: String(data.lcn) });
}
```

Pass a display name to `element(name)` to use it instead of the default one;
further `.displayName()` calls **add** to it rather than replacing it, which is
how a channel carries a second language or a call sign. Hand back the builder
or a plain `XmltvChannel`, whichever suits — `element` is a second parameter
rather than part of a context object, so a one-argument `channelInfo(channel)`
that builds the object itself goes on working untouched.

Everything that emits a `<channel>` goes through this — the merge and the
grabber's `--list-channels` — so a channel is described identically wherever it
turns up.

### Saying something

Every context — `channels`, `request`, `parseDay`, `stream` and `transform` —
carries `log` and `warn`. They take one line each and the site's name is added for you, so say
what happened rather than who it happened to:

```ts
const example = defineSiteConfig({
  site: 'example.tv',
  async request({ channel, day, http, log }) {
    log(`asking for ${channel.siteId}`);

    return http.get(`epg/${channel.siteId}/${day}`)
      .json<{ items: { start?: string; title: string }[] }>();
  },
  parseDay({ payload, programme, warn }) {
    return payload.items.flatMap((item) => {
      if (item.start === undefined) {
        warn(`skipped an item with no start time`);

        return [];
      }

      return programme(new Date(item.start), item.title);
    });
  },
});
```

The difference between them is what survives a run asked to be quiet:

| | shown at | for |
|---|---|---|
| `log` | the run's default verbosity | progress — what is being asked for, what came back |
| `warn` | always, down to errors only | a signal — the source has changed shape, something was skipped |

Both take a second argument for the **fields** behind the sentence:

```ts
log('read the lineup', { page: 2, of: 5 });
warn('a channel moved', { from: 'old.id', to: 'new.id' });
```

```
[example.tv] read the lineup { page: 2, of: 5 }
```

The message is what a person reads; the fields are what a machine does.
`--reporter json` carries them as an object on the event, so a consumer gets the
ids and the counts as fields rather than parsing them back out of prose — which
is the reason to attach them rather than writing them into the sentence.

A text reporter renders them with Node's own `inspect`, so a `Map`, a `Set`, a
`Date` or a cycle shows as itself. The JSON one has to produce JSON, so it uses
`JSON.stringify` and its limits apply there — a `Set` becomes `{}`, and anything
it cannot serialize at all is replaced by `"[unserializable]"` rather than
ending the run. A site in a [thread of its
own](./configuration.md#sites-in-threads-of-their-own) has its fields copied to
the run's thread, as `structuredClone` copies them: an object of a class keeps
its fields, but not its class or the `toJSON` that would have written it, and an
error its message, but no name or fields of its own. One that cannot be copied
goes as JSON has it, an `XmltvDate` as its text, or as `"[unserializable]"` where
JSON has nothing for it, as for a function.

Neither is `console.log`, and that is the point: there is no `console` call
anywhere in this package, because a `tv_grab_*` writes its guide to stdout and
one stray line in the middle of it is a broken document. Both of these go
wherever the run's own messages go, which the caller chose — a
[reporter](./api.md#reporting-what-a-run-is-doing), a file, `--quiet`, or
nothing at all.

## Batching: how much one request covers

A site has one `request`, and `batching` says how much of the channel × day
grid a single call to it covers. There is always exactly one `parseDay` per
channel-day, handed the shared response, so only `request` changes shape:

| `batching` | one request covers | the context carries |
| --- | --- | --- |
| omitted / `'none'` | one channel, one day | `channel`, `day`, `date` |
| `'channels'` | one day, many channels | `channels`, `day`, `date` |
| `'days'` | one channel, many days | `channel`, `days`, `dates`, `from`, `to` |
| `'both'` | many channels, many days | `channels`, `days`, `dates`, `from`, `to` |

Every mode also gets `channelDays` — the channel-days the request is *for*,
each with its `channel`, `day` and `date`, which is what a source taking an
explicit list of pairs wants:

```ts
async request({ channelDays, http }) {
  return http.post('epg', {
    json: { queries: channelDays.map(({ channel, day }) => ({ id: channel.siteId, day })) },
  }).json<Raw>();
},
```

Each entry also carries `cached` — what the cache already holds for that
channel-day, its `grabbedAt` and `programmeCount`, and absent where it holds
nothing — since a stale channel-day is usually there and merely old enough to
ask about again.

And every mode gets `timeZone`, `dayZone`, [`at`](#times-of-day),
[`remember`](#a-programmes-details-asked-once) and
[`paced`](#a-request-that-needs-another), as a parse does. Under `'days'` and `'both'` there is no one day to assume, so `at` takes
the day as well — from the first day's midnight to the end of the last is the
stretch a range API wants, on the clock of the site's days, where `from` and
`to` are only UTC midnights:

```ts
async request({ channel, days, at, http }) {
  return http.get('epg', {
    searchParams: {
      id: channel.siteId,
      from: at('00:00', days[0]!).toISOString(),
      until: at('24:00', days.at(-1)!).toISOString(),
    },
  }).json<Raw>();
},
```

Sources that return many channels' schedules in one call
(`?channels=a,b,c&date=…`) want `'channels'`:

```ts
const example = defineSiteConfig({
  site: 'example.tv',
  channels: [/* … */],
  batching: { mode: 'channels', channelsPerRequest: 50 }, // cap optional; omit for one request
  async request({ channels, date, http }) {
    return http.get('epg', {
      searchParams: { ids: channels.map((c) => c.siteId).join(','), date: date.toISOString() },
    }).json<{ items: { channelId: string; programmes: RawProgramme[] }[] }>();
  },
  parseDay({ payload, channel }) {
    const item = payload.items.find((i) => i.channelId === channel.siteId);
    return item ? item.programmes.map(/* … */) : [];
  },
});
```

Sources that serve a date *range* for one channel (`?id=a&from=…&to=…`) want
`'days'` — `from`/`to` are the first and last day of the request, and `days`
names every day it is expected to yield:

```ts
const example = defineSiteConfig({
  site: 'example.tv',
  channels: [/* … */],
  batching: { mode: 'days', daysPerRequest: 7 }, // cap optional; omit for the whole window
  async request({ channel, from, to, http }) {
    return http.get('epg', {
      searchParams: { id: channel.siteId, from: from.toISOString(), to: to.toISOString() },
    }).json<{ items: { day: string; programmes: RawProgramme[] }[] }>();
  },
  parseDay({ payload, day }) {
    const item = payload.items.find((i) => i.day === day);
    return item ? item.programmes.map(/* … */) : [];
  },
});
```

`'both'` combines the two, taking both caps, for an API that serves a set of
channels over a range of days in one call. It is also the one mode where
`channelDays` is narrower than `channels × days`: a rectangle can catch a
channel-day that was already fresh, so `channels` and `days` are what the
request *covers* while `channelDays` is what it is *for*.

The bare string form (`batching: 'days'`) is the same thing with no caps. Each
mode accepts only the caps it can use — `daysPerRequest` under `'channels'` is
a type error rather than a number that is silently ignored — and the context is
typed from the mode, so a `'days'` site destructuring `day` does not compile.
Where the types do not reach, as in a config written in plain JavaScript, the
same mistakes are refused when the site is read: a `batching` object without a
`mode`, a misspelt mode, or a cap the mode does not read throws a `TypeError`
that fails the site, rather than being read as `'none'` — one channel-day a
request, and nothing said.

Caching stays per channel-day whatever the mode, so a run only ever asks for
the channel-days that are missing or stale: fresh ones are dropped before the
grid is cut into requests, which is why a `'days'` request's `days` can have
gaps in it (`from`/`to` still span them). `concurrency` and `rateLimit`
throttle whole requests. Batching both axes at once is the one case where a
request can span a channel-day that was already fresh — narrow the query with
`channelDays`, or answer the whole rectangle and let the extra be ignored: a
fresh channel-day is neither parsed nor rewritten either way.

## Asking only when it is worth it

A stale channel-day is not a missing one: it is usually there and merely old
enough to ask about again. `conditionalGet` asks *whether* rather than *for*,
and the site writes no code for it:

```ts
const example = defineSiteConfig({
  site: 'example.tv',
  conditionalGet: true,
  async request({ channel, day, http }) {
    return http.get(`epg/${channel.siteId}/${day}`).json(); // unchanged
  },
  // …
});
```

Two hooks go into the site's own client. One sends `If-None-Match` or
`If-Modified-Since`; the other turns a `304` into an `UnchangedError`, which
reaches out of `request` — or `stream` — without either of them mentioning it,
and tells the run to keep every channel-day that request was for. They are
counted in `unchanged` rather than `fetched`, nothing is written, and `grabbedAt`
is left where it was, so the next run asks the same cheap question:

```
Grab done: 0 fetched, 0 from cache, 3 unchanged, 0 failed
```

What it asks with, in order: an `ETag` the source gave last time, then a
`Last-Modified`, then — with neither stored — the **`grabbedAt` of the entries
themselves**, which is a fair thing to ask "has it changed since?" with and needs
nothing remembered at all. Whatever a source answers with is kept in the cache
[beside the listings](./api.md#what-a-site-remembers-between-runs) and is dropped
when the channel-days it covered leave the window — or at once, where one of them
failed: what is cached for that one is an earlier answer's, which a `304` would
keep.

**A validator is never sent where a 304 could not be honoured**, and each of
those is a way one could do damage:

| the run refuses when | because a 304 would otherwise |
|---|---|
| a channel-day this request covers has nothing cached | leave a hole in the guide, silently |
| one is past `maxAgeDays` | let a source with a lying `Last-Modified` freeze the guide for good rather than for a week |
| the run is `--refresh` | be the opposite of what the flag asks for |

The first of those has a consequence worth knowing in advance: **a window that
has rolled onto a new day asks outright.** Run daily and the last day of the
window is one nothing is cached for, so the request covering it cannot honour a
304 — which for a [whole-document source](#a-published-guide-as-a-source) means
the document is downloaded. What `conditionalGet` saves is every *other* run:
the second and third grab of the same day, a `build` after a `grab`, a retry
after a failure. Run it every few hours, as a guide that changes once a day
deserves, and all but one of those runs costs a `304`.

**Off by default, and worth understanding before turning it on.** It makes any
304 to a fetch `request` makes through its `http` mean "nothing changed for
these channel-days" — true of a source whose channel-day comes from one request, wrong
for one that pages through several. Send `context: { revalidate: false }` with a
request that should never be asked conditionally:

```ts
async request({ channel, day, http }) {
  const index = await http.get(`epg/${channel.siteId}/${day}`).json<Index>();
  const pages = await Promise.all(
    index.pages.map((page) =>
      // A 304 here would say nothing about the channel-day as a whole.
      http.get(page, { context: { revalidate: false } }).json<Page>()),
  );

  return { index, pages };
}
```

A request made from inside `parseDay` is never revalidated at all: a 304 on a
detail page cannot mean "keep this channel-day" when the channel-day itself was
just refetched. Nor is one a request makes through
[`paced`](#a-request-that-needs-another), or the task of a
[`remember`](#a-programmes-details-asked-once), whose answer another request
may share — so neither needs `revalidate: false`.

A site doing its own revalidating can `throw new UnchangedError()` and get the
same treatment — which is also how a [streaming site](#sites-that-answer-in-one-pass)
says a whole document is unchanged.

## A published guide as a source

Someone else's `xmltv.xml.gz` is a source with no site config to write — the
format is the one this package already parses, and the only questions are where
it is and which of its channels you want:

```ts
import { defineConfig, defineXmltvSite } from 'epg-tools';

export default defineConfig({
  sites: [defineXmltvSite({ site: 'published.example', url: 'https://example.test/guide.xml.gz' })],
  output: 'guide.xml',
});
```

### From a playlist, when you do not know the guide's url

An M3U playlist names its guide in the `x-tvg-url` of its `#EXTM3U` line, so a
playlist is a source on its own — its entries are the channel list and its
header says where their guide is:

```ts
import { defineM3uSite } from 'epg-tools/grabber';

sites: [defineM3uSite({ site: 'iptv-org', url: 'https://iptv-org.github.io/iptv/index.m3u' })],
```

It reads the playlist once and hands the rest to `defineXmltvSite`, so [what
that does with the document](#what-it-does-with-the-document) applies here too,
save for where the channels come from: the playlist rather than the guide's
head. `tvg-id` becomes both `siteId` and `xmltvId`, which is what makes the
playlist and the guide agree, and each `<channel>` element is built from what
the playlist said — its name and its `tvg-logo` — rather than kept from the
guide. `url` is the playlist's, and `channels` says how its entries become
channels rather than which of the guide's to take. See [a playlist as a whole
source](./m3u.md#a-playlist-as-a-whole-source).

### From an Xtream Codes panel

The panel software most commercial IPTV resellers run. Its company was raided in
2019 and the API outlived it — every successor implements `player_api.php`, and
it is what a player means by "Xtream login": a host, a username and a password
rather than a url with the credentials baked in.

```ts
import { defineXtreamSite } from 'epg-tools/grabber';

sites: [
  defineXtreamSite({
    site: 'panel.example',
    url: 'http://host:8080',
    username: process.env.PANEL_USER!,
    password: process.env.PANEL_PASS!,
  }),
],
```

**Most panels also publish `xmltv.php`**, a whole-guide dump that
[`defineXmltvSite`](#a-published-guide-as-a-source) already reads — and one request for
everything beats nine hundred when everything is what you want. This is for when
it is not: a site is handed only the channel-days that are *stale*, so a run here
costs one request per channel that needs one, where the dump is all-or-nothing.
Note that `staleness.alwaysRefetchDays` is `1` by default, so today counts as
stale and every channel is asked once a day regardless; set it to `0` if you
would rather trust the cache.

**It asks the panel about itself first.** `player_api.php` with no action at all
answers with the account's standing and the server's own settings, and that call
goes before the others — there is no sense asking a panel for channels it has
already refused you. What it buys:

- a wrong password **fails the site** with what the panel said, rather than
  looking like a panel with no channels on it;
- `Expired` and `Banned` are told apart from each other and from empty;
- a subscription running out **warns a week ahead**, which is the failure that
  otherwise looks like the guide mysteriously emptying one morning;
- the panel's own **timezone** becomes the fallback for deciding which day a
  programme belongs to, where a listing gives nothing to work it out from.

That timezone is kept in the site's [own state](#remembering-something-between-runs),
learnt when the channel list is fetched and read by every request after it —
including on a run whose list came from `cacheChannels` and which therefore
never asks the panel about itself again. The rest of that answer is *not* kept
anywhere: it echoes your password straight back at you.

**Everything the panel says is kept.** What the DTD has a place for goes there —
the name, the icon, the channel number as `preset`, and the listing's own
`lang` on both `<title>` and `<desc>`, which is what lets two sources of one
channel merge instead of duplicating. What it has no place for becomes a
[provider extension](./xmltv.md): the panel's own ids, its catchup flags, and the
category by name. `--no-extensions` strips those for a guide that must validate.

```ts
// Replace what is kept, or turn it off with `false`.
programmeExtras: (element, programme) => {
  xtreamProgrammeExtras(element, programme);   // keep the defaults
  element.extraAttribute('mine', programme.epgId ?? '');
},
```

The hooks are handed the **normalized** channel and programme — decoded, typed,
in the shape the ecosystem's own client settles on — which is the thing a site
`transform` cannot see, since by then the panel's fields are gone and only the
element is left. A `channelInfo` of your own is composed with rather than
replaced.

Two things are dropped: `now_playing`, true only at the instant of asking and a
lie by the time the guide is read, and `direct_source`, which embeds the
credentials in a stream url.

**On the credentials.** They are query parameters because that is the only place
this API takes them, which would otherwise put the password into every failed
request's error message — and from there into the reporter and your CI log. That
is stripped before it leaves. The exception is [`epg try`](./configuration.md),
which prints the request url on purpose; it is a debugging command run by the
account's owner, but it is worth knowing before pasting its output anywhere.

### What it does with the document

That is the whole of it. The document is **streamed** through the parser and
**split** by channel-day, so its entries merge with any other site's and the
guide is never held whole: 43 MiB of XML — 1,000 channels over a week, 7,000
channel-days — grabs under a **40 MiB heap**, where parsing the same document to
split it afterwards needs **192 MiB**. The first number stays put as a guide
grows; the second follows it. Its **channels come from its own head**: the DTD puts every
`<channel>` before the first `<programme>`, so the list is read and the download
stopped there, and each channel's element is kept and written back out whole —
every display name, icon and url, not just the three fields a default `<channel>`
holds. On later runs it [asks whether anything has
changed](#asking-only-when-it-is-worth-it), so an unchanged guide is a `304`
rather than a download.

| option | default | what it is |
|---|---|---|
| `url` | **required** | Where the document is — or a function `({ http, signal }) => string`, which may be async, for a url that has to be looked up first. |
| `channels` | every channel the document declares | The channels to take, mapping `siteId` (its `<channel id>`) to the id you want out. A list narrows *and* renames. |
| `dayZone` | `'source'` | Which day a programme belongs to: the day it falls on in the offset the document wrote it with (`source`), the day in the run's own zone (`run`) — the guide's days, for a document written in another offset — the day of its UTC instant (`utc`), or the day in a named zone (`Europe/Bratislava`). A zone other than the run's puts the site's days on [that calendar](./configuration.md#which-day-is-today), and the run covers its window with them; to move the guide's own days, set the run's `timeZone`, or file by it with `run`. |
| `compression` | sniffed | `'gzip'`, `'brotli'`, `'zstd'`, or `false` for none. |
| `parse` | — | `Omit<XmltvParseOptions, 'channels'>`: `timezones` for a document using named zones, `tolerateMissingId`. Not `channels`, since which channels are kept is what `channels` above says. |
| `order` | `'grouped'` | Whether the document groups each channel's programmes together — see below. |

Everything a site config takes is taken here too: `days`, `staleness`,
`concurrency`, `rateLimit`, `backoff`, `ky`, `connection`, `transform`,
`channelInfo`, and both `cacheChannels` and `conditionalGet`, which are **on by
default** here because a published guide is one file that changes at most daily.

**Compression is sniffed, not asked about.** `Content-Encoding` says what the
origin claimed rather than what the bytes are: `fetch` decodes gzip, `br` and
`zstd` before this ever sees them and leaves the header on, and does *not* decode
a coding it does not know — so its presence and its absence are equally
uninformative. A `.gz` name is no better, since servers serve `.gz` files as
`Content-Encoding: gzip` and hand over plain XML. A magic number is a fact.
Brotli has none, so a brotli document is the one that must be named — by
`compression: 'brotli'`, a `.br` url, or an `application/x-brotli` type — and
anything else unreadable is an error rather than a guess.

**If a document is not grouped by channel**, which the DTD allows and some
publishers do, it is noticed at the first channel that comes round again: the
rest is held to the end and nothing is lost, with a line in the log saying so.
`order: 'any'` starts held, for a source known to be ordered by time — no
warning, no second write, and the whole document in memory while it parses.

### From Schedules Direct

The one paid, curated source in this ecosystem — the US, Canada and the UK — and
the one whose model this package already had. It publishes an **md5 per
station-day**, so a run can ask what moved before asking for anything else:

```ts
import { defineSchedulesDirectSite } from 'epg-tools/grabber';

sites: [
  defineSchedulesDirectSite({
    site: 'schedulesdirect',
    username: process.env.SD_USERNAME!,
    password: process.env.SD_PASSWORD!,
    days: 14,
  }),
],
```

**A warm run is one request for the whole site.** One `POST /schedules/md5`
answers for every station-day owed — the service caps a request at 5,000
entries, which is one call for any realistic lineup — and every day whose hash
still matches is reported `unchanged` without being fetched. A real account of
145 channels over three days: 435 channel-days grabbed cold, then `0 fetched,
290 from cache, 145 unchanged` on the next run, the 145 from that one request
and the other 290 never asked about at all, because
[`staleness`](./configuration.md) only re-asks about today.

**No `lineup` takes every lineup on the account**, which the service already
lists, so the usual account with one needs nothing here. Name one — `lineup:
'GBR-1000014-DEFAULT'` — or several, to take only those. A lineup the account
does not have **fails the site** naming the ones it does — a stored list is
not used in its place. Nothing here adds one, because six adds a day with no
cheap way back is not a thing a grab should spend on your behalf. A lineup its
headend has **deleted** is warned about either way, since it keeps answering
with what it last had: with no `lineup` named it is left out of "every lineup
on the account", and named, it is still grabbed — a guide built from it thins
out rather than failing.

**The account's lineups are offered as lineups.** A `tv_grab_*` with the
[`lineups` capability](./tv-grab.md#channel-lineups) lists them one by one, named
as the reference grabber names them — `Astra FTA (Satellite National)`, `Local
Broadcast Listings (Antenna 10115)` — so a consumer picks the platform it
receives rather than "the Schedules Direct site", and two lineups both called
`Local Broadcast Listings` are told apart by where each is for. The type is the
reference's mapping too: `Antenna`, `DVB-T`, `DVB-C`, `DVB-S` and `QAM` are
`DTV`, `Cable` and `Satellite` are the `STB` most people watch them through,
`IPTV` is `IPTV`, and a transport nobody knows is a plain `List`. A station on
two lineups — which every account with an aerial and a dish has dozens of — keeps
the number it sits at on each.

It costs one call for the list of lineups, beside the ones the channel list
already makes, and nothing at all on a run that keeps its channel list: what the
account said is stored with the list it describes.

**A channel says its name, its callsign and its number**, in that order, as the
reference grabber writes them and as MythTV and tvheadend read them — the number
again as `<lcn>`, which says outright which of the three it is. The number is
whichever field the lineup gives: the one it shows, the `2.1` an American aerial
lineup already spells out, or the ATSC halves, the broadcast channel, the
frequency.

**A credit keeps the word the service used for it** where the DTD has none:
`Guest Star`, `Voice`, `Self` and `Judge` all have to be an `<actor>`, and
`Writer (Screenplay)` a `<writer>`, so each carries `credit="…"` beside the name
— `credit` and not `role`, since `<actor role="…">` is already the part they
play. Only where it says something the element does not: a `Host` is simply a
`<presenter>`.

**A lineup is downloaded only when it has moved.** `/status` carries each
lineup's `modified` stamp and the account check reads it anyway, so a run whose
lineups are all unchanged keeps the channel list it already had — 223 KiB and a
request saved for one lineup, and a second run measured at 221ms against 5,049.
A changed stamp, a different `lineup`, or an option that would build different
channels all fetch it again — once the list is asked for at all. The site keeps
its channel list a day by default (`cacheChannels: { maxAgeDays: 1 }`), and
while that is fresh neither the account nor its lineups are asked about, so a
changed `lineup` takes effect when the stored list is past its day, or at once
with `--refresh`.

**Days are UTC, and there is deliberately no `dayZone`** option as the other
adapters have. The service keys its md5s by `(stationID, UTC date)`; filing a
programme under any other day would store a hash against a day that never held
it, and the guide would quietly stop updating around midnight. The site says
`dayZone: 'utc'` instead, so a run on another [calendar](./configuration.md#which-day-is-today)
fetches the UTC days that cover its window — one more at one edge — and files
their programmes into its own days as it merges, leaving the cache keyed as the
service keys it.

**It writes everything the service sends.** Every rating board's opinion, the
whole call sheet in billing order, both descriptions, the programme's own
`<length>` as distinct from its slot, countries, star ratings, keywords,
subtitles and the service's own ids as [extensions](./xmltv.md). Narrowing is a
[serialize-time job](./configuration.md), not a grab-time one — one cache serves
every consumer, and a choice baked into it costs a refetch to undo:

```ts
profile: {
  keep: {
    // Two dozen boards rate a well-known film. Pick the one your viewers read.
    'programme/rating': (all) => all.filter((one) => one.extraAttributes?.country === 'GBR'),
    'programme/desc': 1,                 // the long one, which is written first
    'programme/credits/actor': 8,        // billing order, so the top eight
  },
},
```

`<rating system>` carries the **board's name**, not a country: tvheadend matches
that attribute against the `authority` of its own rating labels, so a country
there would match nothing. The country rides alongside as an extension, which is
what the rule above filters on.

**No programme artwork.** The service has plenty and the client can fetch it, but
its image host answers 403 without the account token — so an `<icon>` written
from it would load for nobody the guide is passed to, and the token cannot go in
the url: it expires in a day and a guide is a file people share. The reference
grabbers reach the same end, calling that endpoint not at all. Station logos are
unaffected and written as usual; those are public.

**What the service is still writing is waited for, briefly.** It answers `7100`
for a schedule it has queued for generation and `6001` for a programme, and
asking again immediately gets the same answer — so the run waits 10s, then 20s,
then 30s, and gives up. A schedule still queued after that is left to the next
run; a programme still queued is left out of its day, which is marked unfinished
and fetched again next run. `queuedWaits: []` skips the waiting and goes
straight to that.

**The token is kept in the cache between runs**, because the service rate-limits
authentication and a token is good for a day — one login a day rather than one a
run. It is a bearer credential in a directory on your disk, which is why
`persistToken: false` exists. The password is hashed once at startup and the
plaintext is never written anywhere; errors are scrubbed of both.

**When the service says it is offline, the site fails** with the reason, rather
than being refused call by call — its own instruction to clients, and it is
given at HTTP 200 with a token in hand, so nothing but the code says anything is
wrong. That is an answer rather than a source that did not give one, so a
stored channel list is [not used in its place](#keeping-a-fetched-list); the
run's other sites grab as usual.

#### Before there is a config

What lineup to name is a question about the account, so it is answered outside a
grab. One object, because the service rate-limits authentication and three
questions through one of these earn one token between them:

```ts
import { schedulesDirectAccount } from 'epg-tools/grabber';

const account = schedulesDirectAccount({
  username: process.env.SD_USERNAME!,
  password: process.env.SD_PASSWORD!,
});

for (const one of await account.lineups()) {
  console.log(one.lineup, one.name);       // GBR-1000014-DEFAULT Freeview
}

// What a region offers, which is a different question from what is on the account
const offered = await account.headends({ country: 'GBR', postalCode: 'W1A' });

// And what is in one, for writing a `channels` list by hand
const stations = await account.stations('GBR-1000014-DEFAULT');
```

`addLineup` and `removeLineup` are here too, and only here: adding is deliberate,
by name, and never something a grab does. The answer says how many of the day's
six changes are left.

### From a program that writes XMLTV

Anything that writes an XMLTV document to stdout is a source: a Python scraper
you already have, a WebGrab+Plus run, a `curl` through something odd, `cat
yesterday.xml`, or one of XMLTV's own `tv_grab_*` grabbers.

```ts
import { defineCommandSite } from 'epg-tools/grabber';

sites: [
  defineCommandSite({
    site: 'mine',
    command: 'python3',
    // The window, spelled the way this program wants to hear it.
    args: ({ days, span, startDay }) => ['scrape.py', '--from', startDay, '--for', String(span)],
    // One cheap run for the channel list, where a program offers one. Without
    // it the list comes out of the head of a normal run.
    channelsArgs: ['scrape.py', '--channels'],
  }),
],
```

It is [`defineXmltvSite`](#a-published-guide-as-a-source)'s document reading over
a child's stdout, so everything that adapter does with a document this does too —
streaming, splitting by channel-day, `dayZone`, `order`, and sniffing a
compressed one, which means a program writing a `.xml.gz` works for the same
reason a server serving one does.

**Nothing is passed for you.** `--days` and `--offset` are a convention that half
the programs anyone points this at spell differently, and guessing would be a
silently wrong window. `args` may be a function, and is given `days` (the days
wanted, **not necessarily contiguous** — a day fresh in the cache is left out),
`span` (how long a stretch reaches from the first to the last, which is what a
`--days`-style option means), `startDay`, and `offset` from today — the
program's today, which is the process's local date, since it inherits `TZ`
and counts its own `--offset` from there. And `timeZone` and `dayZone`, for a
program that takes a zone of its own.

**The exit code decides whether the document finished.** A child's stdout ends
*cleanly* when the process dies, and a Perl grabber that fails a fetch part way
`die`s — XMLTV's own `Get_nice.pm` does — so `end()` never runs and stdout holds
a truncated, unclosed document that nothing in the bytes marks as such. A
non-zero exit therefore **fails the channel-days the program never reached**,
rather than letting them be cached as "nothing on". `okExitCodes: [1]` is for a
program that reports partial success that way.

Everything it writes to stderr is reported as it arrives, and its last lines
ride on the failure — so a run without `--quiet` on a chatty program is a noisy
log. It runs **without a shell**; `shell: true` exists and is worth leaving off,
since a command line built from anything the config did not write is an
injection with extra steps. `timeoutMs` and the run's own signal both end it
with `SIGTERM`, then `SIGKILL`.

#### An XMLTV grabber

`tv_grab_fi`, `tv_grab_uk_freeview` and the handful of others still working
answer an interface this package also implements — `epg init-grabber` writes a
`tv_grab_*` for a config of your own — so the arguments can be filled in:

```ts
import { defineTvGrabCommandSite } from 'epg-tools/grabber';

sites: [
  defineTvGrabCommandSite({
    site: 'fi.tv_grab',
    command: 'tv_grab_fi',
    configFile: 'fi.conf',
  }),
],
```

That is the whole of it. **It asks the program what it supports** — once, kept in
the site's own state beside a fingerprint of the command — because the answer
decides what may be passed: `--days`, `--offset`, `--config-file` and `--quiet`
are `baseline`, `--cache` is `cache`, and **`--list-channels` is `apiconfig`**. A
grabber without `apiconfig` has its channel list read out of the head of a normal
run instead. `capabilities: [...]` says it yourself and skips the asking — save
for `preferredmethod`, which is a question only the program can answer and so is
still asked where you name it; `extraArgs` adds anything else it takes.

**`preferredmethod` decides how often it runs.** A grabber answering `allatonce`
"downloads data in a single chunk and filters out the requested days", so it is
asked once for the whole stretch; one that does not advertise the capability is
assumed to cost what it fetches, so a window with a fresh day in the middle is
two runs of a day each rather than one of three — unless it has no `baseline`
either, since without `--days` and `--offset` there is no way to ask for one
stretch rather than another. Each run is then read for its own days alone, so a
grabber that writes the whole fortnight whatever it was asked for does not have
the same day written twice. `--description` is asked too,
and said once a run — which grabber answered is worth a line of a verbose log.

What it does **not** do is configure anything. The `.conf` file is yours to
write, or the grabber's own `--configure` to write: there are three dialects of
it among six working grabbers, and nobody has automated that walk in twenty
years.

## A weekly timetable as a source

A loop channel, a barker, a local station that prints its week and publishes no
guide: their listings are a timetable to read off, not data to fetch. Say what is
on when, and each day asked for is written from it:

```ts
import { defineGridSite } from 'epg-tools/grabber';

sites: [
  defineGridSite({
    site: 'loop',
    channels: [{ siteId: 'promo', xmltvId: 'Promo.sk', name: 'Promo' }],
    grid: ({ weekday }) =>
      weekday <= 5
        ? [
            { at: '06:00', minutes: 960, title: 'Weekday loop' },
            { at: '22:00', minutes: 480, title: 'Night loop', rerun: true },
          ]
        : [{ at: '08:00', minutes: 960, title: 'Weekend loop', desc: 'Highlights of the week.' }],
  }),
],
```

`grid` is asked once for each channel-day, with the `channel`, the `day` as
`YYYY-MM-DD` — for a holiday or a one-off — its `weekday` as ISO counts it, `1`
for Monday through `7` for Sunday, the run's `signal`, and the `payload` of [a
`request`](#a-timetable-the-site-publishes). It answers with slots in any order,
or a promise of them for a timetable read from a file. A slot is
`at`, `minutes` and `title`, with a `desc`, and `premiere` and `rerun` for
`<premiere/>` and `<previously-shown/>`.

`at` is a time of day as [a parse's `at`](#times-of-day) reads one: on the site's
`dayZone` clock, the run's unless it names another, and past `23:59`, up to
`47:59`, for a night that runs on — `25:30` on Friday is half past one on
Saturday morning. `minutes` are of time, not of the wall clock, so a slot running
through the night the clocks change ends an hour earlier or later by them; a slot
runs a day at most. One at a time the clock skips, the night it goes forward, is
left out and noted: read as the hour after, it would start with that hour's own
slot, and the guide would make one programme of the two.

**A slot is filed under the day it starts**, as the published-guide adapters file
a programme: Friday's `25:30` is Saturday's. So the grid is asked about the day
before the window's first as well, for what it wrote past that midnight. A grid
with nothing to say about it, one that throws for a date outside the timetable it
keeps, has nothing there, and the day after is noted as maybe short of its first
hours — as it is after a day of the window the grid failed for. What is wrong
with a slot written past midnight is said by the day that files it, and not at
all where that day is not written. A slot that began the evening before the
window and is still on as it begins is in the guide once an earlier run has
cached that evening, as [with any
source](./configuration.md#across-the-day-boundary).

**What cannot be placed is left out and said**, once a pass however many
channel-days the grid gives it for: a slot with no title, an `at` that is no time
of day or starts after the next day, `minutes` that are not a number, or a length
that is none or more than a day. A `desc` that is not text, or a `premiere` or
`rerun` that is not `true` or `false`, is left off its slot and said; a blank
`desc`, or a `null` one of those three, is none. A channel-day the grid throws
for, or answers with something other than a list, fails alone — `FAILED [loop]
one.sk 2026-09-07: …`, as a channel-day whose `parseDay` throws — and the rest are
written.

Nothing is requested but what [a `request`](#a-timetable-the-site-publishes) asks
for, and every run writes its whole window afresh — a cache write a channel-day,
and a request a run — so an edited timetable shows on the next run rather than
as the days cached before go stale. The default that does it,
`staleness: { maxAgeDays: -Infinity, emptyMaxAgeDays: -Infinity }`, counts every
entry as stale however lately it was written. A `staleness` of the site's own
replaces it rather than adding to it, so `{ maxAgeDays: 1 }` alone is a cache
again.

### A timetable the site publishes

A station that puts its week on a page has a timetable to fetch, and it is
fetched as a basic site fetches: a `request`, whose answer every `grid` call is
handed as its `payload`, as [`parseDay`](#requests-and-parsing) is.

```ts
defineGridSite({
  site: 'tvr.sk',
  channels: [{ siteId: 'tvr', xmltvId: 'TVR.sk' }],
  ky: { prefix: 'https://www.tvr.sk' },
  async request({ http }) {
    // Whatever shape suits the grid: here, each weekday's slots.
    return parseWeek(await http.get('program').text());
  },
  grid: ({ weekday, payload }) => payload[weekday] ?? [],
});
```

It is called once a pass, before the grid is asked about anything, with what a
`'both'`-batched request is given — every stale channel-day, `http`, `paced`,
`state`, `remember` — and `payload` is typed from what it returns, as long as
`request` is written above `grid`, as a basic site's is above its `parseDay`:
TypeScript reads the options in order. Its calls through `http` are the site's:
paced by its `concurrency` and `rateLimit`, held by a `429`, sent with its
headers, proxy and retry, and counted in `site:done` as `'request'` unless
`requestLabel` names them — and a `paced` call without a label as `'paced'`, as a
basic request's is. A channel with a page of its own is a `Promise.all` over
`channels` inside it, which the site's queue paces.

Its types, written out, are `defineGridSite<TRaw, TData>` — what `request`
returns first, as on `defineSiteConfig` — and `defineGridSite<TData>` for a grid
without one, as on every other adapter. A `TRaw` named with no `request` to give
it is refused rather than typing a `payload` that never comes.

It failing fails every channel-day of the pass, as a request fails what it
covered, and leaves what is cached as it was: a site that is down for a night
leaves the guide its last good week rather than a gap. And since every run writes
its window afresh, it is one request a run; a timetable worth keeping between
runs is [`remember`](#a-programmes-details-asked-once)ed inside it, with an
`until` that lets a changed one through.

## Sites that answer in one pass

Some sources publish the lot in one document — a `xmltv.xml.gz`, a dump behind
one endpoint. Batching says how much of the grid one request covers, and for
these the answer is "all of it", which `request` cannot express: `parseDay` is
only called once the request has returned, so the whole window would have to be
in memory before the first entry could be written.

Such a site defines `stream` **instead of** `request` and `parseDay`, and says
what it found as it goes:

```ts
const published = defineStreamSiteConfig({
  site: 'published.example',
  channels: [/* … */],
  async *stream({ channelDays, http, log }) {
    const byChannel = new Map(channelDays.map(({ channel, day }) => [`${channel.siteId}|${day}`, channel]));
    const response = await http.get('guide.xml');

    for await (const { channel, day, programmes } of splitByChannelDay(response, log)) {
      const known = byChannel.get(`${channel}|${day}`);

      if (known) {
        yield { channel: known, day, programmes };
      }
    }
  },
});
```

It is called **once per run**, with every stale channel-day of the site in
`channelDays` — the same context a `'both'`-batched request gets, which includes
the [`log` and `warn`](#saying-something) a pass through a document has plenty of
use for: a warning from the parser, a channel the list did not mention. Nothing
waits for the pass to finish before the first
channel-day it yields is written, and the writing holds the split back rather
than the other way round, so memory stays flat however large the document is.

What the grab does with each channel-day:

| the channel-day is | what happens |
|---|---|
| one it **asked** for | written, counted and logged, exactly as a parsed one is |
| one it did **not** ask for — already fresh, or a channel nobody asked about | ignored, and counted in one line at the end |
| yielded **again** | added to what the earlier emission wrote, so a document that is not grouped by channel costs a second write rather than the programmes it already reported — unless it has been yielded with an `error`, which nothing after it undoes |
| yielded as `{ channel, day, unchanged: true }` | left exactly as it is — see [asking only when it is worth it](#asking-only-when-it-is-worth-it). Counted in `unchanged`; a channel-day with nothing cached cannot be kept and is reported as a failure |
| yielded as `{ channel, day, error }` | failed alone, as a channel-day whose `parseDay` throws: an `entry:failed` with that error, counted in `failed`, and what is cached for it left as it was. The rest of the pass goes on. After it was said to be unchanged it is kept no longer; after it was written it is failed all the same, though what was written stays — as it does when a stream throws after writing it |
| **never** yielded, after a clean end | written **empty** — the source went through its whole answer and had nothing to say, which is what `parseDay` returning `[]` means too |

That last row is the one to design around: **a stream that cannot finish must
throw.** Ending quietly is read as "that was the whole answer", so a download cut
off half way would cache "nothing on" for every channel-day it never reached.
Throwing fails exactly those and writes nothing — which, for anything built on
Node streams, means being careful that a broken pipe surfaces as a rejection
rather than as an end of iteration. One channel-day the pass cannot have, where
the rest can be had, is yielded with its `error` rather than thrown for: a throw
fails every channel-day not yet yielded, and reports the whole pass as failed.

### A pass paces its own requests

`concurrency`, `rateLimit` and `backoff` pace **requests**, and a pass is one
task of the run rather than one request: it holds no turn of the queue, and
each call it makes through `http` waits for its own, as [a parse's
does](#a-parse-that-needs-another-request):

```ts
async *stream({ channelDays, http }) {
  for (const batch of batches(channelDays)) {
    const airings = await http.post('schedules', { json: batch }).json<Airing[]>();

    yield* mapped(airings);
  }
}
```

A fetch that does not go through `http` is paced only inside `paced`, the same
helper a parse has. `defineXmltvSite` sends its document fetch through it, so
that request is spaced
against a channel list fetched before it in the same run — save in a [worker
thread](./configuration.md#sites-in-threads-of-their-own), where a list settled
before the grab went through a queue on the main thread rather than the
thread's own.

Only the fetch belongs inside `paced`, not the work its answer feeds: a slot is
one request to the source, and holding one for the length of a pass would be
holding it for the length of the run. A pass's calls are counted in
`site:done`'s `requestsBy` under the label each gives — as a parse's are — and
the rest under the site's `requestLabel`, `stream` unless it gives one. A stream has no planned requests, so its fetches are what that
names: `requestLabel: 'document'` on a [published guide](#a-published-guide-as-a-source)
names the one fetch of its document.

Everything else about a site is the same: `channels`, `cacheChannels`,
`concurrency`, `rateLimit`, `backoff`, `ky`, `connection`, `staleness`,
`transform`, `channelInfo` and `state` all mean what they mean anywhere else,
and caching stays per channel-day, so a run still only asks about what is
missing or stale. A site cannot do both — `stream` is what makes it this shape.

## HTTP settings and proxies

Everything that shapes a request belongs to the site, not the run: each site
gets its **own** `ky` instance built from its `ky` options, its own request
queue (`concurrency`, `rateLimit`), and its own `days`, `staleness` and
`batching`. Nothing is shared, so sites with different rate limits,
credentials or hosts coexist in one process — you do not need a process per
site to keep their settings apart, and since the config is TypeScript, per-site
environment variables are just code:

```ts
ky: { prefix: 'https://api.a.example.tv', headers: { 'x-api-key': process.env.A_KEY! } },
```

That instance is what `request` receives as `http`, and the run's abort signal
is baked into it — anything asked for through it is abortable whether or not a
site remembered to pass the signal on.

A client the project already has is accepted in place of the options, and
extended rather than replaced — its hooks, its retry policy and its `prefix`
all survive, and what the site needs on top is added to them:

```ts
import ky from 'ky';

const authenticated = ky.create({ prefix: 'https://api.a.example.tv', hooks: { … } });

const a = defineSiteConfig({ site: 'a.example.tv', ky: authenticated /* … */ });
```

### A proxy, or TLS, for one site

Neither can be set per request, because both belong to the *connection*. That
is what `connection` is for:

```ts
const behindProxy = defineSiteConfig({
  site: 'a.example.tv',
  ky: { prefix: 'https://api.a.example.tv' },
  connection: {
    proxy: 'http://user:pass@proxy.local:3128',
    // or `true`, to read HTTP_PROXY, HTTPS_PROXY and NO_PROXY — for this site
    // only, and only because it asked. Nothing here reads them unasked.
  },
  // …
});
```

Only that site is tunnelled; the others go out directly.

**It needs `undici` installed, at the version your Node bundles.** It is an
optional peer dependency of this package, and the pin is not optional:

```sh
npm install undici@$(node -p process.versions.undici)
```

Node's `fetch` runs on a copy of undici built into Node, and a dispatcher from a
different **major** cannot drive it — every request fails with
`TypeError: fetch failed`, caused by `invalid onRequestStart method`, which says
nothing about versions to anyone who has not met it before. So the version is
checked when the dispatcher is built, and a mismatch is refused with a message
naming both versions and the command above. A different minor or patch is fine;
the interface changes at the major.

Two related things, for completeness:

- `ky: { dispatcher }` still works, and still takes precedence over anything
  `connection` would build. Use it for a dispatcher of your own —
  `connection` is the shorthand for the two cases everyone meets, and it exists
  because `dispatcher` only typechecks where `RequestInit` comes from Node's
  types: with the DOM lib in scope, DOM's `RequestInit` shadows it and has never
  heard of `dispatcher`, which is why configs ended up writing
  `ky: { fetch: (input, init) => fetch(input, { ...init, dispatcher } as RequestInit) }`.
- **Keep the global `fetch`.** Pairing ky with undici's *own* `fetch` export
  does not work: ky hands it a global `Request`, which it rejects with
  `Failed to parse URL from [object Request]`.

Node 24 also understands `NODE_USE_ENV_PROXY=1` with `HTTP_PROXY`/`HTTPS_PROXY`
/`NO_PROXY`, and needs no package at all — but it applies to the whole process,
every site or none.

### A source whose TLS is older than Node

The same seam answers the other common cliff: a site that fails the handshake
outright, before any of this gets a chance to parse anything.

```
ERR_SSL_DH_KEY_TOO_SMALL
```

That is OpenSSL 3 refusing a server, not a bug in the site or in this package.
Its default security level is 2, which requires a 2048-bit key exchange; a
server still offering a 1024-bit Diffie-Hellman group — `tvprogram.cz` is a
real example, TLS 1.2 with `DHE-RSA-AES256-GCM-SHA384` and a 1024-bit group —
is refused before a byte of HTTP is sent. `fetch` has no way to say "that is
fine for this one host", because the TLS options live on the connection rather
than on the request — and `connection.tls` is where that connection is made:

```ts
const oldTls = defineSiteConfig({
  site: 'tvprogram.cz',
  ky: { prefix: 'https://www.tvprogram.cz' },
  // Only this site's connections; everything else keeps Node's defaults.
  connection: { tls: { ciphers: 'DEFAULT:@SECLEVEL=0' } },
  // …
});
```

These are `tls.connect` options, and through a proxy they are for the
connection to the **source**, inside the tunnel, rather than to the proxy.
Installing `undici` is the same requirement as above.

Two things that look like the fix and are not:

- **`rejectUnauthorized: false` does nothing here.** It turns off certificate
  *verification*, and this is not a trust problem — the certificate is a
  perfectly good Let's Encrypt one. The handshake fails over the key exchange,
  which happens whether or not anyone is checking the certificate.
- **`@SECLEVEL=1` is not enough**, though it is the gentler-looking option: it
  swaps `ERR_SSL_DH_KEY_TOO_SMALL` for `ERR_SSL_WRONG_SIGNATURE_TYPE`. Level 0
  is what gets through, and it is per site.

What it costs is worth saying plainly: that site's connections drop to
pre-2015 cryptography, and a guide is not worth pretending otherwise about. It
is a listings site serving public television schedules over a connection
somebody could in principle tamper with — judge it as that, rather than as a
flag that makes a red message go away. Everything else in the run is unaffected,
which is the whole reason this belongs on a site and not on the process.

## Rate limits and backoff

`concurrency` says how many requests a site may have in flight — and, with
that, how many responses it holds while parsing them; `rateLimit` says how
often it may send them, in the terms the source itself states:

```ts
rateLimit: { requests: 20, perMs: 60_000 },   // 20 a minute
rateLimit: { requests: 1, perMs: 250 },       // or plain spacing: one a quarter second
```

A call through the site's `http` is in flight until it is answered: its body
is read outside its slot, so a large one downloads beside the next call, and
its time is not in `requestMs`. A download big enough to count belongs in
[`paced`](#a-parse-that-needs-another-request), whose turn covers whatever runs
inside it — which is how the XMLTV adapter fetches its document.

The window **slides** (`strict: false` for the cheaper fixed one). That matters
more than it sounds: a fixed window lets the full allowance go out at the end of
one window and again at the start of the next — up to twice the rate over the
interval the source is actually counting, which is how a config that looks
compliant still earns a `429`. At one request per window the two are the same
thing, so it costs nothing to leave on.

And when one arrives anyway, the whole site stops:

```ts
backoff: { statuses: [429, 503], fallbackMs: 5_000, maxMs: 60_000, adapt: true },  // the defaults
```

A `429` is news about the site, not about the one request that got it — every
other request queued behind it is just as unwelcome. So the site's request queue
is **paused** for as long as `Retry-After` asks (delta-seconds or an HTTP date,
capped by `maxMs`, `fallbackMs` when the header says nothing), and then resumes
**with its tasks intact**: nothing is dropped, nothing is refetched, the channel
days waiting their turn simply wait a little longer. Requests already in flight
are left alone, and `ky`'s own per-request retry then does its usual job on top.
Each hold is a `pacing:held`, its `ms` what it was given and its `retryAfterMs`
what the source asked for — so a hold `maxMs` cut short says so. A response
told off while a hold is running, that asks for longer than is left, makes the
hold longer, and is a `pacing:held` too, marked `lengthened` — and
[`--explain held`](./configuration.md#what-a-run-said-explained) reads them
back with the pace that earned them.

`adapt` also halves the site's `concurrency` on a slow-down and gives it back
one clean response at a time, ten in a row per step — a retreat that is quicker
than the recovery. At the default concurrency of 1 there is nothing to halve, so
it only does anything for a site configured to run several requests at once.

A cancelled run reaches all of this: what is in flight aborts through the client
it went out on, what is queued is dropped, and a rate-limit hold is abandoned
rather than waited out. A site's own code is the one part that has to help — the
`signal` on both contexts is there to be passed to whatever it waits on.

All of it applies to **every** call a site makes through its `http`, wherever
it is made, and to every [`paced`](#a-parse-that-needs-another-request) turn:
the planned requests' calls, the fetch of a channel list that has to be
fetched, when a grab or a build fetches it ([with two
exceptions](#a-channel-list-that-has-to-be-fetched)), and a follow-up request a
parse makes. A queue task is one call and nothing more — a request's own code,
parsing and writing hold no slot, and nor does a channel list that sends
nothing — which is what lets a request or a parse make calls of its own. A
fetch made without `http` — a client of the site's own, plain `fetch` — is
paced only inside `paced`.
Pass `backoff: false` to leave the whole business to `ky`.

Both are per site, like everything else here: one source's rate limit never
paces another's, and one source's `429` never stops another's queue.

---

[← README](../README.md) · [Configuration & CLI](./configuration.md) · [XMLTV parser](./xmltv.md) · [XMLTV grabber](./tv-grab.md) · [Programmatic API](./api.md)
