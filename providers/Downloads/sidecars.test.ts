import type {
  BaseItemDto,
  MediaSourceInfo,
} from "@jellyfin/sdk/lib/generated-client/models";
import { setJellyfinHeaders } from "@/test-utils/customHeaders";
import { DOCUMENTS, fakeFiles } from "@/test-utils/fileSystem";
import { stubReactNative } from "@/test-utils/reactNative";

stubReactNative({ OS: "android" });
jest.mock(
  "expo",
  () => jest.requireActual("@/test-utils/stubModules").expoWithoutNativeModule,
);
jest.mock("@/utils/customHeaders", () =>
  jest.requireActual("@/test-utils/customHeaders").customHeadersModule(),
);

import { makeApi } from "@/test-utils/jellyfinApi";
import {
  type PendingSidecar,
  planSidecars,
  sidecarsOnDisk,
  toNativeSidecars,
} from "./sidecars";

const api = makeApi();
const AUTHORIZATION = 'MediaBrowser DeviceId="device-1", Token="SECRET_TOKEN"';

// An hour at one tile per ten seconds, a hundred tiles a sheet: four sheets.
const item: BaseItemDto = {
  Id: "item-1",
  Name: "Neverland",
  Type: "Episode",
  SeriesName: "Show",
  ParentIndexNumber: 1,
  IndexNumber: 1,
  RunTimeTicks: 36_000_000_000,
  Trickplay: {
    "item-1": {
      "320": {
        Interval: 10_000,
        TileWidth: 10,
        TileHeight: 10,
        Width: 320,
        Height: 180,
      },
    },
  },
};

const english = {
  Type: "Subtitle" as const,
  DeliveryMethod: "External" as const,
  DeliveryUrl: "/Videos/item-1/item-1/Subtitles/2/0/Stream.srt",
  Index: 2,
  Codec: "srt",
  Language: "eng",
};
const french = {
  ...english,
  DeliveryUrl: "/Videos/item-1/item-1/Subtitles/3/0/Stream.srt",
  Index: 3,
  Language: "fre",
};
const opensubtitles = {
  ...english,
  DeliveryUrl: "https://subs.example/abc.srt",
  IsExternalUrl: true,
  Index: 4,
  Language: "ger",
};
const mediaSource: MediaSourceInfo = {
  Id: "item-1",
  MediaStreams: [{ Type: "Video", Index: 0 }, english, french, opensubtitles],
};

beforeEach(() => {
  fakeFiles.clear();
  setJellyfinHeaders();
});

describe("planSidecars", () => {
  // The tap waited for every subtitle and trickplay sheet in JS, with no
  // foreground service: on airport Wi-Fi the download died in "preparing".
  it("fetches nothing and plans every subtitle and trickplay sheet for the native job", () => {
    const plan = planSidecars(item, mediaSource, api, 3);

    expect(fakeFiles.downloads()).toEqual([]);
    expect(plan.sidecars).toEqual([
      {
        url: "https://jellyfin.example.com/Videos/item-1/item-1/Subtitles/2/0/Stream.srt",
        path: "show_s01e01_subtitle_2_eng.srt",
        kind: "subtitle",
        required: false,
        jellyfinAuth: true,
        streamIndex: 2,
      },
      expect.objectContaining({
        path: "show_s01e01_subtitle_3_fre.srt",
        required: true,
        streamIndex: 3,
      }),
      expect.objectContaining({
        url: "https://subs.example/abc.srt",
        path: "show_s01e01_subtitle_4_ger.srt",
        jellyfinAuth: false,
      }),
      ...[0, 1, 2, 3].map((sheet) => ({
        url: `https://jellyfin.example.com/Videos/item-1/Trickplay/320/${sheet}.jpg?ApiKey=SECRET_TOKEN`,
        path: `show_s01e01_trickplay/${sheet}.jpg`,
        kind: "trickplay",
        required: false,
        jellyfinAuth: false,
      })),
    ]);
  });

  it("points each subtitle at its local copy and the previews at their folder", () => {
    const plan = planSidecars(item, mediaSource, api);

    expect(
      plan.mediaSource.MediaStreams?.map((stream) => stream.DeliveryUrl),
    ).toEqual([
      undefined,
      `${DOCUMENTS}/show_s01e01_subtitle_2_eng.srt`,
      `${DOCUMENTS}/show_s01e01_subtitle_3_fre.srt`,
      `${DOCUMENTS}/show_s01e01_subtitle_4_ger.srt`,
    ]);
    expect(plan.trickPlayData).toEqual({
      path: `${DOCUMENTS}/show_s01e01_trickplay/`,
      size: 0,
    });
  });

  it("plans no previews for an item without trickplay", () => {
    const plan = planSidecars(
      { ...item, Trickplay: undefined },
      mediaSource,
      api,
    );

    expect(plan.trickPlayData).toBeUndefined();
    expect(plan.sidecars.map((sidecar) => sidecar.kind)).not.toContain(
      "trickplay",
    );
  });
});

