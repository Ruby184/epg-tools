/**
 * A channel or a programme as the consumer reading it will have it — what an
 * output profile and the extension policy leave of it — worked out as data,
 * rather than inside the writing of a document.
 *
 * The serializer writes what this hands back, and a guide handler's
 * `programmes()` hands it on as it is, so the two cannot come apart: a profile
 * that drops `<desc>` drops it from both, and an extension a document leaves out
 * is in neither.
 *
 * Copied where something changes and nowhere else. A part the profile has no
 * opinion about comes back as the very object it was, and so does a programme
 * nothing touches; with no profile and every extension kept there is nothing to
 * shape at all — see {@link shapingOf} — which is what keeps a document that is
 * not being shaped as cheap to write as it always was.
 */

import { pick, resolveProfile } from './profile.js';
import type { DropRef, ResolvedProfile } from './profile.js';
import type { ExtensionFilter, SerializeOptions } from './serialize.js';
import { absoluteUrl } from './url.js';
import type {
  XmltvActor,
  XmltvAudio,
  XmltvChannel,
  XmltvCredits,
  XmltvEpisodeNum,
  XmltvExtraElement,
  XmltvIcon,
  XmltvImage,
  XmltvPersonValue,
  XmltvProgramme,
  XmltvRating,
  XmltvReview,
  XmltvStarRating,
  XmltvSubtitles,
  XmltvTextValue,
  XmltvUrlValue,
  XmltvVideo,
} from './types.js';

/** What shaping is told: the profile, compiled, and which extensions go out. */
export interface Shaping {
  readonly profile: ResolvedProfile | undefined;
  /**
   * {@link SerializeOptions.extensions} resolved: `true` for every one, `false`
   * for none, or the filter deciding one at a time.
   */
  readonly keep: boolean | ExtensionFilter;
  /**
   * Where a picture's relative url is resolved against, for data handed out:
   * it has no document to be relative to. A writer's shaping has none, the
   * writer resolving its own as it writes them.
   */
  readonly base: URL | undefined;
  /**
   * Whether anything inside each of these can change: a path the profile names
   * under it, an extension the policy can leave out, or a picture's url. Where
   * nothing can, the element goes out as it came, without a walk through it.
   */
  readonly credits: boolean;
  readonly video: boolean;
  readonly audio: boolean;
  readonly subtitles: boolean;
  readonly rating: boolean;
  readonly starRating: boolean;
}

/**
 * The predicate an allowlist resolves to, kept per array rather than per call:
 * shaping is worked out for every element written, and a `Set` built there
 * would be built again for every programme of the guide. Weak, because the
 * array is the caller's.
 */
const ALLOWLISTS = new WeakMap<readonly string[], ExtensionFilter>();

/** {@link SerializeOptions.extensions} as {@link Shaping.keep} has it. */
export function keepFrom(
  extensions: SerializeOptions['extensions'] = true,
): boolean | ExtensionFilter {
  if (typeof extensions === 'boolean' || typeof extensions === 'function') {
    return extensions;
  }

  let filter = ALLOWLISTS.get(extensions);

  if (filter === undefined) {
    const names = new Set(extensions);

    filter = ({ name }) => names.has(name);
    ALLOWLISTS.set(extensions, filter);
  }

  return filter;
}

/** Whether a compiled profile would change anything — one with no rule in it would not. */
function shapes(profile: ResolvedProfile): boolean {
  return (
    profile.drop !== undefined ||
    profile.keep !== undefined ||
    profile.episodeNum !== undefined ||
    profile.categories !== undefined ||
    profile.countries !== undefined
  );
}

/**
 * Each profile's shaping where every extension is kept, worked out once rather
 * than for every element written. Weak, as a caller's profile is its own.
 */
const PROFILED = new WeakMap<ResolvedProfile, Shaping>();

