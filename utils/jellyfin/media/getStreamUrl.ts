import type { Api } from "@jellyfin/sdk";
import type {
  BaseItemDto,
  DeviceProfile,
  MediaSourceInfo,
  PlaybackInfoDto,
} from "@jellyfin/sdk/lib/generated-client/models";
import { BaseItemKind } from "@jellyfin/sdk/lib/generated-client/models/base-item-kind";
import { getLibraryApi, getMediaInfoApi } from "@jellyfin/sdk/lib/utils/api";
import {
  DOWNLOAD_PLAYBACK_INFO_ATTEMPTS,
  DOWNLOAD_PLAYBACK_INFO_RETRY_DELAY_MS,
  DOWNLOAD_TAP_REQUEST_TIMEOUT_MS,
  DOWNLOAD_VIDEO_CODEC_BITRATE_FACTORS,
} from "@/constants/Downloads";
import { redactCredentials } from "@/utils/redactCredentials";
import { isConnectivityError, markExpectedError } from "../../errors";
import { generateDownloadProfile } from "../../profiles/download";
import type { DownloadFormat } from "../../profiles/downloadOptions";
import type { AudioTranscodeModeType } from "../../profiles/native";
import { isPlayableItem } from "./isPlayableItem";
import { isSegmentedTranscode } from "./isSegmentedTranscode";

interface StreamResult {
  url: string;
  sessionId: string | null;
  mediaSource: MediaSourceInfo | undefined;
  requiredHttpHeaders?: Record<string, string>;
}

/** Retains the existing playback flag omitted from the SDK DTO. */
type PlaybackInfoRequest = PlaybackInfoDto & {
  /** Compatibility flag sent by the existing playback/download requests. */
  isPlayback: boolean;
};

/**
 * Gets the actual streaming URL - handles both transcoded and direct play logic
 * Returns only the URL string
 */
const getPlaybackUrl = (
  api: Api,
  itemId: string,
  mediaSource: MediaSourceInfo | undefined,
  params: {
    subtitleStreamIndex?: number;
    audioStreamIndex?: number;
    deviceId?: string | null;
    startTimeTicks?: number;
    maxStreamingBitrate?: number;
    userId: string;
    playSessionId?: string | null;
    liveStreamId?: string | null;
  },
): string => {
  let transcodeUrl = mediaSource?.TranscodingUrl;

  // There is no SDK builder for the server-negotiated HLS/progressive URI.
  // Keep its query intact apart from the playback-only subtitle override.
  if (transcodeUrl) {
    // For regular streaming, change subtitle method to HLS for transcoded URL
    if (params.subtitleStreamIndex === -1) {
      transcodeUrl = transcodeUrl.replace(
        "SubtitleMethod=Encode",
        "SubtitleMethod=Hls",
      );
    }

    console.log("Video is being transcoded:", redactCredentials(transcodeUrl));
    return `${api.basePath}${transcodeUrl}`;
  }

  // Handle remote/external streams (like live TV with external URLs)
  // These have Protocol "Http" and IsRemote true, with the actual URL in Path
  if (
    mediaSource?.IsRemote &&
    mediaSource?.Protocol === "Http" &&
    mediaSource?.Path
  ) {
    // Not the URL itself: an external stream's credentials can sit in its
    // userinfo or its path, which redactCredentials does not cover.
    console.log("Video is remote stream, using its direct Path");
    return mediaSource.Path;
  }

  // Fall back to direct play
  // Use the mediaSource's actual container when available (important for live TV
  // where the container may be ts/hls, not mp4)
  const container = mediaSource?.Container || "mp4";
  const streamParams = new URLSearchParams({
    static: "true",
    container,
    mediaSourceId: mediaSource?.Id || "",
    subtitleStreamIndex: params.subtitleStreamIndex?.toString() || "",
    audioStreamIndex: params.audioStreamIndex?.toString() || "",
    deviceId: params.deviceId || api.deviceInfo.id,
    ApiKey: api.accessToken,
    startTimeTicks: params.startTimeTicks?.toString() || "0",
    maxStreamingBitrate: params.maxStreamingBitrate?.toString() || "",
    userId: params.userId,
  });

  // Add additional parameters if provided
  if (params.playSessionId) {
    streamParams.append("playSessionId", params.playSessionId);
  }
  // Without it Jellyfin doesn't use the opened live stream and answers 400.
  if (params.liveStreamId) {
    streamParams.append("liveStreamId", params.liveStreamId);
  }

  // SDK video endpoints fetch the file; native players need a URL carrying
  // the negotiated resume, stream-selection and authentication parameters.
  const directPlayUrl = api.getUri(`/Videos/${itemId}/stream`, streamParams);

  console.log(
    "Video is being direct played:",
    redactCredentials(directPlayUrl),
  );
  return directPlayUrl;
};

