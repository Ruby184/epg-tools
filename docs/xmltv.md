# XMLTV parser, serializer and builders

The `epg-tools/xmltv` entry point is the standalone half of this package: a
streaming XMLTV parser, a streaming serializer, a fluent builder API for
constructing guides, and the date helpers that back both. It pulls in nothing
else — no grabber, no cache, no config loading, and no runtime dependencies —
so it is usable on its own. The one thing it loads from the rest of the package
is `GrabberError`, which the serializer throws for a bad
[`baseUrl`](#serializing), and whose module imports nothing itself.

```ts
import { parseXmltvFile, writeXmltvToFile } from 'epg-tools/xmltv';
```

- [Parsing](#parsing)
  - [Parse options](#parse-options)
  - [Warnings](#warnings)
- [Serializing](#serializing)
- [Node stream Transforms](#node-stream-transforms)
- [Builders](#builders)
- [Dates](#dates)

See also: [Programmatic API](./api.md) for the full export map,
[Benchmarks](../README.md#benchmarks) for how it measures up.

## Parsing

Three entry points, all taking the same [parse options](#parse-options):

| function | takes | gives |
|---|---|---|
| `parseXmltvFile(path, options?)` | a file path | `AsyncGenerator<XmltvParseEvent>` |
| `parseXmltvStream(source, options?)` | any iterable of string/`Uint8Array` chunks | `AsyncGenerator<XmltvParseEvent>` |
| `parseXmltvString(xml, options?)` | a whole string | `XmltvDocument` — everything collected |

The streaming forms hold **one element at a time**, whether the guide is 16 MiB
or 16 GiB:

```ts
import { parseXmltvFile } from 'epg-tools/xmltv';

for await (const event of parseXmltvFile('guide.xml')) {
  if (event.type === 'programme') {
    console.log(event.value.start, event.value.title[0]?.value);
  } else if (event.type === 'warning') {
    console.warn(`${event.value.code} at line ${event.value.line}: ${event.value.message}`);
  }
}
```

An event is `{ type, value }` with `type` one of `meta`, `channel`, `programme`,
`processing-instruction` or `warning`. `meta` carries the root `<tv>` attributes
and arrives first — unless the document opens with a
[processing instruction](#processing-instructions), which is genuinely there
before the root is.

`parseXmltvString` is the synchronous whole-document form other XMLTV parsers
offer — the same shape as `@iptv/xmltv`'s `parseXmltv`, but it also hands back
the `warnings` most parsers do not expose at all:

```ts
import { parseXmltvString } from 'epg-tools/xmltv';

const { meta, channels, programmes, warnings } = parseXmltvString(xml);
```

It is exported from `epg-tools/xmltv` only, not from the package root.

### Processing instructions

XML's own way of addressing one reader: `<?target data?>`, ignored by everything
that does not know the target and constrained by no DTD. The parser yields each
one as it comes (never the XML declaration, which only looks like one), and
`parseXmltvString` collects them in document order:

```ts
const { processingInstructions } = parseXmltvString(xml);
// [{ target: 'epg-cache', data: '{"grabbedAt":"…"}', position: 'root' }]
```

Writing them back is the same shape: `writeXmltvStream` takes
`processingInstructions` beside its channels and programmes,
`XmltvSerializeStream` accepts `{ type: 'processing-instruction', value }` events
— so a parse piped into a serialize keeps them — `XmltvDocumentBuilder` has
`.processingInstruction(target, data?, position?)`, and
`serializeProcessingInstruction` writes a single one.

Only the top level: one inside a `<programme>` or a `<channel>` is skipped like a
comment, since there is nothing in the parsed element to hang it on.

#### Position

`position` is where one sits relative to the root element. The parser reports
where it found it and the serializer puts it back there, so a document survives
a round trip unchanged:

| `position` | Where it goes |
| --- | --- |
| `'prolog'` | Before `<tv>`, after the DOCTYPE |
| `'root'` | Inside `<tv>`, among the channels and programmes |
| `'epilog'` | After `</tv>` |

It is **required**, because it is the whole of where the instruction goes: one
placed by a default rather than by intent is one that comes back out of a parse
somewhere other than where it went in. `.processingInstruction()` on the builder
defaults it to `'root'`, which is the place to be brief about the common case.

```ts
new XmltvDocumentBuilder()
  .processingInstruction('xml-stylesheet', 'type="text/xsl" href="guide.xsl"', 'prolog')
  .processingInstruction('epg-cache', '{"programmeCount":1}')
  .toXml({ indent: 2 });
```

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE tv SYSTEM "xmltv.dtd">
<?xml-stylesheet type="text/xsl" href="guide.xsl"?>
<tv>
  <?epg-cache {"programmeCount":1}?>
</tv>
```

The one place an instruction cannot go is ahead of the XML declaration, which
nothing may precede. That is also why `writeXmltvStream` takes them as a plain
`Iterable` rather than streaming them like the channels: a prolog one has to be
in hand before the header goes out. `XmltvSerializeStream` holds the ones that
arrive before the header for the same reason, and throws if a `prolog` one shows
up after the root has already been written.

#### `?>` cannot be escaped

`data` goes out verbatim, because XML recognizes no markup and no entity inside
an instruction — nothing is decoded on the way in either. The consequence is that
`?>` **cannot appear in `data` at all**: XML ends the instruction at the first
one and offers no escape for it, so `serializeProcessingInstruction` throws
rather than write a document that reads back as a truncated instruction followed
by stray text.

A caller that owns its payload encodes around it instead. The cache store's meta
is JSON, so it writes every `>` as a unicode escape: JSON gives the character
back on parse, and XML never sees a `>` to end an instruction on — the same trick
as embedding JSON in a `<script>` tag without tripping over `</script>`.

This is how a cache entry in [xmltv format](./configuration.md#cache-reference)
records what the DTD has no attribute for, without spending validity on it: an
instruction is well-formed XML that no DTD constrains, so a reader that has
never heard of `epg-cache` skips it and `xmllint --dtdvalid` has nothing to say
about it either.

What *can* cost an entry its validity is the listing inside it: a cache keeps
whatever the site produced, [provider extensions](#provider-extensions)
included, and those are by definition what the DTD does not describe. The cache
is not the place to drop them — the merge reads them back — so the switch for
that is [on the way out](#leaving-extensions-out).

### Cancelling

`parseXmltvStream`, `parseXmltvFile` and `XmltvParseStream` take a `signal`, as
`writeXmltvStream`, `writeXmltvToFile` and `XmltvSerializeStream` do:

```ts
const controller = new AbortController();

for await (const event of parseXmltvFile('guide.xml', { signal: controller.signal })) {
  if (enough(event)) controller.abort();
}
```

Parsing stops **between chunks** and writing **between elements** — a check per
event would sit in the middle of the hot loop, and a 512 KiB read is some ten
milliseconds of it. What cancelling promises is that the rest of the file is
never read: `parseXmltvFile` hands the signal to `fs`, so the descriptor closes
with it rather than waiting to be collected. `writeXmltvToFile` goes further: a
write that does not finish — cancelled, or failed part way — takes the file
with it, since half a document is not a guide and nothing should come along
later and read it as one. The two `Transform`s take the signal the way any Node
stream does — they are destroyed with an `AbortError` whose `cause` is the
reason, which is what the rest of a `pipeline()` around them is waiting to hear.

`parseXmltvString` takes none: it has the whole document in hand already and
nothing to interrupt.

### Parse options

`XmltvParseOptions` is accepted by every entry point above and by
[`XmltvParseStream`](#node-stream-transforms).

| option | type | default | what it does |
|---|---|---|---|
| `tolerateMissingId` | `boolean` | `false` | Keep a `<channel>` with no `id`, or a `<programme>` with no `channel`, instead of dropping it — the missing attribute is left as `""`. For a single-channel feed that omits the reference everywhere, leaving the merge layer to attach them to the one known channel. |
| `rootScanLimit` | `number` | `1_048_576` (1 MiB) | How many characters are buffered while looking for the root `<tv>` before giving up with a `TypeError`. Guards against unbounded buffering of a non-XML or headerless stream: raise it for an unusually large preamble, lower it to fail faster on untrusted input. |
| `channels` | `ReadonlySet<string> \| (id) => boolean` | every channel | Only these channels: a `<channel>` whose `id`, or a `<programme>` whose `channel`, is not among them is stepped over without being built — no event, and no warning about anything inside it. Building a programme is nearly all of what parsing costs, so reading one channel of a hundred takes about a tenth of the time of reading them all. An element naming no channel is handled as it always is: dropped with a warning, or kept by `tolerateMissingId` and then asked about as `""`. |
| `timezones` | `XmltvTimezoneOffsets` | — | Named timezone abbreviations → UTC offset in minutes, or a `(wall: Date) => number` that works the offset out for the moment asked about — which is what [`xmltvZone()`](#named-zones) returns, for an abbreviation that names a place. **UPPERCASE keys**: `{ BST: 60, CEST: 120, CET: xmltvZone('Europe/Prague') }`. `GMT`/`UTC`/`UT`/`Z` are always understood; any other named zone must be listed here or the datetime is dropped with a warning naming the unknown zone, so an unmapped abbreviation is surfaced and fixed rather than silently assumed to be UTC. Numeric `±HHMM` offsets never need this. |

### Warnings

A malformed feed never aborts the stream. One bad programme in a 20 MB guide
costs you one programme, not the guide — each problem is reported as a
`{ type: 'warning' }` event (or collected into `warnings` by
`parseXmltvString`) and parsing continues. The whole mechanism costs about 2%
of throughput.

```ts
interface XmltvWarning {
  code:
    | 'invalid-programme' | 'invalid-attribute' | 'invalid-element'
    | 'malformed-markup' | 'unknown-element' | 'truncated-input';
  message: string;
  line: number;   // 1-based
  col: number;    // 1-based, in characters
}
```

What is tolerated, and how:

- a programme with a missing or invalid `start` is skipped
- a `<channel>` without its required `id`, or a `<programme>` without its
  required `channel`, is skipped — unless `tolerateMissingId` is on
- a bad attribute value is dropped, keeping the rest of the element
- a duplicated attribute, or a repeated single-occurrence element, keeps its
  **first** value and ignores the repeat
- truncated input is detected and reported rather than silently accepted

Only two things throw, both with a `TypeError`: a document whose root element is
anything other than `<tv>`, as soon as that element is read, and one with no
root `<tv>` inside `rootScanLimit`.

### Provider extensions

Anything outside the DTD round-trips instead of being dropped, so a consumer
like [tvheadend's XPath-based grabber](https://github.com/tvheadend/tvheadend/blob/master/docs/class/epggrabber_modules.md#xmltv-xpath-examples-and-notes)
can still extract it: `uniqueID` on `<programme>`, `eit` codes on
`<category>`, `<crid><series>…</series></crid>`, `<live/>`, `<lcn>`.

Two places hold it:

- **`extraAttributes`** — an optional `Record<string, string>` on every modeled
  element (`icon`, `url`, `rating`, `image`, credit persons, `video`, the `<tv>`
  root, …), for attributes the DTD does not define.
- **`extra`** — on `programme` and `channel` (and other elements whose content
  model allows trailing unknown children), an `XmltvExtraElement[]` of
  `{ name, attributes?, value?, children? }`.

Both are emitted verbatim on the way out, so a parse → serialize round-trip is
lossless. You can produce them the same way: the
[builders](#builders) have `.extra()`, `.extraAttribute()` and
`.extraAttributes()`, and every element method takes a trailing
`extraAttributes` argument — which is how a site's `parseDay` and `channelInfo`
[write extensions into a grabbed guide](./site-config.md#building-programmes).

#### Leaving extensions out

They are also the one thing in a guide that **no DTD can describe**, so a
document carrying them does not validate — which matters only for a consumer
that checks. `extensions` decides which of them are written, and every entry
point that serializes takes it:

```ts
writeXmltvStream(input);                              // all of them — the default
writeXmltvStream(input, { extensions: false });       // none: a DTD-valid document
writeXmltvStream(input, { extensions: ['lcn'] });     // only these names
writeXmltvStream(input, {                             // or decide one at a time
  extensions: ({ kind, name, on }) => on === 'programme' && name !== 'debug',
});
```

An array matches names exactly, attributes and elements alike. A filter is told
`kind` (`'attribute'` or `'element'`), the `name`, and the element carrying it
as `on` (`'programme'`, `'channel'`, `'tv'`, `'category'`, `'director'`, …), so
a deny-list is `({ name }) => name !== 'lcn'`.

What is kept is kept **whole**: an extension element goes out with its own
attributes and children as they came in. This chooses which extensions a
document has, not what is inside one.

An element left holding nothing collapses to what the DTD allows rather than
being written empty — `<credits>` with only extensions in it is not written at
all, and `<video>` becomes `<video/>`.

### Episode numbers

The DTD predefines two `<episode-num>` systems and Schedules Direct made a third
ubiquitous. All three can be read as well as written:

```ts
parseXmltvNsEpisodeNum('0 . 12/13 . 0/3');
// { season: { index: 0 }, episode: { index: 12, total: 13 }, part: { index: 0, total: 3 } }

formatOnscreenEpisodeNum(parseXmltvNsEpisodeNum('1.5.')!);  // 'S02E06'
formatDdProgidEpisodeNum(parseDdProgidEpisodeNum('EP010068860028')!);
// 'EP01006886.0028' — the dotted form every consumer reads
```

Indices are zero-based throughout, as the wire format has them, and every field
is optional because the DTD says so: `'0..'` is legal and means "season 1,
episode unknown". An empty field reads as **absent**, never as zero — the trap
being that `Number('')` is `0`, which would turn that value into episode 1.

`parseOnscreenEpisodeNum` reads one grammar — `[Sn[/St]] En[/Et] [Pn[/Pt]]`,
which covers `S01E02`, `S1 E10`, `E12` and `Ep 5` — and refuses everything else,
including a bare number and a trailing `(1/2)`. Both are common; neither is
recoverable. A bare number is an episode in one grabber, a *season* in another
and a distributor's own code in a third, and a parenthesised `n/m` after an
episode means *n of m* wherever it really occurs, so reading it as a part would
invert real data.

A `dd_progid` is taken apart but never turned into an episode number. Its
trailing digits identify *which* episode of a show, not the broadcaster's
ordinal: in real data, Seinfeld S9E17 carries `0196`.

```ts
parseDdProgidEpisodeNum('EP01006886.0028');
// { type: 'EP', rootId: '01006886', discriminator: '0028' }
```

The three fields partition the id, and `rootId` deliberately excludes the
prefix — the same digits appear as `SH01006886.0000` for the series, so
`` `SH${rootId}0000` `` is how one is derived from the other.

### Numbering in titles

Many sources give no episode number of their own and write it into the title
instead. `parseTitleNumbering` takes it off and leaves the series' title:

```ts
parseTitleNumbering('Duel S01E99');          // { title: 'Duel', season: 1, episode: 99 }
parseTitleNumbering('Komisár Rex III (13)'); // { title: 'Komisár Rex', season: 3, episode: 13 }
parseTitleNumbering('Filter (6/12)');        // { title: 'Filter', episode: 6, episodes: 12 }
parseTitleNumbering('Big Coast - Season 12 - Duncanby Lodge');
// { title: 'Big Coast', season: 12, subTitle: 'Duncanby Lodge' }
parseTitleNumbering('Spinal Tap II');        // { title: 'Spinal Tap II' }
```

A title is read only where it says outright what its numbers are.

- A numeral at the end is as often a sequel as a season, so "Spinal Tap II"
  stays.
- A year in brackets stays: "Hrdinové (2019)". So does a span of years, as a
  sports season is written: "Extraliga (2023/24)".
- An `E` and a digit with no `S` before it stays: "Poprask na silnici E4" is a
  road.
- A word made of a numeral's letters is not a numeral: "CIVIL (2)" is episode 2
  of "CIVIL". Nor is a numeral in small letters, nor one letter other than `I`
  or `V`: "Malcolm X (2)" and "Vitamin C (3)" are names.
- A season or episode of nought is left out: "Duel S00E05" is episode 5, with
  no season. A title that names no season or episode above nought stays:
  "Duel S00E00", "Show (0/12)".

What a title says cannot always be told from its form:

- A king's name ends in a numeral as a season does, so "Louis XIV (3)" is read
  as season 14.
- A film can be an episode by name, so "Star Wars: Episode 1 - The Phantom
  Menace" is read as episode 1 of "Star Wars", with a sub-title.
- A number in brackets is read as an episode, so a source that puts an age
  rating there, "(18)", has to take it off before.
- A number in brackets from 1900 to 2099 is taken for a year, so a daily soap's
  "(1999)" stays. A pattern of the source's own reads it, since those are
  tried first — see below.

The built-in forms are English or need no language:

- `S01E02`, and the rest of the grammar
  [`parseOnscreenEpisodeNum`](#episode-numbers) reads, with the season
  required: `S01 Ep 5`, `S1/3E2/10`, `S01E02 P1/2`
- `Season 4 Episode 5`, `Season 4, Episode 5` and `Episode 4`
- a Roman season before `(13)`
- `(6/12)`
- `: Season 1` and ` - Season 1`

The words are read in any case: `s01e02` and `season 1` too. The separator
before the numbering may be a colon, a comma or a dash, `-`, `–` or `—`. Where a form
can be followed by a sub-title after a dash, it is read too.

A reading is `{ title, season?, seasons?, episode?, episodes?, part?, parts?,
subTitle? }`, its numbers 1-based, as `.episode()` takes them.

A source's own words go in as `patterns`. They are tried first, and the
built-in forms after them. Each pattern is a regular expression with named
groups:

- `title`, which is required: a pattern without one throws the first time the
  patterns are used, whichever reads the title, since it could never read
  anything;
- any of `season`, `seasons`, `episode`, `episodes`, `part`, `parts` and
  `subTitle`.

A pattern is matched against the whole title, as though it began with `^` and
ended with `$`, so a match never leaves part of the title out. A text of more
than 500 characters is no title, and is not read. A number may be
digits or a Roman numeral, with space around it and an ordinal's dot after it:
`3.` and `I.` are 3 and 1. If a group holds a word that is no number, that
pattern passes the title on to the next one. A group that matched nothing is a
number not given, and a match that gives no season or episode is no reading:
the next pattern is tried, so a pattern whose numbers are optional cannot
stand in for the built-in ones.

```ts
const soap = /(?<title>.+?)\s*\((?<episode>\d+)\)/u;

parseTitleNumbering('Ulice (1999)', { patterns: [soap] }); // { title: 'Ulice', episode: 1999 }
```

```ts
const hungarian = [
  /^(?<title>.+?)(?:\s+-)?\s+(?<season>\d+)\.\s*évad$/u,
  /^(?<title>.+?)(?:\s+-)?\s+(?<season>\S+)\.\s*sorozat$/u,
];

parseTitleNumbering('Magyar népmesék - I. sorozat', { patterns: hungarian });
// { title: 'Magyar népmesék', season: 1 }
```

A [builder](#builders) reads its title this way as it is made, with `numbered`.

Some sources give the season in its own field and repeat it at the end of the
title. `stripTitleSeason(title, season, options?)` takes off just that season,
and hands the title back trimmed. A title that is neither text nor a number —
`null`, as an API sends one — comes back as it came, from either function,
rather than as the text "null". Here a bare numeral is read too, because the
season given says what it is:

```ts
stripTitleSeason('Zločin III', 3);    // 'Zločin'
stripTitleSeason('Spinal Tap II', 1); // 'Spinal Tap II' — not that season
stripTitleSeason('Duel S01E05', 1);   // 'Duel S01E05' — an episode as well
```

`numbered` does not do this, since it reads nothing a source gives apart. A
site that has the season in a field strips the title itself:
`programme(start, stripTitleSeason(item.title, item.season))`.

### Genres

`DVB_GENRES` is the ETSI EN 300 468 vocabulary with the `content_nibble` that
means each entry, and `genreOf` looks one up by canonical name or by what real
guides actually write:

```ts
genreOf('Movie');       // { name: 'Movie / Drama', eit: '0x10', … }
genreOf('Kids');        // { name: "Children's / Youth programs", eit: '0x50', … }
genreOf('Series');      // undefined — not a DVB genre, and one of the commonest
```

Matching ignores case, spacing, underscores and hyphens (`genreKey` is the same
fold, exported so your own table can be keyed the same way). The canonical
spellings are tvheadend's rather than ETSI's, because it is the side doing the
matching; ETSI's wording is carried as an alias on each cell where the two
differ.

### Countries

`countryCode` reads a `<country>` the way sources write it — a code, or a name
in any language you ask for — as its ISO 3166-1 alpha-2 code:

```ts
countryCode('de');                                  // 'DE'
countryCode('UK');                                  // 'GB' — reserved, and what most sources write
countryCode('Germany');                             // 'DE' — English unless told otherwise
countryCode('USA');                                 // 'US'
countryCode('GBR');                                 // 'GB' — three letters, as Schedules Direct writes them
countryCode('Nemecko', { languages: ['sk', 'cs'] }); // 'DE'
countryCode('CS');                                  // undefined — Czechoslovakia, no country of today
countryCode('EU');                                  // undefined — a grouping, not a country
```

Case, spacing, accents, `&` for "and", apostrophes and full stops do not
matter. The names are `Intl`'s, full and short (`USA` in Slovak, Czech and
German), so nothing here is a table to keep, save a few English names sources
write and `Intl` no longer does — `USA`, `Czech Republic`, `Turkey`. A name in
another language `Intl` does not have, such as a source's `Veľká Británia` for
its `Spojené kráľovstvo`, is not read: a site that meets one reads it itself,
and asks `countryCode` for the rest.

Only a country of today has a code. The code of one since split or joined —
`CS`, `SU`, `YU`, `DD` — reads as nothing rather than as one of its
successors, and so do ISO's reserved codes and CLDR's groupings (`EU`, `UN`).
A language `Intl` has no country names in reads nothing: `cz`, which is no
language, is not read as Slovak on one server and English on the next. A tag's
script and region count — `zh-Hant` reads and writes Traditional characters,
`sr-Latn` Latin letters, `pt-PT` Portugal's spellings — and Kosovo's `XK`,
which is user-assigned rather than ISO's, reads as nothing.

The merge compares countries this way by default, within a language, and an
[output profile](./configuration.md#countries-written-one-way) can write every
country as its code or in the languages the consumer reads.

## Serializing

| function | gives |
|---|---|
| `writeXmltvStream(input, options?)` | `AsyncGenerator<string>` — XML chunks |
| `writeXmltvToFile(path, input, options?)` | writes the file |
| `serializeChannel(channel, options?)` | one `<channel>` element |
| `serializeProgramme(programme, options?)` | one `<programme>` element |
| `serializeDocumentHeader(meta?, options?)` | the XML declaration, doctype and opening `<tv>` |
| `serializeDocumentFooter(options?)` | the closing `</tv>` |
| `serializeProcessingInstruction(instruction, options?)` | one `<?target data?>` |

The last four let you assemble a document by hand — header, your own elements
in any order, footer — when neither the stream form nor the builders fit. Pass
`processingInstructions` to the header and the footer and each writes the ones
that belong to it, so nothing between them has to know about them.

`SerializeOptions`:

| option | type | default | what it does |
|---|---|---|---|
| `indent` | `string \| number` | omitted — **compact** | Pretty-print with this indentation, mirroring `JSON.stringify`: a number of spaces or a literal string like `'\t'`. Compact output has no whitespace between elements at all, which is smaller and what a machine consumer like tvheadend wants. |
| `extensions` | `boolean \| string[] \| ExtensionFilter` | `true` — **all of them** | Which [provider extensions](#provider-extensions) are written. `false` leaves every one out, which is what makes the document valid against the DTD; an array keeps only the names it lists; a filter decides one at a time. See [leaving extensions out](#leaving-extensions-out). |
| `profile` | `'tvheadend' \| 'jellyfin' \| OutputProfile` | none — the document as it has always been written | Shape the document for the consumer that reads it: which `<episode-num>` systems go out and in what order, what a `<category>` is called, how many of a repeated element are kept, which optional elements are left out. A name this package ships, or a profile of your own — see [output profiles](./configuration.md#output-profiles). It shapes what the DTD describes, so `extensions: false` still removes a profile's `eit` code. |
| `baseUrl` | `string \| URL` | none | Resolve every relative `<icon src>`, `<image>` and `<url>` against this. One that already says where it is (`https://`, a `data:`) is left exactly as it came, and a protocol-relative `//cdn/x.png` keeps its host and takes the base's scheme. A `URL` is taken as it is. A string must be an absolute url, and one that is not throws a `GrabberError` rather than quietly resolving nothing. See [serving the guide](./configuration.md#serving-the-guide). |
| `highWaterMark` | `number` | Node's stream default (64 KiB) | For `writeXmltvStream`, how many characters accumulate before a chunk is yielded — one yield per batch, not per element, since a generator has no buffer of its own. For `XmltvSerializeStream` it is simply the readable `highWaterMark`. Ignored by the per-element serializers. |

```ts
writeXmltvStream(input, { indent: 2 });     // two-space pretty-print
serializeProgramme(programme);              // compact (default)
serializeProgramme(programme, { extensions: false });   // and nothing off-DTD
```

## Validating

`validateXmltv(source, options?)` reads a guide and answers with what is wrong
with it — the same streaming parse, so a guide of any size is read in the memory
one chunk needs:

```ts
import { validateXmltv } from 'epg-tools/xmltv';
import { createReadStream } from 'node:fs';

const report = await validateXmltv(createReadStream('guide.xml'));

if (!report.ok) {
  for (const finding of report.findings) {
    console.error(`${finding.severity} ${finding.code} (${finding.count}): ${finding.message}`);
  }
}
```

It reports two kinds of thing: [the warnings the parser already
emits](#warnings), with the line and column each was found at, and what only the
whole document shows — a `<programme>` naming a channel no `<channel>`
describes, two programmes on one channel on at the same moment, two channels
sharing an id, a `<programme>` with no `<title>` or a `<channel>` with no
`<display-name>`, a programme that stops before it starts, and
[provider extensions](#provider-extensions), found by walking the model rather
than by a list of the places they can hide.

Findings are grouped **by rule, not by occurrence**, and each keeps a few
`examples` (`maxExamples`, five by default) — the *commonest* kinds it tripped
on, each with its own `count`, plus `kinds` for how many there were in all. That
is what keeps a report flat in the size of the guide: a document where every
programme trips the same rule is one finding with a large `count`. Counting the
kinds is also what makes the list worth reading, since the first five
encountered are simply the first five in the document: a guide whose channels
each carry an extension would name those and never mention the one on every
programme. Measured, on guides whose every
programme carries two extensions and half of which name a channel that does not
exist: 84,000 programmes and 336,000 programmes both validate in an **8 MiB
heap**, the second in 2.8s against the first's 0.8s.

`options.strict` counts warnings against `report.ok` as well. Element *order* is
not checked — a parse produces a model, and a model has none.

`epg validate` is this behind a command line, with `--format json` for CI — see
[validating a guide](./configuration.md#validating-a-guide).

## Node stream Transforms

Both directions also come as `Transform` classes for `stream.pipeline()`.
They are symmetric: the events `XmltvParseStream` emits are exactly what
`XmltvSerializeStream` consumes, so a `parse → serialize` pipeline round-trips.

```ts
import { pipeline } from 'node:stream/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { XmltvParseStream, XmltvSerializeStream } from 'epg-tools/xmltv';

// Bytes → parse events
// ({ type: 'meta' | 'processing-instruction' | 'channel' | 'programme' | 'warning', value }):
await pipeline(createReadStream('guide.xml'), new XmltvParseStream(), async (events) => {
  for await (const event of events) { /* … */ }
});

// Tagged events → XML bytes (a `meta` event sets the <tv> attributes,
// then channels, then programmes):
await pipeline(source, new XmltvSerializeStream({ meta }), createWriteStream('guide.xml'));
```

`XmltvParseStream`'s object-mode output carries `warning` events inline with
the data. `XmltvSerializeStream` produces XML text, so any `warning` event it
receives is re-surfaced as a `'warning'` event on the stream
(`stream.on('warning', w => …)`) rather than lost. A `meta` event supplies the
base `<tv>` attributes and the constructor's `meta` option overrides them
field by field — handy for relabelling a guide as it passes through. Misuse
errors the stream: a `meta` event after the first channel or programme, or an
unrecognized event type.

## Builders

Writing an `XmltvProgramme` by hand means spelling out every field as an array
of language-tagged values. The builders do that part for you — a fluent,
chainable API over the same typed model, so `.desc('…')` appends to `desc`
with the right shape and the right default `lang`.

`ProgrammeBuilder` covers the whole DTD: text elements (`title`, `subTitle`,
`desc`, `category`, `keyword`, `language`, `origLanguage`, `country`), times
(`stop`, `pdcStart`, `vpsStart`, `date`, `length`), identifiers (`showview`,
`videoplus`, `clumpidx`, `episodeNum`, `episode`), media (`icon`, `url`,
`image`), technical detail (`video`, `audio`, `subtitles`), flags (`new`,
`premiere`, `lastChance`, `previouslyShown`), ratings (`rating`, `starRating`,
`review`), every credit role (`director`, `writer`, `adapter`, `producer`,
`composer`, `editor`, `presenter`, `commentator`, `guest`, `actor`), and the
escape hatches `extra` / `creditsExtra` / `extraAttribute(s)` for non-DTD
content. `ChannelBuilder` covers `displayName`, `icon`, `url` and `extra`.

Both take their required fields in the constructor and end with `.build()`:

```ts
import { ProgrammeBuilder } from 'epg-tools/xmltv';

const programme = new ProgrammeBuilder({
  channel: 'one.example.tv',
  start: '20260717200000 +0200',
  title: 'The Nine O\'Clock News',
  lang: 'en',                    // the default lang for every method below
})
  .stop('20260717203000 +0200')
  .desc('The day in review.')
  .category('News')
  .episode(3, 2)                 // episode 3, season 2 → xmltv_ns 1.2.0/1 and onscreen S02E03
  .actor('Jane Doe', { role: 'Presenter' })
  .build();
```

The default `lang` reaches every text element but one: `.country()` is a code,
not prose, so it carries a `lang` only when given one —
`<country lang="sk">US</country>` would say an ISO 3166 code is Slovak.

`timeZone` is the same kind of default, for times: a bare instant — a `Date`,
a unix timestamp, a `Temporal.Instant`, or an [`XmltvDate`](#dates) whose
`offset` is `null` — is written in that zone's offset, so
`new Date('2026-07-17T18:00:00Z')` comes out `20260717200000 +0200` in
Bratislava. A time that says its offset is written as it says, `+0000`
included: an `XmltvDate` [zoned](#named-zones), parsed from text that gave one,
or a context's `at`, and a `Temporal.ZonedDateTime`. So is an XMLTV string, and
one with no offset is UTC: `XmltvDate.parse(text)` in its place is written in the
zone, the instant being the same. A site's `parseDay` gets a builder with the
run's zone already given.

`.episode(episode, season?, options?)` writes the numbers it is given and no
others. One the source did not give — left out, `null`, `NaN`, or not a whole
number above zero — is left empty rather than guessed: `.episode(177)` is
`xmltv_ns` `.176.0/1` and `onscreen` `E177`, a season alone is `74..` with no
`onscreen` (it has no form for one), and neither writes nothing at all. A
season made up as `1` would be a claim the source never made, and one a
consumer shows; before 0.8.0 it was the default.

`numbered: true` takes off the numbering a source wrote into the title:

- the title is what [`parseTitleNumbering`](#numbering-in-titles) leaves;
- the numbers are written as `.episode()` would write them;
- a sub-title after the numbers is written as `.subTitle()` would, in the
  title's language.

The title is rewritten as the builder is made. A title nothing reads stays
exactly as it was given.

What the source's own fields say wins, and the title's numbers fill in:

- `.episode()` takes the title's numbers for whatever it leaves out.
  `.episode(item.episode)` on "Komisár Rex III (13)" is season 3, episode 13 —
  the season the title no longer says. A number the call does give wins.
- Each number fills in where the call agrees with what it belongs to. How many
  seasons there are is the series', and fills in for any call. The season
  fills in for a call that names none: `.episode(113)` on "Komisár Rex III
  (13)", from a source numbering episodes across the series, is season 3,
  episode 113. The episode and how many there are are the season's, so a call
  naming another season gets neither: `.episode(null, 4)` is season 4 alone,
  not season 4's episode 13. The part is the episode's, so a call naming
  another episode gets none.
- `fromTitle: false` turns that off, so a call's numbers stand alone in place
  of the title's. Put it on `numbered` for the whole builder, or on one
  `.episode()` call; the call's own says what that call does.
- Where no `.episode()` wrote numbers, the title's are written as the
  programme is built — after a call told not to fill in that had none to
  give, too, since they were taken off the title and would otherwise be
  nowhere. An `xmltv_ns` or `onscreen` entry the site wrote with
  `.episodeNum()` stands in for them; one in another system, such as
  `dd_progid`, says something else, and the title's are written beside it.
- The title's sub-title is written where the site gives no `.subTitle()` with
  any text: one written from a field the source left empty does not stand in
  for it.

`.build()` adds what the title says to the programme it returns, not to the
builder, so a `.subTitle()` or `.episode()` after one build still wins at the
next.

```ts
programme(start, item.title, { numbered: { fromTitle: false } }).episode(item.episode);
programme(start, item.title, { numbered: true }).episode(item.episode, null, { fromTitle: false });
```

`numbered: { patterns }` reads a source's own forms first. Only the title
passed to the constructor is read, never one added later with `.title()`.

```ts
ProgrammeBuilder.of('one.example.tv', '20260717200000 +0200', 'Duel - S01E02 - Pilot', {
  numbered: true,
}).build(); // title 'Duel', sub-title 'Pilot', episode-num S01E02
```

A time the builder cannot read is handled by what the field is. `start` is
required, so a bad one always throws. The rest can be done without, so the
constructor's `warn` decides: with one, an unreadable `stop`, `date`,
`pdc-start`, `vps-start` or previously-shown `start` is left out and reported
through it; without one it throws, since a field that vanishes with nothing
said is worse than one that stops the run. The `programme` factory a site's
`parseDay` is handed already carries the site's `warn`.

`XmltvDocumentBuilder` assembles a whole guide. Root `<tv>` attributes go in
through `meta()` (merging, later calls win per field) or the shortcuts
`date()`, `sourceInfo(name, url?)`, `sourceDataUrl(url)` and
`generatorInfo(name, url?)`. Channels and programmes go in as base fields, as
a standalone builder, or through a configure callback:

```ts
import { XmltvDocumentBuilder } from 'epg-tools/xmltv';

const doc = new XmltvDocumentBuilder()
  .generatorInfo('epg-tools', 'https://github.com/Ruby184/epg-tools')
  .sourceInfo('Example TV', 'https://example.tv')
  .channel({ id: 'one.example.tv', displayName: 'One', lang: 'en' }, (c) =>
    c.displayName('Jeden', 'sk').icon('https://example.tv/one.png'))
  .programme({ channel: 'one.example.tv', start: '20260717200000 +0200', title: 'News' }, (p) =>
    p.desc('Evening news').episode(3));
```

`addChannel` / `addProgramme` are the same thing without a callback: they open
a builder bound to the document, and `.end()` returns to it.

```ts
const doc = new XmltvDocumentBuilder()
  .addProgramme({ channel: 'one.example.tv', start: '20260717200000 +0200', title: 'News' })
    .desc('Evening news')
    .episode(3)
    .end()
  .addChannel({ id: 'one.example.tv', displayName: 'One' })
    .icon('https://example.tv/one.png')
    .end();
```

Four ways out, so the document suits whichever consumer you have:

| method | gives |
|---|---|
| `.build()` | `{ meta, processingInstructions, channels, programmes }` — the input `writeXmltvStream` / `writeXmltvToFile` take |
| `.toXml(options?)` | the whole document as one XML string |
| `.toStream(options?)` | a Node `Readable` of XML chunks, ready to pipe |
| `.toEvents()` | tagged `{ type, value }` events — what `XmltvSerializeStream` consumes and the parser emits |

The builders are also handed to you while grabbing: `parseDay` receives a
`programme` factory with the channel and language already filled in, and may
return builders instead of objects. See
[Site configuration](./site-config.md#building-programmes).

## Dates

An XMLTV datetime is `YYYYMMDDHHMMSS ±HHMM`, and truncated forms
(`YYYYMMDDHHMM`, `YYYYMMDD`, `YYYY`) are legal. A JS `Date` has no slot for the
offset a time was given in, nor for how many of its digits were, so every date
in the model is an `XmltvDate`: the instant, the offset and the precision, which
the writer reads back to write the source's own form. One never changes once
made. Compare two by `getTime()`, never `===`; a test's `toEqual` compares the
offset and the precision as well as the instant.

Three statics make one — `new XmltvDate(…)` throws — `format` writes any date as
text, and a date's own `shift` and `inZone` make another:

| static | gives |
|---|---|
| `XmltvDate.parse(text, timezones?)` | An XMLTV datetime, its offset and digits kept. Throws `XmltvDateError` with a `reason` and an `index` into the text. |
| `XmltvDate.from(input, options?)` | Any `DateInput`, with `{ offset?, precision? }` to set either. A `Date`, a unix timestamp or a `Temporal.Instant` is a bare instant: no offset, all fourteen digits. A `Temporal.ZonedDateTime` keeps its offset. An `XmltvDate` with nothing to change comes back as it is. Throws on an Invalid Date, and outside the years 0100–9999, which is all XMLTV's four digits can say. |
| `XmltvDate.zoned(local, timeZone)` | A wall clock in an IANA zone — see [Named zones](#named-zones). |
| `XmltvDate.format(date, options?)` | The text of an `XmltvDate` or of any `Date`, with the options `format` takes. |

| member | what it is |
|---|---|
| `getTime()` / `valueOf()` | The instant in milliseconds, so `a < b` and `b - a` work as they do on a `Date`. |
| `offset` | Minutes east of UTC as the source gave them, `120` for `+0200` — or `null` when it gave none. UTC either way, but a `null` one is a bare instant, which a builder writes in [its zone](#builders). |
| `precision` | The digits given: `4` year, `6` month, `8` day, `10` hour, `12` minute, `14` second. |
| `text` | The attribute form, `20260717200000 +0200`. Always with the offset — `+0000` for one given none — since some readers take a missing one for their own local time. |
| `format({ offset?, precision? })` | `text`, with `offset: false` leaving off the `±HHMM`, as a programme's `<date>` is written, and fewer digits for a smaller `precision`. |
| `shift(ms)` | The instant moved, in the same offset; at its own digits when moved by whole units of them, at all fourteen otherwise. Throws on `NaN`, which a length the source left out comes to, and outside the years 0100–9999. |
| `inZone(timeZone)` | The same instant in a zone's offset at that instant — see [Named zones](#named-zones). |
| `toDate()` / `toISOString()` | A `Date` of its own, and the UTC string a `Date` gives, for code written for a `Date`. |
| `toTemporalInstant()` / `toZonedDateTime(timeZone?)` | The instant as a `Temporal.Instant`, and as a `Temporal.ZonedDateTime` — in `timeZone`, or in its own offset (`+02:00`, `UTC` for one given none) so that its `hour` and the rest read the wall clock the source wrote. Node.js has Temporal from 26; before that, both throw. |
| `toString()` / `toJSON()` | `text`; and the form it was given, which `XmltvDate.parse` reads back as the same date, to the digits it is written with: `"202607172030"` for one given no offset, `"20260717203000 +0200"` for one given an offset. |

`DateInput` — what `XmltvDate.from` and the builders take for a time — is an
`XmltvDate`, a `Date`, a `Temporal.Instant` or `Temporal.ZonedDateTime`, an
XMLTV datetime string, or a number. A number is a
**unix timestamp in seconds** (pass milliseconds as `new Date(ms)`), except at
four, six or eight digits, where it is a calendar date: `2025` is the year, as
`'2025'` is, and `20250102` a day — which is what a source means when its JSON
says `{ year: 2025 }`.

```ts
import { XmltvDate } from 'epg-tools/xmltv';

const d = XmltvDate.parse('20260717 +0200'); // day precision, +02:00 kept
d.text;                                     // '20260717 +0200' — not normalized to UTC
d.format({ precision: 14 });                // '20260717000000 +0200'
JSON.stringify({ start: d });               // '{"start":"20260717 +0200"}'
d.toZonedDateTime().day;                    // 17 — on the clock it was written on (Node.js 26)
console.log(d);                             // XmltvDate [20260717 +0200]
```

`console.log` and `util.inspect` show a date in the form it was given, so one
given no offset shows none. The types `TemporalInstant` and
`TemporalZonedDateTime` are Temporal's own where a project's TypeScript has the
`ESNext.Temporal` lib, and `never` where it has not, so nothing here asks a
project for a lib.

`instanceof XmltvDate` holds for one made by another installed copy of the
package. `structuredClone` and `postMessage` drop an object's class, so an
`XmltvDate` refuses both with a `DataCloneError` rather than arrive as something
else. Copy a programme through JSON instead, as the cache does —
`fromRecord(JSON.parse(JSON.stringify(programme)))`, with `fromRecord` from
`epg-tools/cache`.

A named zone other than `GMT`/`UTC`/`UT`/`Z` needs a `timezones` mapping,
either here or in the [parse options](#parse-options) — an unmapped one throws
rather than being silently read as UTC.

### Named zones

Sources publish wall-clock times: `2026-07-17 20:00` means eight in the evening
where the broadcaster is, and the offset that turns those digits into an instant
is the one thing the string does not say. `new Date('2026-07-17T20:00')` reads
them in *this machine's* zone — which is the bug worth naming, because a grabber
that works on your laptop shifts every programme by an hour or two in a container
set to UTC, and by a different amount either side of the night the clocks change.

The zone database is already in the runtime, so this costs an import and nothing
else:

| function | what it does |
|---|---|
| `XmltvDate.zoned(local, timeZone)` | A wall clock in an IANA zone as a date that knows its offset. Takes the XMLTV digit form or the ISO-ish one, truncated anywhere from the year down; refuses one that already carries an offset. |
| `xmltvZone(timeZone)` | What to put in a `timezones` map for an abbreviation that names a place rather than an offset. |
| `date.inZone(timeZone)` | The same instant, to be read in that zone — for a source that gives epoch or UTC times but should still read locally. A date whose digits cannot say the wall clock there — a day, read two hours east — is written at all fourteen rather than as another instant. One that would fall in the year 10000 there, as `9999-12-31T23:59:59Z` does east of UTC, stays as it is. |
| `xmltvZoneOffset(timeZone, at?)` | The zone's offset in minutes at an instant, `120` for `+0200`. |

```ts
import { XmltvDate, xmltvZone } from 'epg-tools/xmltv';

XmltvDate.zoned('2026-07-17 20:00', 'Europe/Bratislava'); // 18:00Z, written +0200
XmltvDate.zoned('20261225183000', 'Europe/Bratislava'); // 17:30Z, written +0100

// A source that stamps every datetime `CET` means a place, not an offset: the
// same three letters are +0200 in July and +0100 in December.
XmltvDate.parse('20260717200000 CET', { CET: xmltvZone('Europe/Bratislava') });

// A source that gives an instant, where the guide should still read locally.
XmltvDate.from(epochSeconds).inZone('Europe/Bratislava');
```

The two nights a year that are not like the others:

- **The clocks go back**, so an hour comes round twice. `02:30` is taken as the
  first of them — a guide is read forwards, and a programme that night is the one
  before the change.
- **The clocks go forward**, so an hour never happens. `XmltvDate.zoned` moves
  such a time past the gap, `02:30` becoming `03:30`, which keeps the night in
  order and every gap between programmes the length the source gave it. Through
  `XmltvDate.parse` the digits are kept as they came and the offset from before
  the change is used instead — a parser cannot move the clock it was handed —
  so `20260329023000 CET` and `202603290330 +0200` are the same instant written
  two ways, and a guide built from either merges the same.

Offsets are remembered a day at a time, so asking the runtime is rare: a
conversion costs about 2–3µs, against 23µs when every one of them was a fresh
`Intl` lookup.

---

[← README](../README.md) · [Site configuration](./site-config.md) · [Configuration & CLI](./configuration.md) · [XMLTV grabber](./tv-grab.md) · [Programmatic API](./api.md)