/** Whether the profile names a path inside `container`. */
function reaches(profile: ResolvedProfile, container: string): boolean {
  const inside = `${container}/`;

  for (const path of profile.drop ?? []) {
    if (path.startsWith(inside)) {
      return true;
    }
  }

  for (const path of profile.keep?.keys() ?? []) {
    if (path.startsWith(inside)) {
      return true;
    }
  }

  return false;
}

/**
 * The shaping these options ask for — or nothing, where they ask for none: no
 * profile, or one with no rule in it, every extension kept, and no `base`.
 * `resolveProfile` keeps what it compiles, so this is a lookup rather than a
 * compile per element.
 */
export function shapingOf(
  options: Pick<SerializeOptions, 'profile' | 'extensions'> | undefined,
  base?: URL,
): Shaping | undefined {
  const keep = keepFrom(options?.extensions);
  const resolved = options?.profile === undefined ? undefined : resolveProfile(options.profile);
  const profile = resolved !== undefined && shapes(resolved) ? resolved : undefined;

  if (keep !== true || base !== undefined) {
    // An extension inside any of them can go, or a picture's url move.
    return {
      profile,
      keep,
      base,
      credits: true,
      video: true,
      audio: true,
      subtitles: true,
      rating: true,
      starRating: true,
    };
  }

  if (profile === undefined) {
    return undefined;
  }

  let shaping = PROFILED.get(profile);

  if (shaping === undefined) {
    shaping = {
      profile,
      keep,
      base,
      credits: reaches(profile, 'programme/credits'),
      video: reaches(profile, 'programme/video'),
      audio: reaches(profile, 'programme/audio'),
      subtitles: reaches(profile, 'programme/subtitles'),
      rating: reaches(profile, 'programme/rating'),
      starRating: reaches(profile, 'programme/star-rating'),
    };
    PROFILED.set(profile, shaping);
  }

  return shaping;
}

// A `null` where a field would be is off the type, but a model built by hand
// or revived from JSON can carry one, and the writer has always skipped it.
// So every guard below reads `== null` for "not there", and hands a `null` on
// as it came rather than reaching into it.

/** Whether the element at this path is kept at all. */
function kept(s: Shaping, path: DropRef): boolean {
  return s.profile?.drop === undefined || !s.profile.drop.has(path);
}

/**
 * The same array where every element is the one it was, so a list nothing
 * changed is not copied — what a keep rule or a rewrite leaves alone stays the
 * caller's own.
 */
function same<T>(before: readonly T[], after: readonly T[]): readonly T[] {
  if (before.length !== after.length) {
    return after;
  }

  for (let index = 0; index < before.length; index++) {
    if (before[index] !== after[index]) {
      return after;
    }
  }

  return before;
}

/**
 * What shaping left of a list: the list — or none at all, where it left
 * nothing of one that had something, as a document then writes no such
 * element. One that came empty stays as it came.
 */
function left<T>(before: readonly T[], after: readonly T[]): readonly T[] | undefined {
  return after.length === 0 && before.length > 0 ? undefined : after;
}

/**
 * The elements at a path that survive the profile's `drop` and `keep`, in the
 * order they go out — `undefined` for none at all.
 */
function chosen<T>(
  s: Shaping,
  path: DropRef,
  elements: readonly T[] | undefined,
): readonly T[] | undefined {
  if (elements == null) {
    return elements as undefined;
  }

  if (!kept(s, path)) {
    return undefined;
  }

  const rule = s.profile?.keep?.get(path);

  return rule === undefined ? elements : left(elements, same(elements, pick(rule, elements)));
}

/**
 * Each element shaped by `one`, under `on` — the array itself where none of them
 * changed, and a copy started at the first that did.
 *
 * `on` is handed through rather than closed over, so the shapers below are
 * plain functions and a list costs no closure, and no array at all where it
 * comes through whole: in the loop that writes a guide, those were what shaping
 * cost.
 */
