import i18next from "i18next";
import { DOWNLOADS_SCREEN_LINK } from "@/constants/Downloads";
import en from "@/translations/en.json";
import {
  type DownloadPhase,
  downloadNotificationTexts,
  downloadPhaseText,
} from "./downloadPhase";

beforeAll(async () => {
  await i18next.init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
});

const t = i18next.t.bind(i18next);

describe("downloadPhaseText", () => {
  it.each<[DownloadPhase, string]>([
    [{ stage: "subtitles", index: 2, count: 3 }, "Fetching subtitles, 2 of 3"],
    [{ stage: "previews", index: 4, count: 30 }, "Fetching previews, 4 of 30"],
    [{ stage: "video", wait: "network" }, "Waiting for a network…"],
    [
      { stage: "subtitles", index: 1, count: 1, wait: "retrying" },
      "Connection lost, trying again…",
    ],
    [
      { stage: "video", wait: "server_preparing" },
      "The server is preparing the video…",
    ],
  ])("says what the job does: %j", (phase, text) => {
    expect(downloadPhaseText(phase, t)).toBe(text);
  });

  // The card shows the video's own progress, speed and size.
  it("says nothing while the video comes in", () => {
    expect(downloadPhaseText({ stage: "video" }, t)).toBeUndefined();
    expect(downloadPhaseText(undefined, t)).toBeUndefined();
  });
});

describe("downloadNotificationTexts", () => {
  // Native fills in the numbers as they change, with no app running to translate them.
  it("leaves the numbers for native to fill in", () => {
    const texts = downloadNotificationTexts(t);

    expect(texts.subtitles).toBe("Fetching subtitles, {index} of {total}");
    expect(texts.video).toBe("{downloaded} of {size} · {speed}");
    expect(texts.queuedAfter).toBe("Queued after this: {queued}");
    expect(texts.link).toBe(DOWNLOADS_SCREEN_LINK);
  });

  it("keeps the status bar's words within its seven characters", () => {
    const { chipOffline, chipPreparing } = downloadNotificationTexts(t);

    for (const chip of [chipOffline, chipPreparing]) {
      expect(chip.length).toBeLessThanOrEqual(7);
    }
  });
});
