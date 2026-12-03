import type {
  CodecProfile,
  DeviceProfile,
  DirectPlayProfile,
  TranscodingProfile,
} from "@jellyfin/sdk/lib/generated-client/models";
import {
  DOWNLOAD_RESOLUTION_BOXES,
  type DownloadAudioCodec,
  type DownloadResolution,
  type DownloadVideoCodec,
} from "@/constants/Downloads";
import MediaTypes from "@/constants/MediaTypes";

export interface DownloadFormat {
  videoCodec: DownloadVideoCodec;
  resolution: DownloadResolution;
  audioCodec: DownloadAudioCodec;
}

export const AUTO_DOWNLOAD_FORMAT: DownloadFormat = {
  videoCodec: "auto",
  resolution: "original",
  audioCodec: "auto",
};

type VideoCodecLists = Pick<
  DirectPlayProfile & TranscodingProfile,
  "VideoCodec" | "AudioCodec"
>;

/**
 * A codec picked is the only one left in a list: a source in any other is
 * converted. Listing others after it is not enough, the server copies a
 * source codec it finds anywhere in the transcoding list.
 */
const narrowCodecs = (
  videoCodec: DownloadVideoCodec,
  audioCodec: DownloadAudioCodec,
): VideoCodecLists => ({
  ...(videoCodec !== "auto" && { VideoCodec: videoCodec }),
  ...(audioCodec !== "auto" && { AudioCodec: audioCodec }),
});

const resolutionLimit = (resolution: DownloadResolution): CodecProfile[] => {
  if (resolution === "original") return [];
  const { width, height } = DOWNLOAD_RESOLUTION_BOXES[resolution];
  return [
    {
      Type: MediaTypes.Video,
      Conditions: [
        {
          Condition: "LessThanEqual",
          Property: "Width",
          Value: String(width),
          IsRequired: true,
        },
        {
          Condition: "LessThanEqual",
          Property: "Height",
          Value: String(height),
          IsRequired: true,
        },
      ],
    },
  ];
};

/** `profile` as it asks for a download in `format`; the auto format leaves it as it is. */
export const applyDownloadFormat = (
  profile: DeviceProfile,
  { videoCodec, resolution, audioCodec }: DownloadFormat,
): DeviceProfile => {
  const narrowed = narrowCodecs(videoCodec, audioCodec);
  const narrowVideo = <T extends { Type?: string }>(entry: T): T =>
    entry.Type === MediaTypes.Video ? { ...entry, ...narrowed } : entry;

  return {
    ...profile,
    CodecProfiles: [
      ...(profile.CodecProfiles ?? []),
      ...resolutionLimit(resolution),
    ],
    DirectPlayProfiles: profile.DirectPlayProfiles?.map(narrowVideo),
    TranscodingProfiles: profile.TranscodingProfiles?.map(narrowVideo),
  };
};
