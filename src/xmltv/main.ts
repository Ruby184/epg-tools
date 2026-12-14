export { escapeXml, escapeXmlAttribute, escapeXmlText, type XmlQuotes } from './escape.js';
export {
  formatXmltvDate,
  getXmltvOffset,
  getXmltvPrecision,
  parseXmltvDate,
  setXmltvOffset,
  setXmltvPrecision,
  XMLTV_OFFSET,
  XMLTV_PRECISION,
  xmltvDate,
  XmltvDateError,
} from './date.js';
export type {
  DateInput,
  FormatXmltvDateOptions,
  WithXmltvOffset,
  WithXmltvPrecision,
  XmltvDate,
  XmltvDateOptions,
  XmltvTimezoneOffset,
  XmltvTimezoneOffsets,
} from './date.js';
export { xmltvZone, xmltvZoneOffset, zonedXmltvDate, setXmltvZone } from './zone.js';
export {
  serializeChannel,
  serializeProgramme,
  serializeDocumentHeader,
  serializeDocumentFooter,
  serializeProcessingInstruction,
  writeXmltvStream,
  writeXmltvToFile,
  XmltvSerializeStream,
} from './serialize.js';
export type {
  XmltvStreamInput,
  SerializeOptions,
  SerializeStreamOptions,
  DocumentBoundaryOptions,
  ExtensionFilter,
  ExtensionRef,
  GuideOutputOptions,
} from './serialize.js';
export {
  formatDdProgidEpisodeNum,
  formatOnscreenEpisodeNum,
  formatXmltvNsEpisodeNum,
  parseDdProgidEpisodeNum,
  parseOnscreenEpisodeNum,
  parseXmltvNsEpisodeNum,
} from './episode-num.js';
export type { DdProgid, DdProgidType, EpisodeField, EpisodeNumbers } from './episode-num.js';
export { parseTitleNumbering, stripTitleSeason } from './title-numbering.js';
export type { TitleNumbering, TitleNumberingOptions } from './title-numbering.js';
export { DVB_GENRES, genreKey, genreOf } from './genres.js';
export type { Genre } from './genres.js';
export { countryCode } from './countries.js';
export type { CountryOptions } from './countries.js';
export { OUTPUT_PROFILE_NAMES, OUTPUT_PROFILES, resolveProfile } from './profile.js';
export type {
  CategoryMap,
  CategoryMapper,
  CountriesOptions,
  DropRef,
  ElementPicker,
  EpisodeNumPolicy,
  KeepRule,
  OutputProfile,
  OutputProfileName,
  ProfileRef,
  RepeatableRef,
  ResolvedProfile,
} from './profile.js';
export { parseXmltvStream, parseXmltvFile, parseXmltvString, XmltvParseStream } from './parse.js';
export { validateXmltv } from './validate.js';
export type {
  FindingCode,
  FindingSeverity,
  ValidateOptions,
  ValidationFinding,
  ValidationReport,
} from './validate.js';
export { ChannelBuilder, ProgrammeBuilder, XmltvDocumentBuilder } from './builder.js';
export type {
  ActorOptions,
  AudioOptions,
  ChannelBuilderBase,
  EpisodeOptions,
  IconOptions,
  ImageOptions,
  NumberedOptions,
  PersonOptions,
  PreviouslyShownOptions,
  ProgrammeBuilderBase,
  ProgrammeOptions,
  RatingOptions,
  ReviewOptions,
  SubtitlesOptions,
  TextOptions,
  UrlOptions,
  VideoOptions,
} from './builder.js';
export type * from './types.js';
