import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import Busboy from "busboy";
import { NextRequest, NextResponse } from "next/server";
import { v4 as uuidv4 } from "uuid";
import { MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_MB } from "@/lib/constants";
import { getFfmpegPath, getFfprobePath } from "@/lib/media-binaries";
import { checkRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 240;

const STDERR_LIMIT = 16 * 1024;
const PROBE_OUTPUT_LIMIT = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 180_000;
const FORM_OVERHEAD_LIMIT = 64 * 1024;
const ACTIVE_PROCESS_LIMIT = readPositiveInteger(
  process.env.MEDIA_PROCESSING_CONCURRENCY,
  1,
  4,
);

const MIME_MAP: Record<string, string> = {
  mp4: "video/mp4",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  mov: "video/quicktime",
  flv: "video/x-flv",
  m4v: "video/mp4",
  gif: "image/gif",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  aac: "audio/aac",
  ogg: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  opus: "audio/opus",
  wma: "audio/x-ms-wma",
  jpg: "image/jpeg",
  png: "image/png",
};

const INPUT_FORMATS: Record<string, string[]> = {
  mp4: ["mp4", "mov"],
  webm: ["webm", "matroska"],
  mkv: ["matroska"],
  avi: ["avi"],
  mov: ["mov", "mp4"],
  flv: ["flv"],
  m4v: ["mov", "mp4"],
  mp3: ["mp3"],
  wav: ["wav"],
  aac: ["aac"],
  ogg: ["ogg"],
  flac: ["flac"],
  m4a: ["mp4", "mov"],
  opus: ["ogg"],
  wma: ["asf"],
};

const OUTPUT_FORMATS: Record<string, string[]> = {
  mp4: ["mp4", "mov"],
  webm: ["webm", "matroska"],
  mkv: ["matroska"],
  avi: ["avi"],
  mov: ["mov", "mp4"],
  flv: ["flv"],
  m4v: ["mp4", "mov"],
  gif: ["gif"],
  mp3: ["mp3"],
  wav: ["wav"],
  aac: ["aac"],
  ogg: ["ogg"],
  flac: ["flac"],
  m4a: ["mp4", "mov"],
  opus: ["ogg"],
  jpg: ["image2", "jpeg_pipe", "mjpeg"],
  png: ["image2", "png_pipe"],
};

const VIDEO_OPERATIONS = new Set([
  "video-compress",
  "compress",
  "video-to-gif",
  "video-thumbnail",
  "thumbnail",
  "video-mute",
  "mute",
  "video-resize",
  "resize",
  "video-trim",
  "video-convert",
]);
const AUDIO_OPERATIONS = new Set([
  "audio-compress",
  "audio-volume",
  "audio-fade",
  "audio-to-wav",
  "audio-convert",
  "audio-trim",
  "extract-audio",
  "video-extract-audio",
  "mp4-to-mp3",
]);
const AUDIO_PRESERVING_VIDEO_OPERATIONS = new Set([
  "video-compress",
  "compress",
  "video-resize",
  "resize",
  "video-trim",
  "trim",
  "video-convert",
  "convert",
]);
const KNOWN_OPERATIONS = new Set([
  ...VIDEO_OPERATIONS,
  ...AUDIO_OPERATIONS,
  "trim",
  "convert",
]);
const RESOLUTION_HEIGHTS: Record<string, number> = {
  "360p": 360,
  "480p": 480,
  "720p": 720,
  "1080p": 1080,
};

let activeProcesses = 0;

interface MediaStreamInfo {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
}

interface MediaInfo {
  streams: MediaStreamInfo[];
  format: {
    format_name?: string;
    duration?: string;
  };
}

interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

class MediaProcessingError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly category: string,
    readonly exitCode?: number | null,
    readonly diagnostics = "",
  ) {
    super(message);
    this.name = "MediaProcessingError";
  }
}

function readPositiveInteger(
  value: string | undefined,
  fallback: number,
  maximum: number,
): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0
    ? Math.min(parsed, maximum)
    : fallback;
}

function tail(value: string, limit: number): string {
  return value.length > limit ? value.slice(-limit) : value;
}