function each<T>(
  s: Shaping,
  on: string,
  elements: readonly T[] | undefined,
  one: (s: Shaping, on: string, element: T) => T,
): T[] | undefined {
  if (elements == null) {
    return elements as undefined;
  }

  let copy: T[] | undefined;

  for (let index = 0; index < elements.length; index++) {
    const before = elements[index]!;
    const after = one(s, on, before);

    if (copy !== undefined) {
      copy.push(after);
    } else if (after !== before) {
      copy = elements.slice(0, index);
      copy.push(after);
    }
  }

  return copy ?? (elements as T[]);
}

/**
 * The extension attributes of `on` the policy keeps: the record itself where it
 * keeps all of them, and nothing where it keeps none.
 */
function attributes(
  s: Shaping,
  on: string,
  record: Record<string, string> | undefined,
): Record<string, string> | undefined {
  const { keep } = s;

  if (record == null || keep === true) {
    return record;
  }

  if (keep === false) {
    return undefined;
  }

  const names = Object.keys(record);
  const kept = names.filter((name) => keep({ kind: 'attribute', name, on }));

  if (kept.length === names.length) {
    return record;
  }

  return kept.length === 0
    ? undefined
    : Object.fromEntries(kept.map((name) => [name, record[name]!]));
}

/** The extension elements of `on` the policy keeps, each whole or not at all. */
function extras(
  s: Shaping,
  on: string,
  elements: XmltvExtraElement[] | undefined,
): XmltvExtraElement[] | undefined {
  const { keep } = s;

  if (elements == null || keep === true) {
    return elements;
  }

  if (keep === false) {
    return undefined;
  }

  const kept = same(
    elements,
    elements.filter((extra) => keep({ kind: 'element', name: extra.name, on })),
  ) as XmltvExtraElement[];

  return kept.length === 0 ? undefined : kept;
}

/** One object's extension attributes, under `on` — its own copy only where they change. */
function attributed<T extends { extraAttributes?: Record<string, string> }>(
  s: Shaping,
  on: string,
  value: T,
): T {
  const extraAttributes = attributes(s, on, value.extraAttributes);

  return extraAttributes === value.extraAttributes ? value : { ...value, extraAttributes };
}

/**
 * A list of objects whose only shaping is their extension attributes: the list
 * itself, without a look at any of them, where every extension is kept — the
 * shaping a profile alone asks for.
 */
function attributedAll<T extends { extraAttributes?: Record<string, string> }>(
  s: Shaping,
  on: string,
  elements: T[] | undefined,
): T[] | undefined {
  if (elements == null || s.keep === true) {
    return elements;
  }

  let copy: T[] | undefined;

  for (let index = 0; index < elements.length; index++) {
    const before = elements[index]!;
    // Its own loop rather than `each`'s, so the commonest element of all — one
    // with no extension attribute to shape — costs a property read and no call.
    const after = before.extraAttributes == null ? before : attributed(s, on, before);

    if (copy !== undefined) {
      copy.push(after);
    } else if (after !== before) {
      copy = elements.slice(0, index);
      copy.push(after);
    }
  }

  return copy ?? elements;
}

/** A list of text elements: chosen at `path`, where one is given, and each shaped. */
function texts(
  s: Shaping,
  on: string,
  values: XmltvTextValue[] | undefined,
  path?: DropRef,
): XmltvTextValue[] | undefined {
  return attributedAll(
    s,
    on,
    path === undefined ? values : (chosen(s, path, values) as XmltvTextValue[] | undefined),
  );
}

/** One text element, where it is kept at `path`. */
function single(
  s: Shaping,
  on: string,
  path: DropRef,
  value: XmltvTextValue | undefined,
): XmltvTextValue | undefined {
  if (value == null) {
    return value as undefined;
  }

  return kept(s, path) ? attributed(s, on, value) : undefined;
}

/**
 * `<category>` and `<country>`, which a profile rewrites rather than only
 * choosing from: the rewrite first, then the count, so `keep` counts what is
 * written — each form of a genre or a country that is asked for — rather than
 * a source's spellings of it.
 */
