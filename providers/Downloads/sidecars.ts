import type { Api } from "@jellyfin/sdk";
import type {
  BaseItemDto,
  MediaSourceInfo,
  MediaStream,
} from "@jellyfin/sdk/lib/generated-client/models";
import { Directory, File, Paths } from "expo-file-system";
import type { DownloadSidecar } from "@/modules/background-downloader";
import { getJellyfinHeadersForUrl } from "@/utils/customHeaders";
import { getAuthHeaders } from "@/utils/jellyfin/jellyfin";
import { getExternalSubtitleUrl } from "@/utils/jellyfin/subtitleUtils";
import { generateTrickplayUrl, getTrickplayInfo } from "@/utils/trickplay";
import type { TrickPlayData } from "./types";
import {
  isPlainFileName,
  subtitleFileName,
  trickplayDirName,
  uriToFilePath,
} from "./utils";

/**
 * A file the Android download job fetches beside its video, as the pending record keeps it: with
 * no headers, which hold the session token and are resolved again for every enqueue.
 */
export interface PendingSidecar {
  url: string;
  /** Where it goes, relative to Documents. */
  path: string;
  kind: "subtitle" | "trickplay";
  /** The subtitle the user picked: the download fails without it, before its video. */
  required: boolean;
  /** Sent with the session's Authorization header, as a subtitle Jellyfin serves is. */
  jellyfinAuth: boolean;
  /** The subtitle stream this file is the local copy of. */
  streamIndex?: number;
}

/** What a download records before its sidecars exist: where each will be, and where it comes from. */
export interface SidecarPlan {
  /** The source with every external subtitle pointed at its planned local copy. */
  mediaSource: MediaSourceInfo;
  trickPlayData?: TrickPlayData;
  sidecars: PendingSidecar[];
}

const isExternalSubtitleStream = (stream: MediaStream) =>
  stream.Type === "Subtitle" && stream.DeliveryMethod === "External";

const documentsFile = (path: string) => new File(Paths.document, path);

function planSubtitle(
  item: BaseItemDto,
  stream: MediaStream,
  api: Api,
  requiredSubtitleIndex: number | undefined,
): PendingSidecar | undefined {
  const url = getExternalSubtitleUrl(stream, {
    offline: false,
    basePath: api.basePath,
  });
  if (!url) return undefined;
  return {
    url,
    path: subtitleFileName(item, stream),
    kind: "subtitle",
    required: stream.Index === requiredSubtitleIndex,
    // No Jellyfin credentials on a URL the server does not host.
    jellyfinAuth: !stream.IsExternalUrl,
    streamIndex: stream.Index ?? undefined,
  };
}

function planTrickplay(
  item: BaseItemDto,
  mediaSource: MediaSourceInfo,
  api: Api,
): PendingSidecar[] {
  const info = getTrickplayInfo(item, mediaSource.Id);
  if (!info) return [];
  const directory = trickplayDirName(item);
  return Array.from({ length: info.totalImageSheets }, (_, index) =>
    generateTrickplayUrl(item, index, api, mediaSource.Id),
  ).flatMap((url, index) =>
    url
      ? [
          {
            url,
            path: `${directory}/${index}.jpg`,
            kind: "trickplay" as const,
            required: false,
            jellyfinAuth: false,
          },
        ]
      : [],
  );
}

/**
 * The sidecars of a download whose native job fetches them, named by the builders the cleanup
 * uses. Nothing is fetched here: the tap waits for nothing but the server's PlaybackInfo.
 */