function runProcess(
  executable: string,
  args: string[],
  options: {
    timeoutMs: number;
    signal?: AbortSignal;
    stdoutLimit?: number;
    onSpawn?: () => void;
  },
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(
        new MediaProcessingError(
          "Media processing is temporarily unavailable because a required media tool could not start.",
          503,
          "binary_start",
          null,
          error instanceof Error ? error.message : "",
        ),
      );
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let outputTooLarge = false;
    let killTimer: NodeJS.Timeout | undefined;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
      killTimer.unref();
    }, options.timeoutMs);
    timeout.unref();

    const onAbort = () => {
      aborted = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
      killTimer.unref();
    };

    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });

    if (options.onSpawn) child.once("spawn", options.onSpawn);
    child.stdout.on("data", (chunk: Buffer) => {
      if (outputTooLarge) return;
      stdout += chunk.toString("utf8");
      if (stdout.length > (options.stdoutLimit ?? PROBE_OUTPUT_LIMIT)) {
        outputTooLarge = true;
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = tail(stderr + chunk.toString("utf8"), STDERR_LIMIT);
    });

    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (error.code === "ENOENT") {
        reject(
          new MediaProcessingError(
            "Media processing is temporarily unavailable because FFmpeg or FFprobe is not installed or configured.",
            503,
            "binary_missing",
            null,
            error.message,
          ),
        );
        return;
      }
      reject(
        new MediaProcessingError(
          "The media processing tool could not be started.",
          500,
          "binary_start",
          null,
          error.message,
        ),
      );
    });

    child.once("close", (code: number | null) => {
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);

      if (aborted) {
        reject(new MediaProcessingError("Processing was cancelled.", 499, "cancelled", code, stderr));
      } else if (timedOut) {
        reject(
          new MediaProcessingError(
            "Processing took too long. Try a shorter or smaller video.",
            504,
            "timeout",
            code,
            stderr,
          ),
        );
      } else if (outputTooLarge) {
        reject(
          new MediaProcessingError(
            "The media metadata is unexpectedly large or the file is invalid.",
            422,
            "probe_output_limit",
            code,
            stderr,
          ),
        );
      } else if (code !== 0) {
        reject(
          new MediaProcessingError(
            "The file could not be processed. It may be corrupted or use an unsupported codec.",
            422,
            "process_exit",
            code,
            stderr,
          ),
        );
      } else {
        resolve({ stdout, stderr, exitCode: code });
      }
    });
  });
}

async function probeMedia(filePath: string, signal?: AbortSignal): Promise<MediaInfo> {
  let result: CommandResult;
  try {
    result = await runProcess(
      getFfprobePath(),
      [
        "-v",
        "error",
        "-show_entries",
        "format=format_name,duration:stream=codec_type,codec_name,width,height",
        "-of",
        "json",
        filePath,
      ],
      { timeoutMs: 20_000, signal, stdoutLimit: PROBE_OUTPUT_LIMIT },
    );
  } catch (error) {
    if (error instanceof MediaProcessingError && error.status === 422) {
      throw new MediaProcessingError(
        "The uploaded file is not a valid or supported media file.",
        422,
        "invalid_input",
        error.exitCode,
        error.diagnostics,
      );
    }
    throw error;
  }

  let info: MediaInfo;
  try {
    info = JSON.parse(result.stdout) as MediaInfo;
  } catch {
    throw new MediaProcessingError(
      "The media file could not be inspected.",
      422,
      "invalid_probe_result",
      result.exitCode,
      result.stderr,
    );
  }

  if (!Array.isArray(info.streams) || !info.format?.format_name) {
    throw new MediaProcessingError(
      "The uploaded file does not contain a supported media stream.",
      422,
      "missing_media_stream",
    );
  }
  return info;
}

function parseTimestamp(value: string, fieldName: string): number {
  const input = value.trim();
  let seconds: number;

  if (/^\d+(?:\.\d{1,3})?$/.test(input)) {
    seconds = Number(input);
  } else {
    const match = input.match(/^(\d{1,3}):([0-5]?\d):([0-5]?\d(?:\.\d{1,3})?)$/);
    const shortMatch = input.match(/^(\d{1,3}):([0-5]?\d(?:\.\d{1,3})?)$/);
    if (match) {
      seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    } else if (shortMatch) {
      seconds = Number(shortMatch[1]) * 60 + Number(shortMatch[2]);
    } else {
      throw new MediaProcessingError(
        `Enter a valid ${fieldName} time in seconds or HH:MM:SS format.`,
        400,
        "invalid_timestamp",
      );
    }
  }

  if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86_400) {
    throw new MediaProcessingError(
      `${fieldName} time must be between 0 and 24 hours.`,
      400,
      "invalid_timestamp",
    );
  }
  return seconds;
}

