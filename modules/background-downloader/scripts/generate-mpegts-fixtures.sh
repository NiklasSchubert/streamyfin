#!/usr/bin/env bash
# Regenerates the synthetic MPEG-TS fixtures used by MpegTsTest.kt. Needs ffmpeg with libx264 and libx265.
set -euo pipefail

out="$(cd "$(dirname "$0")/.." && pwd)/android/src/test/resources/mpegts"
mkdir -p "$out"

encode() {
  local rate="$1" codec="$2" start="$3" name="$4"
  shift 4
  ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "testsrc2=size=160x90:rate=$rate" \
    -f lavfi -i "sine=frequency=440:sample_rate=48000" \
    -ss "$start" -t 2 \
    -c:v "$codec" -preset veryfast -crf 40 -g 25 -bf 2 -pix_fmt yuv420p \
    -c:a aac -b:a 32k -ac 1 \
    "$@" \
    -f mpegts "$out/$name"
}

encode 25 libx264 0 h264-25fps.mpegts
encode 24000/1001 libx264 0 h264-23976fps.mpegts
encode 25 libx265 0 hevc-25fps.mpegts -x265-params log-level=error
# A restarted server run: the content continues at 2 s, but its timestamps start over at another offset.
encode 25 libx264 2 h264-25fps-run2.mpegts -output_ts_offset 10
