import {
  DOWNLOAD_AUDIO_CODECS,
  DOWNLOAD_RESOLUTIONS,
  DOWNLOAD_VIDEO_CODECS,
} from "@/constants/Downloads";
import { BITRATES, type Bitrate } from "@/constants/Playback";
import {
  AudioTranscodeMode,
  type DownloadAudioMode,
  type Settings,
} from "@/utils/atoms/settings";
import { MAX_BITRATE } from "@/utils/bitrate";
import type { DownloadFormat } from "@/utils/profiles/downloadOptions";

export interface DownloadChoices {
  bitrate: Bitrate;
  format: DownloadFormat;
  audioMode: DownloadAudioMode;
}

export const DOWNLOAD_AUDIO_MODES: readonly DownloadAudioMode[] = [
  "playback",
  ...Object.values(AudioTranscodeMode),
];

/** `value` when it is one of `allowed`; the plugin can send anything. */
const oneOf = <T extends string>(
  allowed: readonly T[],
  value: unknown,
  fallback: T,
): T => allowed.find((choice) => choice === value) ?? fallback;

/** A download offers no Auto: a file has no connection to adapt to. */
const downloadBitrate = (bitrate: Bitrate | undefined): Bitrate =>
  BITRATES.find((choice) => choice.key === bitrate?.key) ?? MAX_BITRATE;

export const downloadDefaultsFrom = (
  settings: Partial<Settings> | null | undefined,
): DownloadChoices => ({
  bitrate: downloadBitrate(settings?.downloadBitrate),
  format: {
    videoCodec: oneOf(
      DOWNLOAD_VIDEO_CODECS,
      settings?.downloadVideoCodec,
      "auto",
    ),
    resolution: oneOf(
      DOWNLOAD_RESOLUTIONS,
      settings?.downloadResolution,
      "original",
    ),
    audioCodec: oneOf(
      DOWNLOAD_AUDIO_CODECS,
      settings?.downloadAudioCodec,
      "auto",
    ),
  },
  audioMode: oneOf(
    DOWNLOAD_AUDIO_MODES,
    settings?.downloadAudioMode,
    "playback",
  ),
});

/** The audio mode a download asks the server for. */
export const resolveDownloadAudioMode = (
  audioMode: DownloadAudioMode,
  settings: Partial<Settings> | null | undefined,
): AudioTranscodeMode =>
  audioMode === "playback"
    ? (settings?.audioTranscodeMode ?? AudioTranscodeMode.Auto)
    : audioMode;