function rewritten(
  s: Shaping,
  on: 'category' | 'country',
  path: 'programme/category' | 'programme/country',
  rewrite: ((values: readonly XmltvTextValue[]) => XmltvTextValue[]) | undefined,
  values: XmltvTextValue[] | undefined,
): XmltvTextValue[] | undefined {
  if (values == null) {
    return values as undefined;
  }

  if (!kept(s, path)) {
    return undefined;
  }

  const written = rewrite === undefined ? values : same(values, rewrite(values));
  const rule = s.profile?.keep?.get(path);
  const counted = left(values, rule === undefined ? written : same(written, pick(rule, written)));

  return attributedAll(s, on, counted as XmltvTextValue[] | undefined);
}

function icons(s: Shaping, path: DropRef, list: XmltvIcon[] | undefined): XmltvIcon[] | undefined {
  const kept = attributedAll(s, 'icon', chosen(s, path, list) as XmltvIcon[] | undefined);

  return s.base === undefined ? kept : each(s, 'icon', kept, sourced);
}

/** An icon whose picture is where {@link Shaping.base} puts it. */
function sourced(s: Shaping, _on: string, icon: XmltvIcon): XmltvIcon {
  const src = absoluteUrl(icon.src, s.base);

  return src === icon.src ? icon : { ...icon, src };
}

function url(s: Shaping, on: string, value: XmltvUrlValue): XmltvUrlValue {
  if (typeof value === 'string') {
    return absoluteUrl(value, s.base);
  }

  const shaped = attributed(s, on, value);
  const resolved = absoluteUrl(shaped.value, s.base);

  return resolved === shaped.value ? shaped : { ...shaped, value: resolved };
}

function urls(
  s: Shaping,
  path: DropRef,
  list: XmltvUrlValue[] | undefined,
): XmltvUrlValue[] | undefined {
  const kept = chosen(s, path, list) as XmltvUrlValue[] | undefined;

  return s.keep === true && s.base === undefined ? kept : each(s, 'url', kept, url);
}

function images(
  s: Shaping,
  path: DropRef,
  list: XmltvImage[] | undefined,
): XmltvImage[] | undefined {
  const kept = attributedAll(s, 'image', chosen(s, path, list) as XmltvImage[] | undefined);

  return s.base === undefined ? kept : each(s, 'image', kept, pictured);
}

/** An image whose picture is where {@link Shaping.base} puts it. */
function pictured(s: Shaping, _on: string, image: XmltvImage): XmltvImage {
  const value = absoluteUrl(image.value, s.base);

  return value === image.value ? image : { ...image, value };
}

const CREDIT_ROLES = [
  'director',
  'actor',
  'writer',
  'adapter',
  'producer',
  'composer',
  'editor',
  'presenter',
  'commentator',
  'guest',
] as const;

type CreditRole = (typeof CREDIT_ROLES)[number];

/**
 * The three paths each credit role owns, built once at module load rather than
 * thirty times a programme.
 */
const CREDIT_PATHS = Object.fromEntries(
  CREDIT_ROLES.map((role) => [
    role,
    {
      role: `programme/credits/${role}`,
      image: `programme/credits/${role}/image`,
      url: `programme/credits/${role}/url`,
    },
  ]),
) as Record<CreditRole, { role: DropRef; image: DropRef; url: DropRef }>;

/** One credited person, under their role. */
function person(
  s: Shaping,
  role: string,
  value: XmltvPersonValue | XmltvActor,
): XmltvPersonValue | XmltvActor {
  // A name and nothing to shape on it, which is most of them.
  if (
    typeof value === 'string' ||
    (value.extraAttributes == null &&
      value.image == null &&
      value.url == null &&
      value.extra == null)
  ) {
    return value;
  }

  const paths = CREDIT_PATHS[role as CreditRole];
  const extraAttributes = attributes(s, role, value.extraAttributes);
  const image = images(s, paths.image, value.image);
  const url = urls(s, paths.url, value.url);
  const extra = extras(s, role, value.extra);

  return extraAttributes === value.extraAttributes &&
    image === value.image &&
    url === value.url &&
    extra === value.extra
    ? value
    : ({ ...value, extraAttributes, image, url, extra } as XmltvPersonValue | XmltvActor);
}

