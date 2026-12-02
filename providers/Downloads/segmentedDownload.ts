import type {
  BaseItemDto,
  MediaSourceInfo,
} from "@jellyfin/sdk/lib/generated-client/models";
import { isSegmentedTranscode } from "@/utils/jellyfin/media/isSegmentedTranscode";
import { generateFilename } from "./utils";

/** What the native engine needs to fetch a download segment by segment and resume it. */
export interface SegmentedDownloadInfo {
  segmented: boolean;
  /** Item runtime in Jellyfin ticks (100 ns), for progress and the server's restart clamp. */
  itemRuntimeTicks?: number;
}

export function getSegmentedDownloadInfo(
  item: BaseItemDto,
  mediaSource: MediaSourceInfo,
): SegmentedDownloadInfo {
  return {
    segmented: isSegmentedTranscode(mediaSource),
    itemRuntimeTicks:
      item.RunTimeTicks ?? mediaSource.RunTimeTicks ?? undefined,
  };
}

/** Name, in Documents, of a download's video file: segments are joined into an MPEG-TS stream, not an MP4. */
export function buildVideoFileName(
  item: BaseItemDto,
  segmented = false,
): string {
  const extension = segmented ? "ts" : "mp4";
  return `${generateFilename(item)}.${extension}`;
}
