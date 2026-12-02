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

/**
 * A segmented download's card, from native's share of the runtime fetched. The bytes so far over
 * that share extrapolate the size, which no bitrate estimate gets as close to.
 *
 * @param fraction - 0 to 1
 */
export function segmentedProgress(
  bytesWritten: number,
  fraction: number,
): { progress: number; estimatedTotalBytes?: number } {
  const progress = Math.min(Math.floor(fraction * 100), 99);
  const canExtrapolate = fraction > 0 && bytesWritten > 0;
  const estimatedTotalBytes = canExtrapolate
    ? Math.round(bytesWritten / fraction)
    : undefined;
  return { progress, estimatedTotalBytes };
}