/**
 * The credits a profile leaves — none at all where it drops the container, and
 * none where nothing is left in it, as a document writes no empty `<credits>`.
 */
function credits(s: Shaping, value: XmltvCredits | undefined): XmltvCredits | undefined {
  if (value == null) {
    return value as undefined;
  }

  if (!kept(s, 'programme/credits')) {
    return undefined;
  }

  if (!s.credits) {
    return value;
  }

  let copy: XmltvCredits | undefined;

  for (const role of CREDIT_ROLES) {
    const before = value[role];

    if (before == null) {
      continue;
    }

    const after = each(
      s,
      role,
      chosen(s, CREDIT_PATHS[role].role, before) as XmltvPersonValue[] | undefined,
      person,
    ) as XmltvCredits[typeof role];

    if (after !== before) {
      copy ??= { ...value };
      copy[role] = after as never;
    }
  }

  const extra = extras(s, 'credits', value.extra);

  if (extra !== value.extra) {
    copy ??= { ...value };
    copy.extra = extra as XmltvExtraElement[];
  }

  if (copy === undefined) {
    return value;
  }

  return Object.values(copy).some((part) => part !== undefined) ? copy : undefined;
}

/** A detail of `<video>` or `<audio>`: kept, or gone. */
function detail<T>(s: Shaping, path: DropRef, value: T | undefined): T | undefined {
  return value == null || kept(s, path) ? value : undefined;
}

/** `<video>`, kept even where every detail is dropped — `<video/>` is a document's to write. */
function video(s: Shaping, value: XmltvVideo | undefined): XmltvVideo | undefined {
  if (value == null) {
    return value as undefined;
  }

  if (!kept(s, 'programme/video')) {
    return undefined;
  }

  if (!s.video) {
    return value;
  }

  const present = detail(s, 'programme/video/present', value.present);
  const colour = detail(s, 'programme/video/colour', value.colour);
  const aspect = detail(s, 'programme/video/aspect', value.aspect);
  const quality = detail(s, 'programme/video/quality', value.quality);
  const extraAttributes = attributes(s, 'video', value.extraAttributes);
  const extra = extras(s, 'video', value.extra);

  return present === value.present &&
    colour === value.colour &&
    aspect === value.aspect &&
    quality === value.quality &&
    extraAttributes === value.extraAttributes &&
    extra === value.extra
    ? value
    : ({ ...value, present, colour, aspect, quality, extraAttributes, extra } as XmltvVideo);
}

function audio(s: Shaping, value: XmltvAudio | undefined): XmltvAudio | undefined {
  if (value == null) {
    return value as undefined;
  }

  if (!kept(s, 'programme/audio')) {
    return undefined;
  }

  if (!s.audio) {
    return value;
  }

  const present = detail(s, 'programme/audio/present', value.present);
  const stereo = detail(s, 'programme/audio/stereo', value.stereo);
  const extraAttributes = attributes(s, 'audio', value.extraAttributes);
  const extra = extras(s, 'audio', value.extra);

  return present === value.present &&
    stereo === value.stereo &&
    extraAttributes === value.extraAttributes &&
    extra === value.extra
    ? value
    : ({ ...value, present, stereo, extraAttributes, extra } as XmltvAudio);
}

/** `<premiere>` and `<last-chance>`: a flag, or a text with its language. */
function flag(
  s: Shaping,
  name: 'premiere' | 'last-chance',
  value: XmltvTextValue | true | undefined,
): XmltvTextValue | true | undefined {
  if (value == null) {
    return value as undefined;
  }

  if (!kept(s, `programme/${name}`)) {
    return undefined;
  }

  return value === true ? value : attributed(s, name, value);
}

