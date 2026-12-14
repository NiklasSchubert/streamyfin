import type { Api } from "@jellyfin/sdk";
import type {
  BaseItemDto,
  MediaSourceInfo,
  MediaStream,
} from "@jellyfin/sdk/lib/generated-client/models";
import { Directory, File, Paths } from "expo-file-system";
import { DOWNLOAD_SUBTITLE_RETRY_DELAYS_MS } from "@/constants/Downloads";
import {
  getJellyfinHeadersForUrl,
  optionsWithOptionalHeaders,
} from "@/utils/customHeaders";
import { markExpectedError } from "@/utils/errors";
import { getItemImage } from "@/utils/getItemImage";
import { getAuthHeaders } from "@/utils/jellyfin/jellyfin";
import { getExternalSubtitleUrl } from "@/utils/jellyfin/subtitleUtils";
import { storage } from "@/utils/mmkv";
import { fetchAndParseSegments, type SegmentBuckets } from "@/utils/segments";
import { generateTrickplayUrl, getTrickplayInfo } from "@/utils/trickplay";
import type { TrickPlayData } from "./types";
import { subtitleFileName, trickplayDirName } from "./utils";

/**
 * Downloads trickplay images for an item
 * @returns TrickPlayData with path and size, or undefined if not available
 */
export async function downloadTrickplayImages(
  item: BaseItemDto,
  api: Api,
  mediaSourceId?: string | null,
): Promise<TrickPlayData | undefined> {
  const trickplayInfo = getTrickplayInfo(item, mediaSourceId);
  if (!trickplayInfo || !item.Id) {
    return undefined;
  }

  const trickplayDir = new Directory(Paths.document, trickplayDirName(item));

  // Create directory if it doesn't exist
  if (!trickplayDir.exists) {
    trickplayDir.create({ intermediates: true });
  }

  let totalSize = 0;
  const downloadPromises: Promise<void>[] = [];

  for (let index = 0; index < trickplayInfo.totalImageSheets; index++) {
    const url = generateTrickplayUrl(item, index, api, mediaSourceId);
    if (!url) continue;

    const destination = new File(trickplayDir, `${index}.jpg`);

    // Skip if already exists
    if (destination.exists) {
      totalSize += destination.size;
      continue;
    }

    downloadPromises.push(
      File.downloadFileAsync(
        url,
        destination,
        optionsWithOptionalHeaders(
          {},
          getJellyfinHeadersForUrl(url, api.basePath),
        ),
      )
        .then(() => {
          totalSize += destination.size;
        })
        .catch((error) => {
          console.error(
            `[TRICKPLAY] Failed to download sheet ${index}:`,
            error,
          );
        }),
    );
  }

  await Promise.all(downloadPromises);

  return {
    path: trickplayDir.uri,
    size: totalSize,
  };
}

/** The subtitle the user picked could not be fetched, so the download is not started. */
export class RequiredSubtitleUnavailableError extends Error {
  constructor(subtitleIndex: number | null | undefined) {
    super(`Subtitle ${subtitleIndex} could not be downloaded`);
    this.name = "RequiredSubtitleUnavailableError";
    markExpectedError(this);
  }
}

const isExternalSubtitleStream = (stream: MediaStream) =>
  stream.Type === "Subtitle" && stream.DeliveryMethod === "External";

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// One item's subtitles at a time across every start: a second file's extraction running beside
// the first makes both take longer than a request waits.
let subtitleDownloadsTail: Promise<unknown> = Promise.resolve();

function oneItemAtATime<T>(task: () => Promise<T>): Promise<T> {
  const run = subtitleDownloadsTail.then(task);
  subtitleDownloadsTail = run.catch(() => undefined);
  return run;
}

/**
 * Fetches one subtitle, trying again after each delay in `retryDelaysMs`. A request gives up
 * after a few seconds while Jellyfin is still extracting the file's subtitles on its first
 * request; the extraction carries on, and a later request gets its result.
 *
 * @returns whether the subtitle is on disk at `destination`
 */
