// Writes a video in the browser, one drawn frame at a time (WebCodecs, with
// Mediabunny for the file). MP4 where the browser can encode it, else WebM.
import { Output, Mp4OutputFormat, WebMOutputFormat, BufferTarget, CanvasSource, getFirstEncodableVideoCodec } from "mediabunny";

const BITRATE = 16_000_000; // thin lines on a plain ground need plenty

export const canEncodeVideo = () => typeof VideoEncoder !== "undefined";

/** Starts a video of the canvas. Returns { ext, add(seconds, length), finish(), cancel() }. */
export async function startVideo(canvas, fps) {
  const size = { width: canvas.width, height: canvas.height };
  const codec = canEncodeVideo() ? await getFirstEncodableVideoCodec(["avc", "vp9", "vp8"], size) : null;
  if (!codec) throw new Error("This browser can't make videos. Try the latest Chrome, Edge or Safari.");
  const mp4 = codec === "avc";
  const target = new BufferTarget();
  const output = new Output({ format: mp4 ? new Mp4OutputFormat() : new WebMOutputFormat(), target });
  const source = new CanvasSource(canvas, { codec, bitrate: BITRATE, keyFrameInterval: 2 });
  output.addVideoTrack(source, { frameRate: fps });
  await output.start();
  return {
    ext: mp4 ? "mp4" : "webm",
    add: (seconds, length) => source.add(seconds, length),
    async finish() {
      await output.finalize();
      return new Blob([target.buffer], { type: mp4 ? "video/mp4" : "video/webm" });
    },
    cancel: () => output.cancel().catch(() => {}),
  };
}
