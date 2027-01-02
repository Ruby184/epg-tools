import { describe, expect, it } from 'vitest';
import { countryCode } from '../src/xmltv/main.js';

describe('countryCode', () => {
  it('reads a code in any case', () => {
    expect(countryCode('de')).toBe('DE');
    expect(countryCode(' DE ')).toBe('DE');
    // Reserved for the United Kingdom, and what most sources write for it.
    expect(countryCode('UK')).toBe('GB');
  });

  it('reads no code of a country since split or joined as one of its successors', () => {
    // Czechoslovakia is not Serbia, nor the Soviet Union Russia — as Intl's
    // aliases would have them — nor the GDR the Germany of today.
    for (const code of ['CS', 'SU', 'YU', 'DD', 'AN']) {
      expect(countryCode(code), code).toBeUndefined();
    }
  });

  it('reads no grouping, nor any region that is no country', () => {
    for (const name of ['EU', 'UN', 'IC', 'EZ', 'QO', 'ZZ', 'XA', 'QQ', '', 'European Union']) {
      expect(countryCode(name), name).toBeUndefined();
    }
  });

  it('reads a name in English unless told otherwise, the ones sources write too', () => {
    expect(countryCode('Germany')).toBe('DE');
    expect(countryCode('united kingdom')).toBe('GB');
    expect(countryCode('USA')).toBe('US');
    expect(countryCode('U.S.A.')).toBe('US');
    expect(countryCode('Czech Republic')).toBe('CZ');
    expect(countryCode('Turkey')).toBe('TR');
    expect(countryCode('Bosnia and Herzegovina')).toBe('BA');
    expect(countryCode("Cote d'Ivoire")).toBe('CI');
    // The Slovak name, in no language it was asked to read.
    expect(countryCode('Nemecko')).toBeUndefined();
  });

  it('reads a name in each language asked, its short one too, accents aside', () => {
    expect(countryCode('Nemecko', { languages: ['sk'] })).toBe('DE');
    expect(countryCode('Německo', { languages: ['sk', 'cs'] })).toBe('DE');
    expect(countryCode('Spojene kralovstvo', { languages: ['sk'] })).toBe('GB');
    expect(countryCode('USA', { languages: ['cs'] })).toBe('US');
    expect(countryCode('Nemecko', { languages: ['SK'] })).toBe('DE');
  });

  it('reads a name however it is spaced', () => {
    // `Intl` writes Spanish's short name "EE. UU.", with a space of its own.
    for (const name of ['EE. UU.', 'EE.UU.', 'EEUU', 'EE UU']) {
      expect(countryCode(name, { languages: ['es'] }), name).toBe('US');
    }

    expect(countryCode('U. S. A.')).toBe('US');
    expect(countryCode(' Costa   Rica ')).toBe('CR');
  });

  it('reads a Greek name in capitals, which are written without accents', () => {
    expect(countryCode('Ελλάδα', { languages: ['el'] })).toBe('GR');
    expect(countryCode('ΕΛΛΑΔΑ', { languages: ['el'] })).toBe('GR');
  });

  it('reads nothing in a language Intl has no names in, rather than the host’s', () => {
    // `cz` is no language: read as one, it would be read in whatever language
    // the machine runs in.
    expect(countryCode('Nemecko', { languages: ['cz'] })).toBeUndefined();
    expect(countryCode('Germany', { languages: ['cz'] })).toBeUndefined();
    expect(countryCode('Nemecko', { languages: ['sk_SK', 'sk'] })).toBe('DE');
  });

  it('reads a vowel sign that is no accent, which tells two countries apart', () => {
    // Togo and Tonga in Hindi differ only by a vowel sign, a combining mark.
    expect(countryCode('टोगो', { languages: ['hi'] })).toBe('TG');
    expect(countryCode('टोंगा', { languages: ['hi'] })).toBe('TO');
  });

  it('reads a name two countries share, once folded, as neither', () => {
    // Māori's Qatar is "Katā" and its Chad "Kāta": one name, accents aside.
    expect(countryCode('Kāta', { languages: ['mi'] })).toBeUndefined();
    expect(countryCode('Katā', { languages: ['mi'] })).toBeUndefined();
    expect(countryCode('Aotearoa', { languages: ['mi'] })).toBe('NZ');
  });

  it('reads a three-letter code, as Schedules Direct writes one', () => {
    expect(countryCode('GBR')).toBe('GB');
    expect(countryCode('deu')).toBe('DE');
    expect(countryCode('USA')).toBe('US');
    // No three-letter code of a country: read as a name, and none.
    expect(countryCode('XYZ')).toBeUndefined();
  });

  it('reads three letters that are a name before the code they are as well', () => {
    // Vietnamese for Russia, and the code of Nigeria.
    expect(countryCode('Nga', { languages: ['vi'] })).toBe('RU');
    expect(countryCode('NGA', { languages: ['vi'] })).toBe('NG');
    expect(countryCode('nga')).toBe('NG');
  });

  it('keeps an answer apart from that of a list of other languages', () => {
    // No language, as a source may write one, and then the two it would be.
    expect(countryCode('Německo', { languages: ['sk,cs'] })).toBeUndefined();
    expect(countryCode('Německo', { languages: ['sk', 'cs'] })).toBe('DE');
  });

  it('reads no code that is not ISO’s, Kosovo’s user-assigned one among them', () => {
    expect(countryCode('XK')).toBeUndefined();
    expect(countryCode('Kosovo')).toBeUndefined();
  });

  it('reads a name in a tag’s own script and variant', () => {
    // The language alone first, so its names are kept before the tag's are
    // asked for: neither stands for the other.
    expect(countryCode('德国', { languages: ['zh'] })).toBe('DE');
    expect(countryCode('德國', { languages: ['zh-Hant'] })).toBe('DE');
    expect(countryCode('德國', { languages: ['zh'] })).toBeUndefined();
    expect(countryCode('Немачка', { languages: ['sr'] })).toBe('DE');
    expect(countryCode('Nemačka', { languages: ['sr-Latn'] })).toBe('DE');
    expect(countryCode('Irã', { languages: ['pt'] })).toBe('IR');
    expect(countryCode('Irão', { languages: ['pt-PT'] })).toBe('IR');
  });

  it('reads nothing that names no country of today', () => {
    expect(countryCode('Československo', { languages: ['sk', 'cs'] })).toBeUndefined();
  });
});
