/**
 * Countries as sources write them, read as ISO 3166-1 codes.
 *
 * A `<country>` is free text, and every source writes it its own way: a code
 * (`DE`, `gb`), the reserved `UK`, a name in the guide's language
 * (`Nemecko`), in its neighbour's (`Německo`), in English (`Germany`). Two
 * sources describing one film therefore rarely agree to the letter, and a
 * merged guide says the same country three times over.
 *
 * Read as a code, they agree. The names come from `Intl.DisplayNames`, which
 * Node carries for most languages, so nothing here is a table of its own to
 * keep: a language's names, full and short, are read once, on first use, by
 * asking it the name of every two-letter code that is a country's today. A
 * name `Intl` does not have — a source's "Veľká Británia" for its "Spojené
 * kráľovstvo" — is not read, save a few English ones sources write and `Intl`
 * no longer does; a site that meets one reads it first, and asks here for
 * the rest.
 */

/** What {@link countryCode} reads a name in. */
export interface CountryOptions {
  /**
   * The languages a name is read in, as BCP 47 tags — `['sk', 'cs']`. English
   * unless given; a code is read whatever they are, and a language `Intl` has
   * no names in reads nothing.
   */
  languages?: readonly string[];
}

/** One language's country names, kept once asked for. */
interface Language {
  /** `Intl`'s region names in it, as a guide writes them. */
  names: Intl.DisplayNames;
  /** The short ones — `USA`, `UK` — read beside them. */
  short: Intl.DisplayNames;
  /** Every country's name in it, by its key, to its code: built once a name is read. */
  codes?: ReadonlyMap<string, string>;
}

/**
 * A code a source writes for a country that is still that country, by the
 * code it is today: the `UK` ISO reserves for the United Kingdom. Not the
 * codes of countries since split or joined — `CS`, `SU`, `YU`, `DD` — which
 * `Intl` reads as one of their successors, and which are none of them.
 */
const ALIASES: ReadonlyMap<string, string> = new Map([['UK', 'GB']]);

/**
 * Codes `Intl` names that are no country of ISO 3166-1: the codes it
 * reserves exceptionally, CLDR's groupings, and its pseudo and unknown
 * regions.
 */
const NO_COUNTRY: ReadonlySet<string> = new Set([
  'AC',
  'CP',
  'CQ',
  'DG',
  'EA',
  'EU',
  'EZ',
  'IC',
  'QO',
  'TA',
  'UN',
  'XA',
  'XB',
  // Kosovo's, which CLDR names, but which is user-assigned rather than ISO's.
  'XK',
  'ZZ',
]);

/**
 * ISO 3166-1's alpha-3 codes, each to its alpha-2 one, as the `iso-codes`
 * project (4.4) lists them — 249 countries. `Intl` reads none, and a source
 * writes them: Schedules Direct's `USA`, `GBR`, `DEU`.
 */
