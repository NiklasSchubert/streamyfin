import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DOWNLOAD_ERROR_REQUIRED_SUBTITLE_UNAVAILABLE,
  DOWNLOAD_PART_FILE_SUFFIX,
} from "./Downloads";

const ANDROID =
  "modules/background-downloader/android/src/main/java/expo/modules/backgrounddownloader";

const read = (path: string) =>
  readFileSync(join(__dirname, "..", ANDROID, path), "utf8");

/** The string a native declaration holds. */
const declared = (path: string, pattern: RegExp): string => {
  const match = read(path).match(pattern);
  if (!match) throw new Error(`${pattern} not found in ${path}`);
  return match[1];
};

// The Android download job owns these; the app reads them back from its events and its files.
// Nothing but this test keeps the two in step.
describe("native mirrors of constants/Downloads.ts", () => {
  test("a job that ends for want of its picked subtitle says so with DOWNLOAD_ERROR_REQUIRED_SUBTITLE_UNAVAILABLE", () => {
    expect(
      declared("SidecarLogic.kt", /REQUIRED_SUBTITLE_UNAVAILABLE = "([^"]+)"/),
    ).toBe(DOWNLOAD_ERROR_REQUIRED_SUBTITLE_UNAVAILABLE);
  });

  test("a sidecar is staged under DOWNLOAD_PART_FILE_SUFFIX, as the cleanup expects", () => {
    expect(declared("SidecarJob.kt", /PART_SUFFIX = "([^"]+)"/)).toBe(
      DOWNLOAD_PART_FILE_SUFFIX,
    );
  });
});
