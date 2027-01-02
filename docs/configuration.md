# Configuration and CLI

The config file describes the whole build: which sites to grab, how many days,
where the guide goes, and how the pieces are cached and merged. Everything on
this page is about the run as a whole — what one *site* looks like is
[Site configuration](./site-config.md).

- [The config file](#the-config-file)
- [`EpgConfig` reference](#epgconfig-reference)
- [Cache reference](#cache-reference)
- [CLI reference](#cli-reference)
- [Cancelling a run](#cancelling-a-run)
- [Compressing the guide](#compressing-the-guide)
- [How caching works](#how-caching-works)
- [Merge strategies](#merge-strategies)

## The config file

`epg` looks for `epg.config.ts`, `epg.config.js` or `epg.config.mjs` in the
working directory, or wherever `--config` points. The file must **default
export** either an `EpgConfig` or a `defineConfig` factory.

```ts
import { defineConfig, defineSiteConfig } from 'epg-tools';

const example = defineSiteConfig({ /* … see Site configuration … */ });

export default defineConfig({
  sites: [example],   // order = priority when several sites cover the same channel
  days: 14,
  output: 'public/epg.xml',
  cache: { dir: '.epg-cache' },
});
```

Node 22.18 or newer — 23.6 or newer on the 23 line — loads `epg.config.ts`
directly via native type stripping, which is on by default there. On an earlier
Node 22, use `epg.config.js` / `epg.config.mjs`, or compile the TS file first.

The factory form takes a context and is how a config gets answers it cannot
hardcode — a username, a password, a region. See
[Asking for more than channels](./tv-grab.md#asking-for-more-than-channels).

### A config in a TypeScript project

A config that is one file needs nothing more than the above. One that imports
from the rest of a project — your sites, your constants — meets the one real
trap, and it is worth knowing before it happens:

```
Cannot find module /app/src/sites/a.js imported from /app/src/epg.config.ts
```

Type stripping strips types. It does not resolve modules the way `tsc` does, so
the `./sites/a.js` a TypeScript project is *supposed* to write — the specifier
that points at what the build will emit — points at a file that does not exist
yet. Three ways out, and the first is the one to reach for:

**Write the real extension, and let `tsc` rewrite it.** Since TypeScript 5.7
that is a supported pair of options rather than a hack:

```jsonc
// tsconfig.json
{
  "compilerOptions": {
    "allowImportingTsExtensions": true,
    "rewriteRelativeImportExtensions": true,  // ./sites/a.ts → ./sites/a.js on the way out
    "erasableSyntaxOnly": true                // see below
  }
}
```

```ts
import { a } from './sites/a.ts';   // runs under `epg -c epg.config.ts`, builds to `.js`
```

Nothing to install, no flag to remember, and the same file serves the CLI and
the build.

**Or point the CLI at the built config** — `epg grab -c dist/epg.config.js` —
which asks nothing of the config at all, as long as the build has run. Fine for
a container, awkward in development, where `epg` then needs a build first.

**Or load the TypeScript yourself**, with [tsx](https://tsx.is):
`NODE_OPTIONS='--import tsx' epg grab -c epg.config.ts`. It resolves `.js` to
`.ts` the way `tsc` does, so nothing in the project has to change — at the cost
of a dependency and of a flag everyone has to remember.

**The other half of the trap is syntax.** Type stripping erases types; it does
not *transform* code, so a config that reaches anything built from `enum`,
`namespace` or a constructor's parameter properties fails with:

```
TypeScript enum is not supported in strip-only mode
```

`erasableSyntaxOnly: true` is what turns that into a build error with a line
number instead of a surprise at run time. Node's
`--experimental-transform-types` handles the syntax half, but not the
resolution half above — a `.js` specifier still does not find a `.ts` file —
so it solves half a problem, and only before Node 26, which no longer has the
flag.

## `EpgConfig` reference

| field | type | default | what it is |
|---|---|---|---|
| `sites` | `AnySiteConfig[]` | **required** | The sites to grab, in priority order — the first covering a channel wins on conflicts. |
| `output` | `string` | **required** | Where the guide is written: a path, replaced atomically once complete, or a Unix socket to stream it into. |
| `compress` | `'gzip' \| 'brotli' \| 'zstd' \| false \| { format, level? }` | what the output's name says | Compress the guide — see [Compressing the guide](#compressing-the-guide). A `.gz`, `.br` or `.zst` output already asks for it; this is for a socket, for a plain document under a compressed-sounding name, or for choosing a level. |
| `days` | `number` | `7` | How many days to grab and include in the guide. A site may override it. |
| `timeZone` | `string` | the process's zone — `TZ`, UTC where unset | Whose calendar says which day is today, as an IANA name like `'Europe/Bratislava'` — see [which day is today](#which-day-is-today). `--timezone` overrides it. |
| `cache` | `EpgCacheConfig` | see [below](#cache-reference) | Where and how cached days are kept. |
| `siteConcurrency` | `number` | all sites at once | How many sites grab in parallel. Lower it when many sites would otherwise open too many connections at once. |
| `localConcurrency` | `number` | `16` | How much cache work and parsing runs at once **across every site** — see [How caching works](#how-caching-works) — and, on the way back out, how many channel-days a merge [reads ahead of the writer](#across-the-day-boundary). Bounds open files rather than pacing any source; a parse waiting on a request of its own does not count against it. |
| `threads` | `boolean \| number` | `false` | Run the sites in worker threads, so one site's parsing cannot hold up another's: `true` for one thread per core, a number for at most that many — see [Sites in threads of their own](#sites-in-threads-of-their-own). `--threads[=n]` / `--no-threads` override it. |
| `merge` | `MergeOptions` | `{ cover: 'all', channelStrategy: 'merge-programmes', programmeStrategy: 'merge', fillStop: true, clipOverlaps: true, dropContainers: true }` | Who grabs a channel several sites offer (`cover`) and how the ones that did are combined, what counts as the same broadcast (`match`), and how the programmes are [cleaned up](#cleaning-up-the-output) on the way out — see [Merge strategies](#merge-strategies). |
| `derived` | `DerivedChannel[] \| (context) => DerivedChannel[] \| Promise<DerivedChannel[]>` | none | Channels that are other channels shifted — a `+1` and its like, costing no requests. A function is asked per run, with the channels there turned out to be. See [Derived channels](#derived-channels). |
| `channels` | `readonly string[]` | all of them | Keep only these channels, by `xmltvId` — see [keeping only some channels](#keeping-only-some-channels). `--channels` overrides it. |
| `meta` | `XmltvDocumentMeta \| (context) => XmltvDocumentMeta \| Promise<XmltvDocumentMeta>` | — | Attributes for the root `<tv>` element. A function is asked per run, with the channels there turned out to be — see [below](#root-tv-attributes). |
| `indent` | `string \| number` | omitted — compact | Pretty-print the guide with this indentation, mirroring `JSON.stringify`: a number of spaces or a string like `'\t'`. |
| `extensions` | `boolean \| string[] \| ExtensionFilter` | `true` — all of them | Which provider extensions the guide carries — see [Provider extensions](#provider-extensions). `false` leaves every one out, which is what makes the guide valid against the DTD. |
| `profile` | `'tvheadend' \| 'jellyfin' \| OutputProfile` | none | Shape the guide for the consumer that reads it — see [Output profiles](#output-profiles). Applies on the way out, so switching it refetches nothing. |
| `baseUrl` | `string \| URL` | none | Resolve every relative `<icon src>`, `<image>` and `<url>` the guide writes against this. See [serving the guide](#serving-the-guide). |
| `serve` | `{ port?, host?, path?, health?, compress?, cors?, baseUrl?, grab?, server? }` | `8080`, `127.0.0.1`, `/guide.xml`, `/health`, `gzip`, off, none, no grab, a server of its own | Where `epg serve` listens and what it serves — see [serving the guide](#serving-the-guide). `health` is where it answers [a health check](#is-it-healthy), or `false` for nowhere; `grab` is [a schedule to grab on](#grabbing-on-a-schedule); `server` hands it [a server of yours](#on-a-server-of-your-own) to listen on. |
| `allowMissing` | `number \| string` | none — anything missing fails | How much of the guide may be missing and the run still exit **0**: a number of channel-days, or a share like `'5%'` — see [allowing some of the guide to be missing](#allowing-some-of-the-guide-to-be-missing). |
| `reporter` | `'text' \| 'json' \| 'progress'` or a factory | `'progress'` | How a run reports what it is doing — see [how much it says](#how-much-it-says). `--reporter` overrides it among the names. |
| `events` | an `EventEmitter` | none | An emitter of your own, told everything, **whatever `--reporter` says** — a readiness ping, a reload, a metric. Type it with `EpgEventMap` and each listener's argument is the event it asked for. See [an emitter, and several sinks at once](./api.md#an-emitter-and-several-sinks-at-once). |

### Root `<tv>` attributes

`meta` fills in the root element's attributes — who produced the guide and
where it came from. Every field is optional.

```ts
export default defineConfig({
  sites: [example],
  output: 'public/epg.xml',
  meta: {
    generatorInfoName: 'epg-tools',
    generatorInfoUrl: 'https://github.com/Ruby184/epg-tools',
    sourceInfoName: 'Example TV',
    sourceInfoUrl: 'https://example.tv',
    sourceDataUrl: 'https://api.example.tv/epg',
    // date: XmltvDate.parse('20260717000000 +0200'),
  },
});
```

| field | XMLTV attribute |
|---|---|
| `date` | `date` — the guide's generation time (an `XmltvDate`, see [Dates](./xmltv.md#dates)) |
| `sourceInfoName` / `sourceInfoUrl` | `source-info-name` / `source-info-url` |
| `sourceDataUrl` | `source-data-url` |
| `generatorInfoName` / `generatorInfoUrl` | `generator-info-name` / `generator-info-url` |

Non-DTD attributes go in `extraAttributes` and are emitted verbatim.

`meta` may also be a **function**, asked the same question [`derived`](#derived-channels)
is and given the same context — the channels the sites resolved to, as `cover`
leaves them, this run's `now` and `timeZone`, and `log`/`warn`. It is for what
cannot be written down ahead of a run that decides it:

```ts
export default defineConfig({
  sites: [example],
  output: 'public/epg.xml',
  meta: ({ channels, now }) => ({
    generatorInfoName: 'epg-tools',
    sourceInfoName: `Example TV — ${String(channels.length)} channels`,
    date: XmltvDate.from(now),
  }),
});
```

Under `epg serve` it is asked once per snapshot rather than once per request —
when the server reads the cache again, which is at most once a second however
many polls arrive — so it follows a lineup that changes without costing a poll
anything.

The ETag covers `meta` **as written, not as answered**: a changed
`source-info-name` moves every validator, and so does changing the body of the
function, but a function that answers differently for reasons of its own does
not. That is deliberate — `date` is the generation time by definition, and a
validator that moved with it would turn every poll into a full merge. A `meta`
that follows the lineup still moves the tag, because the lineup does.

## Cache reference

| field | type | default | what it is |
|---|---|---|---|
| `dir` | `string` | `.epg-cache` in the working directory | Cache root. **Make it absolute** if the config is also used by a [grabber](./tv-grab.md), which runs from wherever it is called. |
| `driver` | `'ndjson' \| 'xmltv' \| 'sqlite' \| 'memory' \| CacheDriverFactory` | `'ndjson'` | Where and how cached days are kept. Both names are **one file** per channel-day under `dir`, its own meta included. `ndjson` writes `<day>.ndjson`: a meta line (`grabbedAt`, `programmeCount`, and the two versions [an entry records about itself](./api.md#what-an-entry-says-about-itself)), then one JSON programme per line, with dates in XMLTV form (`20260807203000 +0200`) so the offset the source wrote them in and how precise it was both survive. `xmltv` writes `<day>.xml`, one small indented document — its root element carrying `date` as XMLTV means it, and its meta in a [processing instruction](./xmltv.md#processing-instructions) rather than in an attribute no DTD defines. Whether an entry then validates is down to the listing in it: a cache keeps whatever the site produced, [provider extensions](#provider-extensions) included, and the merge reads them back — so leaving them out is a decision for the guide, not for the cache. Pick it when something other than this package reads the cache. A driver reads **its own** entries only, so switching means starting the cache again. `sqlite` keeps the whole cache in one `cache.sqlite` under `dir` instead of a file per channel-day — worth it at thousands of channels, where a directory tree is tens of thousands of inodes to walk and back up; it needs Node 24 (or 22.5 with `--experimental-sqlite`), and is [loaded only when named](./api.md#epg-toolscachesqlite). `memory` keeps entries only as long as the process, which is enough for a `build` or a `tv_grab_*` program — whose grab and merge share one cache, though it never has [the day before the window](#across-the-day-boundary) — and nothing for two commands, since `epg grab` and then `epg merge` would find the second one empty. Or pass a function returning a [driver of your own](./api.md#a-driver-of-your-own) — `({ dir, signal }) => driver`, or a [builder](./api.md#epg-toolscache) that takes your options and returns one — which is how a cache ends up in a database, a bucket, or nowhere at all. It may await, so opening a connection belongs there. |
| `staleness` | `Partial<StalenessPolicy>` | `{ refetchAll: false, alwaysRefetchDays: 1, maxAgeDays: 7, emptyMaxAgeDays: 1 }` | When a cached day is refetched. `refetchAll` is what `--refresh` sets: every day in the window is fetched whatever the cache holds, and it reaches days behind today, which `alwaysRefetchDays` never does. `alwaysRefetchDays: 1` means today only, `2` today and tomorrow, `0` never force-refetch. `maxAgeDays` busts anything grabbed longer ago than that, and `emptyMaxAgeDays` does the same for an entry that came back with **no programmes** — a source that was briefly broken is asked again the next day instead of leaving a hole for a week, while a channel that genuinely has nothing on costs one request a day rather than one per run. `0` refetches an empty day on any later run; a value as large as `maxAgeDays` turns the distinction off. |
| `prune` | `boolean` | `true` | Remove cached days older than yesterday after a grab. Yesterday stays for [what is still on as today begins](#across-the-day-boundary). |
| `invalidate` | `(meta, key) => boolean` | — | One more reason a cached entry is void. The stored shape is [already checked](./api.md#what-an-entry-says-about-itself), so this is for what that cannot describe: a release whose *grabbing* changed rather than its storing, a site whose channel ids were renamed, a cache to be emptied gradually. Return `true` and the entry goes, so the day reads as never grabbed. |

## CLI reference

```sh
epg build            # grab stale/missing days, then write the merged guide
epg grab             # grab only
epg merge            # write the guide from cache only
epg serve            # hold the guide behind HTTP for a consumer that polls
epg try example.tv one.example.tv   # one channel-day, with the working shown
epg validate         # read the guide and report what is wrong with it
epg channels --against playlist.m3u  # which wanted channels will get no guide
epg filter guide.xml --channels my-60.m3u -o small.xml  # subset a guide you have
epg cache stats      # how much is cached, per site
epg cache show example.tv   # what is cached for a site, as XMLTV
epg cache prune      # drop cached days older than yesterday
epg init-grabber tv_grab_sk_example   # write an XMLTV grabber for this config
epg build -d 14 -o public/epg.xml
epg build --offset 1 # start the window tomorrow instead of today
epg build -o /home/hts/.hts/tvheadend/epggrab/xmltv.sock  # write into a socket
```

`build` is the default when no command is given.

| option | meaning |
|---|---|
| `-c, --config <path>` | config file; defaults to `epg.config.ts\|js\|mjs` in the working directory |
| `-d, --days <n>` | override the config's `days` |
| `--offset <n>` | start the window n days from today; may be negative |
| `--timezone <zone>` | whose calendar says which day is today, as `Europe/Bratislava` — see [which day is today](#which-day-is-today). The process's own zone by default |
| `-o, --output <path>` | override the output file, or a Unix socket to stream into — a `.gz`, `.br` or `.zst` name [compresses it](./configuration.md#compressing-the-guide) |
| `--cache-dir <dir>` | override the cache directory |
| `--cache-driver <name>` | override where cached days are kept: `ndjson`, `xmltv`, `sqlite` or `memory` |
| `--refresh` | refetch every day in the window, ignoring what is cached — the days still land in the cache for the run after |
| `--threads[=n]` | `build`/`grab`/`serve`: run the sites in [worker threads](#sites-in-threads-of-their-own), one per core or at most `n`; `--no-threads` runs them all in one, whatever the config says |
| `--dry-run` | `grab`/`build` only: say what a run would fetch, and stop — see [what a run would do](#what-a-run-would-do) |
| `--explain <what>` | list on stderr, once the run is done, what it said of one thing, and what that most likely means — `unmatched` for `build`/`merge`, the programmes that nearly merged; `empty`, `requests` or `held` for `build`/`grab`. Repeatable — see [what a run said, explained](#what-a-run-said-explained) |
| `--allow-missing <n>` | exit 0 with up to this much of the guide missing: a number of channel-days, or a share like `5%` |
| `--extensions <names>` | `build`/`merge`/`serve`/`filter`: keep only these [provider extensions](#provider-extensions), comma-separated — `--extensions lcn,uniqueID` |
| `--no-extensions` | `build`/`merge`/`serve`/`filter`: leave every one out, for a guide that validates against the DTD |
| `--port <n>` | `serve` only: port to listen on, default `8080` |
| `--host <h>` | `serve` only: address to bind, default `127.0.0.1` — see [serving the guide](#serving-the-guide) |
| `--serve-path <p>` | `serve` only: the path that answers with the guide, default `/guide.xml` |
| `--health <p>` | `serve` only: the path that answers a health check, default `/health` |
| `--no-health` | `serve` only: do not answer one at all |
| `--grab-every <d>` | `serve` only: also grab on this interval — `6h`, `30m`, `1d`. Off unless said — see [grabbing on a schedule](#grabbing-on-a-schedule) |
| `--grab-at <t>` | `serve` only: a time of day to line `--grab-every` up with, as `04:00`, on the clock of [`timeZone`](#which-day-is-today). On its own it means once a day, at that time |
| `--raw` | `try` only: print the whole payload, not the first 2000 characters |
| `--format <how>` | `validate`, `channels`, `--dry-run` and `cache show`/`stats`/`state`: `text` (default) or `json` |
| `--strict` | `validate` only: count warnings as failures too |
| `--channels <what>` | `build`/`grab`/`merge`/`serve`/`filter`: keep only these channels and fetch nothing for the rest — ids, or a file naming them. Repeatable — see [subsetting a guide](#keeping-only-some-channels). `filter` needs it or one of `--profile`, `--extensions`, `--no-extensions` and `--indent` — see [subsetting a guide you already have](#subsetting-a-guide-you-already-have) |
| `--indent <n\|str>` | `build`/`merge`/`serve`/`filter`/`cache show`: pretty-print with this indentation, mirroring `JSON.stringify` |
| `--profile <name>` | `build`/`merge`/`serve`/`filter`: shape the guide for one consumer — `tvheadend` or `jellyfin`. See [Output profiles](#output-profiles) |
| `--against <file>` | `channels` only: what you want a guide for — an M3U playlist, a `*.channels.xml` or an XMLTV guide |
| `--write` | `channels` only: write the ids the report suggested back into `--against`, in place — or to `-o` |
| `--check` | `channels` only: exit 1 unless every wanted channel matched by id |
| `--before <day>` | `cache prune` only: remove days before `YYYY-MM-DD`, default yesterday |
| `--keys` | `cache state` with a group only: the keys it holds, not what it holds — see [looking inside the cache](#looking-inside-the-cache) |
| `--log-level <l>` | how much to report: `error`, `warn`, `info` (default) or `debug` |
| `-v, --verbose` | same as `--log-level debug` — every channel-day |
| `-q, --quiet` | same as `--log-level error` — failures only. Beats `--verbose` if both are given |
| `--reporter <name>` | how to report it: `progress` (default — a live line on a terminal, `text` anywhere else), `text` or `json` |
| `--failures <how>` | `block` (default) — one capped block at the end — or `inline` |
| `-V, --version` | print the package name and version |
| `-h, --help` | print the usage |
| `--description`, `--grabber-version`, `--force` | `init-grabber` only — see [XMLTV grabber](./tv-grab.md) |

`-v` is verbosity, not the version: the version is `-V`.

It exits **0** on success, **1** when the run failed or the guide is short more
than [`--allow-missing`](#allowing-some-of-the-guide-to-be-missing) forgives,
**2** for anything you typed wrong — an unknown option, command, `--before` or
`--allow-missing` value, each printed with the usage — and **130** when it was
[cancelled](#cancelling-a-run).

### How much it says

By default a run reports one line per site plus the summary. `--verbose` adds a
line per channel-day, which for 500 channels over a fortnight is about fourteen
thousand of them; `--quiet` leaves only failures. Between those, `warn` is the
level for a signal rather than progress — a source that has started refusing, a
channel a published guide has stopped carrying.

A failure is said once, in a block under the summary, capped so a source that is
down does not bury what did work:

```
Grab done: 40 fetched, 10 from cache, 84 failed
  FAILED [example.tv] 3 channels 2026-09-01..2026-09-07 (21 channel-day(s)): 503
  … 20 shown, 64 more
```

`--failures inline` writes each where it happens instead and holds nothing, for
a log read as it is written.

On a terminal that summary is preceded by a **single line, rewritten in place**,
off totals the planner has already worked out:

```
example.tv · 84/350 channel-days · 10 cached · 2 failed
```

It is erased whenever there is something worth keeping — a warning, a failure,
the summary — and again when the run ends, so nothing is left behind. Only on a
terminal, and only at the default verbosity: through a pipe, into a file, under
`--verbose` or `--quiet`, `--reporter progress` *is* the text reporter, so what
a script reads never depends on whether anyone was watching. `--reporter text`
asks for the lines outright.

And `--reporter json` writes one JSON object per line rather than text, which is
the thing a formatted line cannot be asked:

```console
$ epg grab --reporter json --log-level debug | jq -c 'select(.level == "error")'
{"type":"request:failed","site":"example.tv","entries":21,"error":{"name":"HTTPError", …
```

A config can name the reporter instead of the command line — or pass one of its
own, a function told everything the run knows. See [reporting what a run is
doing](./api.md#reporting-what-a-run-is-doing).

### Cancelling a run

`Ctrl-C` (or a `SIGTERM` from whatever manages the job) stops the run rather
than killing it:

```console
$ epg build
^C
Cancelled. 34 channel-day(s) reached the cache; no guide was written.
$ echo $?
130
```

Nothing more is asked of any source, whatever was in flight is aborted through
the client it went out on, and **the channel-days that already landed stay in
the cache** — so the next run carries on from there rather than starting over.
No guide is written: half a window is not what should replace a complete guide,
and the file in place is left alone. The post-grab prune is skipped too, since a
window this run never finished filling may still want the days it would remove.

Press again and it exits immediately. That is the answer when a site's own code
is deaf to the signal — the wind-down waits for whatever it left running, and
the second press does not.

Programmatically it is the same signal in `RunOptions`:

```ts
const controller = new AbortController();

const summary = await build(config, { signal: controller.signal });
```

A cancelled `grab` **resolves** with the partial summary rather than rejecting —
what reached the cache is counted, and only what was actually interrupted is in
`failed`. A cancelled `merge` **rejects**, because half a document is not a
guide; `writeGuide` then discards the file it was building instead of moving it
into place.

The signal reaches every wait long enough to be worth interrupting, the way
Node's own `fs` and stream APIs take one:

| where | what stops |
|---|---|
| requests | in flight through the site's client, queued ones dropped |
| the rate-limit hold after a `429` | the wait is abandoned, nothing is resent |
| cache reads and writes | a write stops **before** its rename, so an entry is either there in full or not at all |
| `epg cache prune` | between days — whole days removed, never half of one |
| parsing a guide | between chunks, and the file descriptor closes with it |
| writing a guide | between elements, and the part-written file is discarded |
| a socket output | the connection is given up on, rather than waiting to be read from |
| `--configure` prompts | the question stops waiting for an answer |

Two shapes of rejection come out of that, both standard: an aborted `fs` or
stream operation raises an `AbortError` carrying the reason as its `cause`,
while our own checks use `signal.throwIfAborted()` and so raise the reason
itself. Neither matters to the CLI, which asks `signal.aborted`.

### Output, and sockets

Any output — `config.output`, `-o`, or the grabber's `--output` — may be a Unix
socket instead of a file. If the path is already a socket it is connected to
and streamed into, and closing it is what tells the reader the document is
complete; that is exactly what tvheadend's **External XMLTV** module expects,
so a cron job can push a guide straight into a running tvheadend without a
grabber being registered at all. A path that is *not* a socket is written to a
temp file and renamed into place, so a reader never sees half a guide.

### Compressing the guide

A guide is enormously compressible: text, in a shape that repeats every
programme. An output whose name says which — `.gz`, `.br`, `.zst` — is
compressed with that format, because the name is what the file promises whoever
finds it. `compress` in the config is for what a name cannot say: a format for a
socket, `false` to write a plain document to a compressed-sounding path anyway,
and `{ format, level }` to choose how hard to try.

```ts
export default defineConfig({
  sites: [example],
  output: 'public/epg.xml.gz', // gzip, because the name says so
  // compress: { format: 'zstd', level: 12 },
});
```

Measured on a 500-channel fortnight — 92.4 MiB of XML, 280,000 programmes:

| asked for | size | smaller by | time |
|---|---|---|---|
| `gzip` (default level 6) | 2.60 MiB | 35× | 5.7s |
| `{ format: 'gzip', level: 1 }` | 4.11 MiB | 22× | 4.4s |
| `brotli` (**quality 7** here) | 0.63 MiB | 147× | 5.6s |
| `{ format: 'brotli', level: 11 }` | 0.50 MiB | 186× | **387s** |
| `zstd` (default level 3) | 0.93 MiB | 99× | 3.9s |
| `{ format: 'zstd', level: 12 }` | 0.64 MiB | 145× | 4.4s |

Three things worth taking from that. **gzip** is the interoperable one — reach
for it unless you know what reads the file. **zstd** is the quickest and beats
gzip on both axes, and needs Node 22.15 or newer. And **brotli's own default,
quality 11, takes six and a half minutes** on that guide, long enough to look
hung, so this defaults it to 7 instead — the same time gzip takes for a quarter
of gzip's size. Ask for `{ level: 11 }` if you want it.

Check what reads the guide before compressing it: a consumer reading
`xmltv.xml` off disk usually copes with gzip, fewer with the other two, and
tvheadend's socket wants the document itself.

### Provider extensions

A site can write anything the XMLTV DTD does not define — `uniqueID` on a
programme, `eit` codes on a category, `<lcn>`, `<crid><series>…</series></crid>`
— and it survives the cache and the merge to reach the guide, because a consumer
like tvheadend reads exactly that. It is also the one thing in a guide that
**cannot** validate against the DTD, since the DTD is the list of what is
defined.

`extensions` decides which of them the guide carries:

```ts
export default defineConfig({
  // ...
  extensions: false,               // none: a guide that validates
  // extensions: ['lcn', 'uniqueID'],  // or only the ones a consumer uses
  // extensions: ({ on, name }) => on === 'programme' && name !== 'debug',
});
```

On the command line, `--extensions lcn,uniqueID` and `--no-extensions`, both of
which override the config field. A filter has no command-line form, since a
command line cannot pass a function.

The cache is untouched by any of this — it keeps what the site produced, and the
choice is made on the way out. So one grab answers both consumers:

```sh
epg build                                  # the full guide, extensions and all
epg merge --no-extensions -o plain.xml     # and a DTD-valid one, no refetching
```

An element left holding nothing collapses to what the DTD allows rather than
being written empty: `<credits>` with only extensions in it is not written at
all, and `<video>` becomes `<video/>`.

### Output profiles

A correct XMLTV document is not the same as one a particular consumer
understands. `profile` bundles the knobs that close that gap, and ships two
named for the consumers whose handling of a guide was read out of their source:

```ts
export default defineConfig({
  sites: [...],
  profile: 'tvheadend',
});
```

`--profile tvheadend` on `build`, `merge`, `serve` and `filter` does the same,
and overrides the config field. By name only — a command line cannot pass a
profile object, the same limit `--extensions` has.

Like extensions, this applies **on the way out**. The cache keeps what each
source said, so switching profile refetches nothing and one grab can answer two
consumers that want different documents.

Spread a shipped profile to start from one, or write your own:

```ts
profile: {
  // Which `<episode-num>` systems go out, best first.
  episodeNum: {
    systems: ['xmltv_ns', 'dd_progid'],
    deriveMissing: true,      // build a wanted system from one that is present
    normalizeDdProgid: true,  // rewrite a dd_progid to its canonical form
  },
  // Elements to leave out, as paths from the document root.
  drop: ['programme/review', 'programme/image'],
  // Which of a repeated element to write: a count, or a function given all of
  // them that returns the ones to keep.
  keep: {
    'programme/icon': 1,
    'programme/desc': (all) => {
      const english = all.filter((desc) => desc.lang === 'en');

      // One language, but not at the cost of having none.
      return english.length > 0 ? english : all.slice(0, 1);
    },
  },
  categories: true,  // rewrite category text to the DVB genre vocabulary
  eit: true,         // and attach the genre code as `eit="0xNN"`
}
```

#### Why the ordering matters more than the selection

The obvious reading of "this consumer only understands one `episode-num`" is to
emit one. That would be wrong for both shipped profiles. tvheadend takes the
series identity from a `dd_progid` and Jellyfin uses it as the programme's own
id, so dropping it loses something both want — but each resolves the *episode
number* from whichever entry comes first, as does MediaPortal, which reads the
first `<episode-num>` and skips the rest. So `['xmltv_ns', 'dd_progid']` fixes
all three by ordering rather than by dropping.

That matters because a `dd_progid`'s trailing digits are **not** an episode
number: in real Schedules Direct data, Seinfeld S9E17 carries `0196`. tvheadend
reads that tail as an episode number and is wrong to; putting `xmltv_ns` first
is what stops it.

#### Categories, and what `eit` is really worth

`categories: true` rewrites category text to the DVB genre vocabulary — `Movie`
becomes `Movie / Drama` — because the consumer that reads categories matches
them exactly and drops a near-miss **silently**. That is the half that works on
a default install. A map of your own takes precedence for a source the shipped
aliases do not cover:

```ts
categories: { Spielfilm: 'Movie / Drama', Krimi: 'Detective / Thriller' }
```

A rewrite from the shipped table sets `lang="en"`, because the vocabulary is
English and leaving a `lang="de"` on English text is a claim the merge would
believe. A rewrite from *your* map keeps the original `lang`, since mapping into
canonical German is a reasonable thing to want.

`eit` is opt-in and worth less than it looks: tvheadend reads a code only when
its **Category Code XPath** setting is pointed at `@eit`, and that field is
empty by default. Set it, and the code wins over the text; leave it, and the
code is inert and the text is doing the work.

> **`--no-extensions` removes `eit`, even under a profile that asks for it.** The
> code is a non-DTD attribute, so it is an extension like any other — which is
> what keeps "no extensions" meaning "a document that validates". If you want
> both, you want two documents, which is what one cache is for.

#### Countries, written one way

`countries` rewrites `<country>` text by the country it names, read with
[`countryCode`](./xmltv.md#countries) in each text's own `lang`, then in the
profile's `languages`, then in English:

```ts
countries: { isoCode: true }      // the ISO 3166-1 code, with no lang: <country>DE</country>
countries: true                   // the same
countries: { languages: ['sk'] }  // its name in each language: <country lang="sk">Nemecko</country>
countries: { languages: ['sk', 'cs'], isoCode: true }
// the code first, then each name in the order listed:
// <country>DE</country> <country lang="sk">Nemecko</country> <country lang="cs">Německo</country>
```

A country one source writes as `DE`, another as `Germany` and a third as an
untagged `Nemecko` then goes out once, in the forms the consumer reads. A
text that names no country it can read — `Československo` — goes out as it
came, and so does a code `Intl` has no name for in a language asked, with no
`lang`. A language `Intl` has no country names in — `cz` for Czech, which is
`cs` — is refused, rather than written in whatever language the server runs
in.

Like `categories`, it runs before `keep`, which is handed what it wrote: so
`keep: { 'programme/country': 2 }` counts the elements written rather than a
source's spellings — two countries in one form, or one in two — and not at all
where `drop` leaves countries out. Another order, or fewer of the forms, is a
picker's — the code last rather than first:

```ts
keep: {
  'programme/country': (all) => [
    ...all.filter((country) => country.lang !== undefined),
    ...all.filter((country) => country.lang === undefined),
  ],
}
```

#### Against `transform`

`merge.transform` can do anything a profile can and more, so the difference is
worth stating. A profile is declarative, per-consumer and applied as the
document is written, so it never touches the cache and switching it is free.
`transform` is arbitrary code, runs at merge time, and is the only one of the
two that can drop a whole programme or look at its neighbours — see
[cleaning up the output](#cleaning-up-the-output). Reach for a profile when the
question is "what does this consumer need"; reach for `transform` when the
question is about the content itself.

`epg try` deliberately ignores profiles. It answers what one *site* produced for
one channel-day — which is what lands in the cache — and a profile shapes the
guide several steps later.

### Trying one channel-day

`epg try <site> <channel> [day]` puts one channel-day through the whole path and
shows every step of it — what a site author needs while writing one, and what a
grab cannot show:

```sh
epg try example.tv one.example.tv          # today
epg try example.tv one.example.tv 2026-09-05
epg try example.tv 1 --raw                 # by site id, whole payload
```

The day is the site's: for one that keeps [another calendar](#which-day-is-today) it
is a day by that calendar's date, and the one tried by default is the first a
run would ask it for.

```
example.tv → one.example.tv on 2026-09-03

  GET https://example.tv/api?ch=1&d=2026-09-03
    → 200, 143ms, 4.2 KB, application/json

  payload
    { "items": [ { "start": "06:00", "title": "Breakfast" } ] }

    [log]  the source sent 2 items

  2 programmes in 38ms
    <programme start="20260903060000 +0000" channel="one.example.tv">
      <title lang="en">Breakfast</title>
    </programme>
```

**The url is the point.** A grab cannot print one: a site builds its own inside
its own `request`, through the client it was given, so nothing above it ever
sees a url. `try` instruments that client instead — hooks around the site's own,
never instead of them — which is the only place a url exists.

The channel is taken by either of its ids, `xmltvId` or `siteId`. Batching is
honoured, so a site that asks for a week at a time is asked for a week here too
and what it does with one day of it is the thing being tried; `ctx.log` and
`ctx.warn` appear where the site said them.

**Nothing is written** and no cache is opened, so trying a site cannot poison
the guide a run would build, or make the next run think the day is already done.
A site that keeps its channel list between runs is asked for it afresh.

It exits **0** when programmes came out and **1** when none did — not an error,
since a channel with nothing on is an answer, but the commonest thing you are
here to look at, and enough for a shell loop over channels to tell.

### Serving the guide

`epg serve` holds the merged guide behind HTTP for a consumer that polls — the
serving half of what [`conditionalGet`](./site-config.md) does on the fetching
side, and for the same reason. A consumer asking hourly for a guide that changes
nightly spends twenty-three of those asks receiving a document it already has.

```sh
epg serve                          # http://127.0.0.1:8080/guide.xml
epg serve --port 9000 --host 0.0.0.0
epg serve --serve-path /xmltv.xml
epg serve --grab-at 04:00          # and grab nightly, instead of leaving it to cron
```

```
GET /guide.xml → 200 in 412ms
GET /guide.xml → 304 in 1ms
```

That second line is the point. A `304 Not Modified` costs a header instead of a
merge, and `--reporter text -v` shows which of the two a poll got.

**What decides it.** A guide is a stream, so its bytes cannot be hashed without
buffering the document this package exists not to buffer. The cache answers
instead: when each entry of the window and of the day before it was grabbed, and
how many programmes it has. That reading is metadata only — no payloads, no
parsing, no serializing — worked out at most once a second, and once for however
many polls arrive together. The second is `revalidateMs`, an option to
`serveGuide` and `createGuideHandler` rather than a config field or a flag. What
the guide says of its channels counts as well, so one that was renamed or given
another logo is a new guide to a poller, though nothing was grabbed.

**How much that actually saves is a driver question**, and by more than you
would guess. Measured over 3,500 channel-days (500 channels × 7 days, 84,000
programmes), medians of five rounds:

| | a `304` poll | the whole guide, for scale |
|---|---|---|
| `ndjson` (the default) | 250 ms | 1,320 ms |
| `sqlite` | **36 ms** | 880 ms |

On a file cache the sweep is one `open` and one read per channel-day, so it
costs a *fifth* of generating the guide rather than nothing like it — the
per-file syscall dominates, and the entries are small. On `sqlite` the same
sweep is one query. **If you are serving a guide of any size, that is the
driver to use**; the win over the network is the same either way, but the work
on your machine is seven times smaller.

The keys are asked for in bounded batches (64 at a time, 8 in flight) rather
than as one enormous question. That is the caller's decision to make and not the
store's — a batch is one piece of work by the cache's own contract, precisely so
a store cannot multiply a caller's bound into a descriptor storm.

The one thing it cannot see is what has changed in a channel list since that was
read: the entries are looked up by the list already in hand, so a grab that adds
a channel and refreshes nothing else writes a key nobody asks about. The list is
therefore resolved again when the fingerprint moves, and in any case once ten
minutes are up — a ceiling on how long a new channel can stay invisible, or an
old name in the guide, without letting a poll drive the request that resolving a
fetched channel list can mean. The ten minutes are `sitesMaxAgeMs`, which like
`revalidateMs` is an option to `serveGuide` and `createGuideHandler`, with no
config field or flag.

**`SIGHUP` skips the wait.** The ceiling is a guess at how long a new channel
may stay unseen; `kill -HUP` is you saying you know:

```sh
epg serve &
epg grab              # which adds a channel
kill -HUP %1          # served from the next request on, rather than in ten minutes
```

It asks a question rather than asserting an answer. If resolving finds the same
channels the guide is unchanged, the ETag is the one it had, and a poller still
gets its `304` — so a stray signal costs nothing. Every other command keeps what
`SIGHUP` has always meant: a grab whose terminal closed still stops.

It does not re-read the config file. Adding a *site*, or changing `days`, still
needs a restart.

What the ceiling costs depends on how a site gives its channels, and the
difference is worth knowing before leaving a server up for a fortnight:

| `channels` | what resolving again does | how a new channel appears |
|---|---|---|
| an array | returns it — free | only by editing the config, which means restarting anyway |
| a function with [`cacheChannels`](./site-config.md#a-channel-list-that-has-to-be-fetched) | reads the list the grab wrote to the cache; no request | within `sitesMaxAgeMs`, or at once on `SIGHUP` |
| a function without it | **asks the source**, every time the ceiling is reached | the same, at the price of a round trip |

The last row is the one to avoid on a long-lived server: an hourly poller turns
into a channel-list request per site per poll, where a grab makes one a day.
`cacheChannels` is the answer — the grab writes the list, `serve` reads it, and
the ceiling costs a cache lookup instead. One wrinkle even then: a stored list
older than `cacheChannels`'s own max age is refetched by whoever asks for it
next, `serve` included, so a server left running while the grabs stop still asks
once a day.

**A list that fails to resolve costs that site, not the guide.** When the lists
are read again and one site's fails, a `429` say, that site keeps the list it
resolved last, its channels stay in the guide, and the failure is reported as a
warning. The list is tried again the next time the lists are read. A site whose
list has not resolved once since the server started is left out until it does.
Either way the other sites are served, and `/health` answers for what is held.

The guide streams straight into the response, so nothing is held in memory; a
consumer that hangs up mid-guide stops the merge feeding it, and is reported as
a disconnect rather than a failure — a reader that has seen enough, a proxy that
timed out or a closed tab is not something to be paged about.

**Behind a reverse proxy**, idle connections are held for 65 seconds. Node's own
default is 5, which is *below* the 60 nginx and Traefik keep, and that ordering
is what produces the intermittent `502` nobody can reproduce: the proxy sends a
request down a pooled socket at the moment Node is tearing it down. Holding
longer means the proxy is always the one to decide a connection is finished.

**For pictures served beside the guide**, set a base url. A relative
`<icon src>`, `<image>` or `<url>` is relative to the document, and a guide is
read somewhere other than where it was written — so `baseUrl` on the
configuration resolves every one of them on the way out:

```ts
baseUrl: 'https://pi.local/'    // /logos/one.png → https://pi.local/logos/one.png
```

A url that already says where it is — `https://`, a `data:` — is left exactly as
it came, and is answered without parsing anything, so a base costs nothing on a
guide whose pictures are already absolute. A protocol-relative `//cdn/x.png`
keeps its host and takes the base's scheme, which is what resolving it means. A
base that is not absolute is refused rather than quietly resolving nothing.

`serve.baseUrl` overrides it, and can answer **per request**, which is what a
box reachable by two names needs:

```ts
serve: { baseUrl: true }                                        // the host that asked
serve: { baseUrl: ({ headers }) => bases[String(headers.host)] }  // or your own rule
```

`true` reads the forwarded protocol and host where something in front says so,
falls back to the `Host` header, and treats the connection as `https` when the
socket itself is TLS. A per-request base is folded into the `ETag` and the
response says it varies on the headers it was read from, so a consumer is told
the document changed when it did and a cache in between never hands one host
another's guide. A fixed base is in the `ETag` too, since changing it changes
the guide, but adds no `Vary`, being the same document for everybody.

**For a browser**, set `serve.cors` — `true` for any origin, or one origin to
allow only it. It is off by default because loopback is not the boundary it
looks like: a page open in a browser on this machine can reach `127.0.0.1`, so
allowing every origin would publish the channel list that binding to loopback
declines to. Turning it on does the whole job rather than the one header —
`OPTIONS` is answered, `If-None-Match` is allowed through, and `ETag` is exposed,
without which a browser cannot read the validator and no conditional GET happens
at all.

`serve.compress` (`gzip` by default) is used when the request's
`Accept-Encoding` names it. At most two guides are generated at once — a slot
is held for the whole response, a slow consumer included, since a merge reads
the whole cache and a burst of polls that each started one would make a cheap
poll the most expensive thing on the machine. The two is `concurrency`, an
option to `serveGuide` and `createGuideHandler` rather than a config field or a
flag.

**It binds to loopback.** A guide is not a secret, but which sites you grab and
which channels you watch is not nothing, and a command that listened on every
interface because a flag was left off would be the wrong default to have chosen
once. `--host 0.0.0.0` is one word, and is a decision.

`SIGINT` or `SIGTERM` stops it, and it exits **0**: a server that was asked to
stop did what it was asked, so this is not the **130** a cancelled grab answers
with. `SIGHUP` reloads rather than stops, as [above](#serving-the-guide).

`serveGuide(config, options)` is the same thing as a library, returning
`{ url, port, reload, close, closed }` — see [the API reference](./api.md).

#### On a server of your own

The answering and the listening are separate, so the guide can be a route in an
app you already have. Two ways in, depending on which process you want to be
the one running.

**Keep the command** — `serve.server` hands `epg serve` a server of yours, and
everything the command does carries on around it: the reporter, `SIGHUP` to
reload, a scheduled grab, and a stop that cuts the connections still open
before it lets go of the cache.

```ts
import express from 'express';

export default defineConfig({
  sites: [example],
  output: 'guide.xml',
  serve: {
    server: ({ node, guidePath, healthPath }, { port, host }) => {
      const app = express();

      app.get(guidePath, node('guide'));
      app.get('/dashboard', mine);

      if (healthPath !== false) {
        app.get(healthPath, node('health'));
      }

      return app.listen(port, host);
    },
  },
});
```

Return the server you are listening on — `app.listen()` gives you one, as does
`fastify.server` — and `epg serve` waits for it to be bound before it reports a
url. Mount the paths the handler gives you rather than writing your own, or
`serve.path`, `serve.health`, `--serve-path` and `--health`/`--no-health` stop
meaning anything to whoever runs the command. The 65-second keep-alive
[above](#serving-the-guide) — `keepAliveMs`, an option to `serveGuide` rather
than a config field — is not applied to a server this package did not make.

**Where stopping is more than closing a socket**, return `{ server, close }`
instead of the bare server — which a fastify instance already is, so there it
is just `return app`. That is what fastify needs: `app.close()` runs its `onClose` hooks and
lets its plugins put themselves away, and closing the socket underneath it
would skip every one of them. It is awaited while the handler stops — after the
scheduled grab is called off, before the cache is let go of — and whatever is
still listening afterwards is closed and its connections cut anyway, so yours
is free to be the graceful half.

```ts
serve: {
  server: async ({ fastify: route, guidePath }, { port, host }) => {
    const app = Fastify({ forceCloseConnections: true });

    app.get(guidePath, route('guide'));
    await app.listen({ port, host });

    return app;      // already a `server` and a `close()`
  },
}
```

**Over TLS**, the same seam serves: return an `https.Server` and `epg serve`
listens on it exactly as it would on its own.

```ts
serve: {
  server: ({ node }, { port, host }) =>
    createHttpsServer({ key, cert }, node()).listen(port, host),
}
```

HTTP/2 works the same way, through Node's compatibility API:

```ts
serve: {
  server: ({ node }, { port, host }) =>
    createSecureServer({ key, cert }, node()).listen(port, host),   // node:http2
}
```

What differs is stopping. HTTP/2 holds sessions rather than connections, and
there is no `closeAllConnections` for them — Node closes an idle session itself
but waits for one with a stream in flight, so `epg serve` keeps track of them
and cuts them, exactly as it cuts connections for HTTP/1. A guide half sent is
a guide nobody is waiting for by then.

A guide written with `baseUrl: true` says `https://` there without being told:
the scheme comes from the connection rather than from a header, which is the
one thing `X-Forwarded-Proto` cannot be trusted about. The url `epg serve`
reports is still written `http://`, since it does not know what you handed it —
that is the one cost.

`handler.fastify(route?)` is fastify's own adapter: it hands fastify the
status, the headers and the body rather than writing around it, so `onSend` and
`onResponse` hooks still see the guide — a `reply.hijack()` over `reply.raw`
works too, but runs none of them, and a plugin that logs or counts responses
goes blind. And a close that waits for every request in flight will wait for a
guide for as long as its consumer takes to read one, so
`forceCloseConnections: true` is the answer there rather than a longer timeout.

**Own the process** — `createGuideHandler(config, options)` is `serveGuide`
without the socket, for a program that has its own startup and shutdown:

```ts
const handler = await createGuideHandler(config, { grab: grabEvery('4h') });

app.get('/epg.xml', handler.node('guide'));                      // express, koa, http
fast.get('/epg.xml', handler.fastify('guide'));                  // fastify, hooks and all
hono.get('/epg.xml', (c) => handler.fetch('guide')(c.req.raw));  // or fetch-style

process.on('SIGINT', () => void handler.close());  // yours to close
```

`handler.node(route?)`, `handler.fastify(route?)` and `handler.fetch(route?)`
build a handler for one answer — `'guide'` or `'health'` — wherever you mount
it. With no route they route by path instead and answer anything else with a
404, which is what makes `createServer(handler.node())` a whole server and
`app.use(handler.node())` wrong for an app with routes of its own. Underneath
all three is `handler.answer(request)`, which takes a method, a url — or a
route, for an app that has routed already — headers and a signal, and returns
`{ status, headers, body }` with nothing of any transport in it — that is the
seam a framework nobody here has heard of is adapted at. Beside them,
`handler.programmes({ channels, from, to })` hands over what the guide says of a
few channels as data, a channel at a time — for an app answering per channel,
such as an Xtream Codes player's now and next; see
[the guide as data](./api.md#on-a-server-of-your-own).

A mounted handler is the whole of a served guide: the same ETags, the same
snapshot of the channel lists, the same concurrency limit, and the scheduled
grab if the config asks for one. Which means **`close()` is not optional** — it
holds a cache, and with a schedule a timer that keeps the process alive.

#### Is it healthy

`GET /health` says whether the server is serving anything, without generating a
guide — it reads the same metadata sweep the ETag comes from, so a container
healthcheck costs what a poll's `304` costs.

It never asks a **source** anything. A guide request re-resolves channel lists
that have gone past `sitesMaxAgeMs`; a probe does not, whatever their age, nor
does it wait for a request that is doing so, because what it reports is what
this server holds and a source being down is not a reason to fail it. The one
exception is a server that has not served anything yet: without a channel list
there is no grid to count, so until there is one a probe resolves it, as any
first request would.

```json
{
  "ok": true,
  "grabbedAt": "2026-09-09T04:00:00.000Z",
  "ageSeconds": 3600,
  "window": { "startDay": "2026-09-09", "days": 7 },
  "counts": { "present": 1386, "expected": 1400 },
  "shape": "kQ3nR8vTdA"
}
```

`counts` is **coverage**: how many of the window's channel-days the cache holds
against how many it would hold if every site had answered for every day. That is
the number to alert on — a guide can be fresh and most of the way missing.

`ok` is narrow on purpose. It is `false`, with a **503**, only when nothing of
the window is cached: the one unambiguous "cannot do its job", so a healthcheck
fails until the first grab lands and passes after. How stale is too stale is your
judgement, not this server's, so the age is reported and not ruled on. With
nothing cached `grabbedAt` is `null` rather than 1970.

It says nothing about *which* sites or channels — the line binding to loopback
draws, for the same reason. `HEAD` works, `POST` is the same `405` the guide
gives, and nothing is cached or compressed: the document changes every second,
so a validator on it could never match.

```sh
epg serve --health /-/ready        # somewhere else
epg serve --no-health              # or nowhere
```

```yaml
# compose.yml
healthcheck:
  test: ['CMD', 'wget', '-qO-', 'http://127.0.0.1:8080/health']
  interval: 30s
```

If `serve.path` is pointed at `/health` the guide wins: a path named explicitly
beats one that defaulted.

#### Grabbing on a schedule

By default it does not grab: it serves what is in the cache, and `epg grab` on a
cron runs beside it. Say `serve.grab` and the one process does both.

```sh
epg serve --grab-at 04:00             # nightly at four
epg serve --grab-every 6h --grab-at 04:00   # 04:00, 10:00, 16:00, 22:00
epg serve --grab-every 6h             # at startup, then every six hours
```

```ts
import { defineConfig, grabEvery } from 'epg-tools';

export default defineConfig({
  // ...
  serve: { grab: grabEvery('6h', { at: '04:00' }) },
});
```

`at` is a time on the clock of the config's [`timeZone`](#which-day-is-today) —
the process's own zone where there is none — and `grabEvery('1d', { at: '04:00',
timeZone: 'Europe/Bratislava' })` reads it in a zone of its own. Asked of the
zone rather than added to its midnight, so a night the clocks change still
grabs at four.

The two halves answer each other. An interval alone **drifts** — restart at
three in the afternoon and that is when you grab from then on, which is wrong
when a source publishes overnight. A time of day alone can only mean once a day.
Together they step through the day from `at` and start over at it, so
`--grab-at 04:00` on its own is nightly at four, `--grab-every 6h --grab-at
04:00` is six-hourly from four, and `7h` from four is 04:00, 11:00, 18:00 and
01:00, then 04:00 again. With a time of day, an interval longer than a day starts
over every so many days instead, counted from Monday 5 January 1970 — `7d` is
every Monday, `2d` every other day whatever the week, and `36h` from four is
04:00, 16:00 the next day and 04:00 the day after — so neither a restart nor a
grab that runs on past midnight moves it. Without one, `7d` counts from the
start like any other interval.

With **no** `at`, the first run is at startup — which is what "every six hours"
means for something long-running, and what stops a fresh deployment serving an
empty cache until the first interval is up. Naming an `at` is saying when you
want it, so startup is not a run — **unless there is nothing cached**, which a
deployment at three in the afternoon of a server that grabs at four in the
morning otherwise answers for thirteen hours by serving nothing. It cannot
duplicate work, the condition for it being that the cache is empty, and
`whenEmpty: false` turns it off.

The grab shares this server's cache rather than opening one of its own, so what
it writes is what the very next request is served. It is the same run `epg grab`
performs, reported through the same events, interleaved with the server's own.

**`serve.grab` is a function**, and `grabEvery` is one way of building it. Its
whole contract is to say when the next run is due:

```ts
type NextGrab = (context: {
  from: Date;
  runs: number;
  cached(): Promise<{ present: number; expected: number; grabbedAt?: Date }>;
  timeZone?: string;   // the server's, for a schedule that reads a time of day
}) => Date | number | undefined | Promise<Date | number | undefined>;
```

Called once at startup and again after each grab **finishes** — after, so a grab
that overruns its own interval can never stack another behind itself. Return a
`Date` or an epoch millisecond count; return something at or before `from` to
run as soon as possible, and `undefined` to stop scheduling and carry on
serving. `runs` is how many have already finished, `0` at startup. A schedule
that throws, or answers with something that is not a time, is reported as
`serve:grabFailed` and asked again a minute later.

`cached()` is the one thing a schedule cannot find out for itself: the cache
*file* exists from the moment the server opens it, so whether there is anything
to **serve** is not a question that can be answered by looking from outside.
It sweeps the window — which means resolving every site's channel list — so it
is a function rather than a value, and a schedule that does not ask pays
nothing. An answer may be a promise, which is what lets a schedule ask before
it decides.

Which is how a cron expression gets in without this package carrying a cron
parser — the next timestamp is exactly what a cron library already hands out:

```ts
import { CronExpressionParser } from 'cron-parser';

export default defineConfig({
  // ...
  serve: {
    grab: ({ from }) =>
      CronExpressionParser.parse('0 4 * * *', { currentDate: from }).next().toDate(),
  },
});
```

The same door covers everything a fixed interval cannot — skip weekends, back
off after a failure, stop after a number of runs.

Two things worth knowing before leaving one up. The **progress reporter** is
built for a run that ends, and inside a server it will redraw a progress line
over your log; `--reporter text` or `--reporter json` is what a served process
wants anyway. And a scheduled grab makes the `cacheChannels` advice
[above](#serving-the-guide) matter more, not less: the grab and the poll now
share a process, and a site whose channel list is fetched pays for it on both
sides.

### Validating a guide

`epg validate` reads a guide and says what is wrong with it — the config's own
`output` by default, or a file named on the command line. A `.gz`, `.br` or
`.zst` name is decompressed on the way in, since that is what the name promised.

```sh
epg validate                       # the guide this config writes
epg validate public/epg.xml.gz     # or any other
epg validate --format json         # one document for CI to read
epg validate --strict              # warnings count as failures too
```

```
guide.xml — 200 channels, 33,600 programmes

  error   unknown-channel (14): a <programme> names a channel no <channel> describes
      sport2.example
      film4.example
  warning extensions (67,210): a provider extension, which no DTD describes — extensions: false removes them
      attribute uniqueID on <programme>
      element lcn on <channel>

14 errors, 67,210 warnings
```

It exits **1** when there is an error — or any warning, under `--strict`.

Findings are grouped **by rule, not by occurrence**: a guide where every
programme carries an extension is one line with a count, not a hundred thousand
lines. The names under each are the kinds it tripped on, each with its own count
and the commonest first — `attribute programId on <programme> (2,278)` — ending
in `… and 19 more kinds` where there were more than are shown. Capped, so a
report stays the same size whatever the guide's — and so does the memory reading it: a
41 MB guide with 336,000 programmes validates in the same 8 MiB heap a 10 MB one
does.

A guide named on the command line needs **no config**: `epg validate
some/guide.xml` works in a directory with no project in it. Without a name it is
the config's `output`, and the config is then exactly what says where that is.

**`--format` is not `--reporter`.** They answer different questions.
`--format` is the shape of this command's output — one document, written once,
about a file that already exists, which is what a CI step wants: an `ok` to
branch on and a list to print. `--reporter` is how a *run* narrates itself while
it works, a stream of events with no end until the run has one. `validate` reads
a file rather than running anything, so `--reporter` has nothing to say about
it.

| severity | what it means |
|---|---|
| `error` | the guide is wrong: a `<programme>` naming a channel nothing describes, two programmes on one channel on at the same moment, a `<channel>` with no `<display-name>`, a `<programme>` with no `<title>`, two channels sharing an id, a programme that stops before it starts, or a document that ends mid-element |
| `warning` | the parser found something and coped: a dropped attribute, a duplicated element, markup it skipped — and [provider extensions](#provider-extensions), which are deliberate and are what `--no-extensions` removes |

Two programmes overlap when one starts strictly before the other has stopped.
Touching is not overlapping: the DTD makes a programme a half-closed interval —
on at its start, off just before its stop — so 11:00–12:00 and 12:00–13:00 do
not clash "not even for a moment". It is the constraint the DTD describes and
then says it has no way to express, which is why it lives here; a merge's
[`clipOverlaps`](#cleaning-up-the-output) is what keeps guides *this* package
writes clear of it.

What it does **not** check is element *order*. Parsing produces a model, and a
model has no order, so `<desc>` before `<title>` is invisible here. For that,
`xmllint --valid` beside a copy of `xmltv.dtd` is the tool — and a guide written
with `--no-extensions` is what makes that check pass.

### Keeping only some channels

A source that offers 900 channels and a household that watches 60 is the normal
case, not the awkward one — and the cost of the other 840 is paid three times
over: in requests, in cache, and at the consumer. Jellyfin loads every programme
of every channel in one request, which is about ten seconds at 870 channels.

```sh
epg build --channels my-60.m3u          # a playlist you already keep
epg build --channels wanted.txt         # a plain list of ids, one per line
epg build --channels bbc1.uk,bbc2.uk    # or just say them
```

`--channels` **selects** rather than filters: a channel left out is never
fetched and never cached, so 60 channels cost 60 channels' worth of requests.
`channels` in the config means the same thing, and the flag overrides it.

It takes ids, or a file naming them — an **M3U playlist**, a
**`*.channels.xml`**, an **XMLTV guide**, or a **plain list** with `#` comments
— told apart by content rather than by extension, as everywhere else here. A
guide is streamed rather than read whole, since subsetting somebody else's 900
channels is exactly what this is for and theirs may be 90 MiB. It is repeatable,
and the union of what each names, so a list kept in git plus one id you are
trying out works.

**Matched by id and nothing else.** A name that merely looks right is a
suggestion, and [`epg channels --against`](#which-channels-will-get-no-guide) is
what turns one into an id you can put in a config — guessing on your behalf is
how a guide ends up confidently describing the wrong channel. Anything selected
that no site produces is named once:

```
1 of 60 selected channels are produced by no site — bbcfour.uk.
`epg channels --against <file>` says what they look like.
```

A [derived channel](#derived-channels) may be selected without its source: what
it shifts is kept for it, since a shift with nothing to shift is nothing at all.
Select the source alone and the `+1` goes, rather than being left behind with
nothing to publish.

One thing it does not narrow: a site whose `channels` is a **function** still
resolves its whole list, because the selection is applied to the answer. It is
the channel-*days* that are never fetched, and those are the requests that scale
with the window.

### Subsetting a guide you already have

`epg filter` is the same question asked of a file rather than a run — for a
guide somebody else wrote, where there is nothing to grab:

```sh
epg filter guide.xml --channels my-60.m3u -o small.xml
epg filter big.xml.gz --channels bbc1.uk,bbc2.uk     # to stdout
```

`--channels` is the usual reason to run it, but not the only one: reshaping the
document counts too, and needs no selection.

```sh
epg filter theirs.xml --no-extensions -o plain.xml       # make it validate
epg filter theirs.xml --profile tvheadend -o shaped.xml  # for one consumer
```

It refuses only when *nothing* would change — no `--channels`, no `--profile`,
no `--extensions`, no `--indent` — because that is `cp`, and saying so beats
copying silently. A profile here is never taken from a config, unlike
everywhere else: this rewrites somebody else's guide, and reshaping it is a
thing to ask for each time rather than a setting to forget.

It needs **no config at all** — a guide named on the command line is the whole
of what it wants — and streams, so the memory it uses does not depend on the
size of the guide: measured over a generated document, the live heap is 8.5 MiB
at 17 MB and 8.4 MiB at 66 MB. (`tv_grep`, the Perl equivalent, holds the whole
document.)

What survives is what a subset should: the root `<tv>` attributes, processing
instructions wherever they were, and provider extensions on the channels kept.
`--no-extensions` strips those, which is the way to take somebody's guide and
make it validate against the DTD; `--indent` gives it back a shape; `--profile`
reshapes it for a particular consumer.

Two things do **not** survive, being things the parser does not model: XML
comments, and a `DOCTYPE` other than the standard one, which is rewritten as
`<!DOCTYPE tv SYSTEM "xmltv.dtd">`.

The summary and any parse warnings go to **stderr**, so stdout is only ever the
guide. A channel asked for that the source does not carry is named, and is not
an error — it is a fact about their guide, and the subset you asked for is still
what came back.

### Which channels will get no guide

`epg channels` answers the question that has no error message: an id in your
playlist that does not equal a `<channel id>` in the guide. Nothing fails — the
playlist loads, the guide loads, and the row is simply empty.

```sh
epg channels --against playlist.m3u    # or a *.channels.xml, or a guide
epg channels --against playlist.m3u --check    # for CI
epg channels --against playlist.m3u --format json
```

```
  ~ BBC Two HD
      looks like bbctwo.uk (BBC Two) — set its id to confirm
  ~ Sky One +1
      a +1h shift of skyone.uk — a derived channel, not a mapping
  ✗ Some Channel Nobody Has (nope.uk)
      nothing produces this

4 wanted, 1 matched by id, 1 by name, 2 with nothing
```

`--against` takes an **M3U playlist, a `*.channels.xml`, or an XMLTV guide**,
sniffed rather than taken from the extension: all three get renamed, and `.xml`
alone does not say which of the last two a file is. What it is compared against
is the channels your configured sites can produce — less any that
[`cover`](#choosing-per-channel) leaves to nobody — and the
[derived](#derived-channels) ones.

Only what is wrong is printed — a channel matched by id says nothing, which is
what keeps the output the size of the problem rather than the size of the
lineup.

**`--write` puts the answer back.** The report has always ended by telling you to
set an id by hand; this is that confirmation, given once for the whole file:

```sh
epg channels --against tvtv.us.channels.xml --write
```

It writes into whichever of the three the file is — a `*.channels.xml`'s
`xmltv_id`, a playlist's `tvg-id`, or, for a guide, it **renames** the
`<channel id>` and every `<programme channel=…>` with it. All three round-trip,
so the diff is only the ids; the guide is rewritten by streaming, never held.

**In place, unless you say otherwise.** That is what writing an answer into your
own channel list means, and these files live in version control — `git diff` is
then exactly the ids added, since every reader here round-trips byte for byte.
For the times that is not true — somebody else's guide, a playlist you did not
author, or simply wanting to look first — `-o` writes elsewhere and leaves the
original alone:

```sh
epg channels --against theirs.xml --write -o ours.xml
```

Only where there is no id already. One that is there is somebody's decision —
possibly one made against this very suggestion — and replacing it silently is
worse than leaving a channel unmapped. An ambiguous match is still refused and a
timeshift is still a [derived channel](#derived-channels) rather than a mapping,
so neither is written.

`--check` exits **1** unless every wanted channel matched **by id**. A name
match is deliberately not enough: it is a suggestion, nothing has been written
anywhere, and a channel resting on one still shows an empty grid tomorrow.
Confirm it by writing the id into your channel list. Matching, and why a `+1`
is reported as a derived channel rather than matched, is in [channel lists and
matching](./channels.md#matching).

### Allowing some of the guide to be missing

A grab that lost a few channel-days out of thousands has produced a guide; one
that lost half of them has produced a hole. Both exit **1** by default, which
leaves a nightly build either crying wolf over one flaky channel or — if you
stop looking — publishing a fortnight of gaps without a word.

`allowMissing` draws the line, as a count of channel-days or a share of the ones
the run accounted for:

```ts
export default defineConfig({
  // ...
  allowMissing: '5%',   // or allowMissing: 20
});
```

```sh
epg build --allow-missing 5%   # overrides the config field
epg build --allow-missing 20
```

Exactly the allowance passes, as "up to" reads: `--allow-missing 5%` on a run
that lost 5% exits 0. The share is of everything the run has an answer about —
fetched, taken from the cache, and kept as unchanged — so a run that fetched
almost nothing because the cache was fresh is not thereby judged to have lost
most of its guide. A day that came back **empty** is not missing: a channel with
nothing on is an answer.

**A site that answered nothing is outside this, whatever it says.** A site that
could not be read, or whose channel list never arrived, has no channel list — so
the channel-days it would have covered are not knowable, and weighing "one site"
against a guide of thousands would score a source that is entirely down as a
rounding error. The summary names those apart (`1 site answered nothing`), and
they always exit 1.

**One site's channel list failing costs that site, not the run.** `build` grabs
the other sites and writes the guide from them, and counts the one whose list
failed among the sites that answered nothing — so the guide is there, and the
run still exits 1. `grab` counts it the same way, whether it settled the lists
first, for a selection or a `cover`, or each site resolved its own. `epg merge`
has no grab to count it in: it leaves the site out with a warning, and writes
the guide from the rest. A site with a [stored
list](./site-config.md#keeping-a-fetched-list) whose source simply did not
answer — a network error, a timeout, a `408`, `425`, `429` or `5xx` — does not
get this far, and is grabbed and merged with the list it stored last.

A `tv_grab_*` shim reads the same field, for the same reason: it is the config's
answer, not the command's.

### What a run would do

Adding a site to a config that already has forty of them means running it to
find out what happens. `--dry-run` says instead:

```sh
epg grab --dry-run
```

```
7 days from 2026-09-11 — 2 sites, 132 channels

  example.tv — 120 channels (in the config)
      840 channel-days: 0 cached, 840 to fetch in 120 requests (1 channel × 7 days)
  other.tv — 12 channels (from the cache)
      84 channel-days: 61 cached, 23 to fetch in 23 requests (1 channel × 1 day)

  863 of 924 channel-days to fetch, in 143 requests

Nothing was fetched except channel lists, and nothing was written.
```

**It means "fetches no listings", not "makes no requests"**, and the last line
says so rather than letting you assume otherwise. Planning needs three things:
the window, which is free; what is already cached, which is a metadata sweep;
and the channel list, which for a site whose `channels` is a **function** means
asking the source — once — unless [`cacheChannels`](./site-config.md#a-channel-list-that-has-to-be-fetched)
has a list still fresh. A report whose channel counts read "unknown" for most
sites would be worth nothing, so each row says which of the three its count came
from: `in the config`, `from the cache`, or `fetched just now`.

Nothing is written. A list it had to fetch is **not** stored, which matters more
than it sounds: storing one would make the next real run skip a fetch it would
otherwise have made, so the dry run would have changed the run it was describing.

A site on [another calendar](#which-day-is-today) counts its own days and says
whose — `over 8 days of UTC's calendar` for a week's window — since covering the
window takes one more of them. The JSON row carries it as `dayZone`.

The `batching` in brackets is the resolved rule, so a surprising request count
explains itself — 840 channel-days in 120 requests is a site batching a week at
a time, and the other one asking per channel-day. Freshness is read from the
same policy a run uses, `--refresh` and `cache.staleness` included, so today is
"to fetch" whatever is cached (see [`alwaysRefetchDays`](#how-caching-works)).

A site that cannot be planned — a channel list whose source is down, a config
this refuses to read — is **one row, not the end of the report**. A run reports
that site and grabs the other thirty-nine, so this does the same, and exits
**1** as the run would:

```
  bad.tv — could not be planned: source is down
  example.tv — 1 channel (in the config)
      1 channel-day: 0 cached, 1 to fetch in 1 request (1 channel × 1 day)

  1 of 1 channel-day to fetch, in 1 request
  1 site could not be planned
```

Both commands apply the selection — [`channels`](#keeping-only-some-channels)
or `--channels` — so `grab --dry-run` and `build --dry-run` report the same
counts for one config. What the report does not apply is `cover`: a channel
`cover` would leave to one site is counted for every site that offers it.

`--format json` gives the same thing as one document, with `window`, `totals`
(`failed` included) and a `sites` array — for a CI step that wants to fail when
a config would make more requests than someone expected. `build --dry-run`
reports the same and writes no guide.

### What a run said, explained

A run counts what it has no room to list: `(5 empty)`, `5291 requests`, a
merge's `36 nearly`. `--explain` lists one of them in full, on stderr, once the
run is done, and says what the list most likely means — and what to change for
it. It can be repeated, and each is written once, in the order asked for:

```sh
epg build --explain empty --explain requests --explain held
```

| Explains | For | What it lists, and reads |
| --- | --- | --- |
| `unmatched` | `build`, `merge` | every programme that nearly merged with another source's and did not, grouped by channel and source; a tolerance that would bring a group within reach, or a title rule that would join it |
| `empty` | `build`, `grab` | the channel-days a source answered with no programmes; why, from what the rest of the run answered |
| `requests` | `build`, `grab` | each site's requests by what they were for; where its time went, and what its failures mean |
| `held` | `build`, `grab` | the sites a source told to slow down; what each status means, how each hold ended, and the pace that earned them |

**`unmatched`** groups the near misses by channel, by the two sources and by
what kept them apart, then lists each one. Where most of a group agree on a
shift, it says by how much one source runs behind, and the `startToleranceMs`
that would reach them all — beside the config's own, where it uses the shipped
match — which joins those of them that each last longer than they are apart, a
shorter pair being two programmes in a row as far as the merge can tell; or
the `windowMs` that would let a matcher of the config's own be asked about
them. Where one source's titles go on past the other's after the same
separator, or begin with more before it, it says a `normalizeTitle` that cuts
there would join them. See [what counts as the same broadcast](#what-counts-as-the-same-broadcast):

```
5 programmes nearly merged, on 1 channel:
  ct1.cz, b.tv against a.tv:
    3 × starts too far apart: b.tv starts 7 minutes later on all 3 — a startToleranceMs of 420000 would bring them within reach (it is 300000), and join those whose shorter lasts longer than they are apart
    2 × titles differ: b.tv's titles go on past a.tv's after ": " on both, e.g. "DVTV: Jakub Kříž" / "DVTV" — a normalizeTitle that cuts them there would join them

Each of them:
  ct1.cz: 420s apart, starts too far apart — "Události" (b.tv, 06:07) / "Události" (a.tv, 06:00)
  …
```

**`empty`** reads each empty channel-day against the rest of the run: a source
empty on every channel-day it was asked about, whose `parseDay` may no longer
read what it sends; one with nothing after a day on any channel, which has not
published that far; a channel-day another source has programmes for, which
this one may know by another id; one every source asked about it is empty on;
and one this source alone is empty on, a gap in its listings. It claims nothing a
channel-day served from the cache, said unchanged by the source, or failed
could make untrue, since none of those says what it holds:

```
10 channel-days came back empty:
  skylink.sk: nothing after 2026-10-29 on any channel — it has not published that far yet: 2026-10-30..2026-10-31 (2 days), on 3 channels
  dvojka.sk (magio.tv): 2026-10-26 — nothing else says otherwise: off air, or a gap in magio.tv's listings
  joj.sk (magio.tv): 2026-10-25..2026-10-27 (3 days) — skylink.sk has programmes then: magio.tv may know it by another id, or have stopped carrying it
```

**`requests`** tables each site's requests — how long they were out to the
source, `waiting`, and how long they sat in its queue first, `in queue` — then
says where each site's time went, from `site:done`'s
[`msBy`](./api.md#what-a-run-cost-and-what-the-merge-made-of-it), and, where
one part is most of a second or more, what would change it:

```
Requests, by site and what each was for:
  site        label    requests  waiting  in queue  failed
  magio.tv    request         2    939ms       0ms
  skylink.sk  request        49   7310ms    2100ms
  skylink.sk  detail       5242     577s       44s  3242 × 404

Where each site's time went:
  magio.tv took 170s: 168s waiting for a local slot, 1204ms parsing and writing, 939ms on the source, 169ms on other things.
    Mostly waiting for one of the run's 16 local slots, which other sites' work held: a higher localConcurrency, or --threads, lets it in sooner.
  skylink.sk took 11m37s: 560s on the source, 90s held by the source, 22s under its own rateLimit, 15s parsing and writing, 10s on other things.
    Mostly waiting on the source, one request at a time: a concurrency above 1 would overlap them, where the source allows it.
    3242 of its 5242 detail requests were answered 404: the source has nothing at those addresses — ids it no longer knows, or details of programmes it has dropped.
```

**`held`** is what makes a [rate limit](./site-config.md#rate-limits-and-backoff)
visible. It says how each hold ended — as long as the source asked, cut short
by `backoff.maxMs`, which makes another one likely, or the fallback where the
source said nothing — and the pace the site kept while it had requests out and
was not held, which is what earned the holds, beside the `rateLimit` it sets,
or that it sets none:

```
1 site told to slow down:
  skylink.sk: held twice, for up to 60s at a time; concurrency down to 2, back up to 3
    2 × 429: too many requests — the source's rate limit
    As long as the source asked, once.
    Cut short by backoff.maxMs once, where the source asked for up to 120s: let go sooner than it wanted, the site is likely to be held again.
    It sent 5291 requests, 9.4 a second over the 560s it had any out unheld, with no rateLimit: a rateLimit below that pace would keep it from being held, at the cost of the time that takes.
```

Each is made of events the run says anyway — `merge:unmatched`,
`entry:fetched`, `site:done` and `pacing:held` among them — and keeps what it
is about whatever `--log-level` shows. What it reads into them it says as
likely, never as found: it has the run's events and the config, not the source.
It is for reading, so `--format json` is refused beside it; a program has the
same events as JSON through `--reporter json --log-level debug`. A cancelled
run explains nothing. Asking for all four costs a run about 2µs a channel-day,
measured on 7,000.

### `--offset`

`--offset` shifts the window only; "now" is unchanged, so staleness and the
`grabbedAt` stamp keep using the real current time and the post-grab prune
never removes a day inside the window. Negative values work in both the
`--offset -1` and `--offset=-1` forms.

### Which day is today

A day in the cache is a calendar date, and which zone's calendar is the
source's business — an XMLTV source files a programme under the day it falls on
in the offset it was written in, unless its `dayZone` says otherwise. Which of
those days is *today* is the run's, and `timeZone` is how it is said:

```ts
export default defineConfig({
  // ...
  timeZone: 'Europe/Bratislava',
  serve: { grab: grabEvery('24h', { at: '00:30' }) },
});
```

Today is where the window starts, which days `alwaysRefetchDays` fetches again,
what `epg try` asks for and, a day back, where a prune stops; and the window's
days run from midnight to midnight on that clock when the guide is
[clamped](#cleaning-up-the-output) to them. Left out, it is the process's own
zone — what `TZ` says, and UTC in a container that sets none — and a schedule's
`at` is read on the same clock, so the two cannot disagree. Set it when the
machine's clock is not the guide's: a server in UTC grabbing for Bratislava
would otherwise take half past midnight there for the day before, refetch the
day that has just ended, and stop a day short.

A source whose days are on another calendar says so with its own
[`dayZone`](./site-config.md#reference) — Schedules Direct's are always UTC —
and the run covers its window with that calendar's days: it fetches the ones
the window's hours fall on, which is one more at one edge, and files their
programmes into its own days as it merges, each in the day it starts in — what
a source's day runs on into past its own midnight included, and the one
already on air as the window begins, as a source on the run's calendar would
have it. The cache keeps them as the source keyed them, and a prune keeps the
extra day.

A site's own code is told both: every context it is handed carries the run's
`timeZone` and the site's `dayZone`, and reads a wall clock with
[`at`](./site-config.md#times-of-day).

Two things follow from the source's clock being elsewhere. A run east of it
reaches a day back for the hours between its midnight and the source's, and
once the source's own midnight has passed too, that day is the source's
yesterday: a run starting today stops asking for it, and the guide reads what
the cache already holds. And which of its days `alwaysRefetchDays` fetches
again goes by the hours rather than the dates — every day of the source's that
overlaps the run's today and the days after it. At half past midnight in
Bratislava both UTC days its today spans are refetched, where going by the
date would refetch only the one that is ending.

## How caching works

Each `site + channel + day` is one cache entry — one file,
`<dir>/<site>/<channel>/<day>.ndjson`, beginning with when it was grabbed and
how much it holds. A staleness check reads that much of it and no more. Beside
those, a site may keep a little of [what it remembers between
runs](./api.md#what-a-site-remembers-between-runs) — `<dir>/<site>/<key>.json`,
one file per group, holding no listings and left alone by a prune. On every
run a channel-day is refetched only when:

- it is not cached yet (e.g. day 14 after a day passed), or
- it is within `alwaysRefetchDays` from today (near-term EPG changes often), or
- it was grabbed more than `maxAgeDays` ago, or
- it holds no programmes and was grabbed more than `emptyMaxAgeDays` ago, or
- it was written in a shape this version does not read, or
- the policy says to refetch the whole window (`refetchAll`, i.e. `--refresh`).

A shape this version does not read is what an entry's own `schema` number is
for: it records what the entry is, beside when it was grabbed and the version
that wrote it, so an upgrade that changes how entries are stored refetches them
instead of misreading them. Nothing migrates — a day of listings costs one
request — and no old cache has to be deleted by hand.

Everything else is served from disk. A run says how many channel-days came back
empty (`Grab done: 42 fetched (3 empty), …`), since nothing else would: no
request failed, and the entries are cached like any other. Days older than
yesterday are pruned automatically after a grab (disable with `cache.prune:
false`). Where one cannot be removed, `epg build` or a `tv_grab_*` program still
writes its guide before it says so.

A refetched channel-day need not mean a download. A site with
[`conditionalGet`](./site-config.md#asking-only-when-it-is-worth-it) asks the
source whether anything has changed — with an `ETag`, a `Last-Modified`, or the
entry's own `grabbedAt` — and a `304` keeps what is cached: nothing written,
`grabbedAt` unmoved, and counted separately (`…, 3 unchanged, …`) from the
channel-days a run never asked about at all.

Passing a `signal` cancels a run: what is still queued — requests, staleness
checks, cache writes — is dropped rather than started, and what is in flight
aborts through the client it was issued on. The grab resolves with the partial
summary rather than rejecting, so the channel-days that landed are cached and
counted, and `failed` holds only what was actually interrupted instead of one
entry per channel-day the run never reached.

Cache work is queued too, and separately from requests: the staleness sweep at
the start of a run and each channel-day's `parseDay`-and-write go through one
queue for the whole process, `localConcurrency` wide (default 16). A site's
`concurrency` and `rateLimit` are about being kind to *that source*, so cache work
neither waits behind a rate limit nor takes a request's slot — what this bounds
is open files and how many parsed programme lists are alive at once, which a
14-day window over a few hundred channels would otherwise start all at once.
Writes are queued ahead of sweep reads, since a response already fetched is held
in memory until it is written while a staleness check only finds more to do.
Raising it is worth pairing with `UV_THREADPOOL_SIZE`, which is what actually
runs Node's file operations (four threads by default).

A parse that is waiting on a request of its own — a detail fetched through
`ctx.http` or `ctx.paced` — gives its slot up for as long as it waits for the
answer, and takes one back, ahead of parses that have not started, before it
goes on: reading the body of a call through `ctx.http` is done on the slot it
took back. Waiting on the
network is neither of the two things this bounds, and holding the slot through
it let one site that fetches a detail per programme fill every slot in the run
with parses waiting on its own pacing: every other site's parses, however
cheap, then queued behind it.

### Looking inside the cache

An entry is kept as its codec's bytes, so a `cache.sqlite` row holds a blob and
`sqlite3` shows nothing worth reading. `epg cache` reads a cache the way a run
does, through its driver, whichever driver that is:

```sh
epg cache stats                       # how much is cached, per site
epg cache show example.tv             # every programme cached for a site, as XMLTV
epg cache show example.tv one.example.tv 2026-07-17 --format json  # one day, a programme per line
epg cache state example.tv            # the groups a site remembers between runs
epg cache state example.tv validators --keys   # only the keys one of them holds
epg cache prune --before 2026-07-01   # drop the days before that one
```

Looking changes nothing — a sqlite cache another version wrote included, whose
tables only a run replaces. An entry a run could not vouch for — written in a
shape this version does not read, or with a meta nobody can read — is counted
as unreadable by `stats`, and one the config's `invalidate` voids as voided;
`show` leaves either out, with a line on stderr saying why, and one whose
programmes do not read as well. It stays where it is. A run removes it — one
with a bad meta when it first asks about the day, one with bad programmes when
it reads them, saying so as a warning of the site's — and a run grabs the day
again, as long as the site is still in the config.

An entry the store could not open at all — a file this user may not read — is
said on stderr, and counted as one that could not be read, by `stats`, or left
out by `show`; the look goes on to the rest. A run fails on one, so it is worth
the line. A channel's directory this user may not read is an error of the
look's own, since what is in it cannot even be counted; only a directory beside
the sites — a mount's `.Trash-0` — is passed over.

`show` writes to stdout, as XMLTV indented by two unless `--indent` says
otherwise, and takes no `-o`, `--profile` or `--extensions`: it shows what is
cached, not a guide.

`stats` reads only what each entry says about itself — when it was grabbed and
how many programmes it holds — so for a cache of files it opens every entry but
reads none of the listings. `show` and `state` exit 1 when there is nothing for
what was asked, or nothing of it this version can read; `stats` reports an
empty cache and exits 0.

A [driver of your own](./api.md#a-driver-of-your-own) answers all of this through its
`list()`.

### Sites in threads of their own

Every site's code runs on one thread by default, and so does every site's
parsing. A `parseDay` that works through a big document in one go holds that
thread, and every other site's responses wait to be read until it lets go: a
site whose requests take 50ms can measure them in seconds, beside a site whose
parsing has nothing to do with it. `grab:done`'s `loopMaxMs` is how you tell
that is happening.

`threads` runs the sites in worker threads instead: `true` (or `--threads`)
for one thread per core, a number (`--threads=4`) for at most that many. Every
site still runs at once. With as many threads as sites each has one to itself;
with fewer, a site goes to whichever thread is running fewest, and shares it. A
config of one CPU-heavy site (300ms of synchronous parsing per channel-day) and
one that only waits on the network, run through `epg build`:

| | the network site's requests | the network site took |
|---|---|---|
| one thread | 645ms on average, 4,809ms at worst | 5,346ms |
| `--threads` | 50ms on average, 51ms at worst | 588ms |

The CPU-heavy site takes as long either way. It is only kept to itself.

What it costs:

- **About 25 MiB and a second to start, per thread.** Nine measured 1.2s to be
  ready and 223 MiB together, which is what a number below the count of sites
  is for. Threads start as sites need them, so a pool larger than the sites
  costs no more than one the same size. Worth it for a run that is slow because
  of its own parsing, not otherwise. A site that shares a thread is still held
  up by the other sites' parsing in it. A whole-document source that streams (a published
  guide, `defineXmltvSite`) yields as it goes and rarely needs one. If it only
  keeps a few of the guide's channels, it already steps over the rest.
- **The config module is read again in every thread.** A thread cannot be
  handed a site, because a site is functions, so it imports the config file and
  finds its site by name. Whatever the module does when it is read happens once
  more per thread. A config function runs again, so one that fetches a token
  fetches it again. And anything two sites share at the top of the module, such
  as one token or one rate limit, is no longer shared between threads.
- **Threads are kept for the life of the process.** A thread reads the config
  module once, when its first site arrives, and is reused by later runs, so
  `epg serve` grabs every night with the code it started with, as it does
  without threads. Edit the config, and restart it. A thread running nothing
  does not keep a process from exiting.
- **Only a config run from a file.** The `epg` command knows which file it
  loaded. A program calling `build`, `runGrab` or `serveGuide` itself passes
  `configModule`: a path or URL whose default export is the config. It must be
  a module of its own, since every worker would otherwise run the calling
  program again. `threads` without one fails before any site is asked for its
  channels. A `tv_grab_*` shim runs its sites in one thread whatever the config
  says, since a thread importing the config would not have the answers in the
  shim's `.conf`.
- **A channel's `data` is copied.** The channel lists settled before the grab
  (by `--channels`, `cover` or `build`) are copied to the threads, which is one
  reason `data` must be [plain values](./site-config.md#a-channel-list-that-has-to-be-fetched)
  — with or without threads, since a list kept in the cache is copied too. A
  site whose channel data holds anything else is refused with a message, rather
  than handed a copy that has lost what made it one.
- **Writes cost the main thread less, not more.** A thread encodes each
  channel-day with the codec its store names and sends the bytes over, and the
  main thread only stamps and saves them: 3.5ms for 3,500 programmes (2.6 MiB)
  with the ndjson cache, the default, against 41 for the same write without
  threads, and about the same for xmltv and memory. Sqlite saves less, 24ms
  against 59. SQLite writes the bytes on the thread that holds the database,
  once into its log and again when it checkpoints. A driver with a [codec of
  its own](./api.md#epg-toolscache) is sent the programmes instead, since a
  thread cannot be handed code, and the main thread encodes them itself:
  half as much again as the same write without threads.

What stays on the main thread: the cache, which every site's worker writes
through, so there is still one writer and any driver works. Also the reporter,
which hears each site's events as they happen, and the merge. The channel lists
are settled there too, with `cover` and `--channels` applied, and handed to
each worker — always for `build`, and for `grab` when there is a
[`channels`](#keeping-only-some-channels) selection or a `cover` that can take
channels away (`'first'` or a function). Otherwise a thread resolves a site's
`channels` function itself. A list settled before the grab is fetched through
the site's own queue, so its `rateLimit` and its hold on a `429` apply to it; a
site grabbed on the main thread carries on with that same queue and state, but
a site in a worker starts a queue of its own there, which knows nothing of the
fetch. `localConcurrency` bounds the parsing in each thread, and the cache work
of all of them together. `loopMaxMs` is the main thread's, so with threads it
no longer counts what the sites' parsing costs.

Cancelling a run with threads waits for each site to wind down — to finish the
write it started, save its state and say what it did — so the summary it
answers with is the whole of what reached the cache.

## Merge strategies

When several sites cover the same `xmltvId` (site order in `sites` = priority):

Two questions, and they are separate options because they are separate
questions: **who grabs** the channel, and **how what was grabbed is combined**.

- `cover` — who grabs it
  - `all` (default) — everybody who has it
  - `first` — the first covering site, and the others are **not grabbed**: the channel is taken off the lists of the sites below it before the run starts, so what the merge was going to discard is never fetched. For a lineup assembled from several providers in preference order, this is one request per channel instead of one per provider
  - a **function** — the same decision per channel rather than once for all of them, given every site's offer of it; see [choosing per channel](#choosing-per-channel)
- `channelStrategy` — how the ones that did grab it are combined
  - `merge-programmes` (default) — one `<channel>` with metadata merged from all covering sites (display names unioned by `(lang, value)`, icons by `src`, priority site first), programmes combined from all covering sites
  - `first-wins` — one `<channel>`, programmes only from the first covering site. The others are still grabbed, so switching to a strategy that uses them costs no refetch
  - `keep-all` — no deduplication
- `programmeStrategy` (for `merge-programmes`)
  - `merge` (default) — programmes describing the same broadcast become one element; language-tagged fields (`title`, `desc`, `category`, …) are unioned within each language — grab the same channel from a Slovak and an English source and get both languages in one programme, and two spellings of one Slovak title as one; see [texts that say the same thing](#texts-that-say-the-same-thing)
  - `concat` — keep all programmes sorted by start
  - `backfill` — the first covering site contributes everything it has, and a lower-priority one only what falls in a hole it left; nothing is combined — see [filling the gaps](#filling-the-gaps)

`cover` is read by the grab as well as by the merge, so `epg grab`, `epg build`
and `epg serve`'s own grabs all stop asking — and each site says how many
channels it left to another. What it costs is the other site's copy: where
`first-wins` has it cached and switching strategy is free, here the days are not
there, and asking for them later is a fetch.

### Choosing per channel

`cover: 'first'` says the site highest in the config takes every contested
channel. A function says it per channel, against what each site offers:

```ts
merge: {
  cover: ({ xmltvId, offers }) => {
    // Whoever has a picture for it, and the first site otherwise.
    const best = offers.find((offer) => offer.channel.logo !== undefined);

    return best ? [best] : offers.slice(0, 1);
  },
}
```

It is asked **once per contested channel** — a channel one site offers is not a
question — and **before the grab**, so a channel left to one site costs the
others nothing. Each offer is `{ site, channel }`: the site's name as the config
spells it, and that site's whole entry, `logo`, `siteId`, `data` and all.

Return the offers to keep, as objects or as site names. `undefined` keeps every
one of them, and `[]` means nobody grabs it. The returned *order* is not a
priority — that stays the order of `sites` — so choosing a single offer is how
a lower site wins a channel. What is kept is then combined by
`channelStrategy`, which is the other half of the question.

Two things it cannot do, both for the same reason. It sees what a site **says
about a channel**, not what that site's listings turn out to hold, so "whoever
has programme images for it" is a question only the merge can answer, and only
after both were fetched. And a rule that keeps a site offering nothing is told
so — a misspelled name reads exactly like a decision against everybody.

### What counts as the same broadcast

Sources rarely agree to the second: one publishes the schedule on a five-minute
grid while another carries the real start. Matching on the instant alone would
leave two elements per programme, which is the one thing merging is for — so
`merge.match` decides, and by default:

| field | default | what it does |
|---|---|---|
| `startToleranceMs` | `300_000` | How far apart two starts may be and still be one broadcast. `0` matches the instant exactly. |
| `titles` | `'when-shifted'` | When titles must agree: only for starts that differ (`when-shifted`), for every pair (`always`), or never (`never`). Titles are compared case- and accent-insensitively, with whitespace collapsed; nothing a programme carries is rewritten. |
| `normalizeTitle` | the above | How a title is reduced before two are compared. For what a *provider* adds rather than how it spells things — `Správy` against `Správy TV`, `Film: Casablanca` against `Casablanca`. |

A five-minute window is safe because a shifted pair has two more hurdles: it
must agree on its title, and — when both sides say where they end — the shift
must be **smaller than the shorter of the two durations**. Programmes that
follow one another are separated by exactly the earlier one's duration, so that
last rule is what keeps two same-titled three-minute clips apart however wide
the tolerance is.

Inside one source's own list none of this applies: two entries in a schedule are
two broadcasts, and only entries naming the identical instant are pooled.

**To see which of these to change**, `epg merge --explain unmatched` lists
every programme that nearly merged and did not — both titles, both sites, how
far apart — and says what kept them apart: the titles, which `normalizeTitle`
answers; the starts, which `startToleranceMs` does; or the durations, which
say they are two programmes in a row, or one within the other, and are better
left so. Where a group of
them agree, it says the tolerance that would bring them within reach, or the
title rule that would join them.

**A title rule is the cheap fix.** Where two sources describe the same
broadcast but one prefixes or suffixes its titles, `normalizeTitle` says so in
a line and everything else — the tolerance, the duration guard — keeps working:

```ts
merge: {
  match: { normalizeTitle: (title) => title.replace(/^film:\s*/i, '').toLowerCase() },
}
```

For a source pair no option describes, pass a predicate — **with the window it
needs**:

```ts
merge: {
  match: {
    windowMs: 600_000,
    matches: (a, b) => a.episodeNum?.[0]?.value === b.episodeNum?.[0]?.value,
  },
}
```

A bare function still works and is asked about *every* programme on the
channel, because a function that never said how far it looks might look
anywhere. On a fortnight of listings that is every pair, which is where a
custom matcher stops being quick — the window is what keeps the walk short.

```ts
merge: { match: (a, b) => … }   // correct, and linear in nothing
```

### Texts that say the same thing

Two programmes that are one broadcast become one element, and their titles,
descriptions and categories come together within each language. Two sources
rarely write them the same to the letter — `DJ Mixes premiere` and
`Dj Mixes Premiere`, `Film` and `film`, a teaser cut off with `…` beside the
whole of it — so the guide takes such texts for one and writes the
higher-priority source's:

| field | default | the same when |
|---|---|---|
| `title`, `subTitle` | `'match'` | the match's `normalizeTitle` makes them the same — by default case, accents and spacing aside, so a title rule that loosens what is one broadcast loosens what is one title too |
| `desc` | `'contained'` | one contains the other as whole words, but for case, spacing and a trailing `…` — a teaser cut off with `…` may end part way through one; the one containing it stands where the other stood, so a fuller description from a lower-priority source replaces the teaser it completes, while `Krimi` beside `Krimiseriál o …` stays |
| `category`, `keyword` | `'caseless'` | they are the same but for case, spacing, hyphens and underscores — as a [profile](#output-profiles) finds a category's genre, so `Sci-Fi` and `Sci Fi` are one |
| `country` | `'country'` | they name one country, however written — `DE` and `Germany`, `USA` and `United States` — read with [`countryCode`](./xmltv.md#countries) in the text's own `lang` and in English; one it cannot read is compared as `'caseless'` compares |

`'country'` compares within a language, as every mode does, so a source that
writes a country in Slovak and in English keeps both. A
[profile](#countries-written-one-way) is what writes every country one way —
as a code, or in the languages the consumer reads — and once. `'country'` is
for `country` alone, and refused on any other field.

`merge.union` sets any of them to another mode: `'exact'` for the texts as
the sources gave them, as every field had them before, any of the others,
`{ contained: fn }` to take a source's own suffix off a description before it
is compared as `'contained'` compares, or a function of your own, under which
two texts are one when it answers the same for both. `union: 'exact'` sets
every field exact at once.

```ts
merge: {
  union: {
    // A source that signs off every description with its own note.
    desc: { contained: (value) => value.replace(/\s*\(skryté titulky\)$/, '') },
    // Two sources that number seasons differently: `Priatelia I.` and `Priatelia`.
    title: (value) => value.replace(/\s+[IVX]+\.?$/, '').toLowerCase(),
  },
}
```

It applies as each programme is written, whatever sources it came from, and
not as two are merged: matching decides what is one broadcast by its titles,
so it sees every one of them, and a later source's spelling still matches the
spelling a texts rule will leave out. Different languages are never compared
— a missing language and an empty one are the same — and nothing a programme
carries is rewritten: a text is kept or left out whole. A field or a mode it
does not know is refused as the config is loaded, before anything is grabbed.

### Cleaning up the output

Two defects arrive from almost every source, and the guide is in a position to
fix both because it has the programme that follows:

| field | default | what it does |
|---|---|---|
| `fillStop` | `true` (cap 6 h) | A programme with no `stop` gets the next one's start — capped, so the gap where a channel goes off air for the night stays a gap instead of becoming one nine-hour programme. `{ maxMs: 1_800_000 }` for a cap of your own, `false` to leave ends missing. |
| `clipOverlaps` | `true` | A `stop` that reaches past the next programme's start is pulled back to it. |
| `dropContainers` | `true` | Drop a programme that wholly contains two or more others — a magazine block published beside its own parts. `clipOverlaps` cannot reach it, and without this the guide genuinely overlaps. |
| `clampToWindow` | `false` | Leave out programmes starting outside the guide's window, [the one still on as it begins](#across-the-day-boundary) included. Off, because a source handing back a few hours past the last day is giving you something. |
| `fillGaps` | `false` | Put a placeholder where the schedule says nothing — see [filling the gaps](#filling-the-gaps). The one rule here that **invents**, which is why it is off. |
| `transform` | — | The last word on every programme: `(programme, { xmltvId, next, timeZone, log, warn }) => programme \| null`. |

A programme with no end is what a consumer can do least with — tvheadend shows
a zero-length event, some players nothing at all — and two programmes claiming
the same minute means it has to guess which is on. Both are why `tv_sort` exists
in the Perl suite; here they are the default.

**A magazine block is the third.** Some sources publish `Breakfast` 06:00–09:00
*and* the `News` and `Weather` inside it. That is not a programme overrunning
the next one, so `clipOverlaps` leaves it alone — correctly, since a container
shares its start with the first thing it contains and pulling its `stop` back
would leave a programme of no length. What comes out is a guide with real
overlaps in it, which [`epg validate`](#validating-a-guide) reports as an error.
`dropContainers` keeps the parts and drops the block, because the parts are the
finer answer to what is on at 06:30. It takes **two** contained programmes: one
is as likely a source's rounding, which is `clipOverlaps`'s job, and dropping on
it would throw a programme away over a minute. `tv_remove_some_overlapping` is
the same rule in the Perl suite.

The last programme of a channel keeps no `stop`: there is nothing after it to
take one from. Neither rule invents anything — the end comes from the next
programme's start or not at all. `fillGaps` is the one that does invent, and is
off for that reason.

`transform` runs **after** those two, so it sees the `stop` they settled and the
programme that follows (`next`):

```ts
merge: {
  transform: (programme, { xmltvId }) => ({
    ...programme,
    category: programme.category?.map((c) => ({ ...c, value: GENRES[c.value] ?? c.value })),
  }),
}
```

Returning `null` or `undefined` leaves the programme out, but the rules have
already run, so the gap stays — unless `fillGaps` is on, which covers it with
placeholder blocks. To drop something and have the gap **close**, use
[a site's own `transform`](./site-config.md#fixing-up-one-source), which runs
before them — or `clampToWindow` for what falls outside the window. Dropping a
source's own padding is the case to watch: through the guide's `transform` with
`fillGaps` on, you replace it with padding of a different shape rather than
closing up.

It also carries `log` and `warn`, for the thing a mapping like the one above
always turns out to need — saying which category it had no mapping for:

```ts
transform: (programme, { xmltvId, warn }) => {
  const unmapped = programme.category?.filter((c) => GENRES[c.value] === undefined);

  if (unmapped?.length) {
    warn('no genre mapping', { xmltvId, categories: unmapped.map((c) => c.value) });
  }

  return programme;
}
```

These arrive as `merge:note` and `merge:warning` rather than the `site:note` a
site's own code sends, and carry no site — the code is the config's own, so
there is nobody to attribute it to.

### Filling the gaps

A channel's day is rarely fully covered. A source stops publishing at midnight,
drops an afternoon, or has nothing at all for a channel it lists. Two things can
close that, and they are meant to be used in that order.

**Real data first.** `programmeStrategy: 'backfill'` lets a lower-priority
source contribute only what the higher-priority one is missing:

```ts
merge: { programmeStrategy: 'backfill' }
```

Where both describe a broadcast the higher one's is kept **whole** — nothing is
combined, which is the whole difference from `merge`. That is what you want from
a good-but-partial primary and a broad-but-worse fallback: the good source's
titles and descriptions, and the other one's coverage of the hours it does not
reach.

Two things it does deliberately. A programme with no `stop` is taken to run to
the next start of its own list, capped at six hours — the same reading `fillStop`
will make later, so the two agree about where a hole is; without it a list of
bare starts would look entirely empty and backfill would be `concat`. And a
candidate that only **partly** fits a hole is dropped rather than clipped:
clipping would pull back the `stop` of the programme that outranks it, and
moving a start would be a lie about when a broadcast began. Two sources on
different grids may therefore contribute nothing at the seam.

**Then a placeholder for what is left.** `fillGaps` puts synthetic programmes in
the holes:

```ts
merge: {
  fillGaps: {
    blockMs: 30 * 60_000,   // one block, the default
    minMs: 60_000,          // ignore anything shorter, the default
    maxMs: 6 * 60 * 60_000, // leave a longer gap alone as genuinely off air
    edges: true,            // the window's start and end too, the default
    title: 'No information',
  },
}
```

| field | default | what it does |
|---|---|---|
| `blockMs` | 30 minutes | How long one block runs. A three-hour hole becomes six blocks, not one three-hour programme, because a single long bar reads as a real broadcast |
| `minMs` | 1 minute | Leave a shorter gap alone. Sources publishing a nominal duration against real starts leave gaps of seconds all day; without a floor a channel collects hundreds of forty-second placeholders |
| `maxMs` | unset | Leave a longer gap alone. The judgement `fillStop`'s six-hour cap already makes, offered rather than assumed |
| `edges` | `true` | Fill from the window's start to the first programme and from the last to the window's end. A channel with nothing at all is edges and nothing else |
| `title` | `'No information'` | What a block says, or `({ xmltvId, gapStart, gapEnd, index }) => string` |
| `programme` | — | The last word on a block: return it, a different one, or nothing to leave it out. Where a `category` or a `desc` would go |

Blocks are laid **end to end and half-open**, and the last of a gap is truncated
to it rather than overrunning — so a filled guide still passes
[`epg validate`](#validating-a-guide) with no overlaps. The title carries no
`lang`: the guide cannot know the channel's language, and the wrong one is worse
than none.

`gapStart` and `gapEnd` are the whole gap's, as [`XmltvDate`s](./xmltv.md#dates)
in the offset the block is written in, so a block can take either as it is. This
fills each gap with one block, however long it is:

```ts
fillGaps: {
  programme: (block, { index, gapEnd }) =>
    index === 0 ? { ...block, stop: gapEnd } : undefined,
}
```

**Be clear about what this is.** Everything else in this section reshapes what a
source gave you. This adds programmes no source reported, so a guide it has
touched is no longer a record of what anyone said — which is why it is off by
default. The reason to turn it on is a consumer that handles a partly-covered
day badly; measure yours before assuming it is the problem.

Three limits. A programme with no `stop` leaves the gap after it unmeasurable, so
it is skipped rather than guessed at — with `fillStop: false` that is nearly
every programme, and `fillGaps` will do little but the leading edge. A gap is
filled no further than a day past the guide, which is as far as a source's own
day runs on, so that one programme with a wrong year does not have the years up
to it filled. And it does nothing under `channelStrategy: 'keep-all'`, where a
channel has more than one entry and each would fill the other's silence; it says
so once rather than doing it.

`epg filter` does not fill: it subsets a guide somebody else wrote, and never
runs a merge.

### Across the day boundary

A cache entry is a channel-day, but a source's idea of a day is its own — plenty
run 06:00 to 06:00, and plenty repeat the programme spanning midnight in both
days' payloads. So a day is held back as the guide is written and merged with
the next one before it is emitted: a programme two adjacent days both reported
appears once, and programmes come out in start order across the boundary (under
`concat` too, which keeps both copies but no longer emits them out of order).
The working set is two days of one channel — flat in the size of the guide,
whichever way.

The guide's first day has one before it as well, and what is still on as the
guide begins is in that day's entry: a film from 23:00 to 01:30, or the whole
night of a source whose day runs 06:00 to 06:00. So where nothing a channel has
for the first day has begun by midnight, the guide reads the day before it too,
each source's up to where its first day begins, and a prune keeps that day.
Nothing is requested for it: an earlier run left it in the cache, and the very
first run does without. So does a guide that starts on a day still to come
(`--offset 1`), since what is on as that day begins is the end of a guide of the
days before it. A site on [another calendar](#which-day-is-today) may have it in
either case: the day of its own that covers the first hours began before them.

Cache entries are read **ahead of the writer**, `localConcurrency` of them at a
time (`readAhead` on `generateGuide` directly). A merge is otherwise all
waiting: read a channel-day, write it, read the next — and since writing is
quick and reading is not, a few hundred channels over a fortnight is thousands
of round trips taken one at a time. Reading ahead overlaps them without giving
up the order, and the window is what bounds the memory, so what is alive at once
is those two days plus the entries already read. On a warm page cache it is
worth around 1.3× on 1,400 channel-days, and more wherever a read costs more
than a local SSD's — an SD card, a network share, a Raspberry Pi.

## Derived channels

A `+1` channel carries the same schedule as its base an hour later. That is
arithmetic on days already in the cache, not a second source to grab — so
declare it and it costs nothing:

```ts
export default defineConfig({
  sites: [/* … */],
  derived: [
    { xmltvId: 'skyone.plus1.uk', from: 'skyone.uk', offset: 60 },
    { xmltvId: 'markiza.plus1.sk', from: 'markiza.sk', offset: 60, name: 'Markíza +1' },
  ],
});
```

| field | type | default | what it is |
|---|---|---|---|
| `xmltvId` | `string` | **required** | The new channel's id. Nothing else may produce it. |
| `from` | `string` | **required** | The `xmltvId` it shifts — any site's channel, or another derived channel. |
| `offset` | `number` | **required** | Minutes, and under a day. `60` is a `+1`; a negative value shifts earlier, and `0` is the same channel under a second id. |
| `name` | `string` | the source's name with the shift appended | Its display name. The shift is appended only for a whole number of hours; any other, or none, keeps the source's name as it is, and the merge warns. |
| `logo` | `string` | the source's | An icon of its own. |
| `lang` | `string` | the source's | The language of `name`. |
| `channelInfo` | `(element) => XmltvChannel` | — | The last word on the `<channel>` element, given the one this would have emitted. |

[`epg channels`](#which-channels-will-get-no-guide) is what usually sends you here. Shown a
playlist wanting `Sky One +1`, it refuses to map it onto `skyone.uk` — an
hour-wrong schedule is worse than none — and reports that it *looks like* a
shift of it instead. Declaring one is how that gets answered, and the report
stops asking: the default name is the one a playlist uses, so the channel then
matches by name even before its `tvg-id` is set.

`from` may name another derived channel. A chain is resolved to its root with
the offsets summed, since a shift of a shift is one shift, and it takes its name
from that root — so a `+2` reads as one.

An `offset` of `0` gives a channel a second id, for a playlist whose HD entry has
a `tvg-id` no site produces:

```ts
{ xmltvId: 'skyone.hd.uk', from: 'skyone.uk', offset: 0, name: 'Sky One HD' },
```

**A lineup nobody writes down takes a function instead of a list.** It is asked
once per run, with the channels the sites resolved to, as
[`cover`](#merge-strategies) leaves them — so a `+1` follows a lineup that a
provider sync rewrites between grabs, which a list cannot: `epg serve` reads its
configuration once and goes on serving under it.

```ts
derived: ({ channels }) =>
  channels
    .filter((channel) => (channel.data as { timeshift?: boolean } | undefined)?.timeshift)
    .map((channel) => ({
      xmltvId: `${channel.xmltvId}.plus1`,
      from: channel.xmltvId,
      offset: 60,
    })),
```

It is asked where the channel lists are — once for a `build`, so the grab and
the merge agree about what exists, and once per snapshot under `epg serve`
rather than once per request. `warn` and `log` go where a `merge.transform`'s
do, which is the only place a declaration that decided *not* to shift something
can say so.

**What moves:** the start, the stop, and the PDC/VPS starts. Not `<date>`, which
is the year the programme was made, and not `previously-shown`, which describes
a real earlier airing on a real other channel. Each time keeps the UTC offset it
was published in, so a guide written in `+0200` stays in `+0200`.

**What it costs:** no requests, but a second read. A derived channel reads its
source's cached days again, so a channel with three derivations is read four
times, and each site's `transform` runs over the same rows four times. Write
transforms that do not care how often they run.

**The hole at one end.** A `-1` channel's last hour would have to come from the
day *after* the window, which was never grabbed — so the guide's last hour of a
`-1` channel is empty. Make the guide a day longer than you need (`days: 8`), and
the hole is in the day you do not. A `+1` channel's first hour comes from the day
*before* the window, which [the guide reads](#across-the-day-boundary) once an
earlier run has cached it, and its last hour spills past the end (kept by
default, like any spill; `clampToWindow` removes it).

**Limits.** An offset must be under a day: the merge holds a day back and emits
what no later day can reach, and a bigger shift would spend the margin that
leaves for sources whose own day runs 06:00 to 06:00. A day's shift is the same
schedule again anyway. A declaration that cannot be right fails the run — a
cycle, an id a site already produces, an offset of a day or more. One whose
`from` no site produces only warns and is skipped, since a fetched channel list
that came back short does that, and `epg serve` must not stop for it.

A derived channel is listed and selectable in a generated `tv_grab_*` too, so
tvheadend can map it. Selecting it pulls its source in behind it, since there is
no shifting a channel nobody grabbed.

---

[← README](../README.md) · [Site configuration](./site-config.md) · [XMLTV parser](./xmltv.md) · [XMLTV grabber](./tv-grab.md) · [Programmatic API](./api.md)