export function planSidecars(
  item: BaseItemDto,
  mediaSource: MediaSourceInfo,
  api: Api,
  requiredSubtitleIndex?: number,
): SidecarPlan {
  const subtitles = new Map<MediaStream, PendingSidecar>();
  for (const stream of mediaSource.MediaStreams ?? []) {
    if (!isExternalSubtitleStream(stream)) continue;
    const sidecar = planSubtitle(item, stream, api, requiredSubtitleIndex);
    if (sidecar) subtitles.set(stream, sidecar);
  }
  const MediaStreams = mediaSource.MediaStreams?.map((stream) => {
    const subtitle = subtitles.get(stream);
    return subtitle
      ? { ...stream, DeliveryUrl: documentsFile(subtitle.path).uri }
      : stream;
  });

  const trickplay = planTrickplay(item, mediaSource, api);
  const trickPlayData =
    trickplay.length > 0
      ? {
          path: new Directory(Paths.document, trickplayDirName(item)).uri,
          size: 0,
        }
      : undefined;

  return {
    mediaSource: { ...mediaSource, MediaStreams },
    trickPlayData,
    sidecars: [...subtitles.values(), ...trickplay],
  };
}

const isDocumentsPath = (path: string) =>
  path.split("/").every((part) => isPlainFileName(part));

/**
 * The sidecars as native fetches them, each with the headers it needs now: the proxy's for a URL
 * the server hosts, and the session's Authorization for a subtitle Jellyfin serves.
 *
 * @throws when a stored path would leave Documents
 */
export function toNativeSidecars(
  sidecars: readonly PendingSidecar[] | undefined,
  api: Api | null | undefined,
): DownloadSidecar[] {
  return (sidecars ?? []).map((sidecar) => {
    if (!isDocumentsPath(sidecar.path)) {
      throw new Error("Pending download has an unsafe sidecar path");
    }
    const proxyHeaders = getJellyfinHeadersForUrl(sidecar.url, api?.basePath);
    const authHeaders =
      sidecar.jellyfinAuth && api ? getAuthHeaders(api) : undefined;
    const hasHeaders = !!proxyHeaders || !!authHeaders;
    return {
      url: sidecar.url,
      destinationPath: uriToFilePath(documentsFile(sidecar.path).uri),
      kind: sidecar.kind,
      required: sidecar.required,
      ...(hasHeaders ? { headers: { ...proxyHeaders, ...authHeaders } } : {}),
    };
  });
}

/**
 * The offline copy as far as its sidecars arrived: native leaves out an optional one it could not
 * fetch, and the offline player must neither offer a subtitle nor scrub through previews that
 * are not on disk.
 */
export function sidecarsOnDisk(record: {
  mediaSource: MediaSourceInfo;
  trickPlayData?: TrickPlayData;
  sidecars?: readonly PendingSidecar[];
}): { mediaSource: MediaSourceInfo; trickPlayData?: TrickPlayData } {
  const { mediaSource, trickPlayData, sidecars } = record;
  if (!sidecars) return { mediaSource, trickPlayData };

  const isOnDisk = (sidecar: PendingSidecar) =>
    isDocumentsPath(sidecar.path) && documentsFile(sidecar.path).exists;
  const missingSubtitles = new Set(
    sidecars
      .filter((sidecar) => sidecar.kind === "subtitle" && !isOnDisk(sidecar))
      .map((sidecar) => sidecar.streamIndex),
  );
  const isMissing = (stream: MediaStream) =>
    stream.Type === "Subtitle" &&
    typeof stream.Index === "number" &&
    missingSubtitles.has(stream.Index);
  const MediaStreams = mediaSource.MediaStreams?.filter(
    (stream) => !isMissing(stream),
  );

  const sheets = sidecars.filter(
    (sidecar) => sidecar.kind === "trickplay" && isOnDisk(sidecar),
  );
  const sheetBytes = sheets.reduce(
    (total, sheet) => total + (documentsFile(sheet.path).size ?? 0),
    0,
  );
  const hasSheets = !!trickPlayData && sheets.length > 0;

  return {
    mediaSource: { ...mediaSource, MediaStreams },
    trickPlayData: hasSheets
      ? { ...trickPlayData, size: sheetBytes }
      : undefined,
  };
}
