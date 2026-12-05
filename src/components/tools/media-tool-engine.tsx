'use client';
import React, { useEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { Sparkles, Loader2 } from 'lucide-react';

const PreviewPanel = dynamic(
  () => import('@/components/preview/PreviewPanel').then((m) => m.PreviewPanel),
  { ssr: false }
);
import { ToolDefinition } from '@/lib/tools-registry';
import { FileUploadZone } from '@/components/file-upload-zone';
import { ProcessingPanel } from '@/components/processing-panel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Slider } from '@/components/ui/slider';
import { ProcessingJob, createJob } from '@/lib/job-store';

async function getResponseError(response: Response): Promise<string> {
  const body = await response.text().catch(() => '');
  if (body) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'error' in parsed &&
        typeof parsed.error === 'string'
      ) {
        return parsed.error;
      }
    } catch {
      // Non-JSON gateway errors use the status-specific message below.
    }
  }

  const statusMessages: Record<number, string> = {
    400: 'The request is invalid. Check the selected file and processing options.',
    413: 'This file is too large. The maximum upload size is 200 MB.',
    422: 'This file is invalid, corrupted, or uses an unsupported codec.',
    429: 'Too many requests. Please wait a moment and try again.',
    500: 'The server could not process this file. Please try again.',
    502: 'The server stopped responding during processing. Try a shorter clip or a lower resolution.',
    503: 'The processing service is busy or unavailable. Please retry shortly.',
    504: 'Processing exceeded the server time limit. Try a shorter clip or a lower resolution.',
  };
  return statusMessages[response.status] || `Processing failed (HTTP ${response.status}).`;
}