function parseIntegerSetting(
  value: string,
  name: string,
  minimum: number,
  maximum: number,
): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new MediaProcessingError(
      `${name} must be a whole number between ${minimum} and ${maximum}.`,
      400,
      "invalid_setting",
    );
  }
  return parsed;
}

function getVideoStreams(info: MediaInfo): MediaStreamInfo[] {
  return info.streams.filter((stream) => stream.codec_type === "video");
}

function getAudioStreams(info: MediaInfo): MediaStreamInfo[] {
  return info.streams.filter((stream) => stream.codec_type === "audio");
}

function addVideoCodec(args: string[], outputFormat: string, crf: number): void {
  if (outputFormat === "webm") {
    args.push(
      "-c:v",
      "libvpx-vp9",
      "-crf",
      String(crf),
      "-b:v",
      "0",
      "-deadline",
      "good",
      "-cpu-used",
      "5",
      "-fps_mode",
      "vfr",
    );
    return;
  }

  args.push(
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-threads",
    "2",
    "-crf",
    String(crf),
    "-pix_fmt",
    "yuv420p",
    "-fps_mode",
    "vfr",
  );
}

function addAudioCodec(args: string[], outputFormat: string, bitrate = 128): void {
  switch (outputFormat) {
    case "mp3":
      args.push("-c:a", "libmp3lame", "-b:a", `${bitrate}k`);
      break;
    case "wav":
      args.push("-c:a", "pcm_s16le");
      break;
    case "aac":
    case "m4a":
    case "mp4":
    case "mov":
    case "mkv":
    case "avi":
    case "flv":
    case "m4v":
      args.push("-c:a", "aac", "-b:a", `${bitrate}k`);
      break;
    case "webm":
      args.push("-c:a", "libopus", "-b:a", `${Math.min(bitrate, 192)}k`);
      break;
    case "ogg":
      args.push("-c:a", "libvorbis", "-b:a", `${bitrate}k`);
      break;
    case "opus":
      args.push("-c:a", "libopus", "-b:a", `${Math.min(bitrate, 192)}k`);
      break;
    case "flac":
      args.push("-c:a", "flac");
      break;
  }
}

function addContainerOptions(args: string[], outputFormat: string): void {
  if (outputFormat === "mp4" || outputFormat === "m4v" || outputFormat === "mov") {
    args.push("-movflags", "+faststart");
  }
}