const ALPHA_3: ReadonlyMap<string, string> = new Map(
  (
    'ABWAW AFGAF AGOAO AIAAI ALAAX ALBAL ANDAD AREAE ARGAR ARMAM ASMAS ATAAQ ATFTF ' +
    'ATGAG AUSAU AUTAT AZEAZ BDIBI BELBE BENBJ BESBQ BFABF BGDBD BGRBG BHRBH BHSBS ' +
    'BIHBA BLMBL BLRBY BLZBZ BMUBM BOLBO BRABR BRBBB BRNBN BTNBT BVTBV BWABW CAFCF ' +
    'CANCA CCKCC CHECH CHLCL CHNCN CIVCI CMRCM CODCD COGCG COKCK COLCO COMKM CPVCV ' +
    'CRICR CUBCU CUWCW CXRCX CYMKY CYPCY CZECZ DEUDE DJIDJ DMADM DNKDK DOMDO DZADZ ' +
    'ECUEC EGYEG ERIER ESHEH ESPES ESTEE ETHET FINFI FJIFJ FLKFK FRAFR FROFO FSMFM ' +
    'GABGA GBRGB GEOGE GGYGG GHAGH GIBGI GINGN GLPGP GMBGM GNBGW GNQGQ GRCGR GRDGD ' +
    'GRLGL GTMGT GUFGF GUMGU GUYGY HKGHK HMDHM HNDHN HRVHR HTIHT HUNHU IDNID IMNIM ' +
    'INDIN IOTIO IRLIE IRNIR IRQIQ ISLIS ISRIL ITAIT JAMJM JEYJE JORJO JPNJP KAZKZ ' +
    'KENKE KGZKG KHMKH KIRKI KNAKN KORKR KWTKW LAOLA LBNLB LBRLR LBYLY LCALC LIELI ' +
    'LKALK LSOLS LTULT LUXLU LVALV MACMO MAFMF MARMA MCOMC MDAMD MDGMG MDVMV MEXMX ' +
    'MHLMH MKDMK MLIML MLTMT MMRMM MNEME MNGMN MNPMP MOZMZ MRTMR MSRMS MTQMQ MUSMU ' +
    'MWIMW MYSMY MYTYT NAMNA NCLNC NERNE NFKNF NGANG NICNI NIUNU NLDNL NORNO NPLNP ' +
    'NRUNR NZLNZ OMNOM PAKPK PANPA PCNPN PERPE PHLPH PLWPW PNGPG POLPL PRIPR PRKKP ' +
    'PRTPT PRYPY PSEPS PYFPF QATQA REURE ROURO RUSRU RWARW SAUSA SDNSD SENSN SGPSG ' +
    'SGSGS SHNSH SJMSJ SLBSB SLESL SLVSV SMRSM SOMSO SPMPM SRBRS SSDSS STPST SURSR ' +
    'SVKSK SVNSI SWESE SWZSZ SXMSX SYCSC SYRSY TCATC TCDTD TGOTG THATH TJKTJ TKLTK ' +
    'TKMTM TLSTL TONTO TTOTT TUNTN TURTR TUVTV TWNTW TZATZ UGAUG UKRUA UMIUM URYUY ' +
    'USAUS UZBUZ VATVA VCTVC VENVE VGBVG VIRVI VNMVN VUTVU WLFWF WSMWS YEMYE ZAFZA ' +
    'ZMBZM ZWEZW'
  )
    .split(' ')
    .map((pair) => [pair.slice(0, 3), pair.slice(3)]),
);

/**
 * English names sources write that `Intl`'s are not — older, fuller, or
 * shorter than its own — by their key.
 */
const ENGLISH_NAMES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    USA: 'US',
    'United States of America': 'US',
    'Great Britain': 'GB',
    'Czech Republic': 'CZ',
    Turkey: 'TR',
    'Ivory Coast': 'CI',
    Swaziland: 'SZ',
    Macedonia: 'MK',
    Burma: 'MM',
    'Russian Federation': 'RU',
    Vatican: 'VA',
  }).map(([name, code]) => [nameKey(name), code]),
);

const ENGLISH = 'en';

/** How many answers {@link ANSWERS} keeps. */
const KEPT = 4096;

/**
 * Each locale `Intl` has country names in, by the one it resolves a tag to —
 * `zh-Hant` its own, `pt-PT` its own, `sk-ZZ` and `slk` Slovak's: the
 * locales it has data for, so nothing to bound.
 */
const LOCALES = new Map<string, Language>();

/**
 * Each tag asked for that `Intl` has names in, to its locale's names, as it
 * was written — the lookup made for every text, which a tag's own
 * canonicalising would cost. One it has none in is not kept — see
 * {@link languageOf}. Once full, the oldest makes room: an entry is only a
 * reference to one of {@link LOCALES}.
 */
const TAGS = new Map<string, Language>();