describe("toNativeSidecars", () => {
  const [englishSidecar, , opensubtitlesSidecar, firstSheet] = planSidecars(
    item,
    mediaSource,
    api,
  ).sidecars;

  it("sends the session's Authorization with a subtitle Jellyfin serves, and none of it elsewhere", () => {
    const native = toNativeSidecars(
      [englishSidecar, opensubtitlesSidecar, firstSheet],
      api,
    );

    expect(native).toEqual([
      {
        url: englishSidecar.url,
        destinationPath: "/documents/show_s01e01_subtitle_2_eng.srt",
        kind: "subtitle",
        required: false,
        headers: { Authorization: AUTHORIZATION },
      },
      {
        url: "https://subs.example/abc.srt",
        destinationPath: "/documents/show_s01e01_subtitle_4_ger.srt",
        kind: "subtitle",
        required: false,
      },
      {
        url: firstSheet.url,
        destinationPath: "/documents/show_s01e01_trickplay/0.jpg",
        kind: "trickplay",
        required: false,
      },
    ]);
  });

  it("adds the proxy's headers to what the server hosts only", () => {
    setJellyfinHeaders({ "CF-Access-Client-Id": "id" });

    const [subtitle, external, sheet] = toNativeSidecars(
      [englishSidecar, opensubtitlesSidecar, firstSheet],
      api,
    );

    expect(subtitle.headers).toEqual({
      "CF-Access-Client-Id": "id",
      Authorization: AUTHORIZATION,
    });
    expect(external.headers).toBeUndefined();
    expect(sheet.headers).toEqual({ "CF-Access-Client-Id": "id" });
  });

  it("refuses a stored path that would leave Documents", () => {
    const escaping: PendingSidecar = { ...englishSidecar, path: "../x.srt" };

    expect(() => toNativeSidecars([escaping], api)).toThrow(
      "unsafe sidecar path",
    );
  });
});

describe("sidecarsOnDisk", () => {
  const plan = planSidecars(item, mediaSource, api, 3);
  const record = { ...plan, mediaSource: plan.mediaSource };

  // Native leaves out an optional subtitle it could not fetch. The offline
  // player offered it all the same, and failed to load it.
  it("leaves out a subtitle that did not arrive", () => {
    fakeFiles.add(
      `${DOCUMENTS}/show_s01e01_subtitle_3_fre.srt`,
      `${DOCUMENTS}/show_s01e01_subtitle_4_ger.srt`,
    );

    const { mediaSource: offline } = sidecarsOnDisk(record);

    expect(offline.MediaStreams?.map((stream) => stream.Index)).toEqual([
      0, 3, 4,
    ]);
  });

  it("keeps the previews when sheets arrived, and none when no sheet did", () => {
    expect(sidecarsOnDisk(record).trickPlayData).toBeUndefined();

    fakeFiles.add(`${DOCUMENTS}/show_s01e01_trickplay/0.jpg`);

    expect(sidecarsOnDisk(record).trickPlayData).toEqual({
      path: `${DOCUMENTS}/show_s01e01_trickplay/`,
      size: 0,
    });
  });

  it("leaves a download whose sidecars JS fetched as it was recorded", () => {
    const fetchedInJs = {
      mediaSource,
      trickPlayData: { path: `${DOCUMENTS}/show_s01e01_trickplay/`, size: 9 },
    };

    expect(sidecarsOnDisk(fetchedInJs)).toEqual(fetchedInJs);
  });
});
