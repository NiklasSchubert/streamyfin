/**
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */
import type { DeviceProfile } from "@jellyfin/sdk/lib/generated-client/models";
import { Platform } from "react-native";
import {
  AUTO_DOWNLOAD_FORMAT,
  applyDownloadFormat,
  type DownloadFormat,
} from "./downloadOptions";
import { type AudioTranscodeModeType, generateDeviceProfile } from "./native";
import { getSubtitleProfiles } from "./subtitles";

// Android fetches a transcode segment by segment, so an interrupted download
// can resume where its data ends instead of starting over.
// MPEG-TS cannot carry AV1, so a segmented download must not be offered it.
const getVideoTransport = (videoCodec: string | null | undefined) => {
  const isSegmented = Platform.OS === "android";
  if (!isSegmented) return { Protocol: "http" as const, Container: "mp4" };
  const codecsWithoutAv1 = videoCodec
    ?.split(",")
    .filter((codec) => codec !== "av1")
    .join(",");
  return {
    Protocol: "hls" as const,
    Container: "ts",
    VideoCodec: codecsWithoutAv1,
  };
};

/**
 * Generates a device profile optimized for downloads.
 * Uses the same audio codec logic as streaming but with download-specific bitrate limits.
 */
export const generateDownloadProfile = (
  audioMode: AudioTranscodeModeType = "auto",
  format: DownloadFormat = AUTO_DOWNLOAD_FORMAT,
): DeviceProfile => {
  // Get the base profile with proper audio codec configuration
  const baseProfile = generateDeviceProfile({ audioMode });

  // Override with download-specific settings
  const downloadProfile: DeviceProfile = {
    ...baseProfile,
    Name: "1. MPV Download",
    // No bitrate cap of its own: "Max" in the quality picker has to mean the
    // source bitrate, and any lower choice is already sent as
    // maxStreamingBitrate on the PlaybackInfo request.
    // Text subtitles come down as sidecar files, image ones are burned in.
    SubtitleProfiles: getSubtitleProfiles({ target: "download" }),
    // Update transcoding profiles with download-specific settings
    TranscodingProfiles: baseProfile.TranscodingProfiles.map((profile) => {
      if (profile.Type === "Video") {
        return {
          ...profile,
          ...getVideoTransport(profile.VideoCodec),
          AudioCodec: "aac,mp3,ac3,eac3",
          CopyTimestamps: false,
        };
      }
      return profile;
    }),
  };
  return applyDownloadFormat(downloadProfile, format);
};

// Default export for backward compatibility
export default generateDownloadProfile();
