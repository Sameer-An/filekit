import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const windowsFfmpeg =
  'C:\\FFMPEG\\ffmpeg-2025-08-11-git-3542260376-full_build\\bin\\ffmpeg.exe';
const windowsFfprobe =
  'C:\\FFMPEG\\ffmpeg-2025-08-11-git-3542260376-full_build\\bin\\ffprobe.exe';

function findBinary(envName, windowsPath, command) {
  const candidates = [process.env[envName], windowsPath, command].filter(Boolean);
  return candidates.find((candidate) => {
    try {
      return spawnSync(candidate, ['-version'], { stdio: 'ignore' }).status === 0;
    } catch {
      return false;
    }
  });
}

function runFfmpeg(binary, args) {
  execFileSync(binary, args, { stdio: 'ignore', timeout: 60_000 });
}

function getMediaInfo(ffprobe, filePath) {
  return JSON.parse(
    execFileSync(
      ffprobe,
      ['-v', 'error', '-show_entries', 'format=format_name,duration:stream=codec_type,codec_name,width,height', '-of', 'json', filePath],
      { encoding: 'utf8', timeout: 10_000 },
    ),
  );
}

function startServer() {
  const child = spawn(process.execPath, [path.join(root, 'tests', 'media-test-server.mjs')], {
    cwd: root,
    env: process.env,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Next.js media test server did not start in time.'));
    }, 60_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('message', (message) => {
      if (message?.type === 'ready') {
        clearTimeout(timer);
        resolve({ child, port: message.port });
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`Next.js media test server exited during startup (${code}).`));
    });
  });
}

async function closeServer(child) {
  if (child.exitCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await Promise.race([
    exited,
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 5_000);
      timer.unref();
    }),
  ]);
}

function setServerEnvironment(child, name, value) {
  const id = `${name}-${Date.now()}-${Math.random()}`;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.off('message', onMessage);
      reject(new Error(`Could not update test server environment variable ${name}.`));
    }, 5_000);
    const onMessage = (message) => {
      if (message?.type !== 'environment-set' || message.id !== id) return;
      clearTimeout(timeout);
      child.off('message', onMessage);
      resolve();
    };
    child.on('message', onMessage);
    child.send({ type: 'environment', name, value, id }, (error) => {
      if (error) {
        clearTimeout(timeout);
        child.off('message', onMessage);
        reject(error);
      }
    });
  });
}