/** Each code whether it is a country's today, by itself: two letters, so a few hundred at most. */
const CURRENT = new Map<string, boolean>();

/**
 * Recent answers, by the languages asked and the text: one country is written
 * many times over. Once full, the oldest makes room — as a `Map` hands it over
 * first — so a run whose first texts were the odd ones still keeps those it
 * meets most; one still in use is soon kept again.
 */
const ANSWERS = new Map<string, string | undefined>();

/**
 * A country's ISO 3166-1 alpha-2 code, from a code or a name in one of
 * `languages`: `'de'` and `'Germany'` are `'DE'`, `'UK'` is `'GB'`, and with
 * `{ languages: ['sk'] }` so is `'Spojené kráľovstvo'`. Case, spacing,
 * accents, `&` for "and", apostrophes and full stops do not matter.
 * `undefined` for anything it cannot read — a country that is no longer one
 * (`Československo`, `CS`), a grouping (`EU`), a name in a language not asked.
 */
export function countryCode(name: string, options: CountryOptions = {}): string | undefined {
  const languages = options.languages ?? [ENGLISH];
  const asked = [...languages, name].join('\0');

  if (ANSWERS.has(asked)) {
    return ANSWERS.get(asked);
  }

  const code = read(name.trim(), languages);

  if (ANSWERS.size >= KEPT) {
    ANSWERS.delete(ANSWERS.keys().next().value!);
  }

  ANSWERS.set(asked, code);

  return code;
}

/**
 * The code of the country a text names, read in its own `lang`, then in
 * each of `also`, then in English — what the merge and an output profile
 * read a `<country>` by.
 */
export function countryOf(
  text: { value: string; lang?: string | undefined },
  also: readonly string[] = [],
): string | undefined {
  const languages = [text.lang, ...also, ENGLISH].filter(
    (language, index, all): language is string =>
      language !== undefined && language !== '' && all.indexOf(language) === index,
  );

  return countryCode(text.value, { languages });
}

/**
 * The name of the country `code` is in `language`, from `Intl` — `undefined`
 * for a code it does not know, or a language it has no names in.
 */
export function countryName(code: string, language: string): string | undefined {
  return languageOf(language)?.names.of(code);
}

/** Whether `Intl` has country names in `language`, rather than its host's in their place. */
export function hasCountryNames(language: string): boolean {
  return languageOf(language) !== undefined;
}

/** `text` read as a code, or as a name in each of `languages`. */
function read(text: string, languages: readonly string[]): string | undefined {
  const coded = codeOf(text);

  // Three letters that are not all capitals may be a name as well, which goes
  // before the code: "Nga" is Russia in Vietnamese, and NGA is Nigeria.
  if (coded !== undefined && (text.length === 2 || text === text.toUpperCase())) {
    return coded;
  }

  const key = nameKey(text);

  for (const language of languages) {
    const code =
      codesIn(language)?.get(key) ??
      (subtagOf(language) === ENGLISH ? ENGLISH_NAMES.get(key) : undefined);

    if (code !== undefined) {
      return code;
    }
  }

  return coded;
}

/** The country of today `text` is the code of, two letters or three, in any case. */
function codeOf(text: string): string | undefined {
  if (!/^[a-z]{2,3}$/iu.test(text)) {
    return undefined;
  }

  const upper = text.toUpperCase();
  const code = upper.length === 3 ? ALPHA_3.get(upper) : (ALIASES.get(upper) ?? upper);

  return code !== undefined && isCurrent(code) ? code : undefined;
}

/**
 * Whether `code` is a country's today: a code `Intl` names, as it is still
 * written — not one CLDR has since given another — and no grouping.
 */
function isCurrent(code: string): boolean {
  let current = CURRENT.get(code);

  if (current === undefined) {
    let today: string | undefined;

    try {
      today = new Intl.Locale(`und-${code}`).region;
    } catch {
      today = undefined;
    }

    current =
      today === code && !NO_COUNTRY.has(code) && languageOf(ENGLISH)?.names.of(code) !== undefined;
    CURRENT.set(code, current);
  }

  return current;
}

