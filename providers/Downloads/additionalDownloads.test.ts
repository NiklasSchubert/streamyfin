import type {
  BaseItemDto,
  MediaSourceInfo,
} from "@jellyfin/sdk/lib/generated-client/models";
import { setJellyfinHeaders } from "@/test-utils/customHeaders";
import { stubReactNative } from "@/test-utils/reactNative";

// --- Module-boundary stubs: keep the native surface out of this spec ---
stubReactNative();
jest.mock(
  "expo",
  () => jest.requireActual("@/test-utils/stubModules").expoWithoutNativeModule,
);
jest.mock("@/components/BitrateSelector", () => ({}));
// No proxy headers in these specs.
beforeEach(() => setJellyfinHeaders());
jest.mock("@/providers/JellyfinProvider", () => ({
  apiAtom: jest.requireActual("jotai").atom(null),
}));

// Fake expo-file-system that records download calls instead of hitting disk.
type RecordedDownload = {
  url: string;
  destination: string;
  options?: { headers?: Record<string, string> };
};
const downloads: RecordedDownload[] = [];
// Every request, failed ones included.
const attempts: string[] = [];
// How many more requests of a URL fail, as a request that gives up on a slow extraction does.
const failuresLeft = new Map<string, number>();
let inFlight = 0;
let maxInFlight = 0;

class mockFakeDirectory {
  uri: string;
  exists = true;
  constructor(...parts: (string | mockFakeDirectory)[]) {
    this.uri = `${parts.map((p) => (typeof p === "string" ? p : p.uri)).join("/")}/`;
  }
  create() {}
}
class mockFakeFile {
  uri: string;
  exists = false;
  size = 0;
  constructor(...parts: (string | mockFakeDirectory | mockFakeFile)[]) {
    this.uri = parts
      .map((p) => (typeof p === "string" ? p : p.uri.replace(/\/$/, "")))
      .join("/");
  }
  static downloadFileAsync = async (
    url: string,
    destination: mockFakeFile,
    options?: { headers?: Record<string, string> },
  ) => {
    attempts.push(url);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 1));
    inFlight--;
    const failures = failuresLeft.get(url) ?? 0;
    if (failures > 0) {
      failuresLeft.set(url, failures - 1);
      throw new Error("timeout");
    }
    downloads.push({ url, destination: destination.uri, options });
    return destination;
  };
}
// jest.mock is hoisted above the class declarations, so the classes are read
// through getters: by the time the module under test touches them, their
// temporal dead zone is over.
jest.mock("expo-file-system", () => ({
  get Directory() {
    return mockFakeDirectory;
  },
  get File() {
    return mockFakeFile;
  },
  Paths: { document: "file:///documents" },
}));

import { DOWNLOAD_SUBTITLE_RETRY_DELAYS_MS } from "@/constants/Downloads";
import { apiAtom } from "@/providers/JellyfinProvider";
import { makeApi } from "@/test-utils/jellyfinApi";
import { isExpectedError } from "@/utils/errors";
import { storage } from "@/utils/mmkv";
import { store } from "@/utils/store";
import {
  downloadAdditionalAssets,
  downloadSubtitles,
  downloadTrickplayImages,
  fetchSupplementaryAssets,
  RequiredSubtitleUnavailableError,
} from "./additionalDownloads";

jest.mock("@/utils/customHeaders", () =>
  jest.requireActual("@/test-utils/customHeaders").customHeadersModule(),
);