interface DownloadUrlResult extends StreamResult {
  /** The URL is an HLS playlist whose segments are fetched one by one. */
  segmented: boolean;
}

const VIDEO_BITRATE_PARAM = /([?&]VideoBitrate=)(\d+)/i;
const VIDEO_CODEC_PARAM = /[?&]VideoCodec=([^&]*)/i;

const codecBitrateFactor = (codec: string | null | undefined): number =>
  DOWNLOAD_VIDEO_CODEC_BITRATE_FACTORS[codec?.toLowerCase() ?? ""] ?? 1;

/**
 * Jellyfin encodes a low-bitrate source at the whole bitrate asked for (it
 * allows up to 2.5× the source), so a 0.8 Mb/s episode downloaded at 2 Mb/s
 * came back twice its size. The chosen bitrate is a ceiling: the transcode
 * asks for no more than the source carries, in the output codec's terms.
 */
const capVideoBitrateAtSource = (
  mediaSource: MediaSourceInfo,
): MediaSourceInfo => {
  const transcodingUrl = mediaSource.TranscodingUrl;
  const video = mediaSource.MediaStreams?.find(
    (stream) => stream.Type === "Video",
  );
  const requested = transcodingUrl?.match(VIDEO_BITRATE_PARAM);
  if (!transcodingUrl || !requested || !video?.BitRate) return mediaSource;

  const outputCodec = transcodingUrl
    .match(VIDEO_CODEC_PARAM)?.[1]
    ?.split(/,|%2C/i)
    .at(0);
  const codecRatio =
    codecBitrateFactor(outputCodec) / codecBitrateFactor(video.Codec);
  const sourceCeiling = Math.round(video.BitRate * Math.max(1, codecRatio));
  if (Number(requested[2]) <= sourceCeiling) return mediaSource;

  return {
    ...mediaSource,
    TranscodingUrl: transcodingUrl.replace(
      VIDEO_BITRATE_PARAM,
      `$1${sourceCeiling}`,
    ),
  };
};

const getDownloadUrl = (
  api: Api,
  mediaSource: MediaSourceInfo,
  sessionId: string | null | undefined,
): DownloadUrlResult => {
  if (!mediaSource.TranscodingUrl) {
    return {
      url: getLibraryApi(api).getDownloadUrl({ itemId: mediaSource.Id! }),
      sessionId: sessionId || null,
      mediaSource,
      segmented: false,
    };
  }

  return {
    // Unlike playback, downloads must use the negotiated subtitle method verbatim.
    url: `${api.basePath}${mediaSource.TranscodingUrl}`,
    sessionId: sessionId || null,
    mediaSource,
    segmented: isSegmentedTranscode(mediaSource),
  };
};

