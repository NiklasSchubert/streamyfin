import { stubReactNative } from "@/test-utils/reactNative";

stubReactNative();
jest.mock(
  "expo",
  () => jest.requireActual("@/test-utils/stubModules").expoWithoutNativeModule,
);

import { bodyContaining, makeApi } from "@/test-utils/jellyfinApi";
import { isExpectedError } from "@/utils/errors";
import { getDownloadStreamUrl, getStreamUrl } from "./getStreamUrl";

describe("getStreamUrl", () => {
  test("direct play URL carries the source container and the ApiKey", async () => {
    const api = makeApi();
    api.mock
      .onPost("https://jellyfin.example.com/Items/item-1/PlaybackInfo")
      .reply(200, {
        PlaySessionId: "session-1",
        MediaSources: [{ Id: "media-1", Container: "mkv" }],
      });

    const result = await getStreamUrl({
      api,
      item: { Id: "item-1", Type: "Movie" },
      userId: "user-1",
      startTimeTicks: 0,
      deviceProfile: {},
    });

    const url = new URL(result!.url!);
    expect(url.searchParams.get("container")).toBe("mkv");
    expect(url.searchParams.get("ApiKey")).toBe("SECRET_TOKEN");
  });

  // A release build's console goes to logcat, where a user copying their logs
  // into an issue would hand out the session's token with the stream URL.
  test("logs the stream URL without its ApiKey", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    const api = makeApi();
    api.mock
      .onPost("https://jellyfin.example.com/Items/item-1/PlaybackInfo")
      .reply(200, {
        PlaySessionId: "session-1",
        MediaSources: [{ Id: "media-1", Container: "mkv" }],
      });

    await getStreamUrl({
      api,
      item: { Id: "item-1", Type: "Movie" },
      userId: "user-1",
      startTimeTicks: 0,
      deviceProfile: {},
    });

    const logged = log.mock.calls.flat().join(" ");
    log.mockRestore();
    expect(logged).toContain("/Videos/item-1/stream");
    expect(logged).not.toContain("SECRET_TOKEN");
  });

  // An external stream's Path can carry the provider's credentials in its
  // userinfo or its path, where redactCredentials does not look.
  test("does not log a remote stream's URL", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    const api = makeApi();
    const path =
      "http://iptv-user:iptv-pass@iptv.example.com/live/iptv-user/iptv-pass/42.ts";
    api.mock
      .onPost("https://jellyfin.example.com/Items/item-1/PlaybackInfo")
      .reply(200, {
        PlaySessionId: "session-1",
        MediaSources: [
          { Id: "media-1", IsRemote: true, Protocol: "Http", Path: path },
        ],
      });

    const result = await getStreamUrl({
      api,
      item: { Id: "item-1", Type: "Movie" },
      userId: "user-1",
      startTimeTicks: 0,
      deviceProfile: {},
    });

    const logged = log.mock.calls.flat().join(" ");
    log.mockRestore();
    expect(result?.url).toBe(path);
    expect(logged).not.toContain("iptv-pass");
  });

  // #1693: Live TV loaded forever. Without the opened live stream's id,
  // Jellyfin answers the direct play request with a 400.
  test("live TV direct play URL carries the opened live stream", async () => {
    const api = makeApi();
    api.mock.onPost(/\/Items\/channel-1\/PlaybackInfo/).reply(200, {
      PlaySessionId: "session-1",
      MediaSources: [
        { Id: "native-1", Container: "ts", LiveStreamId: "live-1" },
      ],
    });

    const result = await getStreamUrl({
      api,
      item: { Id: "program-1", Type: "Program", ChannelId: "channel-1" },
      userId: "user-1",
      startTimeTicks: 0,
      deviceProfile: {},
    });

    const url = new URL(result!.url!);
    expect(url.pathname).toBe("/Videos/channel-1/stream");
    expect(url.searchParams.get("liveStreamId")).toBe("live-1");
    expect(url.searchParams.get("playSessionId")).toBe("session-1");
  });

  // #1693 again, from the TV channel grid: it opens a channel itself, not one
  // of its programs, so its stream is opened by the general PlaybackInfo
  // request.
  test("a channel opened directly carries its opened live stream too", async () => {
    const api = makeApi();
    api.mock.onPost(/\/Items\/channel-1\/PlaybackInfo/).reply(200, {
      PlaySessionId: "session-1",
      MediaSources: [
        { Id: "native-1", Container: "ts", LiveStreamId: "live-1" },
      ],
    });

    const result = await getStreamUrl({
      api,
      item: { Id: "channel-1", Type: "TvChannel" },
      userId: "user-1",
      startTimeTicks: 0,
      deviceProfile: {},
    });

    const url = new URL(result!.url!);
    expect(url.pathname).toBe("/Videos/channel-1/stream");
    expect(url.searchParams.get("liveStreamId")).toBe("live-1");
  });

  // REACT-NATIVE-54 / REACT-NATIVE-5H: Jellyfin answers PlaybackInfo with a
  // 400 for an item that has no stream. Seen in production for a Book opened
  // from a home row (Android) and for a Season opened on Apple TV, each one
  // a Sentry event although nothing in the app had failed.
  test.each(["Book", "Season"] as const)(
    "refuses a %s as an expected outcome, without asking the server",
    async (type) => {
      const api = makeApi();
      api.mock
        .onPost("https://jellyfin.example.com/Items/item-1/PlaybackInfo")
        .reply(400);

      const error = await getStreamUrl({
        api,
        item: { Id: "item-1", Type: type },
        userId: "user-1",
        startTimeTicks: 0,
        deviceProfile: {},
      }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect(isExpectedError(error)).toBe(true);
      expect(api.mock.history.post).toHaveLength(0);
    },
  );
});