const api = makeApi();
// makeApi() throws on unmatched requests; the segment fetch is not under test.
api.mock.onGet(/\/MediaSegments\//).reply(200, { Items: [] });

const trickplayItem: BaseItemDto = {
  Id: "item-1",
  Name: "Some Movie",
  Type: "Movie",
  RunTimeTicks: 36_000_000_000, // 1 hour → 4 sheets at 10s interval, 100 tiles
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

beforeEach(() => {
  downloads.length = 0;
  attempts.length = 0;
  failuresLeft.clear();
  inFlight = 0;
  maxInFlight = 0;
  store.set(apiAtom, api);
});

describe("downloadTrickplayImages", () => {
  test("downloads every sheet from the authenticated sheet URL", async () => {
    await downloadTrickplayImages(trickplayItem, api);

    expect(downloads).toEqual(
      [0, 1, 2, 3].map((index) => ({
        url: `https://jellyfin.example.com/Videos/item-1/Trickplay/320/${index}.jpg?ApiKey=SECRET_TOKEN`,
        destination: `file:///documents/some_movie__trickplay/${index}.jpg`,
        options: {},
      })),
    );
  });

  test("builds sheet URLs from the passed api, not the global store", async () => {
    store.set(apiAtom, null);

    await downloadTrickplayImages(trickplayItem, api);

    expect(downloads.map((download) => download.url)).toEqual([
      "https://jellyfin.example.com/Videos/item-1/Trickplay/320/0.jpg?ApiKey=SECRET_TOKEN",
      "https://jellyfin.example.com/Videos/item-1/Trickplay/320/1.jpg?ApiKey=SECRET_TOKEN",
      "https://jellyfin.example.com/Videos/item-1/Trickplay/320/2.jpg?ApiKey=SECRET_TOKEN",
      "https://jellyfin.example.com/Videos/item-1/Trickplay/320/3.jpg?ApiKey=SECRET_TOKEN",
    ]);
  });
});

describe("downloadSubtitles", () => {
  test("downloads external subtitles with the Authorization header and rewrites DeliveryUrl to the local file", async () => {
    const mediaSource: MediaSourceInfo = {
      MediaStreams: [
        {
          Type: "Subtitle",
          DeliveryMethod: "External",
          DeliveryUrl: "/Videos/item-1/subs/3/Stream.srt",
          Index: 3,
          Codec: "srt",
        },
      ],
    };

    const result = await downloadSubtitles(mediaSource, trickplayItem, api);

    expect(downloads).toEqual([
      {
        url: "https://jellyfin.example.com/Videos/item-1/subs/3/Stream.srt",
        destination: "file:///documents/some_movie__subtitle_3.srt",
        options: {
          headers: {
            Authorization:
              'MediaBrowser DeviceId="device-1", Token="SECRET_TOKEN"',
          },
        },
      },
    ]);
    expect(result.MediaStreams?.[0].DeliveryUrl).toBe(
      "file:///documents/some_movie__subtitle_3.srt",
    );
  });

  test("downloads an IsExternalUrl subtitle from its absolute url with no Jellyfin credentials", async () => {
    const mediaSource: MediaSourceInfo = {
      MediaStreams: [
        {
          Type: "Subtitle",
          DeliveryMethod: "External",
          DeliveryUrl: "https://subs.example.org/opensubtitles/9/Stream.srt",
          IsExternalUrl: true,
          Index: 9,
          Codec: "srt",
        },
      ],
    };

    await downloadSubtitles(mediaSource, trickplayItem, api);

    expect(downloads).toEqual([
      {
        url: "https://subs.example.org/opensubtitles/9/Stream.srt",
        destination: "file:///documents/some_movie__subtitle_9.srt",
        options: {},
      },
    ]);
  });

  test("downloads subtitles one at a time (concurrent extraction corrupts Jellyfin's output)", async () => {
    const mediaSource: MediaSourceInfo = {
      MediaStreams: [0, 1, 2].map((index) => ({
        Type: "Subtitle",
        DeliveryMethod: "External",
        DeliveryUrl: `/Videos/item-1/subs/${index}/Stream.srt`,
        Index: index,
        Codec: "srt",
      })),
    };

    await downloadSubtitles(mediaSource, trickplayItem, api);

    expect(downloads.length).toBe(3);
    expect(maxInFlight).toBe(1);
  });

  // Each episode tapped started its own subtitle downloads, and the server extracting several
  // files at once answered none of them within a request's time.
  test("downloads one item's subtitles at a time, also across items", async () => {
    const twoSubtitles = (itemId: string): MediaSourceInfo => ({
      MediaStreams: [0, 1].map((index) => ({
        Type: "Subtitle",
        DeliveryMethod: "External",
        DeliveryUrl: `/Videos/${itemId}/subs/${index}/Stream.srt`,
        Index: index,
        Codec: "srt",
      })),
    });

    await Promise.all([
      downloadSubtitles(twoSubtitles("a"), { ...trickplayItem, Id: "a" }, api),
      downloadSubtitles(twoSubtitles("b"), { ...trickplayItem, Id: "b" }, api),
    ]);

    expect(maxInFlight).toBe(1);
    expect(attempts.map((url) => url.split("/")[4])).toEqual([
      "a",
      "a",
      "b",
      "b",
    ]);
  });

  // Jellyfin extracts every subtitle of a file on the first request and the request gave up
  // first: 45 subtitles of one season were never fetched, among them the English one picked.
  describe("a subtitle the server is slow to send", () => {
    const subtitleUrl = (index: number) =>
      `https://jellyfin.example.com/Videos/item-1/subs/${index}/Stream.srt`;
    const threeSubtitles: MediaSourceInfo = {
      MediaStreams: [5, 6, 7].map((index) => ({
        Type: "Subtitle",
        DeliveryMethod: "External",
        DeliveryUrl: `/Videos/item-1/subs/${index}/Stream.srt`,
        Index: index,
        Codec: "srt",
      })),
    };
    const download = async (requiredSubtitleIndex?: number) => {
      const result = downloadSubtitles(threeSubtitles, trickplayItem, api, {
        requiredSubtitleIndex,
      });
      const settled = result.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await jest.runAllTimersAsync();
      return settled;
    };

    beforeEach(() => {
      jest.useFakeTimers();
      jest.spyOn(console, "warn").mockImplementation(() => {});
      jest.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    test("is asked again until it arrives", async () => {
      failuresLeft.set(subtitleUrl(6), 2);

      const { value } = (await download(6)) as { value: MediaSourceInfo };

      expect(attempts.filter((url) => url === subtitleUrl(6))).toHaveLength(3);
      expect(
        value.MediaStreams?.find((stream) => stream.Index === 6)?.DeliveryUrl,
      ).toBe("file:///documents/some_movie__subtitle_6.srt");
    });

    test("is asked first when it is the one picked", async () => {
      await download(7);

      expect(attempts.at(0)).toBe(subtitleUrl(7));
    });

    test("fails the download when it is the one picked and never arrives", async () => {
      failuresLeft.set(subtitleUrl(6), Number.POSITIVE_INFINITY);

      const { error } = (await download(6)) as { error: unknown };

      expect(error).toBeInstanceOf(RequiredSubtitleUnavailableError);
      expect(isExpectedError(error)).toBe(true);
      // Every try was of the picked one: nothing else is fetched for a download that stops.
      expect(attempts).toEqual(
        Array(DOWNLOAD_SUBTITLE_RETRY_DELAYS_MS.length + 1).fill(
          subtitleUrl(6),
        ),
      );
    });

    test("is left out of the offline record when it is not the one picked", async () => {
      failuresLeft.set(subtitleUrl(6), Number.POSITIVE_INFINITY);

      const { value } = (await download(5)) as { value: MediaSourceInfo };

      expect(value.MediaStreams?.map((stream) => stream.Index)).toEqual([5, 7]);
      expect(value.MediaStreams?.map((stream) => stream.DeliveryUrl)).toEqual([
        "file:///documents/some_movie__subtitle_5.srt",
        "file:///documents/some_movie__subtitle_7.srt",
      ]);
    });

    // Once one subtitle used up its tries the server is not extracting, and twenty more
    // subtitles waiting the same minutes would hold the download for an hour.
    test("leaves the subtitles after one that never arrived a single try each", async () => {
      failuresLeft.set(subtitleUrl(5), Number.POSITIVE_INFINITY);
      failuresLeft.set(subtitleUrl(6), Number.POSITIVE_INFINITY);

      await download();

      expect(attempts.filter((url) => url === subtitleUrl(6))).toHaveLength(1);
    });
  });

  test("stops when the download is cancelled", async () => {
    const mediaSource: MediaSourceInfo = {
      MediaStreams: [
        {
          Type: "Subtitle",
          DeliveryMethod: "External",
          DeliveryUrl: "/Videos/item-1/subs/3/Stream.srt",
          Index: 3,
          Codec: "srt",
        },
      ],
    };

    await expect(
      downloadSubtitles(mediaSource, trickplayItem, api, {
        isCancelled: () => true,
      }),
    ).rejects.toThrow();
    expect(attempts).toEqual([]);
  });
});

// The subtitle codec and, for item types other than Movie and Episode, the item id end up in the
// names of what a download writes, and both are the server's to choose. A separator or a
// parent-directory segment in one used to steer the write out of Documents or onto another file.
describe("names built from values the server chooses", () => {
  test.each([
    ["a path separator", "srt/../x", "some_movie__subtitle_3.srt____x"],
    ["a parent-directory segment", "..", "some_movie__subtitle_3.__"],
  ])(
    "writes a subtitle whose Codec is %s to a plain file in Documents",
    async (_label, codec, name) => {
      const mediaSource: MediaSourceInfo = {
        MediaStreams: [
          {
            Type: "Subtitle",
            DeliveryMethod: "External",
            DeliveryUrl: "/Videos/item-1/subs/3/Stream.srt",
            Index: 3,
            Codec: codec,
          },
        ],
      };

      const result = await downloadSubtitles(mediaSource, trickplayItem, api);

      expect(downloads.map((download) => download.destination)).toEqual([
        `file:///documents/${name}`,
      ]);
      expect(result.MediaStreams?.[0].DeliveryUrl).toBe(
        `file:///documents/${name}`,
      );
    },
  );

  describe("an item that is neither a movie nor an episode, whose id has a separator", () => {
    const hostileItem: BaseItemDto = {
      ...trickplayItem,
      Id: "../escape",
      Type: "Video",
      Trickplay: { "../escape": trickplayItem.Trickplay?.["item-1"] ?? {} },
    };

    test("keeps its trickplay sheets in a folder directly under Documents", async () => {
      await downloadTrickplayImages(hostileItem, api);

      expect(downloads.map((download) => download.destination)).toEqual(
        [0, 1, 2, 3].map(
          (index) => `file:///documents/___escape_trickplay/${index}.jpg`,
        ),
      );
    });

    test("keeps its subtitles in Documents", async () => {
      const mediaSource: MediaSourceInfo = {
        MediaStreams: [
          {
            Type: "Subtitle",
            DeliveryMethod: "External",
            DeliveryUrl: "/Videos/x/subs/2/Stream.srt",
            Index: 2,
            Codec: "srt",
          },
        ],
      };

      await downloadSubtitles(mediaSource, hostileItem, api);

      expect(downloads.map((download) => download.destination)).toEqual([
        "file:///documents/___escape_subtitle_2.srt",
      ]);
    });
  });
});

describe("downloadAdditionalAssets", () => {
  test("downloads external subtitles for a transcoded media source", async () => {
    const mediaSource: MediaSourceInfo = {
      TranscodingUrl: "/videos/item-2/stream.ts?PlaySessionId=session-1",
      MediaStreams: [
        {
          Type: "Subtitle",
          DeliveryMethod: "External",
          DeliveryUrl: "/Videos/item-2/subs/2/Stream.srt",
          Index: 2,
          Codec: "srt",
        },
      ],
    };
    const item: BaseItemDto = { Id: "item-2", Name: "Some Movie" };

    const result = await downloadAdditionalAssets({
      item,
      mediaSource,
      api,
      saveImageFn: async () => {},
      saveSeriesImageFn: async () => {},
    });

    expect(downloads).toEqual([
      {
        url: "https://jellyfin.example.com/Videos/item-2/subs/2/Stream.srt",
        destination: "file:///documents/item-2_subtitle_2.srt",
        options: {
          headers: {
            Authorization:
              'MediaBrowser DeviceId="device-1", Token="SECRET_TOKEN"',
          },
        },
      },
    ]);
    expect(result.updatedMediaSource.MediaStreams?.[0].DeliveryUrl).toBe(
      "file:///documents/item-2_subtitle_2.srt",
    );
  });

  test("downloads the trickplay sheets of the version being downloaded", async () => {
    // Trickplay is keyed by media source ID: an alternate version's sheets
    // are its own, and the offline player reads that version's entry.
    const item: BaseItemDto = {
      ...trickplayItem,
      Trickplay: {
        ...trickplayItem.Trickplay,
        alt: { "480": { ...trickplayItem.Trickplay?.["item-1"]?.["320"] } },
      },
    };

    await downloadAdditionalAssets({
      item,
      mediaSource: { Id: "alt" },
      api,
      saveImageFn: async () => {},
      saveSeriesImageFn: async () => {},
    });

    expect(downloads.map((download) => download.url)).toContain(
      "https://jellyfin.example.com/Videos/item-1/Trickplay/480/0.jpg?ApiKey=SECRET_TOKEN&MediaSourceId=alt",
    );
    expect(
      downloads.some((download) => download.url.includes("/Trickplay/320/")),
    ).toBe(false);
  });
});

describe("fetchSupplementaryAssets", () => {
  const item: BaseItemDto = {
    Id: "item-1",
    Name: "Some Movie",
    Type: "Movie",
    ImageTags: { Primary: "tag" },
  };
  const fetch = (saveImageFn: jest.Mock) =>
    fetchSupplementaryAssets({
      item,
      api,
      saveImageFn,
      saveSeriesImageFn: async () => {},
    });

  afterEach(() => storage.remove("item-1"));

  it("saves the cover and hands back the media segments", async () => {
    const saveImage = jest.fn(async () => {});

    const segments = await fetch(saveImage);

    expect(saveImage).toHaveBeenCalledWith("item-1", expect.any(String));
    expect(segments).toMatchObject({ introSegments: [], creditSegments: [] });
  });

  // It runs again when the download is finalized, when its first run may already have saved it.
  it("keeps a cover already stored", async () => {
    storage.set("item-1", "c3RvcmVk");
    const saveImage = jest.fn(async () => {});

    await fetch(saveImage);

    expect(saveImage).not.toHaveBeenCalled();
  });
});