function buildFfmpegArgs(
  operation: string,
  outputFormat: string,
  fields: Map<string, string>,
  info: MediaInfo,
  inputPath: string,
  outputPath: string,
): string[] {
  const videoStreams = getVideoStreams(info);
  const audioStreams = getAudioStreams(info);
  const hasVideo = videoStreams.length > 0;
  const hasAudio = audioStreams.length > 0;
  const inputDuration = Number(info.format.duration);
  const args = ["-hide_banner", "-nostdin", "-y", "-i", inputPath];
  const setVideoOutput = (crf: number) => {
    addVideoCodec(args, outputFormat, crf);
    if (hasAudio) addAudioCodec(args, outputFormat, audioBitrate());
  };
  const quality = (min: number, max: number, fallback: number) =>
    fields.has("crf")
      ? parseIntegerSetting(fields.get("crf")!, "CRF", min, max)
      : fallback;
  const audioBitrate = () =>
    fields.has("bitrate")
      ? parseIntegerSetting(fields.get("bitrate")!, "Audio bitrate", 32, 320)
      : 128;

  if (VIDEO_OPERATIONS.has(operation) && !hasVideo) {
    throw new MediaProcessingError(
      "This operation requires a video stream, but none was found.",
      422,
      "missing_video_stream",
    );
  }
  if (AUDIO_OPERATIONS.has(operation) && !hasAudio) {
    throw new MediaProcessingError(
      "This operation requires an audio stream, but none was found.",
      422,
      "missing_audio_stream",
    );
  }

  switch (operation) {
    case "video-compress":
    case "compress":
      args.push("-map", "0:v:0", "-map", "0:a?");
      setVideoOutput(quality(18, 36, 28));
      break;
    case "video-resize":
    case "resize": {
      const resolution = fields.get("resolution") || "720p";
      const height = RESOLUTION_HEIGHTS[resolution];
      if (!height) {
        throw new MediaProcessingError(
          "Choose a supported resolution: 360p, 480p, 720p, or 1080p.",
          400,
          "invalid_resolution",
        );
      }
      args.push(
        "-map",
        "0:v:0",
        "-map",
        "0:a?",
        "-vf",
        `scale=w='min(iw,if(gte(iw,ih),${height}*16/9,${height}))':h='min(ih,if(gte(iw,ih),${height},${height}*16/9))':force_original_aspect_ratio=decrease:force_divisible_by=2`,
      );
      setVideoOutput(23);
      break;
    }
    case "video-mute":
    case "mute":
      args.push("-map", "0:v:0");
      addVideoCodec(args, outputFormat, 23);
      break;
    case "video-to-gif": {
      const fps = parseIntegerSetting(fields.get("fps") || "12", "FPS", 1, 30);
      args.push(
        "-map",
        "0:v:0",
        "-vf",
        `fps=${fps},scale=480:-2:flags=lanczos`,
        "-an",
      );
      break;
    }
    case "video-thumbnail":
    case "thumbnail": {
      const start = parseTimestamp(fields.get("startTime") || "0", "Start");
      if (Number.isFinite(inputDuration) && start >= inputDuration) {
        throw new MediaProcessingError(
          "Thumbnail time must be earlier than the end of the video.",
          400,
          "timestamp_out_of_range",
        );
      }
      args.push("-ss", String(start), "-map", "0:v:0", "-frames:v", "1");
      if (outputFormat === "jpg") args.push("-q:v", "2");
      break;
    }
    case "audio-compress": {
      const bitrate = audioBitrate();
      args.push("-map", "0:a:0");
      addAudioCodec(args, outputFormat, bitrate);
      break;
    }
    case "audio-volume": {
      const volume = Number(fields.get("volumeChange") || "3");
      if (!Number.isFinite(volume) || volume < -60 || volume > 20) {
        throw new MediaProcessingError(
          "Volume adjustment must be between -60 and 20 dB.",
          400,
          "invalid_volume",
        );
      }
      args.push("-map", "0:a:0", "-af", `volume=${volume}dB`);
      addAudioCodec(args, outputFormat);
      break;
    }
    case "audio-fade": {
      const fadeIn = parseTimestamp(fields.get("fadeIn") || "0", "Fade-in");
      const fadeOut = parseTimestamp(fields.get("fadeOut") || "0", "Fade-out");
      if (
        (fadeIn > 0 && (!Number.isFinite(inputDuration) || fadeIn > inputDuration)) ||
        (fadeOut > 0 && (!Number.isFinite(inputDuration) || fadeOut > inputDuration))
      ) {
        throw new MediaProcessingError(
          "Fade durations must not exceed the audio length.",
          400,
          "invalid_fade",
        );
      }
      const filters: string[] = [];
      if (fadeIn > 0) filters.push(`afade=t=in:st=0:d=${fadeIn}`);
      if (fadeOut > 0) {
        filters.push(`afade=t=out:st=${inputDuration - fadeOut}:d=${fadeOut}`);
      }
      args.push("-map", "0:a:0");
      if (filters.length > 0) args.push("-af", filters.join(","));
      addAudioCodec(args, outputFormat);
      break;
    }
    case "audio-to-wav":
      args.push("-map", "0:a:0", "-c:a", "pcm_s16le");
      break;
    case "extract-audio":
    case "video-extract-audio":
    case "mp4-to-mp3":
      args.push("-map", "0:a:0", "-vn");
      addAudioCodec(args, outputFormat, outputFormat === "mp3" ? 192 : 128);
      break;
    case "audio-trim":
    case "video-trim":
    case "trim": {
      const start = parseTimestamp(fields.get("startTime") || "0", "Start");
      const endValue = fields.get("endTime") || "";
      const end = endValue ? parseTimestamp(endValue, "End") : inputDuration;
      if (start >= end || (Number.isFinite(inputDuration) && start >= inputDuration)) {
        throw new MediaProcessingError(
          "End time must be later than start time and within the media duration.",
          400,
          "invalid_trim_range",
        );
      }
      args.push("-ss", String(start));
      if (Number.isFinite(end)) args.push("-to", String(end));
      if (operation === "audio-trim" || (!hasVideo && hasAudio)) {
        args.push("-map", "0:a:0");
        addAudioCodec(args, outputFormat);
      } else {
        args.push("-map", "0:v:0", "-map", "0:a?");
        setVideoOutput(23);
      }
      break;
    }
    case "audio-convert":
      args.push("-map", "0:a:0");
      addAudioCodec(args, outputFormat);
      break;
    case "video-convert":
    case "convert":
      if (outputFormat === "jpg" || outputFormat === "png" || outputFormat === "gif") {
        if (outputFormat === "gif") {
          args.push("-map", "0:v:0", "-vf", "fps=10,scale=480:-2:flags=lanczos", "-an");
        } else {
          args.push("-map", "0:v:0", "-frames:v", "1");
          if (outputFormat === "jpg") args.push("-q:v", "2");
        }
      } else if (MIME_MAP[outputFormat]?.startsWith("audio/")) {
        if (!hasAudio) {
          throw new MediaProcessingError(
            "This output format requires an audio stream.",
            422,
            "missing_audio_stream",
          );
        }
        args.push("-map", "0:a:0");
        addAudioCodec(args, outputFormat);
      } else {
        if (!hasVideo && !hasAudio) {
          throw new MediaProcessingError(
            "The input does not contain a convertible media stream.",
            422,
            "missing_media_stream",
          );
        }
        if (hasVideo) args.push("-map", "0:v:0");
        if (hasAudio) args.push("-map", "0:a?");
        if (hasVideo) addVideoCodec(args, outputFormat, 23);
        if (hasAudio) addAudioCodec(args, outputFormat);
      }
      break;
    default:
      throw new MediaProcessingError("Unsupported media operation.", 400, "invalid_operation");
  }

  addContainerOptions(args, outputFormat);
  args.push(outputPath);
  return args;
}