describe("getDownloadStreamUrl", () => {
  const MAX = { key: "Max", value: undefined };
  const LIMITED = { key: "4mbps", value: 4_000_000 };

  const download = async (
    api: ReturnType<typeof makeApi>,
    quality: { key: string; value: number | undefined },
  ) => {
    const result = await getDownloadStreamUrl({
      api,
      item: { Id: "item-1", Type: "Movie" },
      userId: "user-1",
      mediaSourceId: "media-1",
      maxStreamingBitrate: quality.value,
      audioStreamIndex: 0,
      subtitleStreamIndex: 0,
    });
    return new URL(result!.url!);
  };

  test("returns null when the server offers no media source", async () => {
    const api = makeApi();
    api.mock
      .onPost(
        "https://jellyfin.example.com/Items/item-1/PlaybackInfo",
        bodyContaining({ DeviceProfile: { Name: "1. MPV Download" } }),
      )
      .reply(200, { PlaySessionId: "session-1", MediaSources: [] });

    const result = await getDownloadStreamUrl({
      api,
      item: { Id: "item-1", Type: "Movie" },
      userId: "user-1",
      audioStreamIndex: 0,
      subtitleStreamIndex: -1,
    });

    expect(result).toBeNull();
  });

  describe("the server says the player can play the original (no TranscodingUrl)", () => {
    const playerCanPlayTheOriginal = {
      PlaySessionId: "session-1",
      MediaSources: [{ Id: "media-1" }],
    };

    test("downloads the original file when the user picks Max quality", async () => {
      const api = makeApi();
      api.mock
        .onPost(
          "https://jellyfin.example.com/Items/item-1/PlaybackInfo",
          bodyContaining({ DeviceProfile: { Name: "1. MPV Download" } }),
        )
        .reply(200, playerCanPlayTheOriginal);

      const url = await download(api, MAX);

      expect(url.pathname).toBe("/Items/media-1/Download");
    });

    test("downloads the original file when the source already fits under the user's limited quality", async () => {
      const api = makeApi();
      api.mock
        .onPost(
          "https://jellyfin.example.com/Items/item-1/PlaybackInfo",
          bodyContaining({
            DeviceProfile: { Name: "1. MPV Download" },
            MaxStreamingBitrate: 4_000_000,
          }),
        )
        .reply(200, playerCanPlayTheOriginal);

      const url = await download(api, LIMITED);

      expect(url.pathname).toBe("/Items/media-1/Download");
    });

    test("imposes no bitrate cap of its own when the user picks Max quality", async () => {
      const api = makeApi();
      api.mock
        .onPost(
          "https://jellyfin.example.com/Items/item-1/PlaybackInfo",
          bodyContaining({ DeviceProfile: { Name: "1. MPV Download" } }),
        )
        .reply(200, playerCanPlayTheOriginal);

      await download(api, MAX);

      const negotiatedCaps = api.mock.history.post.map((request) => {
        const profile = JSON.parse(request.data).DeviceProfile;
        return {
          MaxStreamingBitrate: profile.MaxStreamingBitrate,
          MaxStaticBitrate: profile.MaxStaticBitrate,
        };
      });
      expect(negotiatedCaps).toEqual([
        { MaxStreamingBitrate: 999_999_999, MaxStaticBitrate: 999_999_999 },
      ]);
    });

    test("authenticates the URL with the ApiKey query parameter", async () => {
      const api = makeApi();
      api.mock
        .onPost(
          "https://jellyfin.example.com/Items/item-1/PlaybackInfo",
          bodyContaining({ DeviceProfile: { Name: "1. MPV Download" } }),
        )
        .reply(200, playerCanPlayTheOriginal);

      const url = await download(api, MAX);

      expect(url.searchParams.get("ApiKey")).toBe("SECRET_TOKEN");
    });
  });

  describe("the server says the original needs transcoding (TranscodingUrl present)", () => {
    const downloadGetsAProgressiveMp4 = {
      PlaySessionId: "session-1",
      MediaSources: [
        {
          Id: "media-1",
          TranscodingUrl:
            "/videos/media-1/stream.mp4?DeviceId=device-1&PlaySessionId=session-1",
        },
      ],
    };

    test("downloads the progressive mp4 when the source exceeds the user's limited quality", async () => {
      const api = makeApi();
      api.mock
        .onPost(
          "https://jellyfin.example.com/Items/item-1/PlaybackInfo",
          bodyContaining({
            DeviceProfile: { Name: "1. MPV Download" },
            MaxStreamingBitrate: 4_000_000,
          }),
        )
        .reply(200, downloadGetsAProgressiveMp4);

      const url = await download(api, LIMITED);

      expect(url.href).toBe(
        "https://jellyfin.example.com/videos/media-1/stream.mp4?DeviceId=device-1&PlaySessionId=session-1",
      );
    });

    test("downloads the TranscodingUrl exactly as the server sent it, even when the user picks no subtitle (streaming rewrites SubtitleMethod, downloads must not)", async () => {
      const api = makeApi();
      api.mock
        .onPost(
          "https://jellyfin.example.com/Items/item-1/PlaybackInfo",
          bodyContaining({ DeviceProfile: { Name: "1. MPV Download" } }),
        )
        .reply(200, {
          PlaySessionId: "session-1",
          MediaSources: [
            {
              Id: "media-1",
              TranscodingUrl:
                "/videos/media-1/stream.mp4?DeviceId=device-1&SubtitleMethod=Encode&PlaySessionId=session-1",
            },
          ],
        });

      const result = await getDownloadStreamUrl({
        api,
        item: { Id: "item-1", Type: "Movie" },
        userId: "user-1",
        mediaSourceId: "media-1",
        audioStreamIndex: 0,
        subtitleStreamIndex: -1,
      });

      expect(result?.url).toBe(
        "https://jellyfin.example.com/videos/media-1/stream.mp4?DeviceId=device-1&SubtitleMethod=Encode&PlaySessionId=session-1",
      );
    });

    test("downloads the progressive mp4 even when the user picks Max quality (transcode forced by burn-in, codecs or server policy)", async () => {
      const api = makeApi();
      api.mock
        .onPost(
          "https://jellyfin.example.com/Items/item-1/PlaybackInfo",
          bodyContaining({ DeviceProfile: { Name: "1. MPV Download" } }),
        )
        .reply(200, downloadGetsAProgressiveMp4);

      const url = await download(api, MAX);

      expect(url.href).toBe(
        "https://jellyfin.example.com/videos/media-1/stream.mp4?DeviceId=device-1&PlaySessionId=session-1",
      );
    });
  });

  // A 0.84 Mb/s H.264 episode downloaded at 2 Mb/s came back as 1.78 Mb/s
  // HEVC: Jellyfin fills the bitrate asked for, whatever the source carries.
  describe("the transcode's video bitrate", () => {
    const transcodedVideoBitrate = async (
      video: { Codec: string; BitRate?: number },
      query: string,
    ) => {
      const api = makeApi();
      api.mock
        .onPost("https://jellyfin.example.com/Items/item-1/PlaybackInfo")
        .reply(200, {
          PlaySessionId: "session-1",
          MediaSources: [
            {
              Id: "media-1",
              MediaStreams: [{ Type: "Video", ...video }],
              TranscodingUrl: `/videos/media-1/master.m3u8?${query}`,
              TranscodingSubProtocol: "hls",
            },
          ],
        });
      const result = await getDownloadStreamUrl({
        api,
        item: { Id: "item-1", Type: "Episode" },
        userId: "user-1",
        mediaSourceId: "media-1",
        maxStreamingBitrate: 2_000_000,
      });
      const url = new URL(result!.url!);
      return {
        url: url.searchParams.get("VideoBitrate"),
        mediaSource: new URLSearchParams(
          result!.mediaSource!.TranscodingUrl!.split("?")[1],
        ).get("VideoBitrate"),
      };
    };

    it.each([
      {
        case: "is lowered to a smaller source's",
        video: { Codec: "h264", BitRate: 842_432 },
        query: "VideoCodec=hevc&VideoBitrate=1780770",
        expected: "842432",
      },
      {
        case: "may exceed the source's by what a less efficient output codec needs",
        video: { Codec: "hevc", BitRate: 600_000 },
        query: "VideoCodec=h264,hevc&VideoBitrate=1780770",
        expected: "1000000",
      },
      {
        case: "stays as asked when the source carries more",
        video: { Codec: "h264", BitRate: 5_000_000 },
        query: "VideoCodec=hevc&VideoBitrate=1780770",
        expected: "1780770",
      },
      {
        case: "stays as asked when the source's bitrate is unknown",
        video: { Codec: "h264" },
        query: "VideoCodec=hevc&VideoBitrate=1780770",
        expected: "1780770",
      },
    ])("$case", async ({ video, query, expected }) => {
      expect(await transcodedVideoBitrate(video, query)).toEqual({
        url: expected,
        mediaSource: expected,
      });
    });
  });

  describe("whether the download is fetched segment by segment", () => {
    const segmentedFor = async (mediaSource: Record<string, unknown>) => {
      const api = makeApi();
      api.mock
        .onPost("https://jellyfin.example.com/Items/item-1/PlaybackInfo")
        .reply(200, {
          PlaySessionId: "session-1",
          MediaSources: [mediaSource],
        });
      const result = await getDownloadStreamUrl({
        api,
        item: { Id: "item-1", Type: "Movie" },
        userId: "user-1",
        mediaSourceId: "media-1",
      });
      return { url: result?.url, segmented: result?.segmented };
    };

    test("is segmented when the server answers with an HLS transcode, whose playlist URL is kept verbatim", async () => {
      expect(
        await segmentedFor({
          Id: "media-1",
          TranscodingUrl:
            "/videos/media-1/master.m3u8?DeviceId=device-1&PlaySessionId=session-1",
          TranscodingSubProtocol: "hls",
        }),
      ).toEqual({
        url: "https://jellyfin.example.com/videos/media-1/master.m3u8?DeviceId=device-1&PlaySessionId=session-1",
        segmented: true,
      });
    });

    test("is not segmented for a progressive transcode", async () => {
      const { segmented } = await segmentedFor({
        Id: "media-1",
        TranscodingUrl: "/videos/media-1/stream.mp4?DeviceId=device-1",
        TranscodingSubProtocol: "http",
      });

      expect(segmented).toBe(false);
    });

    test("is not segmented for the original file, even with an HLS sub protocol left on the source", async () => {
      const { url, segmented } = await segmentedFor({
        Id: "media-1",
        TranscodingSubProtocol: "hls",
      });

      expect(new URL(url!).pathname).toBe("/Items/media-1/Download");
      expect(segmented).toBe(false);
    });
  });

  describe("asking the server on a flaky network", () => {
    const PLAYBACK_INFO =
      "https://jellyfin.example.com/Items/item-1/PlaybackInfo";
    const answer = {
      PlaySessionId: "session-1",
      MediaSources: [{ Id: "media-1" }],
    };
    const ask = (api: ReturnType<typeof makeApi>) =>
      getDownloadStreamUrl({
        api,
        item: { Id: "item-1", Type: "Movie" },
        userId: "user-1",
        retryDelayMs: 0,
      });

    // On airport Wi-Fi a lost request left the tap waiting forever: the SDK
    // client has no timeout of its own.
    test("gives the request a time limit", async () => {
      const api = makeApi();
      api.mock.onPost(PLAYBACK_INFO).reply(200, answer);

      await ask(api);

      expect(api.mock.history.post.map((request) => request.timeout)).toEqual([
        30_000,
      ]);
    });

    test.each([
      [
        "timed out",
        (api: ReturnType<typeof makeApi>) =>
          api.mock.onPost(PLAYBACK_INFO).timeoutOnce(),
      ],
      [
        "got no answer",
        (api: ReturnType<typeof makeApi>) =>
          api.mock.onPost(PLAYBACK_INFO).networkErrorOnce(),
      ],
      [
        "got a gateway's answer",
        (api: ReturnType<typeof makeApi>) =>
          api.mock.onPost(PLAYBACK_INFO).replyOnce(502),
      ],
    ])("asks again when the request %s", async (_, failOnce) => {
      const api = makeApi();
      failOnce(api);
      api.mock.onPost(PLAYBACK_INFO).reply(200, answer);

      const result = await ask(api);

      expect(api.mock.history.post).toHaveLength(2);
      expect(new URL(result!.url!).pathname).toBe("/Items/media-1/Download");
    });

    test("gives up after its third try", async () => {
      const api = makeApi();
      api.mock.onPost(PLAYBACK_INFO).networkError();

      await expect(ask(api)).rejects.toThrow();

      expect(api.mock.history.post).toHaveLength(3);
    });

    test("does not ask again once the server itself refused", async () => {
      const api = makeApi();
      api.mock.onPost(PLAYBACK_INFO).reply(400);

      await expect(ask(api)).rejects.toThrow();

      expect(api.mock.history.post).toHaveLength(1);
    });
  });
});
