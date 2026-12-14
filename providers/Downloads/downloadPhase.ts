import type { TFunction } from "i18next";
import { DOWNLOADS_SCREEN_LINK } from "@/constants/Downloads";
import type {
  DownloadNotificationTexts,
  DownloadPhaseEvent,
} from "@/modules/background-downloader";

/** Where an Android download job is, as its card keeps it. */
export type DownloadPhase = Pick<
  DownloadPhaseEvent,
  "stage" | "index" | "count" | "wait"
>;

const WAIT_KEYS = {
  network: "home.downloads.phase.waiting_for_network",
  retrying: "home.downloads.phase.retrying",
  server_preparing: "home.downloads.phase.server_preparing",
} as const;

/**
 * What a download's card says about its job, in the words of its notification. Nothing for the
 * video: the card shows its own progress there.
 */
export function downloadPhaseText(
  phase: DownloadPhase | undefined,
  t: TFunction,
): string | undefined {
  if (!phase) return undefined;
  if (phase.wait) return t(WAIT_KEYS[phase.wait]);
  const counted = { index: phase.index, total: phase.count };
  if (phase.stage === "subtitles") {
    return t("home.downloads.phase.subtitles", counted);
  }
  if (phase.stage === "previews") {
    return t("home.downloads.phase.previews", counted);
  }
  return undefined;
}

/**
 * The notification's words with `{name}` placeholders, which native fills in: it formats the
 * sizes and counts itself, as they change without the app running.
 */
export function downloadNotificationTexts(
  t: TFunction,
): DownloadNotificationTexts {
  const placeholders = {
    index: "{index}",
    total: "{total}",
    downloaded: "{downloaded}",
    size: "{size}",
    speed: "{speed}",
    queued: "{queued}",
  };
  return {
    link: DOWNLOADS_SCREEN_LINK,
    subtitles: t("home.downloads.phase.subtitles", placeholders),
    video: t("home.downloads.phase.video", placeholders),
    videoMeasuring: t("home.downloads.phase.video_measuring", placeholders),
    videoUnknownSize: t(
      "home.downloads.phase.video_unknown_size",
      placeholders,
    ),
    previews: t("home.downloads.phase.previews", placeholders),
    waitingForNetwork: t("home.downloads.phase.waiting_for_network"),
    retrying: t("home.downloads.phase.retrying"),
    serverPreparing: t("home.downloads.phase.server_preparing"),
    queuedAfter: t("home.downloads.phase.queued_after", placeholders),
    chipOffline: t("home.downloads.phase.chip_offline"),
    chipPreparing: t("home.downloads.phase.chip_preparing"),
    starting: t("home.downloads.preparing"),
  };
}