async function receiveUpload(
  request: NextRequest,
  workDir: string,
  signal: AbortSignal,
): Promise<{ inputPath: string; fields: Map<string, string>; originalName: string }> {
  const contentLength = Number(request.headers.get("content-length"));
  if (
    Number.isFinite(contentLength) &&
    contentLength > MAX_FILE_SIZE_BYTES + FORM_OVERHEAD_LIMIT
  ) {
    throw new MediaProcessingError(
      `File size exceeds the maximum allowed limit of ${MAX_FILE_SIZE_MB} MB.`,
      413,
      "upload_too_large",
    );
  }
  if (!request.body) {
    throw new MediaProcessingError("No file was provided.", 400, "missing_file");
  }

  let parser;
  try {
    parser = Busboy({
      headers: Object.fromEntries(request.headers.entries()),
      limits: {
        fileSize: MAX_FILE_SIZE_BYTES,
        files: 1,
        fields: 16,
        fieldNameSize: 64,
        fieldSize: 1024,
        parts: 17,
      },
    });
  } catch {
    throw new MediaProcessingError(
      "Upload must use a valid multipart form.",
      400,
      "invalid_multipart",
    );
  }

  const fields = new Map<string, string>();
  const writeTasks: Promise<void>[] = [];
  let fileCount = 0;
  let uploadTooLarge = false;
  let parseFailure: Error | undefined;
  let inputPath: string | undefined;
  let originalName = "";

  parser.on("field", (name, value, info) => {
    if (info.valueTruncated || info.nameTruncated) {
      parseFailure ??= new Error("Form field exceeds the permitted length.");
      return;
    }
    fields.set(name, value);
  });
  parser.on("file", (fieldName, file, info) => {
    fileCount += 1;
    if (fieldName !== "file" || fileCount !== 1 || !info.filename) {
      parseFailure ??= new Error("Exactly one file field named 'file' is required.");
      file.resume();
      return;
    }

    originalName = info.filename.replace(/\\/g, "/").split("/").pop() || "";
    const extension = path.extname(originalName).slice(1).toLowerCase();
    if (!INPUT_FORMATS[extension]) {
      parseFailure ??= new Error("Unsupported input file format.");
      file.resume();
      return;
    }

    inputPath = path.join(workDir, `input.${extension}`);
    file.once("limit", () => {
      uploadTooLarge = true;
    });
    writeTasks.push(
      pipeline(file, createWriteStream(inputPath, { flags: "wx" })).catch((error: unknown) => {
        parseFailure ??= error instanceof Error ? error : new Error("Upload could not be saved.");
      }),
    );
  });
  parser.on("filesLimit", () => {
    parseFailure ??= new Error("Exactly one input file is supported.");
  });
  parser.on("fieldsLimit", () => {
    parseFailure ??= new Error("Too many form fields were supplied.");
  });
  parser.on("partsLimit", () => {
    parseFailure ??= new Error("Too many multipart fields were supplied.");
  });

  const source = Readable.fromWeb(
    request.body as import("node:stream/web").ReadableStream<Uint8Array>,
  );
  const parseTask = new Promise<void>((resolve, reject) => {
    parser.once("close", resolve);
    parser.once("error", reject);
    source.once("error", reject);
    source.pipe(parser);
  });

  try {
    await parseTask;
  } catch {
    throw new MediaProcessingError(
      "The upload was incomplete or not a valid multipart request.",
      400,
      "invalid_upload",
    );
  } finally {
    await Promise.all(writeTasks);
  }

  if (signal.aborted) {
    throw new MediaProcessingError("Processing was cancelled.", 499, "cancelled");
  }
  if (uploadTooLarge) {
    throw new MediaProcessingError(
      `File size exceeds the maximum allowed limit of ${MAX_FILE_SIZE_MB} MB.`,
      413,
      "upload_too_large",
    );
  }
  if (parseFailure) {
    const unsupported = parseFailure.message === "Unsupported input file format.";
    throw new MediaProcessingError(
      parseFailure.message,
      unsupported ? 415 : 400,
      unsupported ? "unsupported_input" : "invalid_upload",
    );
  }
  if (!inputPath) {
    throw new MediaProcessingError("No file was provided.", 400, "missing_file");
  }

  const fileStat = await stat(inputPath);
  if (fileStat.size === 0) {
    throw new MediaProcessingError("The uploaded file is empty.", 400, "empty_upload");
  }
  return { inputPath, fields, originalName };
}

