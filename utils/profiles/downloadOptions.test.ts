import { requireOnPlatform, stubReactNative } from "@/test-utils/reactNative";

stubReactNative();
jest.mock(
  "expo",
  () => jest.requireActual("@/test-utils/stubModules").expoWithoutNativeModule,
);

import type { DeviceProfile } from "@jellyfin/sdk/lib/generated-client/models";
import { generateDownloadProfile } from "./download";
import {
  AUTO_DOWNLOAD_FORMAT,
  applyDownloadFormat,
  type DownloadFormat,
} from "./downloadOptions";
import { generateDeviceProfile } from "./native";

const format = (choices: Partial<DownloadFormat>): DownloadFormat => ({
  ...AUTO_DOWNLOAD_FORMAT,
  ...choices,
});

const onAndroid = (choices: Partial<DownloadFormat>) =>
  requireOnPlatform({ OS: "android" }, () => {
    const { generateDownloadProfile: generateOnAndroid } =
      require("./download") as typeof import("./download");
    return generateOnAndroid("auto", format(choices));
  });

const videoTranscoding = (profile: DeviceProfile) =>
  profile.TranscodingProfiles?.find((entry) => entry.Type === "Video");
const videoDirectPlay = (profile: DeviceProfile) =>
  profile.DirectPlayProfiles?.find((entry) => entry.Type === "Video");

describe("a download's format in its device profile", () => {
  test("leaves the profile as it was when everything is Auto", () => {
    const base = generateDeviceProfile({ platform: "ios" });

    expect(applyDownloadFormat(base, AUTO_DOWNLOAD_FORMAT)).toEqual(base);
    expect(
      videoTranscoding(generateDownloadProfile("auto", AUTO_DOWNLOAD_FORMAT))
        ?.VideoCodec,
    ).toBe("av1,h264,hevc");
    expect(videoTranscoding(onAndroid({}))?.VideoCodec).toBe("h264,hevc");
  });

  // A source in another codec would be copied if the codec it has were
  // listed anywhere, in direct play or among the transcoding targets.
  test.each(["h264", "hevc"] as const)(
    "lists only %s for the video, so another codec is converted",
    (videoCodec) => {
      for (const profile of [
        generateDownloadProfile("auto", format({ videoCodec })),
        onAndroid({ videoCodec }),
      ]) {
        expect(videoTranscoding(profile)?.VideoCodec).toBe(videoCodec);
        expect(videoDirectPlay(profile)?.VideoCodec).toBe(videoCodec);
      }
    },
  );

  // Jellyfin 12.4 copied an E-AC3 source with "aac,ac3,eac3" as the targets,
  // the chosen codec first; only "aac" alone made it convert.
  test.each(["aac", "ac3", "eac3", "mp3"] as const)(
    "lists only %s for the audio of a video",
    (audioCodec) => {
      for (const profile of [
        generateDownloadProfile("auto", format({ audioCodec })),
        onAndroid({ audioCodec }),
      ]) {
        expect(videoTranscoding(profile)?.AudioCodec).toBe(audioCodec);
        expect(videoDirectPlay(profile)?.AudioCodec).toBe(audioCodec);
      }
    },
  );

  test("leaves the profiles of music alone", () => {
    const profile = generateDownloadProfile(
      "auto",
      format({ videoCodec: "hevc", audioCodec: "aac" }),
    );
    const untouched = generateDownloadProfile("auto");

    const audioOnly = (entry: { Type?: string }) => entry.Type === "Audio";
    expect(profile.DirectPlayProfiles?.filter(audioOnly)).toEqual(
      untouched.DirectPlayProfiles?.filter(audioOnly),
    );
    expect(profile.TranscodingProfiles?.filter(audioOnly)).toEqual(
      untouched.TranscodingProfiles?.filter(audioOnly),
    );
  });

  test.each([
    ["1080p", "1920", "1080"],
    ["720p", "1280", "720"],
    ["480p", "854", "480"],
    ["360p", "640", "360"],
  ] as const)(
    "bounds the video inside the %s box, keeping its shape",
    (resolution, width, height) => {
      const profile = generateDownloadProfile("auto", format({ resolution }));
      const untouched = generateDownloadProfile("auto");

      expect(profile.CodecProfiles).toEqual([
        ...(untouched.CodecProfiles ?? []),
        {
          Type: "Video",
          Conditions: [
            {
              Condition: "LessThanEqual",
              Property: "Width",
              Value: width,
              IsRequired: true,
            },
            {
              Condition: "LessThanEqual",
              Property: "Height",
              Value: height,
              IsRequired: true,
            },
          ],
        },
      ]);
    },
  );

  test("keeps each platform's transport with a format picked", () => {
    const picked = { videoCodec: "hevc", resolution: "720p" } as const;

    expect(
      videoTranscoding(generateDownloadProfile("auto", format(picked))),
    ).toMatchObject({ Protocol: "http", Container: "mp4" });
    expect(videoTranscoding(onAndroid(picked))).toMatchObject({
      Protocol: "hls",
      Container: "ts",
    });
  });

  test("keeps the audio channel limit with an audio codec picked", () => {
    const profile = generateDownloadProfile(
      "stereo",
      format({ audioCodec: "ac3" }),
    );

    expect(videoTranscoding(profile)?.MaxAudioChannels).toBe("2");
  });
});