function subtitle(s: Shaping, on: string, value: XmltvSubtitles): XmltvSubtitles {
  const language = single(s, 'language', 'programme/subtitles/language', value.language);
  const extraAttributes = attributes(s, on, value.extraAttributes);
  const extra = extras(s, on, value.extra);

  return language === value.language &&
    extraAttributes === value.extraAttributes &&
    extra === value.extra
    ? value
    : ({ ...value, language, extraAttributes, extra } as XmltvSubtitles);
}

function rating<T extends XmltvRating | XmltvStarRating>(s: Shaping, on: string, value: T): T {
  const icon = icons(s, `programme/${on}/icon` as DropRef, value.icon);
  const extraAttributes = attributes(s, on, value.extraAttributes);
  const extra = extras(s, on, value.extra);

  return icon === value.icon && extraAttributes === value.extraAttributes && extra === value.extra
    ? value
    : ({ ...value, icon, extraAttributes, extra } as T);
}

/**
 * `<episode-num>`: the profile's policy first — which filters, orders, derives
 * and normalises — then the count, so `keep` applies to what survived rather
 * than to what a source happened to send.
 */
function episodeNums(
  s: Shaping,
  entries: XmltvEpisodeNum[] | undefined,
): XmltvEpisodeNum[] | undefined {
  if (entries == null) {
    return entries as undefined;
  }

  if (!kept(s, 'programme/episode-num')) {
    return undefined;
  }

  const policy = s.profile?.episodeNum;
  const shaped = policy === undefined ? entries : same(entries, policy(entries));
  const rule = s.profile?.keep?.get('programme/episode-num');
  const counted = left(entries, rule === undefined ? shaped : same(shaped, pick(rule, shaped)));

  return attributedAll(s, 'episode-num', counted as XmltvEpisodeNum[] | undefined);
}

/** A channel as a document shaped by `s` has it. */
export function shapeChannel(channel: XmltvChannel, s: Shaping): XmltvChannel {
  // `display-name+` is required, so it is no path a profile can name.
  const displayName = texts(s, 'display-name', channel.displayName)!;
  const icon = icons(s, 'channel/icon', channel.icon);
  const url = urls(s, 'channel/url', channel.url);
  const extraAttributes = attributes(s, 'channel', channel.extraAttributes);
  const extra = extras(s, 'channel', channel.extra);

  return displayName === channel.displayName &&
    icon === channel.icon &&
    url === channel.url &&
    extraAttributes === channel.extraAttributes &&
    extra === channel.extra
    ? channel
    : ({ ...channel, displayName, icon, url, extraAttributes, extra } as XmltvChannel);
}

/**
 * A programme as a document shaped by `s` has it.
 *
 * Every field worked out, then set on a copy only where it changed — so a
 * programme nothing touches costs no allocation, and one that changes costs
 * one copy.
 */