function getFailureDetails(error: unknown): {
  status: number;
  category: string;
  message: string;
  exitCode: number | null;
  diagnostics: string;
} {
  if (error instanceof MediaProcessingError) {
    return {
      status: error.status,
      category: error.category,
      message: error.message,
      exitCode: error.exitCode ?? null,
      diagnostics: tail(error.diagnostics, STDERR_LIMIT),
    };
  }
  return {
    status: 500,
    category: "internal",
    message: "Media processing failed unexpectedly. Please try again.",
    exitCode: null,
    diagnostics: error instanceof Error ? tail(error.message, STDERR_LIMIT) : "",
  };
}

export async function POST(request: NextRequest) {
  const rateLimitResponse = checkRateLimit(request);
  if (rateLimitResponse) return rateLimitResponse;

  const jobId = uuidv4();
  const startedAt = Date.now();
  let operation = "convert";
  let inputBytes = 0;
  let inputFormat = "unknown";
  let outputFormat = "unknown";
  let outputBytes = 0;
  let ffmpegAvailable = false;
  let ffmpegExitCode: number | null = null;
  let ffmpegDurationMs: number | null = null;
  let workDir: string | undefined;
  let retainWorkDirForResponse = false;
  let reservedProcess = false;

  if (activeProcesses >= ACTIVE_PROCESS_LIMIT) {
    void request.body?.cancel().catch(() => undefined);
    return NextResponse.json(
      { error: "The media processor is busy. Please retry in a few moments." },
      { status: 503, headers: { "Retry-After": "10" } },
    );
  }
  activeProcesses += 1;
  reservedProcess = true;

  try {
    workDir = await mkdtemp(path.join(os.tmpdir(), `filekit-media-${jobId}-`));
    const upload = await receiveUpload(request, workDir, request.signal);
    inputBytes = (await stat(upload.inputPath)).size;

    operation = upload.fields.get("operation") || "convert";
    outputFormat = (upload.fields.get("outputFormat") || "mp4").toLowerCase();
    if (!KNOWN_OPERATIONS.has(operation)) {
      throw new MediaProcessingError("Unsupported media operation.", 400, "invalid_operation");
    }
    if (!MIME_MAP[outputFormat]) {
      throw new MediaProcessingError("Unsupported output format.", 400, "invalid_output_format");
    }

    const extension = path.extname(upload.originalName).slice(1).toLowerCase();
    const inputInfo = await probeMedia(upload.inputPath, request.signal);
    inputFormat = inputInfo.format.format_name ?? "unknown";
    const detectedFormats = inputFormat.split(",");
    if (!INPUT_FORMATS[extension].some((format) => detectedFormats.includes(format))) {
      throw new MediaProcessingError(
        "The uploaded file contents do not match a supported media format.",
        422,
        "format_mismatch",
      );
    }

    const outputAliases = OUTPUT_FORMATS[outputFormat];
    if (!outputAliases) {
      throw new MediaProcessingError("Unsupported output format.", 400, "invalid_output_format");
    }
    if (
      (operation === "video-compress" || operation === "compress" ||
        operation === "video-resize" || operation === "resize") &&
      !["mp4", "webm"].includes(outputFormat)
    ) {
      throw new MediaProcessingError(
        "Video compression and resizing support MP4 or WebM output.",
        400,
        "invalid_output_format",
      );
    }
    if (
      (operation === "video-thumbnail" || operation === "thumbnail") &&
      !["jpg", "png"].includes(outputFormat)
    ) {
      throw new MediaProcessingError(
        "Video thumbnails can be saved as JPG or PNG.",
        400,
        "invalid_output_format",
      );
    }
    if (
      ["video-trim", "video-mute", "mute"].includes(operation) &&
      !["mp4", "webm"].includes(outputFormat)
    ) {
      throw new MediaProcessingError(
        "This video operation supports MP4 or WebM output.",
        400,
        "invalid_output_format",
      );
    }
    if (operation === "audio-to-wav" && outputFormat !== "wav") {
      throw new MediaProcessingError(
        "Audio-to-WAV requires WAV output.",
        400,
        "invalid_output_format",
      );
    }
    if (operation === "mp4-to-mp3" && outputFormat !== "mp3") {
      throw new MediaProcessingError(
        "MP4-to-MP3 requires MP3 output.",
        400,
        "invalid_output_format",
      );
    }
    if (operation === "audio-compress" && !["mp3", "aac", "ogg"].includes(outputFormat)) {
      throw new MediaProcessingError(
        "Audio compression supports MP3, AAC, or OGG output.",
        400,
        "invalid_output_format",
      );
    }
    if (
      ["audio-volume", "audio-fade"].includes(operation) &&
      !["mp3", "wav"].includes(outputFormat)
    ) {
      throw new MediaProcessingError(
        "This audio operation supports MP3 or WAV output.",
        400,
        "invalid_output_format",
      );
    }
    if (operation === "video-to-gif" && outputFormat !== "gif") {
      throw new MediaProcessingError(
        "Video-to-GIF requires GIF output.",
        400,
        "invalid_output_format",
      );
    }
    if (
      AUDIO_OPERATIONS.has(operation) &&
      !["audio/"].some((prefix) => MIME_MAP[outputFormat].startsWith(prefix))
    ) {
      throw new MediaProcessingError(
        "Choose a supported audio output format.",
        400,
        "invalid_output_format",
      );
    }

    const outputFilename = `output.${outputFormat}`;
    const outputPath = path.join(workDir, outputFilename);
    const args = buildFfmpegArgs(
      operation,
      outputFormat,
      upload.fields,
      inputInfo,
      upload.inputPath,
      outputPath,
    );

    console.info(
      JSON.stringify({
        event: "media.job.started",
        jobId,
        operation,
        inputBytes,
        inputFormat,
        outputFormat,
        ffmpegPath: getFfmpegPath(),
        ffmpegAvailable: null,
      }),
    );

    const ffmpegStartedAt = Date.now();
    let ffmpegResult: CommandResult;
    try {
      ffmpegResult = await runProcess(getFfmpegPath(), args, {
        timeoutMs: readPositiveInteger(
          process.env.MEDIA_PROCESS_TIMEOUT_MS,
          DEFAULT_TIMEOUT_MS,
          240_000,
        ),
        signal: request.signal,
        stdoutLimit: 1024,
        onSpawn: () => {
          ffmpegAvailable = true;
        },
      });
    } finally {
      ffmpegDurationMs = Date.now() - ffmpegStartedAt;
    }
    ffmpegExitCode = ffmpegResult.exitCode;

    const outputStat = await stat(outputPath).catch(() => null);
    if (!outputStat || outputStat.size === 0) {
      throw new MediaProcessingError(
        "FFmpeg did not produce a valid output file.",
        500,
        "missing_output",
        ffmpegExitCode,
        ffmpegResult.stderr,
      );
    }
    outputBytes = outputStat.size;

    const outputInfo = await probeMedia(outputPath, request.signal);
    const actualOutputFormats = outputInfo.format.format_name?.split(",") ?? [];
    if (!outputAliases.some((format) => actualOutputFormats.includes(format))) {
      throw new MediaProcessingError(
        "The generated file does not match the requested output format.",
        500,
        "output_format_mismatch",
        ffmpegExitCode,
      );
    }
    if (VIDEO_OPERATIONS.has(operation) && getVideoStreams(outputInfo).length === 0) {
      throw new MediaProcessingError(
        "The generated output does not contain a playable video stream.",
        500,
        "output_video_missing",
        ffmpegExitCode,
      );
    }
    if (AUDIO_OPERATIONS.has(operation) && getAudioStreams(outputInfo).length === 0) {
      throw new MediaProcessingError(
        "The generated output does not contain a playable audio stream.",
        500,
        "output_audio_missing",
        ffmpegExitCode,
      );
    }
    if (
      AUDIO_PRESERVING_VIDEO_OPERATIONS.has(operation) &&
      MIME_MAP[outputFormat].startsWith("video/") &&
      getAudioStreams(inputInfo).length > 0 &&
      getAudioStreams(outputInfo).length === 0
    ) {
      throw new MediaProcessingError(
        "The generated video is missing its original audio stream.",
        500,
        "output_audio_missing",
        ffmpegExitCode,
      );
    }

    if (operation === "video-resize" || operation === "resize") {
      const inputVideo = getVideoStreams(inputInfo)[0];
      const outputVideo = getVideoStreams(outputInfo)[0];
      const targetHeight = RESOLUTION_HEIGHTS[upload.fields.get("resolution") || "720p"];
      const landscape = (inputVideo.width || 0) >= (inputVideo.height || 0);
      const maxWidth = landscape ? (targetHeight * 16) / 9 : targetHeight;
      const maxHeight = landscape ? targetHeight : (targetHeight * 16) / 9;
      if (
        !outputVideo?.width ||
        !outputVideo.height ||
        outputVideo.width > maxWidth + 2 ||
        outputVideo.height > maxHeight + 2 ||
        outputVideo.width > (inputVideo.width || 0) ||
        outputVideo.height > (inputVideo.height || 0)
      ) {
        throw new MediaProcessingError(
          "The generated video dimensions do not match the selected resolution.",
          500,
          "output_dimensions_invalid",
          ffmpegExitCode,
        );
      }
    }

    console.info(
      JSON.stringify({
        event: "media.job.completed",
        jobId,
        operation,
        inputBytes,
        inputFormat,
        ffmpegPath: getFfmpegPath(),
        ffmpegAvailable,
        durationMs: Date.now() - startedAt,
        ffmpegDurationMs,
        ffmpegExitCode,
        stderr: tail(ffmpegResult.stderr, STDERR_LIMIT),
        outputFormat,
        outputBytes,
        outputDimensions: getVideoStreams(outputInfo)[0]
          ? {
              width: getVideoStreams(outputInfo)[0].width,
              height: getVideoStreams(outputInfo)[0].height,
            }
          : undefined,
      }),
    );

    const safeBaseName =
      path
        .basename(upload.originalName, path.extname(upload.originalName))
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .slice(0, 100) || "file";
    const downloadName = `${safeBaseName}_processed.${outputFormat}`;
    const outputStream = createReadStream(outputPath);
    outputStream.once("close", () => {
      if (workDir) void rm(workDir, { recursive: true, force: true });
    });
    retainWorkDirForResponse = true;

    return new NextResponse(
      Readable.toWeb(outputStream) as ReadableStream<Uint8Array>,
      {
        status: 200,
        headers: {
          "Content-Type": MIME_MAP[outputFormat],
          "Content-Disposition": `attachment; filename="${downloadName}"`,
          "Content-Length": String(outputBytes),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  } catch (error: unknown) {
    const failure = getFailureDetails(error);
    console.error(
      JSON.stringify({
        event: "media.job.failed",
        jobId,
        operation,
        inputBytes,
        inputFormat,
        ffmpegPath: getFfmpegPath(),
        ffmpegAvailable,
        durationMs: Date.now() - startedAt,
        ffmpegDurationMs,
        ffmpegExitCode: failure.exitCode ?? ffmpegExitCode,
        stderr: failure.diagnostics,
        outputFormat,
        outputBytes,
        failureCategory: failure.category,
      }),
    );
    return NextResponse.json(
      { error: failure.message },
      { status: failure.status },
    );
  } finally {
    if (reservedProcess) activeProcesses -= 1;
    if (workDir && !retainWorkDirForResponse) {
      await rm(workDir, { recursive: true, force: true });
    }
  }
}
