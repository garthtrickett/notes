import {
  BlobSource, BufferTarget, Conversion, Input, MP4, Output, VideoSample,
  VideoSampleSource, WEBM, WebMOutputFormat,
} from "mediabunny";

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
): Promise<ArrayBuffer | null> => {
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("Invalid clip duration.");
  for (const { edge, budget } of profiles) {
    // Codecs target a bitrate rather than guaranteeing the final size.
    // Leave room for variation and container data, then measure the result.
    const bitrate = Math.min(4_000_000, Math.floor(limit * 8 * budget / duration) - (sound ? audioBitrate : 0));
    if (bitrate < 100_000) break;
    const bytes = await encode(edge, bitrate);
    if (bytes !== null && bytes.byteLength > 0 && bytes.byteLength <= limit) return bytes;
  }
  return null;
};

const compressVideo = async (file: Blob, limit: number): Promise<ArrayBuffer | null> => {
  const input = new Input({ source: new BlobSource(file), formats: [MP4, WEBM] });
  try {
    const [video, audio] = await Promise.all([input.getPrimaryVideoTrack(), input.getPrimaryAudioTrack()]);
    if (video === null) throw new Error("The file contains no video track.");
    const [width, height, duration] = await Promise.all([
      video.getDisplayWidth(), video.getDisplayHeight(), input.computeDuration(audio ? [video, audio] : [video]),
    ]);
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
    });
  } finally {
    input.dispose();
  }
};

const compressGif = async (file: Blob, limit: number): Promise<ArrayBuffer | null> => {
  if (typeof ImageDecoder === "undefined") throw new Error("Animated image decoding is unavailable.");
  const decoder = new ImageDecoder({ data: file.stream(), type: "image/gif" });
  try {
    await Promise.all([decoder.tracks.ready, decoder.completed]);
    const count = decoder.tracks.selectedTrack?.frameCount ?? 0;
    const durations: number[] = [];
    let width = 0;
    let height = 0;
    let duration = 0;
    for (let frameIndex = 0; frameIndex < count; frameIndex++) {
      const { image } = await decoder.decode({ frameIndex });
      width = image.displayWidth;
      height = image.displayHeight;
      const seconds = (image.duration || 100_000) / 1e6;
      image.close();
      durations.push(seconds);
      duration += seconds;
    }
    return await fit(limit, duration, false, async (edge, bitrate) => {
      const size = dimensions(width, height, edge);
      const target = new BufferTarget();
      const output = new Output({ format: new WebMOutputFormat(), target });
      const source = new VideoSampleSource({ codec: "vp8", bitrate, transform: { ...size, fit: "contain" } });
      output.addVideoTrack(source);
      let timestamp = 0;
      try {
        await output.start();
        for (const [frameIndex, duration] of durations.entries()) {
          const { image } = await decoder.decode({ frameIndex });
          const sample = new VideoSample(image, { timestamp, duration });
          try {
            await source.add(sample);
          } finally {
            sample.close();
          }
          timestamp += duration;
        }
        await output.finalize();
        return target.buffer;
      } catch (error) {
        await output.cancel();
        throw error;
      }
    });
  } finally {
    decoder.close();
  }
};

export const compressMedia = (file: Blob, type: string, limit: number): Promise<ArrayBuffer | null> =>
  type === "gif" ? compressGif(file, limit) : compressVideo(file, limit);