async function fetchSubtitle(
  url: string,
  destination: File,
  headers: Record<string, string> | undefined,
  retryDelaysMs: readonly number[],
  isCancelled: () => boolean,
): Promise<boolean> {
  for (const delayMs of [0, ...retryDelaysMs]) {
    if (delayMs > 0) await wait(delayMs);
    if (isCancelled()) throw new Error("Subtitle download cancelled");
    try {
      await File.downloadFileAsync(
        url,
        destination,
        optionsWithOptionalHeaders({}, headers),
      );
      return true;
    } catch (error) {
      console.warn("[SUBTITLES] Subtitle download attempt failed:", error);
      // A transfer that broke off can leave a partial file under the name a later start reuses.
      if (destination.exists) destination.delete();
    }
  }
  return false;
}

/**
 * Downloads the external subtitles and points their delivery URLs at the local copies.
 *
 * The subtitle the user picked goes first and must arrive: without it the download is not worth
 * its video, which is fetched after this. Any other subtitle that cannot be fetched is left out
 * of the returned media source, so the offline player never offers it nor counts it.
 *
 * @throws {RequiredSubtitleUnavailableError} when the picked subtitle does not arrive
 */
export function downloadSubtitles(
  mediaSource: MediaSourceInfo,
  item: BaseItemDto,
  api: Api,
  options: {
    requiredSubtitleIndex?: number;
    isCancelled?: () => boolean;
  } = {},
): Promise<MediaSourceInfo> {
  const { requiredSubtitleIndex, isCancelled = () => false } = options;
  const externalSubtitles =
    mediaSource.MediaStreams?.filter(isExternalSubtitleStream) ?? [];
  if (externalSubtitles.length === 0) return Promise.resolve(mediaSource);

  const isRequired = (stream: MediaStream) =>
    stream.Index === requiredSubtitleIndex;
  const requiredFirst = [
    ...externalSubtitles.filter(isRequired),
    ...externalSubtitles.filter((stream) => !isRequired(stream)),
  ];

  // Sequential on purpose: concurrent subtitle requests make Jellyfin's
  // first-time extraction race with itself and serve corrupted files
  return oneItemAtATime(async () => {
    const localUrls = new Map<MediaStream, string>();
    const missing = new Set<MediaStream>();
    // Once one subtitle has used up its retries the server is not extracting; the rest get one
    // try each instead of minutes of waiting.
    let retryDelaysMs = DOWNLOAD_SUBTITLE_RETRY_DELAYS_MS;

    for (const subtitle of requiredFirst) {
      const url = getExternalSubtitleUrl(subtitle, {
        offline: false,
        basePath: api.basePath,
      });
      if (!url) continue;

      const destination = new File(
        Paths.document,
        subtitleFileName(item, subtitle),
      );
      if (destination.exists) {
        localUrls.set(subtitle, destination.uri);
        continue;
      }

      // No Jellyfin credentials on a URL the server does not host.
      const proxyHeaders = getJellyfinHeadersForUrl(url, api.basePath);
      const headers = subtitle.IsExternalUrl
        ? proxyHeaders
        : { ...proxyHeaders, ...getAuthHeaders(api) };

      const fetched = await fetchSubtitle(
        url,
        destination,
        headers,
        retryDelaysMs,
        isCancelled,
      );
      if (fetched) {
        localUrls.set(subtitle, destination.uri);
        continue;
      }
      console.error(
        `[SUBTITLES] Failed to download subtitle ${subtitle.Index}`,
      );
      if (isRequired(subtitle)) {
        throw new RequiredSubtitleUnavailableError(subtitle.Index);
      }
      missing.add(subtitle);
      retryDelaysMs = [];
    }

    const MediaStreams = mediaSource.MediaStreams?.filter(
      (stream) => !missing.has(stream),
    ).map((stream) => {
      const localUrl = localUrls.get(stream);
      return localUrl ? { ...stream, DeliveryUrl: localUrl } : stream;
    });
    return { ...mediaSource, MediaStreams };
  });
}

/**
 * Downloads and saves the cover image for an item
 * @returns Path to the saved image, or undefined if failed
 */
export async function downloadCoverImage(
  item: BaseItemDto,
  api: Api,
  saveImageFn: (itemId: string, url?: string) => Promise<void>,
): Promise<string | undefined> {
  if (!item.Id) {
    console.log(`[COVER] No item ID for cover image`);
    return undefined;
  }

  try {
    const itemImage = getItemImage({
      item,
      api,
      kind: "primary",
      width: 500,
      pixels: true,
    });

    if (!itemImage?.uri) {
      return undefined;
    }

    await saveImageFn(item.Id, itemImage.uri);

    return itemImage.uri;
  } catch (error) {
    console.error(`[COVER] Failed to download cover image:`, error);
    return undefined;
  }
}

