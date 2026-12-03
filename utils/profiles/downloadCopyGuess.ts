import type {
  MediaSourceInfo,
  MediaStream,
} from "@jellyfin/sdk/lib/generated-client/models";
import {
  DOWNLOAD_COPYABLE_VIDEO_CODECS,
  DOWNLOAD_RESOLUTION_BOXES,
} from "@/constants/Downloads";
import type { DownloadFormat } from "./downloadOptions";
import { IMAGE_SUBTITLE_CODECS } from "./subtitles";

export interface CopyGuessInput {
  source: MediaSourceInfo;
  audioIndex: number | undefined;
  subtitleIndex: number | undefined;
  format: DownloadFormat;
  /** Undefined for Max. */
  maxBitrate: number | undefined;
  maxAudioChannels: number;
}

const streamAt = (
  source: MediaSourceInfo,
  type: MediaStream["Type"],
  index: number | undefined,
) =>
  source.MediaStreams?.find(
    (stream) => stream.Type === type && stream.Index === index,
  );

const fitsResolution = (video: MediaStream, format: DownloadFormat) => {
  if (format.resolution === "original") return true;
  const box = DOWNLOAD_RESOLUTION_BOXES[format.resolution];
  const { Width: width, Height: height } = video;
  if (width == null || height == null) return false;
  return width <= box.width && height <= box.height;
};

const fitsBitrate = (source: MediaSourceInfo, maxBitrate: number | undefined) =>
  maxBitrate === undefined ||
  (source.Bitrate != null && maxBitrate >= source.Bitrate);

/**
 * Whether the server will most likely copy the video into a download and
 * convert the rest: then each resume of a segmented download can lose a
 * little audio. A guess from the source alone, it asks the server nothing.
 */
export const isVideoLikelyCopied = ({
  source,
  audioIndex,
  subtitleIndex,
  format,
  maxBitrate,
  maxAudioChannels,
}: CopyGuessInput): boolean => {
  const video = source.MediaStreams?.find((stream) => stream.Type === "Video");
  const videoCodec = video?.Codec?.toLowerCase();
  if (!video || !videoCodec) return false;

  const subtitle = streamAt(source, "Subtitle", subtitleIndex);
  const burnsInSubtitle = IMAGE_SUBTITLE_CODECS.includes(
    subtitle?.Codec?.toLowerCase() ?? "",
  );
  // Both profiles turn pure Dolby Vision away, so it is encoded again.
  const isPureDolbyVision = video.VideoRangeType === "DOVI";
  const keepsVideo =
    DOWNLOAD_COPYABLE_VIDEO_CODECS.includes(videoCodec) &&
    (format.videoCodec === "auto" || format.videoCodec === videoCodec) &&
    fitsResolution(video, format) &&
    fitsBitrate(source, maxBitrate) &&
    !burnsInSubtitle &&
    !isPureDolbyVision;
  if (!keepsVideo) return false;

  // With nothing to convert the file is downloaded as it is, not copied.
  const audio =
    streamAt(source, "Audio", audioIndex) ??
    streamAt(source, "Audio", source.DefaultAudioStreamIndex ?? undefined);
  const audioCodec = audio?.Codec?.toLowerCase();
  const convertsAudioCodec =
    format.audioCodec !== "auto" && format.audioCodec !== audioCodec;
  const downmixesAudio = (audio?.Channels ?? 0) > maxAudioChannels;
  return convertsAudioCodec || downmixesAudio;
};
