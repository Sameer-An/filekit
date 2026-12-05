import path from "path";
import os from "os";
import { getFfmpegPath, getFfprobePath } from "./media-binaries";

const configuredMaxUploadSize = Number(process.env.MAX_UPLOAD_SIZE_MB);
export const MAX_FILE_SIZE_MB =
  Number.isInteger(configuredMaxUploadSize) && configuredMaxUploadSize > 0
    ? Math.min(configuredMaxUploadSize, 200)
    : 200;
export const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;

export const FFMPEG_PATH = getFfmpegPath();
export const FFPROBE_PATH = getFfprobePath();
export { getFfmpegPath, getFfprobePath };
export const UPLOAD_DIR =
  process.env.UPLOAD_DIR || path.join(os.tmpdir(), "FileKit-uploads");
export const OUTPUT_DIR =
  process.env.OUTPUT_DIR || path.join(os.tmpdir(), "FileKit-outputs");
export const JOB_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

export const SUPPORTED_IMAGE_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/bmp",
  "image/avif",
];
export const SUPPORTED_AUDIO_TYPES = [
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/aac",
  "audio/flac",
  "audio/mp4",
  "audio/opus",
];
export const SUPPORTED_VIDEO_TYPES = [
  "video/mp4",
  "video/webm",
  "video/x-matroska",
  "video/x-msvideo",
  "video/quicktime",
];

export const APP_NAME = "FileKit";
export const APP_TAGLINE = "Every File. Every Format. One Simple Workspace.";
export const APP_DESCRIPTION =
  "Convert, edit, compress, enhance, and organize your files in one place. Free core tools, no account required.";