/**
 * Downloads and saves the series primary image for an episode
 * @returns Path to the saved image, or undefined if failed
 */
export async function downloadSeriesImage(
  item: BaseItemDto,
  saveSeriesImageFn: (item: BaseItemDto) => Promise<void>,
): Promise<void> {
  if (item.Type !== "Episode" || !item.SeriesId) {
    return;
  }

  try {
    await saveSeriesImageFn(item);
  } catch (error) {
    console.error(`[COVER] Failed to download series image:`, error);
  }
}

/**
 * Fetches intro and credit segments for an item
 */
export async function fetchSegments(
  itemId: string,
  api: Api,
): Promise<Partial<SegmentBuckets>> {
  try {
    // Persist every bucket, not just intro and outro: the player offers a skip
    // mode per segment type, so recap, commercial and preview have to survive
    // into offline playback too.
    return await fetchAndParseSegments(itemId, api);
  } catch (error) {
    console.error(`[SEGMENTS] Failed to fetch segments:`, error);
    return {};
  }
}

/**
 * What an Android download fetches in JS, without holding its video back: the images the
 * downloads list shows and the media segments. A cover already stored is kept. Best effort.
 *
 * @returns the segments, or undefined when they could not be fetched
 */
export async function fetchSupplementaryAssets(params: {
  item: BaseItemDto;
  api: Api;
  saveImageFn: (itemId: string, url?: string) => Promise<void>;
  saveSeriesImageFn: (item: BaseItemDto) => Promise<void>;
}): Promise<Partial<SegmentBuckets> | undefined> {
  const { item, api, saveImageFn, saveSeriesImageFn } = params;
  const itemId = item.Id;
  if (!itemId) return undefined;
  const hasCover = !!storage.getString(itemId);
  const [segments] = await Promise.all([
    fetchAndParseSegments(itemId, api).catch((error) => {
      console.error("[SEGMENTS] Failed to fetch segments:", error);
      return undefined;
    }),
    hasCover ? undefined : downloadCoverImage(item, api, saveImageFn),
    downloadSeriesImage(item, saveSeriesImageFn),
  ]);
  return segments;
}

/**
 * Orchestrates all additional downloads of an item on iOS, before its video is handed to native.
 * Android's download job fetches the subtitles and trickplay sheets itself.
 * The subtitles come first: a download whose picked subtitle cannot be fetched stops there,
 * before anything else is written.
 *
 * @throws {RequiredSubtitleUnavailableError} when the picked subtitle does not arrive
 */
export async function downloadAdditionalAssets(params: {
  item: BaseItemDto;
  mediaSource: MediaSourceInfo;
  api: Api;
  saveImageFn: (itemId: string, url?: string) => Promise<void>;
  saveSeriesImageFn: (item: BaseItemDto) => Promise<void>;
  requiredSubtitleIndex?: number;
  isCancelled?: () => boolean;
}): Promise<
  {
    trickPlayData?: TrickPlayData;
    updatedMediaSource: MediaSourceInfo;
  } & Partial<SegmentBuckets>
> {
  const {
    item,
    mediaSource,
    api,
    saveImageFn,
    saveSeriesImageFn,
    requiredSubtitleIndex,
    isCancelled,
  } = params;

  const updatedMediaSource = await downloadSubtitles(mediaSource, item, api, {
    requiredSubtitleIndex,
    isCancelled,
  });

  // Run the rest in parallel for speed
  const [
    trickPlayData,
    segments,
    // Cover images (fire and forget, errors are logged)
  ] = await Promise.all([
    downloadTrickplayImages(item, api, mediaSource.Id),
    item.Id
      ? fetchSegments(item.Id, api)
      : Promise.resolve({} as Partial<SegmentBuckets>),
    // Cover image downloads (run but don't wait for results)
    downloadCoverImage(item, api, saveImageFn).catch((err) => {
      console.error("[COVER] Error downloading cover:", err);
      return undefined;
    }),
    downloadSeriesImage(item, saveSeriesImageFn).catch((err) => {
      console.error("[COVER] Error downloading series image:", err);
      return undefined;
    }),
  ]);

  return {
    trickPlayData,
    updatedMediaSource,
    ...segments,
  };
}
