import {
  type MediaSourceInfo,
  MediaStreamProtocol,
} from "@jellyfin/sdk/lib/generated-client/models";

/** Whether Jellyfin serves this source as an HLS playlist of segments rather than one progressive file. */
export const isSegmentedTranscode = (mediaSource: MediaSourceInfo): boolean => {
  const isTranscoded = Boolean(mediaSource.TranscodingUrl);
  const isHls = mediaSource.TranscodingSubProtocol === MediaStreamProtocol.Hls;
  return isTranscoded && isHls;
};
