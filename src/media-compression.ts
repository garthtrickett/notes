import {
  BlobSource, BufferTarget, Conversion, Input, MP4, Output, VideoSample,
  VideoSampleSource, WEBM, WebMOutputFormat,
} from "mediabunny";
import { GifReader } from "omggif";

export type CompressionTrace = (stage: string, details?: Record<string, number | string | boolean | null>) => void;

const profiles = [{ edge: 1280, budget: 0.85 }, { edge: 720, budget: 0.65 }];
const audioBitrate = 64_000;
const dimensions = (width: number, height: number, edge: number) => {
  const scale = Math.min(1, edge / Math.max(width, height));
  const even = (size: number) => Math.max(2, Math.floor(size * scale / 2) * 2);
  return { width: even(width), height: even(height) };
};

const fit = async (
  limit: number,
  duration: number,
  sound: boolean,
  encode: (edge: number, bitrate: number) => Promise<ArrayBuffer | null>,
  trace: CompressionTrace,
  attempts = profiles,
): Promise<ArrayBuffer | null> => {
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("Invalid clip duration.");
  for (const { edge, budget } of attempts) {
    // Codecs target a bitrate rather than guaranteeing the final size.
    // Leave room for variation and container data, then measure the result.
    const bitrate = Math.min(4_000_000, Math.floor(limit * 8 * budget / duration) - (sound ? audioBitrate : 0));
    if (bitrate < 100_000) {
      trace("bitrate-below-floor", { bitrate });
      break;
    }
    trace("encode-attempt", { maxEdge: edge, bitrate });
    const bytes = await encode(edge, bitrate);
    trace("encode-result", { outputBytes: bytes?.byteLength ?? null });
    if (bytes !== null && bytes.byteLength > 0 && bytes.byteLength <= limit) return bytes;
  }
  return null;
};

const compressVideo = async (file: Blob, limit: number, trace: CompressionTrace): Promise<ArrayBuffer | null> => {
  trace("read-video-tracks");
  const input = new Input({ source: new BlobSource(file), formats: [MP4, WEBM] });
  try {
    const [video, audio] = await Promise.all([input.getPrimaryVideoTrack(), input.getPrimaryAudioTrack()]);
    if (video === null) throw new Error("The file contains no video track.");
    const [width, height, duration] = await Promise.all([
      video.getDisplayWidth(), video.getDisplayHeight(), input.computeDuration(audio ? [video, audio] : [video]),
    ]);
    trace("video-metadata", { width, height, durationSeconds: duration, hasAudio: audio !== null });
    return await fit(limit, duration, audio !== null, async (edge, bitrate) => {
      const target = new BufferTarget();
      const output = new Output({ format: new WebMOutputFormat(), target });
      const conversion = await Conversion.init({
        input, output, tracks: "primary", showWarnings: false,
        video: { ...dimensions(width, height, edge), fit: "contain", codec: "vp8", bitrate, forceTranscode: true },
        audio: { codec: "opus", bitrate: audioBitrate, numberOfChannels: 2, forceTranscode: true },
      });
      if (!conversion.isValid || !conversion.utilizedTracks.includes(video) ||
          (audio !== null && !conversion.utilizedTracks.includes(audio))) {
        throw new Error("This device cannot convert the clip's video or audio.");
      }
      try {
        await conversion.execute();
        return target.buffer;
      } catch (error) {
        await conversion.cancel();
        throw error;
      }
    }, trace);
  } finally {
    input.dispose();
  }
};

const compressGif = async (file: Blob, limit: number, trace: CompressionTrace): Promise<ArrayBuffer | null> => {
  // Parse frame timings and compose GIFs independently of ImageDecoder,
  // whose animated GIF handling varies between browsers.
  trace("read-gif");
  const bytes = await file.arrayBuffer();
  trace("parse-gif");
  const gif = new GifReader(new Uint8Array(bytes));
  const { width, height } = gif;
  trace("gif-canvas", { width, height, frameCount: gif.numFrames() });
  if (width === 0 || height === 0 || width * height > 16_777_216) {
    throw new Error("GIF canvas dimensions are unsupported.");
  }
  const frames = Array.from({ length: gif.numFrames() }, (_, index) => gif.frameInfo(index));
  const outside = frames.findIndex(frame => frame.x + frame.width > width || frame.y + frame.height > height);
  if (outside !== -1) {
    trace("gif-frame-outside-canvas", { frameIndex: outside });
    throw new Error("A GIF frame lies outside its canvas.");
  }
  // As in browser playback, missing and extremely short delays default to 100 ms.
  const durations = frames.map(frame => frame.delay < 2 ? 0.1 : frame.delay / 100);
  const totalDuration = durations.reduce((total, seconds) => total + seconds, 0);
  trace("gif-timing", { durationSeconds: totalDuration });
  // A smaller GIF can still be hard to encode at its original resolution.
  // On the retry, reduce its pixel count even if it was already below 720p.
  const gifProfiles = [
    { edge: 1280, budget: 0.8 },
    { edge: Math.min(720, Math.floor(Math.max(width, height) * 0.65)), budget: 0.48 },
  ];
  return fit(limit, totalDuration, false, async (edge, bitrate) => {
    const size = dimensions(width, height, edge);
    const target = new BufferTarget();
    const output = new Output({ format: new WebMOutputFormat(), target });
    const source = new VideoSampleSource({
      codec: "vp8", bitrate, bitrateMode: "constant",
      ...(size.width === width && size.height === height ? {} : { transform: { ...size, fit: "contain" } }),
    });
    output.addVideoTrack(source);
    const pixels = new Uint8ClampedArray(width * height * 4);
    let timestamp = 0;
    let stage = "start-encoder";
    let frameIndex = 0;
    try {
      await output.start();
      for (const [index, frame] of frames.entries()) {
        frameIndex = index;
        stage = "decode-frame";
        const duration = durations[index]!;
        const previous = frame.disposal === 3 ? pixels.slice() : null;
        gif.decodeAndBlitFrameRGBA(index, pixels);
        const sample = new VideoSample(pixels, { timestamp, duration, codedWidth: width, codedHeight: height, format: "RGBA" });
        try {
          stage = "encode-frame";
          await source.add(sample);
        } finally {
          sample.close();
        }
        if (previous !== null) pixels.set(previous);
        if (frame.disposal === 2) {
          for (let row = frame.y; row < frame.y + frame.height; row++) {
            const start = 4 * (row * width + frame.x);
            pixels.fill(0, start, start + 4 * frame.width);
          }
        }
        timestamp += duration;
      }
      stage = "finalize-webm";
      await output.finalize();
      return target.buffer;
    } catch (error) {
      trace("gif-encode-failed", { stage, frameIndex });
      await output.cancel();
      throw error;
    }
  }, trace, gifProfiles);
};

export const compressMedia = (
  file: Blob, type: string, limit: number, trace: CompressionTrace,
): Promise<ArrayBuffer | null> =>
  type === "gif" ? compressGif(file, limit, trace) : compressVideo(file, limit, trace);