export const getStreamUrl = async ({
  api,
  item,
  userId,
  startTimeTicks = 0,
  maxStreamingBitrate,
  playSessionId,
  deviceProfile,
  audioStreamIndex = 0,
  subtitleStreamIndex = undefined,
  mediaSourceId,
  deviceId,
  autoOpenLiveStream = true,
}: {
  api: Api | null | undefined;
  item: BaseItemDto | null | undefined;
  userId: string | null | undefined;
  startTimeTicks: number;
  maxStreamingBitrate?: number;
  playSessionId?: string | null;
  deviceProfile: DeviceProfile;
  audioStreamIndex?: number;
  subtitleStreamIndex?: number;
  height?: number;
  mediaSourceId?: string | null;
  deviceId?: string | null;
  /**
   * Off for a negotiation that plays nothing (the next-episode subtitle warm):
   * a source that needs opening would be opened and never closed.
   */
  autoOpenLiveStream?: boolean;
}): Promise<{
  url: string | null;
  sessionId: string | null;
  mediaSource: MediaSourceInfo | undefined;
  requiredHttpHeaders?: Record<string, string>;
} | null> => {
  if (!api || !userId || !item?.Id) {
    console.warn("Missing required parameters for getStreamUrl");
    return null;
  }

  // Both players negotiate their stream here, so this is the last place an
  // item with no stream (a Book, a Season, a folder) can be stopped whatever
  // route it took: a deep link, a remote Play command, a screen that still
  // shows a Play button. The server would answer with a 400; saying so
  // without the round trip keeps it a user-facing outcome, not a Sentry event.
  if (!isPlayableItem(item)) {
    throw markExpectedError(
      new Error(`Item of type ${item.Type ?? "unknown"} cannot be played`),
    );
  }

  let mediaSource: MediaSourceInfo | undefined;
  let sessionId: string | null | undefined;

  // Please do not remove this we need this for live TV to be working correctly.
  if (item.Type === BaseItemKind.Program) {
    console.log("Item is of type program...");
    const res = await getMediaInfoApi(api).getPostedPlaybackInfo(
      {
        userId,
        itemId: item.ChannelId!,
        startTimeTicks: 0,
        autoOpenLiveStream: true,
        maxStreamingBitrate,
        audioStreamIndex,
        playbackInfoDto: {
          DeviceProfile: deviceProfile,
        },
      },
      {
        params: {
          isPlayback: true,
        },
      },
    );

    sessionId = res.data.PlaySessionId || null;
    mediaSource = res.data.MediaSources?.[0];
    if (!mediaSource) {
      // A server-side negotiation outcome (profile can't be satisfied,
      // transcoding disabled), not an app defect: expected keeps it out of
      // Sentry while the player surfaces it to the user.
      throw markExpectedError(
        new Error(
          `PlaybackInfo returned no media source for live channel (${res.data.ErrorCode ?? "no ErrorCode"})`,
        ),
      );
    }
    const url = getPlaybackUrl(api, item.ChannelId!, mediaSource, {
      subtitleStreamIndex,
      audioStreamIndex,
      deviceId,
      startTimeTicks: 0,
      maxStreamingBitrate,
      userId,
      playSessionId: sessionId,
      liveStreamId: mediaSource.LiveStreamId,
    });

    return {
      url,
      sessionId: sessionId || null,
      mediaSource,
      requiredHttpHeaders: mediaSource?.RequiredHttpHeaders as
        | Record<string, string>
        | undefined,
    };
  }

  const playbackInfoDto: PlaybackInfoRequest = {
    UserId: userId,
    DeviceProfile: deviceProfile,
    SubtitleStreamIndex: subtitleStreamIndex,
    StartTimeTicks: startTimeTicks,
    isPlayback: true,
    AutoOpenLiveStream: autoOpenLiveStream,
    MaxStreamingBitrate: maxStreamingBitrate,
    AudioStreamIndex: audioStreamIndex,
    MediaSourceId: mediaSourceId,
  };
  const res = await getMediaInfoApi(api).getPostedPlaybackInfo({
    itemId: item.Id,
    playbackInfoDto,
  });

  if (res.status !== 200) {
    console.error("Error getting playback info:", res.status, res.statusText);
  }

  sessionId = res.data.PlaySessionId || null;
  mediaSource = res.data.MediaSources?.[0];

  // Jellyfin reports negotiation failures as HTTP 200 with an ErrorCode
  // (NoCompatibleStream, RateLimitExceeded, …) and no MediaSources.
  // Fabricating a stream URL anyway just moves the failure into an opaque
  // decoder error minutes later, so fail here where the reason is known.
  if (!mediaSource) {
    // Same as the live-channel case: the server said no (NoCompatibleStream,
    // RateLimitExceeded), which is its configuration, not an app bug.
    throw markExpectedError(
      new Error(
        `PlaybackInfo returned no media source (${res.data.ErrorCode ?? "no ErrorCode"})`,
      ),
    );
  }

  const url = getPlaybackUrl(api, item.Id!, mediaSource, {
    subtitleStreamIndex,
    audioStreamIndex,
    deviceId,
    startTimeTicks,
    maxStreamingBitrate,
    userId,
    playSessionId: playSessionId || undefined,
    liveStreamId: mediaSource.LiveStreamId,
  });

  return {
    url,
    sessionId: sessionId || null,
    mediaSource,
    requiredHttpHeaders: mediaSource?.RequiredHttpHeaders as
      | Record<string, string>
      | undefined,
  };
};

