import { Platform } from "react-native";

const mockNativeModule = {
  enqueueDownload: jest.fn(async (..._args: unknown[]) => 1),
  addListener: jest.fn(() => ({ remove: () => {} })),
};
jest.mock("./src/BackgroundDownloaderModule", () => ({
  __esModule: true,
  get default() {
    return mockNativeModule;
  },
}));

import BackgroundDownloader from "./index";

const SIDECARS = [
  {
    url: "https://jellyfin.example/Videos/item-1/Subtitles/2/0/Stream.srt",
    destinationPath: "/documents/show_s01e01_subtitle_2.srt",
    kind: "subtitle" as const,
    required: true,
  },
];

const enqueueOn = async (OS: "ios" | "android") => {
  jest.replaceProperty(Platform, "OS", OS);
  await BackgroundDownloader.enqueueDownload(
    "https://jellyfin.example/Items/item-1/Download",
    "/documents/show_s01e01.mp4",
    undefined,
    undefined,
    SIDECARS,
  );
  return mockNativeModule.enqueueDownload.mock.calls.at(-1);
};

afterEach(() => jest.restoreAllMocks());

describe("enqueueDownload", () => {
  it("hands Android's job its sidecars", async () => {
    const args = await enqueueOn("android");

    expect(args).toHaveLength(5);
    expect(args?.at(4)).toEqual(SIDECARS);
  });

  // The iOS module declares four arguments and rejects a call with more.
  it("calls the iOS module with the arguments it declares", async () => {
    expect(await enqueueOn("ios")).toHaveLength(4);
  });
});

describe("addPhaseListener", () => {
  it("follows the Android job's phases", () => {
    jest.replaceProperty(Platform, "OS", "android");

    BackgroundDownloader.addPhaseListener(() => {});

    expect(mockNativeModule.addListener).toHaveBeenCalledWith(
      "onDownloadPhase",
      expect.any(Function),
    );
  });

  // The iOS module declares no such event.
  it("subscribes to nothing on iOS", () => {
    jest.replaceProperty(Platform, "OS", "ios");

    BackgroundDownloader.addPhaseListener(() => {}).remove();

    expect(mockNativeModule.addListener).not.toHaveBeenCalled();
  });
});