/**
 * What two names are compared by: case, spacing, accents, `&`, apostrophes
 * and full stops aside. Accents on Latin and Greek letters only — a vowel sign
 * in Devanagari or Khmer is a combining mark too, and the difference between
 * Togo and Tonga in Hindi.
 */
function nameKey(name: string): string {
  return name
    .normalize('NFD')
    .replace(/([\p{Script=Latin}\p{Script=Greek}])\p{M}+/gu, '$1')
    .toLowerCase()
    .replace(/&/gu, 'and')
    .replace(/[\s'’.]+/gu, '');
}

/** A tag's language subtag — `sk` for `SK`, `sk-SK` and `slk` alike — or nothing for no tag. */
function subtagOf(tag: string): string | undefined {
  try {
    return new Intl.Locale(tag).language;
  } catch {
    // A tag a source wrote that is none — `sk_SK` — names no language.
    return undefined;
  }
}

/**
 * `tag`'s country names, kept from the first time it is asked for, in the
 * locale `Intl` resolves it to: its script and region as much as its
 * language, so `zh-Hant` is written in Traditional characters and `pt-PT`
 * as Portugal writes it.
 */
function languageOf(tag: string): Language | undefined {
  let known = TAGS.get(tag);

  if (known !== undefined) {
    return known;
  }

  let canonical: string | undefined;

  try {
    [canonical] = Intl.getCanonicalLocales(tag);
  } catch {
    // A tag a source wrote that is none — `sk_SK` — names no language.
    canonical = undefined;
  }

  // One `Intl` has no data for would be read in the host's own language
  // instead — `cz` in Slovak on one machine and English on the next. Asked
  // again each time rather than kept, which costs a few microseconds — and
  // only where an answer was not already kept — so what is kept is only ever
  // a real language.
  if (canonical === undefined || Intl.DisplayNames.supportedLocalesOf([canonical]).length === 0) {
    return undefined;
  }

  const names = new Intl.DisplayNames([canonical], { type: 'region', fallback: 'none' });
  const { locale } = names.resolvedOptions();

  known = LOCALES.get(locale);

  if (known === undefined) {
    known = {
      names,
      short: new Intl.DisplayNames([locale], { type: 'region', style: 'short', fallback: 'none' }),
    };
    LOCALES.set(locale, known);
  }

  if (TAGS.size >= KEPT) {
    TAGS.delete(TAGS.keys().next().value!);
  }

  TAGS.set(tag, known);

  return known;
}

/** Every country's name in `language`, by its key, to its code. */
function codesIn(language: string): ReadonlyMap<string, string> | undefined {
  const known = languageOf(language);

  if (known === undefined || known.codes !== undefined) {
    return known?.codes;
  }

  const codes = new Map<string, string>();
  /** Every key a pass so far has claimed: a later one's is not to take it. */
  const claimed = new Set<string>();

  // The full names first, so a short one another country's full name already
  // means does not take it.
  for (const names of [known.names, known.short]) {
    /** This pass's claims, by key — `null` for one two countries make. */
    const pass = new Map<string, string | null>();

    for (let first = 65; first <= 90; first++) {
      for (let second = 65; second <= 90; second++) {
        const code = String.fromCharCode(first, second);
        const name = isCurrent(code) ? names.of(code) : undefined;

        if (name === undefined) {
          continue;
        }

        const key = nameKey(name);

        if (!claimed.has(key)) {
          pass.set(key, pass.has(key) ? null : code);
        }
      }
    }

    for (const [key, code] of pass) {
      claimed.add(key);

      // A name two countries share — Māori's "Kāta" for Qatar and for Chad —
      // says which of them by neither.
      if (code !== null) {
        codes.set(key, code);
      }
    }
  }

  known.codes = codes;

  return codes;
}
