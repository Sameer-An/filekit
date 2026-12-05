import { spawn } from "node:child_process";
import { NextRequest, NextResponse } from "next/server";
import { getFfmpegPath, getFfprobePath, getQpdfPath } from "@/lib/media-binaries";
import { AVAILABLE_TOOL_COUNT } from "@/lib/tools-registry";
import { checkRateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface BinaryStatus {
  available: boolean;
  version?: string;
}

function getBinaryStatus(binary: string, args: string[]): Promise<BinaryStatus> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(binary, args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resolve({ available: false });
      return;
    }

    let output = "";
    let settled = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      if (!settled) {
        settled = true;
        resolve({ available: false });
      }
    }, 4_000);
    timer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      if (output.length < 512) output += chunk.toString("utf8").slice(0, 512 - output.length);
    });
    child.once("error", () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ available: false });
      }
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        const version = output.split(/\r?\n/, 1)[0]?.trim();
        resolve(code === 0 ? { available: true, version } : { available: false });
      }
    });
  });
}

export async function GET(req: NextRequest) {
  const rateLimitResponse = checkRateLimit(req, { capacity: 60, windowMs: 60_000 });
  if (rateLimitResponse) return rateLimitResponse;

  const [ffmpeg, ffprobe, qpdf] = await Promise.all([
    getBinaryStatus(getFfmpegPath(), ["-version"]),
    getBinaryStatus(getFfprobePath(), ["-version"]),
    getBinaryStatus(getQpdfPath(), ["--version"]),
  ]);
  const ok = ffmpeg.available && ffprobe.available;

  if (!ok) {
    console.error(
      JSON.stringify({
        event: "health.media_binaries_missing",
        ffmpegAvailable: ffmpeg.available,
        ffprobeAvailable: ffprobe.available,
      }),
    );
  }

  return NextResponse.json(
    {
      ok,
      tools: AVAILABLE_TOOL_COUNT,
      ffmpeg,
      ffprobe,
      qpdf,
    },
    { status: ok ? 200 : 503 },
  );
}