export function shapeProgramme(p: XmltvProgramme, s: Shaping): XmltvProgramme {
  const profile = s.profile;
  const extraAttributes = attributes(s, 'programme', p.extraAttributes);
  // Required by the DTD, so no profile can take it away.
  const title = texts(s, 'title', p.title)!;
  const subTitle = texts(s, 'sub-title', p.subTitle, 'programme/sub-title');
  const desc = texts(s, 'desc', p.desc, 'programme/desc');
  const credited = credits(s, p.credits);
  const date = detail(s, 'programme/date', p.date);
  const category = rewritten(s, 'category', 'programme/category', profile?.categories, p.category);
  const keyword = texts(s, 'keyword', p.keyword, 'programme/keyword');
  const language = single(s, 'language', 'programme/language', p.language);
  const origLanguage = single(s, 'orig-language', 'programme/orig-language', p.origLanguage);
  const length =
    p.length == null
      ? p.length
      : kept(s, 'programme/length')
        ? attributed(s, 'length', p.length)
        : undefined;
  const icon = icons(s, 'programme/icon', p.icon);
  const url = urls(s, 'programme/url', p.url);
  const country = rewritten(s, 'country', 'programme/country', profile?.countries, p.country);
  const episodeNum = episodeNums(s, p.episodeNum);
  const videoShaped = video(s, p.video);
  const audioShaped = audio(s, p.audio);
  const previouslyShown =
    p.previouslyShown == null
      ? p.previouslyShown
      : kept(s, 'programme/previously-shown')
        ? attributed(s, 'previously-shown', p.previouslyShown)
        : undefined;
  const premiere = flag(s, 'premiere', p.premiere);
  const lastChance = flag(s, 'last-chance', p.lastChance);
  const isNew = detail(s, 'programme/new', p.new);
  const subtitlesChosen = chosen(s, 'programme/subtitles', p.subtitles) as
    | XmltvSubtitles[]
    | undefined;
  const subtitles = s.subtitles ? each(s, 'subtitles', subtitlesChosen, subtitle) : subtitlesChosen;
  const ratingChosen = chosen(s, 'programme/rating', p.rating) as XmltvRating[] | undefined;
  const ratingShaped = s.rating ? each(s, 'rating', ratingChosen, rating) : ratingChosen;
  const starChosen = chosen(s, 'programme/star-rating', p.starRating) as
    | XmltvStarRating[]
    | undefined;
  const starRating = s.starRating ? each(s, 'star-rating', starChosen, rating) : starChosen;
  const review = attributedAll(
    s,
    'review',
    chosen(s, 'programme/review', p.review) as XmltvReview[] | undefined,
  );
  const image = images(s, 'programme/image', p.image);
  const extra = extras(s, 'programme', p.extra);

  // A copy started at the first field that changed, with only what changed
  // set: the shape the programme had, nothing it did not hold, and no copy at
  // all where nothing changed.
  let copy: Record<string, unknown> | undefined;

  if (extraAttributes !== p.extraAttributes) (copy ??= { ...p }).extraAttributes = extraAttributes;
  if (title !== p.title) (copy ??= { ...p }).title = title;
  if (subTitle !== p.subTitle) (copy ??= { ...p }).subTitle = subTitle;
  if (desc !== p.desc) (copy ??= { ...p }).desc = desc;
  if (credited !== p.credits) (copy ??= { ...p }).credits = credited;
  if (date !== p.date) (copy ??= { ...p }).date = date;
  if (category !== p.category) (copy ??= { ...p }).category = category;
  if (keyword !== p.keyword) (copy ??= { ...p }).keyword = keyword;
  if (language !== p.language) (copy ??= { ...p }).language = language;
  if (origLanguage !== p.origLanguage) (copy ??= { ...p }).origLanguage = origLanguage;
  if (length !== p.length) (copy ??= { ...p }).length = length;
  if (icon !== p.icon) (copy ??= { ...p }).icon = icon;
  if (url !== p.url) (copy ??= { ...p }).url = url;
  if (country !== p.country) (copy ??= { ...p }).country = country;
  if (episodeNum !== p.episodeNum) (copy ??= { ...p }).episodeNum = episodeNum;
  if (videoShaped !== p.video) (copy ??= { ...p }).video = videoShaped;
  if (audioShaped !== p.audio) (copy ??= { ...p }).audio = audioShaped;
  if (previouslyShown !== p.previouslyShown) (copy ??= { ...p }).previouslyShown = previouslyShown;
  if (premiere !== p.premiere) (copy ??= { ...p }).premiere = premiere;
  if (lastChance !== p.lastChance) (copy ??= { ...p }).lastChance = lastChance;
  if (isNew !== p.new) (copy ??= { ...p }).new = isNew;
  if (subtitles !== p.subtitles) (copy ??= { ...p }).subtitles = subtitles;
  if (ratingShaped !== p.rating) (copy ??= { ...p }).rating = ratingShaped;
  if (starRating !== p.starRating) (copy ??= { ...p }).starRating = starRating;
  if (review !== p.review) (copy ??= { ...p }).review = review;
  if (image !== p.image) (copy ??= { ...p }).image = image;
  if (extra !== p.extra) (copy ??= { ...p }).extra = extra;

  return (copy ?? p) as XmltvProgramme;
}