/** A request without an answer is sent again, a few times. */
const withConnectivityRetries = async <T>(
  request: () => Promise<T>,
  retryDelayMs: number,
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      const isLastAttempt = attempt >= DOWNLOAD_PLAYBACK_INFO_ATTEMPTS;
      if (!isConnectivityError(error) || isLastAttempt) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
};

export const getDownloadStreamUrl = async ({
  api,
  item,
  userId,
  maxStreamingBitrate,
  audioStreamIndex = 0,
  subtitleStreamIndex = undefined,
  mediaSourceId,
  audioMode = "auto",
  format,
  retryDelayMs = DOWNLOAD_PLAYBACK_INFO_RETRY_DELAY_MS,
}: {
  api: Api | null | undefined;
  item: BaseItemDto | null | undefined;
  userId: string | null | undefined;
  maxStreamingBitrate?: number;
  audioStreamIndex?: number;
  subtitleStreamIndex?: number;
  mediaSourceId?: string | null;
  audioMode?: AudioTranscodeModeType;
  format?: DownloadFormat;
  retryDelayMs?: number;
}): Promise<{
  url: string | null;
  sessionId: string | null;
  mediaSource: MediaSourceInfo | undefined;
  segmented?: boolean;
} | null> => {
  if (!api || !userId || !item?.Id) {
    console.warn("Missing required parameters for getStreamUrl");
    return null;
  }

  const playbackInfoDto: PlaybackInfoRequest = {
    UserId: userId,
    DeviceProfile: generateDownloadProfile(audioMode, format),
    SubtitleStreamIndex: subtitleStreamIndex,
    StartTimeTicks: 0,
    isPlayback: true,
    AutoOpenLiveStream: true,
    MaxStreamingBitrate: maxStreamingBitrate,
    AudioStreamIndex: audioStreamIndex,
    MediaSourceId: mediaSourceId,
  };
  const itemId = item.Id;
  const res = await withConnectivityRetries(
    () =>
      getMediaInfoApi(api).getPostedPlaybackInfo(
        { itemId, playbackInfoDto },
        { timeout: DOWNLOAD_TAP_REQUEST_TIMEOUT_MS },
      ),
    retryDelayMs,
  );

  if (res.status !== 200) {
    console.error("Error getting playback info:", res.status, res.statusText);
  }

  const sessionId = res.data.PlaySessionId || null;
  const mediaSource = res.data.MediaSources?.[0];
  if (!mediaSource) {
    console.warn("No media source offered for download");
    return null;
  }

  return getDownloadUrl(api, capVideoBitrateAtSource(mediaSource), sessionId);
};