export function MediaToolEngine({ tool }: { tool: ToolDefinition }) {
  const [files, setFiles] = useState<File[]>([]);
  const [job, setJob] = useState<ProcessingJob | null>(null);
  const isSubmitting = useRef(false);
  const requestController = useRef<AbortController | null>(null);

  useEffect(() => {
    const outputUrl = job?.outputUrl;
    return () => {
      if (outputUrl) URL.revokeObjectURL(outputUrl);
    };
  }, [job?.outputUrl]);

  // Settings
  const [targetFormat, setTargetFormat] = useState<string>(tool.outputFormats[0] || 'mp4');
  const [crf, setCrf] = useState<number>(28);
  const [bitrate, setBitrate] = useState<string>('128');
  const [startTime, setStartTime] = useState<string>('00:00:00');
  const [endTime, setEndTime] = useState<string>('00:00:10');
  const [resolution, setResolution] = useState<string>('720p');
  const [volumeChange, setVolumeChange] = useState<string>('3');
  const [fadeIn, setFadeIn] = useState<string>('2');
  const [fadeOut, setFadeOut] = useState<string>('2');
  const [fps, setFps] = useState<string>('12');

  const isMerge = tool.id === 'audio-merge' || tool.id === 'video-merge';
  const isJobActive = ['preparing', 'uploading', 'processing', 'finalizing'].includes(job?.status || '');

  const handleFiles = (selected: File[]) => {
    if (isSubmitting.current) return;
    setFiles(selected);
    if (selected.length > 0) {
      setJob(createJob(selected[0].name, selected[0].size));
    } else {
      setJob(null);
    }
  };

  const processMedia = async () => {
    if (isSubmitting.current || files.length === 0) return;
    isSubmitting.current = true;
    const controller = new AbortController();
    requestController.current = controller;

    setJob((prev) =>
      prev
        ? { ...prev, status: 'uploading', progress: -1, message: 'Uploading and processing on the server…' }
        : null
    );

    try {
      const formData = new FormData();

      if (isMerge) {
        files.forEach((f) => formData.append('files', f));
        formData.append('mediaType', tool.category === 'video' ? 'video' : 'audio');
        formData.append('outputFormat', targetFormat);

        const res = await fetch('/api/media/merge', {
          method: 'POST',
          body: formData,
          signal: controller.signal,
        });

        if (!res.ok) {
          throw new Error(await getResponseError(res));
        }

        setJob((prev) =>
          prev ? { ...prev, status: 'finalizing', progress: -1, message: 'Preparing the download…' } : null
        );
        const blob = await res.blob();
        if (blob.size === 0) throw new Error('The server returned an empty output file.');
        const url = URL.createObjectURL(blob);
        const outName = `merged_${Date.now()}.${targetFormat}`;

        setJob((prev) =>
          prev
            ? {
                ...prev,
                status: 'ready',
                progress: 100,
                message: 'Merge completed!',
                outputUrl: url,
                outputFilename: outName,
                outputSize: blob.size,
                completedAt: Date.now(),
              }
            : null
        );
      } else {
        // Single file processing
        const file = files[0];
        formData.append('file', file);
        formData.append('operation', tool.id);
        formData.append('outputFormat', targetFormat);
        formData.append('crf', crf.toString());
        formData.append('bitrate', bitrate);
        formData.append('startTime', startTime);
        formData.append('endTime', endTime);
        formData.append('resolution', resolution);
        formData.append('volumeChange', volumeChange);
        formData.append('fadeIn', fadeIn);
        formData.append('fadeOut', fadeOut);
        formData.append('fps', fps);

        const res = await fetch('/api/media/process', {
          method: 'POST',
          body: formData,
          signal: controller.signal,
        });

        if (!res.ok) {
          throw new Error(await getResponseError(res));
        }

        setJob((prev) =>
          prev ? { ...prev, status: 'finalizing', progress: -1, message: 'Preparing the download…' } : null
        );
        const blob = await res.blob();
        if (blob.size === 0) throw new Error('The server returned an empty output file.');
        const url = URL.createObjectURL(blob);
        const base = file.name.replace(/\.[^/.]+$/, '');
        const outName = `${base}_processed.${targetFormat}`;

        setJob((prev) =>
          prev
            ? {
                ...prev,
                status: 'ready',
                progress: 100,
                message: 'Processing complete!',
                outputUrl: url,
                outputFilename: outName,
                outputSize: blob.size,
                completedAt: Date.now(),
              }
            : null
        );
      }
    } catch (err: unknown) {
      const cancelled =
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError');
      const message = cancelled
        ? 'Processing was cancelled.'
        : err instanceof Error
          ? err.message
          : 'Processing failed. Please try again.';
      setJob((prev) =>
        prev
          ? {
              ...prev,
              status: cancelled ? 'cancelled' : 'failed',
              error: cancelled ? undefined : message,
              message: cancelled ? 'Cancelled' : 'Failed',
            }
          : null
      );
    } finally {
      isSubmitting.current = false;
      requestController.current = null;
    }
  };

  const cancelProcessing = () => {
    requestController.current?.abort();
  };

  const reset = () => {
    requestController.current?.abort();
    setFiles([]);
    setJob(null);
  };

  const handleDownload = () => {
    if (job?.outputUrl && job?.outputFilename) {
      const a = document.createElement('a');
      a.href = job.outputUrl;
      a.download = job.outputFilename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
      {/* Left Column: Upload & Controls */}
      <div className="lg:col-span-7 space-y-6">
        <FileUploadZone
        accept={tool.inputFormats}
        multiple={isMerge}
        maxSizeMB={tool.maxFileSizeMB || 200}
        onFilesSelected={handleFiles}
        disabled={isJobActive}
      />

      {files.length > 0 && job?.status !== 'ready' && (
        <div className="p-6 rounded-xl border bg-card space-y-4">
          <h3 className="font-semibold text-sm flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-primary" /> Processing Controls
          </h3>

          {/* Target Format */}
          {tool.outputFormats.length > 1 && (
            <div className="space-y-2 max-w-xs">
              <Label>Output Format</Label>
              <Select value={targetFormat} onValueChange={(v) => setTargetFormat(v)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {tool.outputFormats.map((fmt) => (
                    <SelectItem key={fmt} value={fmt}>
                      {fmt.toUpperCase()}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {/* Video / Audio Trim */}
          {(tool.id === 'video-trim' || tool.id === 'audio-trim' || tool.id === 'video-thumbnail') && (
            <div className="grid grid-cols-2 gap-4 max-w-sm">
              <div className="space-y-1">
                <Label>Start Time (HH:MM:SS)</Label>
                <Input value={startTime} onChange={(e) => setStartTime(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label>End Time (HH:MM:SS)</Label>
                <Input value={endTime} onChange={(e) => setEndTime(e.target.value)} />
              </div>
            </div>
          )}

          {/* Video Compress CRF */}
          {tool.id === 'video-compress' && (
            <div className="space-y-2 max-w-md">
              <div className="flex justify-between text-xs">
                <Label>Compression Level (CRF)</Label>
                <span>{crf} (Higher = Smaller Size)</span>
              </div>
              <Slider min={18} max={36} step={1} value={[crf]} onValueChange={([v]) => setCrf(v)} />
            </div>
          )}

          {tool.id === 'video-to-gif' && (
            <div className="space-y-2 max-w-md">
              <div className="flex justify-between text-xs">
                <Label>Frame Rate</Label>
                <span>{fps} FPS</span>
              </div>
              <Slider min={1} max={30} step={1} value={[Number(fps)]} onValueChange={([v]) => setFps(String(v))} />
            </div>
          )}

          {/* Audio Compress Bitrate */}
          {(tool.id === 'audio-compress' || tool.id === 'audio-convert') && (
            <div className="space-y-2 max-w-xs">
              <Label>Audio Bitrate</Label>
              <Select value={bitrate} onValueChange={setBitrate}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="64">64 kbps (Compact)</SelectItem>
                  <SelectItem value="96">96 kbps (Good)</SelectItem>
                  <SelectItem value="128">128 kbps (Standard)</SelectItem>
                  <SelectItem value="192">192 kbps (High Quality)</SelectItem>
                  <SelectItem value="320">320 kbps (Maximum)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}

          {/* Video Resize */}
          {tool.id === 'video-resize' && (
            <div className="space-y-2 max-w-xs">
              <Label>Resolution Preset</Label>
              <Select value={resolution} onValueChange={setResolution}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1080p">1080p (Full HD)</SelectItem>
                  <SelectItem value="720p">720p (HD)</SelectItem>
                  <SelectItem value="480p">480p (SD)</SelectItem>
                  <SelectItem value="360p">360p (Mobile)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}

          {/* Audio Volume */}
          {tool.id === 'audio-volume' && (
            <div className="space-y-2 max-w-xs">
              <Label>Volume Adjustment (dB)</Label>
              <Input
                type="number"
                value={volumeChange}
                onChange={(e) => setVolumeChange(e.target.value)}
                placeholder="+3 or -3"
              />
              <p className="text-xs text-muted-foreground">Positive values amplify, negative soften.</p>
            </div>
          )}

          {/* Audio Fade */}
          {tool.id === 'audio-fade' && (
            <div className="grid grid-cols-2 gap-4 max-w-sm">
              <div className="space-y-1">
                <Label>Fade In (seconds)</Label>
                <Input value={fadeIn} onChange={(e) => setFadeIn(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label>Fade Out (seconds)</Label>
                <Input value={fadeOut} onChange={(e) => setFadeOut(e.target.value)} />
              </div>
            </div>
          )}

          <Button
            onClick={processMedia}
            disabled={isJobActive}
            className="w-full sm:w-auto"
          >
            {isJobActive ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin mr-2" /> Processing Media...
              </>
            ) : (
              `Start ${tool.title}`
            )}
          </Button>
        </div>
      )}

      {job && (
        <ProcessingPanel
          job={job}
          onDownload={handleDownload}
          onCancel={cancelProcessing}
          onReset={reset}
          onRetry={processMedia}
        />
      )}
      </div>

      {/* Right Column: Sticky Live Preview */}
      <div className="lg:col-span-5 lg:sticky lg:top-24">
        <PreviewPanel files={files} />
      </div>
    </div>
  );
}