test('media processing API validates and produces playable video outputs', { timeout: 600_000 }, async (t) => {
  const ffmpeg = findBinary('FFMPEG_PATH', windowsFfmpeg, 'ffmpeg');
  const ffprobe = findBinary('FFPROBE_PATH', windowsFfprobe, 'ffprobe');
  if (!ffmpeg || !ffprobe) {
    t.skip('FFmpeg and FFprobe are required for media integration tests.');
    return;
  }
  if (!existsSync(path.join(root, '.next', 'BUILD_ID'))) {
    t.skip('Run npm run build before the production-server media integration tests.');
    return;
  }

  const previousEnvironment = {
    FFMPEG_PATH: process.env.FFMPEG_PATH,
    FFPROBE_PATH: process.env.FFPROBE_PATH,
    MEDIA_PROCESSING_CONCURRENCY: process.env.MEDIA_PROCESSING_CONCURRENCY,
    MAX_UPLOAD_SIZE_MB: process.env.MAX_UPLOAD_SIZE_MB,
  };
  process.env.FFMPEG_PATH = ffmpeg;
  process.env.FFPROBE_PATH = ffprobe;
  process.env.MEDIA_PROCESSING_CONCURRENCY = '1';
  process.env.MAX_UPLOAD_SIZE_MB = '8';

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'filekit-media-test-'));
  let server;

  try {
    const landscape = path.join(workDir, 'landscape.mp4');
    const portrait = path.join(workDir, 'portrait.mp4');
    const silent = path.join(workDir, 'silent.mp4');
    const webmInput = path.join(workDir, 'input.webm');
    runFfmpeg(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=15',
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100', '-t', '1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', landscape,
    ]);
    runFfmpeg(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=12',
      '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=44100', '-t', '1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', portrait,
    ]);
    runFfmpeg(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=12',
      '-t', '1', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', silent,
    ]);
    runFfmpeg(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '1',
      '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-crf', '40', '-b:v', '0',
      '-c:a', 'libopus', '-shortest', webmInput,
    ]);

    const serverInfo = await startServer();
    server = serverInfo.child;
    const port = serverInfo.port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const serverEnvironment = {
      FFMPEG_PATH: ffmpeg,
      FFPROBE_PATH: ffprobe,
      MEDIA_PROCESS_TIMEOUT_MS: process.env.MEDIA_PROCESS_TIMEOUT_MS,
    };
    let requestNumber = 0;

    async function processFile(filePath, operation, outputFormat, fields = {}) {
      const form = new FormData();
      form.append('file', new Blob([await readFile(filePath)]), path.basename(filePath));
      form.append('operation', operation);
      form.append('outputFormat', outputFormat);
      for (const [name, value] of Object.entries(fields)) form.append(name, String(value));
      const response = await fetch(`${baseUrl}/api/media/process`, {
        method: 'POST',
        body: form,
        headers: { 'x-forwarded-for': `192.0.2.${++requestNumber}` },
      });
      return { response, bytes: Buffer.from(await response.arrayBuffer()) };
    }

    async function assertPlayable(result, expectedFormat) {
      assert.equal(result.response.status, 200, result.bytes.toString().slice(0, 500));
      assert.ok(result.bytes.length > 0);
      assert.equal(result.response.headers.get('content-type'), expectedFormat);
      const filename = path.join(workDir, `result-${requestNumber}-${Date.now()}.${expectedFormat.split('/')[1]}`);
      await writeFile(filename, result.bytes);
      const info = getMediaInfo(ffprobe, filename);
      assert.ok(info.format.format_name, 'output must be recognized by FFprobe');
      return info;
    }

    await t.test('health check verifies both media executables', async () => {
      const response = await fetch(`${baseUrl}/api/health`);
      const health = await response.json();
      assert.equal(response.status, 200);
      assert.equal(health.ffmpeg.available, true);
      assert.equal(health.ffprobe.available, true);
    });

    await t.test('compresses playable MP4 with audio', async () => {
      const result = await processFile(landscape, 'video-compress', 'mp4', { crf: 25 });
      const info = await assertPlayable(result, 'video/mp4');
      assert.ok(info.streams.some((stream) => stream.codec_type === 'video' && stream.codec_name === 'h264'));
      assert.ok(info.streams.some((stream) => stream.codec_type === 'audio' && stream.codec_name === 'aac'));
    });

    await t.test('compresses playable WebM with audio', async () => {
      const result = await processFile(webmInput, 'video-compress', 'webm', { crf: 32 });
      const info = await assertPlayable(result, 'video/webm');
      assert.ok(info.streams.some((stream) => stream.codec_type === 'video' && stream.codec_name === 'vp9'));
      assert.ok(info.streams.some((stream) => stream.codec_type === 'audio'));
    });

    for (const [preset, expectedWidth, expectedHeight] of [
      ['720p', 1280, 720],
      ['1080p', 1920, 1080],
      ['480p', 852, 480],
      ['360p', 640, 360],
    ]) {
      await t.test(`resizes landscape video to ${preset} without losing audio`, async () => {
        const result = await processFile(landscape, 'video-resize', 'mp4', { resolution: preset });
        const info = await assertPlayable(result, 'video/mp4');
        const video = info.streams.find((stream) => stream.codec_type === 'video');
        assert.ok(video);
        assert.equal(video.width, expectedWidth);
        assert.equal(video.height, expectedHeight);
        assert.ok(info.streams.some((stream) => stream.codec_type === 'audio'));
      });
    }

    await t.test('resizes portrait video without changing orientation or aspect ratio', async () => {
      const result = await processFile(portrait, 'video-resize', 'webm', { resolution: '480p' });
      const info = await assertPlayable(result, 'video/webm');
      const video = info.streams.find((stream) => stream.codec_type === 'video');
      assert.ok(video);
      assert.ok(video.height > video.width);
      assert.ok(video.width <= 480);
      assert.ok(video.height <= 854);
      assert.ok(Math.abs(video.width / video.height - 720 / 1280) < 0.01);
      assert.ok(info.streams.some((stream) => stream.codec_type === 'audio'));
    });

    await t.test('compresses video without an audio stream', async () => {
      const result = await processFile(silent, 'video-compress', 'mp4');
      const info = await assertPlayable(result, 'video/mp4');
      assert.ok(info.streams.some((stream) => stream.codec_type === 'video'));
      assert.ok(!info.streams.some((stream) => stream.codec_type === 'audio'));
    });

    await t.test('rejects empty, corrupt, and unsupported uploads', async () => {
      const empty = path.join(workDir, 'empty.mp4');
      const corrupt = path.join(workDir, 'corrupt.mp4');
      const unsupported = path.join(workDir, 'unsupported.exe');
      await writeFile(empty, Buffer.alloc(0));
      await writeFile(corrupt, Buffer.from('not a video'));
      await writeFile(unsupported, Buffer.from('not media'));

      assert.equal((await processFile(empty, 'video-compress', 'mp4')).response.status, 400);
      assert.equal((await processFile(corrupt, 'video-compress', 'mp4')).response.status, 422);
      assert.equal((await processFile(unsupported, 'video-compress', 'mp4')).response.status, 415);
    });

    await t.test('rejects invalid compression settings', async () => {
      const result = await processFile(landscape, 'video-compress', 'mp4', { crf: 99 });
      assert.equal(result.response.status, 400);
      assert.match(result.bytes.toString(), /CRF/);
      const invalidBitrate = await processFile(landscape, 'video-compress', 'mp4', { bitrate: 500 });
      assert.equal(invalidBitrate.response.status, 400);
      assert.match(invalidBitrate.bytes.toString(), /Audio bitrate/);
    });

    await t.test('rejects oversized uploads at the streaming file-size limit', async () => {
      const oversized = path.join(workDir, 'oversized.mp4');
      await writeFile(oversized, Buffer.alloc(8 * 1024 * 1024 + 1));
      const result = await processFile(oversized, 'video-compress', 'mp4');
      assert.equal(result.response.status, 413);
      assert.match(result.bytes.toString(), /8 MB/);
    });

    await t.test('reports missing FFmpeg and FFprobe executables', async () => {
      const missing = path.join(workDir, 'missing-ffmpeg');
      const withEnvironment = async (name, value, callback) => {
        const previous = serverEnvironment[name];
        await setServerEnvironment(server, name, value ?? null);
        serverEnvironment[name] = value;
        try {
          await callback();
        } finally {
          await setServerEnvironment(server, name, previous ?? null);
          serverEnvironment[name] = previous;
        }
      };
      await withEnvironment('FFMPEG_PATH', missing, async () => {
        assert.equal((await processFile(landscape, 'video-compress', 'mp4')).response.status, 503);
      });
      await withEnvironment('FFPROBE_PATH', missing, async () => {
        assert.equal((await processFile(landscape, 'video-compress', 'mp4')).response.status, 503);
      });
    });

    await t.test('returns gateway timeout for a timed-out FFmpeg process', async () => {
      const previous = serverEnvironment.MEDIA_PROCESS_TIMEOUT_MS;
      await setServerEnvironment(server, 'MEDIA_PROCESS_TIMEOUT_MS', '1');
      serverEnvironment.MEDIA_PROCESS_TIMEOUT_MS = '1';
      try {
        assert.equal((await processFile(landscape, 'video-compress', 'mp4')).response.status, 504);
      } finally {
        await setServerEnvironment(server, 'MEDIA_PROCESS_TIMEOUT_MS', previous ?? null);
        serverEnvironment.MEDIA_PROCESS_TIMEOUT_MS = previous;
      }
    });

    await t.test('returns a processing error for a nonzero FFmpeg exit code', async () => {
      const previous = serverEnvironment.FFMPEG_PATH;
      await setServerEnvironment(server, 'FFMPEG_PATH', process.execPath);
      serverEnvironment.FFMPEG_PATH = process.execPath;
      try {
        assert.equal((await processFile(landscape, 'video-compress', 'mp4')).response.status, 422);
      } finally {
        await setServerEnvironment(server, 'FFMPEG_PATH', previous);
        serverEnvironment.FFMPEG_PATH = previous;
      }
    });

    await t.test('rejects overlapping FFmpeg requests instead of running unbounded jobs', async () => {
      const [first, second] = await Promise.all([
        processFile(landscape, 'video-compress', 'mp4'),
        processFile(landscape, 'video-compress', 'mp4'),
      ]);
      assert.deepEqual(
        [first.response.status, second.response.status].sort(),
        [200, 503],
      );
    });

    await t.test('removes per-request temporary files after successful downloads', async () => {
      const before = new Set((await readdir(os.tmpdir())).filter((name) => name.startsWith('filekit-media-')));
      const result = await processFile(silent, 'video-compress', 'mp4');
      assert.equal(result.response.status, 200);
      const deadline = Date.now() + 3_000;
      let remaining;
      do {
        remaining = (await readdir(os.tmpdir())).filter(
          (name) => name.startsWith('filekit-media-') && !before.has(name),
        );
        if (remaining.length === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      assert.deepEqual(remaining, []);
    });
  } finally {
    if (server) await closeServer(server);
    await rm(workDir, { recursive: true, force: true });
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
