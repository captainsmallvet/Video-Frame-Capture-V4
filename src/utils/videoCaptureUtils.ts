/**
 * Bulletproof Cross-Browser Video Frame Capture Utilities
 * Specifically handles Firefox Gecko media decoder / seeking / GPU surface readback quirks
 * (including black frames and WebGL/NV12 solid-purple artifacts) by cascading through:
 * 1. Canvas 2D drawImage (after full seeked + rVFC + double-rAF synchronization)
 * 2. ImageBitmap extraction
 * 3. WebGL GPU texture copy (strictly validated against solid-color corruption)
 * 4. Decoder Wake-up Nudge (muted micro play/pause + Canvas2D/ImageBitmap)
 * 5. WebCodecs Software MP4 Frame Decoder (mp4box + VideoDecoder prefer-software)
 * 6. Client-Side WASM FFmpeg (WORKERFS zero-copy in-browser decoding — works on Vercel & mobile Firefox with no server)
 * 7. Server-Side FFmpeg Frame Extraction Fallback (/api/video/upload-chunk + /api/video/capture-frame)
 */

import { createFile, DataStream, Endianness, MP4BoxBuffer, type Sample } from 'mp4box';

export interface FrameCaptureResult {
  dataUrl: string;
  width: number;
  height: number;
  method:
    | 'canvas2d'
    | 'imagebitmap'
    | 'webgl'
    | 'nudged-canvas2d'
    | 'webcodecs-software'
    | 'wasm-ffmpeg'
    | 'server-ffmpeg';
  isSolidBlack: boolean;
  isFirefox: boolean;
}

export function detectFirefox(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /firefox/i.test(navigator.userAgent);
}

/**
 * Waits until the <video> element is no longer seeking and has readyState >= 2 (HAVE_CURRENT_DATA),
 * then waits for presentation frame flush via requestVideoFrameCallback / requestAnimationFrame.
 */
async function waitForVideoFrameReady(video: HTMLVideoElement, timeoutMs = 2500): Promise<void> {
  if (video.seeking || video.readyState < 2) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        video.removeEventListener('seeked', checkReady);
        video.removeEventListener('canplay', checkReady);
        video.removeEventListener('loadeddata', checkReady);
        clearTimeout(timer);
        resolve();
      };

      const checkReady = () => {
        if (!video.seeking && video.readyState >= 2) {
          done();
        }
      };

      video.addEventListener('seeked', checkReady);
      video.addEventListener('canplay', checkReady);
      video.addEventListener('loadeddata', checkReady);

      const timer = setTimeout(done, timeoutMs);
    });
  }

  if ('requestVideoFrameCallback' in video) {
    await new Promise<void>((resolve) => {
      let called = false;
      const finish = () => {
        if (!called) {
          called = true;
          resolve();
        }
      };
      try {
        (video as any).requestVideoFrameCallback(finish);
      } catch {
        finish();
      }
      setTimeout(finish, 120);
    });
  }

  // Double animation frame flush ensures WebRender / GPU surface sync
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
}

interface PixelInspection {
  allTransparent: boolean;
  allBlack: boolean;
  isUniformColor: boolean;
}

/**
 * Inspects a 16x16 grid across the canvas to detect:
 * - allTransparent: every pixel has alpha === 0 (blank/unpainted buffer)
 * - allBlack: every pixel is near black (r<=3, g<=3, b<=3)
 * - isUniformColor: every pixel has identical/flat RGB (catches Firefox WebGL/YUV solid-purple or solid-green glitches)
 */
function inspectCanvasPixels(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number
): PixelInspection {
  try {
    const cols = 16;
    const rows = 16;
    let hasAlpha = false;
    let hasColor = false;
    let minR = 255, maxR = 0;
    let minG = 255, maxG = 0;
    let minB = 255, maxB = 0;

    for (let r = 1; r <= rows; r++) {
      const y = Math.min(height - 1, Math.floor((r / (rows + 1)) * height));
      const rowData = ctx.getImageData(0, y, width, 1).data;
      for (let c = 1; c <= cols; c++) {
        const x = Math.min(width - 1, Math.floor((c / (cols + 1)) * width));
        const idx = x * 4;
        const red = rowData[idx];
        const green = rowData[idx + 1];
        const blue = rowData[idx + 2];
        const alpha = rowData[idx + 3];

        if (alpha > 0) hasAlpha = true;
        if (red > 3 || green > 3 || blue > 3) hasColor = true;

        if (red < minR) minR = red;
        if (red > maxR) maxR = red;
        if (green < minG) minG = green;
        if (green > maxG) maxG = green;
        if (blue < minB) minB = blue;
        if (blue > maxB) maxB = blue;
      }
    }

    const isUniformColor =
      maxR - minR <= 4 &&
      maxG - minG <= 4 &&
      maxB - minB <= 4;

    return {
      allTransparent: !hasAlpha,
      allBlack: !hasColor,
      isUniformColor,
    };
  } catch {
    return { allTransparent: false, allBlack: false, isUniformColor: false };
  }
}

let cachedWebglCanvas: HTMLCanvasElement | null = null;

/**
 * Extracts a video frame via WebGL GPU texture upload (`texImage2D`).
 * Note: In some Firefox GPU drivers this can output solid purple on YUV textures,
 * so callers MUST verify `!isUniformColor` before accepting the result.
 */
function drawVideoViaWebGL(
  video: HTMLVideoElement,
  targetCtx: CanvasRenderingContext2D,
  width: number,
  height: number
): boolean {
  try {
    if (!cachedWebglCanvas) {
      cachedWebglCanvas = document.createElement('canvas');
    }
    const glCanvas = cachedWebglCanvas;
    glCanvas.width = width;
    glCanvas.height = height;

    const gl =
      (glCanvas.getContext('webgl2', { preserveDrawingBuffer: true, alpha: false }) as WebGL2RenderingContext | null) ||
      (glCanvas.getContext('webgl', { preserveDrawingBuffer: true, alpha: false }) as WebGLRenderingContext | null);

    if (!gl || gl.isContextLost()) {
      return false;
    }

    const vsSource = `
      attribute vec2 a_pos;
      attribute vec2 a_uv;
      varying vec2 v_uv;
      void main() {
        gl_Position = vec4(a_pos, 0.0, 1.0);
        v_uv = a_uv;
      }
    `;
    const fsSource = `
      precision mediump float;
      uniform sampler2D u_tex;
      varying vec2 v_uv;
      void main() {
        gl_FragColor = texture2D(u_tex, v_uv);
      }
    `;

    const compileShader = (type: number, source: string) => {
      const s = gl.createShader(type);
      if (!s) return null;
      gl.shaderSource(s, source);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        gl.deleteShader(s);
        return null;
      }
      return s;
    };

    const vs = compileShader(gl.VERTEX_SHADER, vsSource);
    const fs = compileShader(gl.FRAGMENT_SHADER, fsSource);
    if (!vs || !fs) return false;

    const program = gl.createProgram();
    if (!program) return false;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return false;
    }

    gl.useProgram(program);

    const posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const posLoc = gl.getAttribLocation(program, 'a_pos');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    const uvBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const uvLoc = gl.getAttribLocation(program, 'a_uv');
    gl.enableVertexAttribArray(uvLoc);
    gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 0, 0);

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);

    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.finish();

    targetCtx.clearRect(0, 0, width, height);
    targetCtx.drawImage(glCanvas, 0, 0, width, height);

    gl.deleteTexture(tex);
    gl.deleteBuffer(posBuf);
    gl.deleteBuffer(uvBuf);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    gl.deleteProgram(program);

    return true;
  } catch {
    return false;
  }
}

async function drawVideoViaImageBitmap(
  video: HTMLVideoElement,
  targetCtx: CanvasRenderingContext2D,
  width: number,
  height: number
): Promise<boolean> {
  if (typeof createImageBitmap !== 'function') return false;
  try {
    const bitmap = await createImageBitmap(video);
    targetCtx.clearRect(0, 0, width, height);
    targetCtx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts codec description bytes (avcC / hvcC / vpcC / av1C) from an MP4 track sample entry
 * for WebCodecs VideoDecoderConfig.description.
 */
function getCodecDescription(mp4File: ReturnType<typeof createFile>, trackId: number): Uint8Array | undefined {
  const trak = mp4File.getTrackById(trackId);
  const entry = trak?.mdia?.minf?.stbl?.stsd?.entries?.[0] as any;
  if (!entry) return undefined;

  const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
  if (!box) return undefined;

  const stream = new DataStream(undefined, 0, Endianness.BIG_ENDIAN);
  box.write(stream);
  const headerSize = box.hdr_size || 8;
  const totalBytes = stream.getPosition();
  if (!stream.buffer || totalBytes <= headerSize) return undefined;

  return new Uint8Array(stream.buffer.slice(headerSize, totalBytes));
}

/**
 * Stage 5: Pure Software MP4 Frame Extraction via mp4box + WebCodecs VideoDecoder (`prefer-software`).
 * Completely bypasses Firefox's <video> hardware GPU texture readback limitations.
 */
async function drawVideoViaWebCodecsSoftware(
  sourceBlob: Blob,
  targetTimeSec: number,
  targetCtx: CanvasRenderingContext2D,
  width: number,
  height: number
): Promise<boolean> {
  if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
    return false;
  }

  try {
    const mp4File = createFile(false);

    let readyInfo: ReturnType<typeof mp4File.getInfo> | null = null;
    mp4File.onReady = (info) => {
      readyInfo = info;
    };

    // Stream chunks into mp4box (keeping metadata only, mdat discarded) until moov/info is parsed
    const CHUNK_SIZE = 1024 * 1024 * 2; // 2MB chunks
    let offset = 0;
    let safetySteps = 0;

    while (offset < sourceBlob.size && safetySteps < 2000) {
      safetySteps++;
      const end = Math.min(sourceBlob.size, offset + CHUNK_SIZE);
      const sliceBuf = await sourceBlob.slice(offset, end).arrayBuffer();
      const mp4Buf = MP4BoxBuffer.fromArrayBuffer(sliceBuf, offset);
      const nextOffset = mp4File.appendBuffer(mp4Buf, end >= sourceBlob.size);

      if (readyInfo && (!nextOffset || nextOffset >= sourceBlob.size)) {
        break;
      }
      // Once readyInfo is parsed for standard non-fragmented MP4, check if samples are already populated
      if (readyInfo && readyInfo.videoTracks.length > 0) {
        const trackSamples = mp4File.getTrackSamplesInfo(readyInfo.videoTracks[0].id);
        if (trackSamples && trackSamples.length > 0 && !readyInfo.isFragmented) {
          break;
        }
      }

      if (typeof nextOffset === 'number' && nextOffset > offset) {
        offset = nextOffset;
      } else {
        offset = end;
      }
    }

    mp4File.flush();
    const info = readyInfo || mp4File.getInfo();
    const videoTrack = info?.videoTracks?.[0];
    if (!videoTrack) return false;

    const samples: Sample[] = mp4File.getTrackSamplesInfo(videoTrack.id);
    if (!samples || samples.length === 0) return false;

    const timescale = videoTrack.timescale || samples[0].timescale || 90000;

    // 1. Find the sample whose composition timestamp (cts) is closest to targetTimeSec
    let targetIdx = 0;
    let minTimeDiff = Infinity;
    for (let i = 0; i < samples.length; i++) {
      const sampleTimeSec = samples[i].cts / (samples[i].timescale || timescale);
      const diff = Math.abs(sampleTimeSec - targetTimeSec);
      if (diff < minTimeDiff) {
        minTimeDiff = diff;
        targetIdx = i;
      }
    }

    // 2. Walk backward in decode order to the nearest preceding sync sample (keyframe / IDR)
    let keyframeIdx = targetIdx;
    while (keyframeIdx > 0 && !samples[keyframeIdx].is_sync) {
      keyframeIdx--;
    }

    // Include a small B-frame lookahead after targetIdx so VideoDecoder outputs the reordered target frame
    const endIdx = Math.min(samples.length - 1, targetIdx + 8);
    const targetSample = samples[targetIdx];
    const targetTsUs = Math.round((targetSample.cts / (targetSample.timescale || timescale)) * 1_000_000);

    const description = getCodecDescription(mp4File, videoTrack.id);
    const baseConfig: VideoDecoderConfig = {
      codec: videoTrack.codec,
      codedWidth: videoTrack.video?.width || width,
      codedHeight: videoTrack.video?.height || height,
      ...(description ? { description } : {}),
    };

    // Prefer software decoding explicitly so Firefox doesn't use an unreadable GPU surface
    let activeConfig: VideoDecoderConfig = { ...baseConfig, hardwareAcceleration: 'prefer-software' };
    let support = await VideoDecoder.isConfigSupported(activeConfig).catch(() => ({ supported: false }));
    if (!support.supported) {
      activeConfig = { ...baseConfig, hardwareAcceleration: 'no-preference' };
      support = await VideoDecoder.isConfigSupported(activeConfig).catch(() => ({ supported: false }));
      if (!support.supported) {
        return false;
      }
    }

    let bestFrame: VideoFrame | null = null;
    let bestTsDiff = Infinity;
    let decodeError: unknown = null;

    const decoder = new VideoDecoder({
      output: (frame: VideoFrame) => {
        const diff = Math.abs((frame.timestamp ?? 0) - targetTsUs);
        if (diff < bestTsDiff) {
          if (bestFrame) bestFrame.close();
          bestFrame = frame;
          bestTsDiff = diff;
        } else {
          frame.close();
        }
      },
      error: (err) => {
        decodeError = err;
      },
    });

    decoder.configure(activeConfig);

    for (let i = keyframeIdx; i <= endIdx; i++) {
      const s = samples[i];
      const sTimescale = s.timescale || timescale;
      const chunkBytes = await sourceBlob.slice(s.offset, s.offset + s.size).arrayBuffer();
      const chunk = new EncodedVideoChunk({
        type: s.is_sync ? 'key' : 'delta',
        timestamp: Math.round((s.cts / sTimescale) * 1_000_000),
        duration: Math.round((s.duration / sTimescale) * 1_000_000),
        data: chunkBytes,
      });
      decoder.decode(chunk);
    }

    await decoder.flush();
    decoder.close();

    if (decodeError || !bestFrame) {
      if (bestFrame) (bestFrame as VideoFrame).close();
      return false;
    }

    const finalFrame = bestFrame as VideoFrame;
    targetCtx.clearRect(0, 0, width, height);
    targetCtx.drawImage(finalFrame, 0, 0, width, height);
    finalFrame.close();

    return true;
  } catch (err) {
    console.warn('WebCodecs software fallback failed:', err);
    return false;
  }
}

const wasmFallbackPreferredSet = new WeakSet<Blob>();
const serverVideoIdCache = new WeakMap<Blob, string>();
const serverFallbackPreferredSet = new WeakSet<Blob>();
let serverBackendUnavailable = false;

interface WasmFfmpegClient {
  loaded: boolean;
  mount: (fsType: string, options: { blobs?: { name: string; data: Blob }[]; files?: File[] }, mountPoint: string) => Promise<boolean>;
  unmount: (mountPoint: string) => Promise<boolean>;
  createDir: (path: string) => Promise<boolean>;
  writeFile: (path: string, data: Uint8Array) => Promise<boolean>;
  deleteFile: (path: string) => Promise<boolean>;
  exec: (args: string[]) => Promise<number>;
  readFile: (path: string) => Promise<Uint8Array | string>;
  terminate: () => void;
}

let wasmFfmpegInstance: WasmFfmpegClient | null = null;
let wasmFfmpegLoadPromise: Promise<WasmFfmpegClient> | null = null;
let wasmMountedBlob: Blob | null = null;
let wasmInputPath: string | null = null;
let wasmIsWorkerFs = false;
let wasmMutex: Promise<void> = Promise.resolve();

function describeError(err: unknown): string {
  if (!err) return 'unknown error';
  if (typeof err === 'string') return err.slice(0, 200);
  if (err instanceof Error) return (err.message || err.name || 'Error').slice(0, 200);
  if (typeof err === 'object') {
    const anyErr = err as Record<string, unknown>;
    if (typeof anyErr.message === 'string' && anyErr.message) {
      return anyErr.message.slice(0, 200);
    }
    if (typeof anyErr.type === 'string' && anyErr.type) {
      return `Event(${anyErr.type})`;
    }
  }
  try {
    return String(err).slice(0, 200);
  } catch {
    return 'unknown error';
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function fetchValidatedBlobUrl(url: string, mimeType: string, timeoutMs = 45000): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, credentials: 'omit' });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url.split('/').pop()}`);
    }
    const buf = await res.arrayBuffer();
    if (!buf || buf.byteLength < 100) {
      throw new Error(`Empty response fetching ${url.split('/').pop()}`);
    }
    return URL.createObjectURL(new Blob([buf], { type: mimeType }));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Creates a self-contained classic Web Worker running @ffmpeg/core UMD via importScripts().
 * Avoids Firefox mobile/HarmonyOS module-worker dynamic import() bugs and Vite worker asset path mismatches.
 */
function createClassicUmdWasmClient(baseURL: string, timeoutMs = 45000): Promise<WasmFfmpegClient> {
  const coreURL = `${baseURL}/ffmpeg-core.js`;
  const wasmURL = `${baseURL}/ffmpeg-core.wasm`;

  const workerSource = `
    let ffmpeg = null;
    self.onmessage = async (ev) => {
      const { id, type, data } = ev.data || {};
      const trans = [];
      try {
        if (type === 'LOAD') {
          importScripts(data.coreURL);
          const factory = self.createFFmpegCore;
          if (typeof factory !== 'function') {
            throw new Error('createFFmpegCore not found after importScripts');
          }
          const locatePayload = btoa(JSON.stringify({
            wasmURL: data.wasmURL,
            workerURL: data.wasmURL.replace(/\\.wasm$/i, '.worker.js'),
          }));
          ffmpeg = await factory({
            mainScriptUrlOrBlob: data.coreURL + '#' + locatePayload,
            locateFile: (path, prefix) => {
              if (path.endsWith('.wasm')) return data.wasmURL;
              if (path.endsWith('.worker.js')) return data.wasmURL.replace(/\.wasm$/i, '.worker.js');
              return prefix + path;
            },
          });
          self.postMessage({ id, ok: true, result: true });
          return;
        }
        if (!ffmpeg) {
          throw new Error('FFmpeg core not loaded');
        }
        let result;
        if (type === 'EXEC') {
          ffmpeg.setTimeout(-1);
          ffmpeg.exec(...data.args);
          result = ffmpeg.ret;
          ffmpeg.reset();
        } else if (type === 'WRITE_FILE') {
          ffmpeg.FS.writeFile(data.path, data.bytes);
          result = true;
        } else if (type === 'READ_FILE') {
          const raw = ffmpeg.FS.readFile(data.path);
          if (raw instanceof Uint8Array) {
            const copy = new Uint8Array(raw.byteLength);
            copy.set(raw);
            result = copy;
            trans.push(copy.buffer);
          } else {
            result = raw;
          }
        } else if (type === 'DELETE_FILE') {
          ffmpeg.FS.unlink(data.path);
          result = true;
        } else if (type === 'CREATE_DIR') {
          ffmpeg.FS.mkdir(data.path);
          result = true;
        } else if (type === 'MOUNT') {
          const fsImpl = ffmpeg.FS.filesystems[data.fsType];
          if (!fsImpl) {
            throw new Error('Filesystem unavailable: ' + data.fsType);
          }
          ffmpeg.FS.mount(fsImpl, data.options, data.mountPoint);
          result = true;
        } else if (type === 'UNMOUNT') {
          ffmpeg.FS.unmount(data.mountPoint);
          result = true;
        } else {
          throw new Error('Unknown command: ' + type);
        }
        self.postMessage({ id, ok: true, result }, trans);
      } catch (err) {
        self.postMessage({
          id,
          ok: false,
          error: (err && err.message) ? err.message : String(err),
        });
      }
    };
  `;

  const workerBlobUrl = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
  let worker: Worker;
  try {
    worker = new Worker(workerBlobUrl);
  } catch (err) {
    URL.revokeObjectURL(workerBlobUrl);
    return Promise.reject(err);
  }

  let nextId = 1;
  let terminated = false;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();

  const rejectAll = (reason: Error) => {
    for (const entry of pending.values()) {
      entry.reject(reason);
    }
    pending.clear();
  };

  worker.onmessage = (ev: MessageEvent) => {
    const { id, ok, result, error } = ev.data || {};
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) entry.resolve(result);
    else entry.reject(new Error(error || 'Worker operation failed'));
  };

  worker.onerror = (ev: ErrorEvent) => {
    const msg = ev.message || 'Classic FFmpeg worker error';
    rejectAll(new Error(msg));
  };

  const send = (type: string, data?: any): Promise<any> => {
    if (terminated) {
      return Promise.reject(new Error('FFmpeg worker terminated'));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, type, data });
    });
  };

  const client: WasmFfmpegClient = {
    loaded: false,
    mount: (fsType, options, mountPoint) => send('MOUNT', { fsType, options, mountPoint }),
    unmount: (mountPoint) => send('UNMOUNT', { mountPoint }),
    createDir: (path) => send('CREATE_DIR', { path }),
    writeFile: (path, bytes) => send('WRITE_FILE', { path, bytes }),
    deleteFile: (path) => send('DELETE_FILE', { path }),
    exec: (args) => send('EXEC', { args }),
    readFile: (path) => send('READ_FILE', { path }),
    terminate: () => {
      if (terminated) return;
      terminated = true;
      client.loaded = false;
      rejectAll(new Error('FFmpeg worker terminated'));
      try {
        worker.terminate();
      } catch {}
      URL.revokeObjectURL(workerBlobUrl);
    },
  };

  return withTimeout(send('LOAD', { coreURL, wasmURL }), timeoutMs, `UMD load (${baseURL})`)
    .then(() => {
      client.loaded = true;
      return client;
    })
    .catch((err) => {
      client.terminate();
      throw err;
    });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error('Failed to read PNG data URL.'));
    reader.readAsDataURL(blob);
  });
}

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length < 24) return { width: 0, height: 0 };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    width: view.getUint32(16, false),
    height: view.getUint32(20, false),
  };
}

function supportsWasmSimd(): boolean {
  try {
    if (typeof WebAssembly === 'undefined' || typeof WebAssembly.validate !== 'function') {
      return false;
    }
    // Minimal valid WASM module using v128 (0x7b) + i8x16.splat + i8x16.abs
    return WebAssembly.validate(
      new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])
    );
  } catch {
    return false;
  }
}

function isWasmValidationError(message: string): boolean {
  return /compileerror|wasm validation|bad type|v128|simd/i.test(message);
}

async function getLoadedWasmFFmpeg(onProgress?: (msg: string) => void): Promise<WasmFfmpegClient> {
  if (wasmFfmpegInstance?.loaded) {
    return wasmFfmpegInstance;
  }
  if (wasmFfmpegLoadPromise) {
    return wasmFfmpegLoadPromise;
  }

  wasmFfmpegLoadPromise = (async () => {
    const simdUmdMirrors = [
      'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd',
      'https://fastly.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd',
      'https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd',
    ];
    // @ffmpeg/core@0.12.0 is compiled WITHOUT +simd128 (zero v128 locals/types),
    // making it compatible with Firefox builds/tablets that reject SIMD binaries.
    const nonSimdUmdMirrors = [
      'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.0/dist/umd',
      'https://fastly.jsdelivr.net/npm/@ffmpeg/core@0.12.0/dist/umd',
      'https://unpkg.com/@ffmpeg/core@0.12.0/dist/umd',
    ];
    const esmMirrors = [
      'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm',
      'https://fastly.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm',
      'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm',
    ];

    const attemptErrors: string[] = [];
    let simdUnsupported = !supportsWasmSimd();

    // Pass 1A: SIMD UMD (only when browser passes WebAssembly SIMD validation)
    if (!simdUnsupported) {
      for (const baseURL of simdUmdMirrors) {
        try {
          if (onProgress) {
            onProgress('กำลังโหลดตัวถอดรหัส FFmpeg ในเบราว์เซอร์ (โหลดครั้งแรก ~32MB)...');
          }
          const client = await createClassicUmdWasmClient(baseURL, 45000);
          wasmFfmpegInstance = client;
          return client;
        } catch (err) {
          const msg = describeError(err);
          attemptErrors.push(`UMD-SIMD(${new URL(baseURL).host}): ${msg}`);
          console.warn(`Classic UMD SIMD FFmpeg mirror failed (${baseURL}):`, err);
          if (isWasmValidationError(msg)) {
            simdUnsupported = true;
            break;
          }
        }
      }
    }

    // Pass 1B: Non-SIMD UMD (@ffmpeg/core@0.12.0 — compatible with Firefox HarmonyOS / no-SIMD CPUs)
    for (const baseURL of nonSimdUmdMirrors) {
      try {
        if (onProgress) {
          onProgress('กำลังโหลดตัวถอดรหัส FFmpeg รุ่นรองรับอุปกรณ์ (Non-SIMD ~35MB)...');
        }
        const client = await createClassicUmdWasmClient(baseURL, 60000);
        wasmFfmpegInstance = client;
        return client;
      } catch (err) {
        const msg = describeError(err);
        attemptErrors.push(`UMD-0.12.0(${new URL(baseURL).host}): ${msg}`);
        console.warn(`Classic UMD non-SIMD FFmpeg mirror failed (${baseURL}):`, err);
      }
    }

    if (simdUnsupported) {
      const summary = Array.from(new Set(attemptErrors)).slice(0, 3).join(' | ');
      throw new Error(summary || 'Failed to load non-SIMD FFmpeg WASM core.');
    }

    // Pass 2: @ffmpeg/ffmpeg Module Worker + Direct HTTPS ESM (only when SIMD is supported)
    const { FFmpeg } = await import('@ffmpeg/ffmpeg');
    for (const baseURL of esmMirrors) {
      const ffmpeg = new FFmpeg();
      try {
        if (onProgress) {
          onProgress('กำลังลองโหลดตัวถอดรหัส FFmpeg (โหมดสำรอง ESM)...');
        }
        await withTimeout(
          ffmpeg.load({
            coreURL: `${baseURL}/ffmpeg-core.js`,
            wasmURL: `${baseURL}/ffmpeg-core.wasm`,
          }),
          45000,
          `ESM load (${baseURL})`
        );
        const client: WasmFfmpegClient = {
          loaded: true,
          mount: (fsType, options, mountPoint) => ffmpeg.mount(fsType as any, options, mountPoint),
          unmount: (mountPoint) => ffmpeg.unmount(mountPoint),
          createDir: (path) => ffmpeg.createDir(path),
          writeFile: (path, data) => ffmpeg.writeFile(path, data),
          deleteFile: (path) => ffmpeg.deleteFile(path),
          exec: (args) => ffmpeg.exec(args),
          readFile: (path) => ffmpeg.readFile(path),
          terminate: () => {
            client.loaded = false;
            try {
              ffmpeg.terminate();
            } catch {}
          },
        };
        wasmFfmpegInstance = client;
        return client;
      } catch (err) {
        try {
          ffmpeg.terminate();
        } catch {}
        const msg = describeError(err);
        attemptErrors.push(`ESM(${new URL(baseURL).host}): ${msg}`);
        console.warn(`ESM direct FFmpeg mirror failed (${baseURL}):`, err);
      }
    }

    // Pass 3: @ffmpeg/ffmpeg Module Worker + Validated Blob URL ESM (revokes blob URLs immediately after load)
    for (const baseURL of esmMirrors.slice(0, 2)) {
      const ffmpeg = new FFmpeg();
      let coreBlobUrl = '';
      let wasmBlobUrl = '';
      try {
        if (onProgress) {
          onProgress('กำลังลองโหลดตัวถอดรหัส FFmpeg (โหมดสำรอง Blob)...');
        }
        coreBlobUrl = await fetchValidatedBlobUrl(`${baseURL}/ffmpeg-core.js`, 'text/javascript', 30000);
        wasmBlobUrl = await fetchValidatedBlobUrl(`${baseURL}/ffmpeg-core.wasm`, 'application/wasm', 60000);
        await withTimeout(
          ffmpeg.load({ coreURL: coreBlobUrl, wasmURL: wasmBlobUrl }),
          45000,
          `Blob ESM load (${baseURL})`
        );
        const client: WasmFfmpegClient = {
          loaded: true,
          mount: (fsType, options, mountPoint) => ffmpeg.mount(fsType as any, options, mountPoint),
          unmount: (mountPoint) => ffmpeg.unmount(mountPoint),
          createDir: (path) => ffmpeg.createDir(path),
          writeFile: (path, data) => ffmpeg.writeFile(path, data),
          deleteFile: (path) => ffmpeg.deleteFile(path),
          exec: (args) => ffmpeg.exec(args),
          readFile: (path) => ffmpeg.readFile(path),
          terminate: () => {
            client.loaded = false;
            try {
              ffmpeg.terminate();
            } catch {}
          },
        };
        wasmFfmpegInstance = client;
        return client;
      } catch (err) {
        try {
          ffmpeg.terminate();
        } catch {}
        const msg = describeError(err);
        attemptErrors.push(`Blob(${new URL(baseURL).host}): ${msg}`);
        console.warn(`ESM blob FFmpeg mirror failed (${baseURL}):`, err);
      } finally {
        if (coreBlobUrl) URL.revokeObjectURL(coreBlobUrl);
        if (wasmBlobUrl) URL.revokeObjectURL(wasmBlobUrl);
      }
    }

    const summary = Array.from(new Set(attemptErrors)).slice(0, 3).join(' | ');
    throw new Error(summary || 'Failed to load FFmpeg WASM core.');
  })();

  try {
    return await wasmFfmpegLoadPromise;
  } catch (err) {
    wasmFfmpegLoadPromise = null;
    throw err;
  }
}

/**
 * Stage 6: Pure Client-Side WASM FFmpeg Frame Extraction.
 * Runs 100% inside a Web Worker on the user's device (zero server upload, works on Vercel static hosting & HarmonyOS/Android Firefox).
 * Uses WORKERFS zero-copy blob mounting (falling back to MEMFS for <150MB files if needed).
 */
async function captureViaClientWasmFFmpeg(
  blob: Blob,
  timestampSec: number,
  onProgress?: (msg: string) => void
): Promise<{ dataUrl: string; width: number; height: number } | { error: string }> {
  const runTask = async (): Promise<{ dataUrl: string; width: number; height: number } | { error: string }> => {
    try {
      const ffmpeg = await getLoadedWasmFFmpeg(onProgress);

      if (wasmMountedBlob !== blob || !wasmInputPath) {
        if (wasmIsWorkerFs) {
          await ffmpeg.unmount('/input').catch(() => {});
          wasmIsWorkerFs = false;
        }
        await ffmpeg.deleteFile('/mem_input.mp4').catch(() => {});

        let mounted = false;
        try {
          await ffmpeg.createDir('/input').catch(() => {});
          await ffmpeg.mount(
            'WORKERFS',
            { blobs: [{ name: 'input.mp4', data: blob }] },
            '/input'
          );
          wasmInputPath = '/input/input.mp4';
          wasmIsWorkerFs = true;
          mounted = true;
        } catch (mountErr) {
          console.warn('WORKERFS mount failed, checking MEMFS fallback:', mountErr);
        }

        if (!mounted) {
          if (blob.size > 150 * 1024 * 1024) {
            throw new Error('Video exceeds 150MB in-memory browser fallback limit when WORKERFS is unavailable.');
          }
          if (onProgress) {
            onProgress('กำลังเตรียมข้อมูลวิดีโอเข้าหน่วยความจำเบราว์เซอร์...');
          }
          const bytes = new Uint8Array(await blob.arrayBuffer());
          await ffmpeg.writeFile('/mem_input.mp4', bytes);
          wasmInputPath = '/mem_input.mp4';
          wasmIsWorkerFs = false;
        }

        wasmMountedBlob = blob;
      }

      if (onProgress) {
        onProgress('กำลังสกัดภาพเฟรมความละเอียดเต็มด้วย FFmpeg ในเบราว์เซอร์...');
      }

      const outPath = '/out_frame.png';
      const extractAt = async (sec: number): Promise<Uint8Array | null> => {
        await ffmpeg.deleteFile(outPath).catch(() => {});
        const exitCode = await ffmpeg.exec([
          '-v', 'error',
          '-ss', Math.max(0, sec).toFixed(6),
          '-i', wasmInputPath!,
          '-frames:v', '1',
          '-f', 'image2',
          '-vcodec', 'png',
          '-y',
          outPath,
        ]);
        if (exitCode !== 0) return null;
        try {
          const fileData = await ffmpeg.readFile(outPath);
          return fileData instanceof Uint8Array ? fileData : null;
        } catch {
          return null;
        }
      };

      let pngBytes = await extractAt(timestampSec);
      if (!pngBytes || pngBytes.length < 24) {
        pngBytes = await extractAt(Math.max(0, timestampSec - 0.1));
      }

      await ffmpeg.deleteFile(outPath).catch(() => {});

      if (!pngBytes || pngBytes.length < 24) {
        return { error: 'In-browser FFmpeg could not decode a PNG frame at this timestamp.' };
      }

      const { width, height } = parsePngDimensions(pngBytes);
      const pngBlob = new Blob([new Uint8Array(pngBytes)], { type: 'image/png' });
      const dataUrl = await blobToDataUrl(pngBlob);

      return { dataUrl, width, height };
    } catch (err: any) {
      console.warn('Client WASM FFmpeg capture failed:', err);
      return { error: describeError(err) };
    }
  };

  const taskPromise = wasmMutex.then(runTask, runTask);
  wasmMutex = taskPromise.then(() => undefined, () => undefined);
  return taskPromise;
}

async function uploadBlobToServer(
  blob: Blob,
  onProgress?: (msg: string) => void
): Promise<string> {
  const CHUNK_SIZE = 512 * 1024; // 512KB chunks (safely under strict 1MB+ reverse proxy body limits)
  const totalChunks = Math.max(1, Math.ceil(blob.size / CHUNK_SIZE));
  let videoId = '';
  let chunkIndex = 0;

  for (let offset = 0; offset < blob.size; offset += CHUNK_SIZE) {
    const slice = blob.slice(offset, Math.min(blob.size, offset + CHUNK_SIZE));
    const pct = Math.min(99, Math.round(((chunkIndex + 1) / totalChunks) * 100));
    if (onProgress && totalChunks > 1) {
      onProgress(`กำลังส่งวิดีโอเข้าตัวสกัดเฟรมบนเซิร์ฟเวอร์ (${pct}%)...`);
    }

    const params = new URLSearchParams({ chunkIndex: String(chunkIndex) });
    if (videoId) {
      params.set('videoId', videoId);
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'x-chunk-index': String(chunkIndex),
    };
    if (videoId) {
      headers['x-video-id'] = videoId;
    }

    const res = await fetch(`/api/video/upload-chunk?${params.toString()}`, {
      method: 'POST',
      headers,
      body: slice,
    });

    if (!res.ok) {
      if (res.status === 404) {
        serverBackendUnavailable = true;
        throw new Error('BACKEND_NOT_FOUND');
      }
      const text = await res.text().catch(() => '');
      let parsedMsg = '';
      try {
        parsedMsg = JSON.parse(text)?.message || '';
      } catch {
        parsedMsg = text.slice(0, 120);
      }
      throw new Error(parsedMsg || `Upload chunk #${chunkIndex} failed (HTTP ${res.status})`);
    }

    const data = await res.json();
    if (!videoId && data.videoId) {
      videoId = data.videoId;
    }
    chunkIndex++;
  }

  if (!videoId) {
    throw new Error('Failed to obtain server video session ID.');
  }

  serverVideoIdCache.set(blob, videoId);
  return videoId;
}

/**
 * Stage 7: Server-Side FFmpeg Frame Extraction (available when running with Express backend).
 */
async function captureViaServerFFmpeg(
  blob: Blob,
  timestampSec: number,
  onProgress?: (msg: string) => void
): Promise<{ dataUrl: string; width: number; height: number } | { error: string }> {
  if (serverBackendUnavailable) {
    return { error: 'BACKEND_NOT_FOUND' };
  }

  try {
    let videoId = serverVideoIdCache.get(blob);
    if (!videoId) {
      videoId = await uploadBlobToServer(blob, onProgress);
    }

    if (onProgress) {
      onProgress('กำลังสกัดภาพเฟรมความละเอียดเต็มจากเซิร์ฟเวอร์...');
    }

    let res = await fetch('/api/video/capture-frame', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoId, timestamp: timestampSec }),
    });

    // If server restarted or cache expired, re-upload once transparently
    if (res.status === 404) {
      const text = await res.text().catch(() => '');
      let parsedError = '';
      try {
        parsedError = JSON.parse(text)?.error || '';
      } catch {
        parsedError = '';
      }
      // Genuine expired session returns VIDEO_NOT_FOUND; static host returns generic 404
      if (parsedError !== 'VIDEO_NOT_FOUND') {
        serverBackendUnavailable = true;
        return { error: 'BACKEND_NOT_FOUND' };
      }
      serverVideoIdCache.delete(blob);
      videoId = await uploadBlobToServer(blob, onProgress);
      res = await fetch('/api/video/capture-frame', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId, timestamp: timestampSec }),
      });
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let msg = `HTTP ${res.status}`;
      try {
        msg = JSON.parse(text)?.message || msg;
      } catch {
        if (text) msg = `${msg}: ${text.slice(0, 100)}`;
      }
      return { error: msg };
    }

    const data = await res.json();
    if (!data.success || !data.imageBase64) {
      return { error: data.message || 'Server returned empty image payload.' };
    }

    return {
      dataUrl: `data:${data.mimeType || 'image/png'};base64,${data.imageBase64}`,
      width: data.width,
      height: data.height,
    };
  } catch (err: any) {
    console.warn('Server FFmpeg capture fallback failed:', err);
    return { error: err?.message || String(err) };
  }
}

/**
 * Executes a multi-stage capture pipeline to extract a sharp, non-blank, non-corrupted frame.
 */
export async function captureVideoFrameBulletproof(
  video: HTMLVideoElement,
  fps: number,
  explicitDuration?: number,
  sourceBlob?: Blob | null,
  onProgress?: (msg: string) => void
): Promise<FrameCaptureResult> {
  const isFirefox = detectFirefox();
  const videoDuration = explicitDuration || video.duration || 0;

  // 1. Ensure video is not at EOF where Firefox often drops the last frame to black
  if (video.ended && videoDuration > 0.02) {
    video.currentTime = Math.max(0, videoDuration - Math.max(0.02, 1 / fps));
  }

  // 2. Align cleanly to nearest frame center only if needed, clamped safely inside [0, duration - 0.005]
  if (videoDuration > 0.01) {
    const frameDuration = 1 / fps;
    const totalFrames = Math.max(1, Math.floor(videoDuration * fps));
    const currentFrameNum = Math.max(0, Math.min(totalFrames - 1, Math.round(video.currentTime * fps)));
    const maxSafeTime = Math.max(0, videoDuration - 0.005);
    const exactCenterTime = Math.max(0, Math.min(maxSafeTime, (currentFrameNum * frameDuration) + (frameDuration * 0.5)));

    if (Math.abs(video.currentTime - exactCenterTime) > frameDuration * 0.35 || video.seeking) {
      video.currentTime = exactCenterTime;
    }
  }

  // 3. Wait properly for seeking & decoding to settle completely
  await waitForVideoFrameReady(video, 2500);

  const width = video.videoWidth || video.clientWidth || 1280;
  const height = video.videoHeight || video.clientHeight || 720;
  if (width === 0 || height === 0) {
    throw new Error('Video dimensions not ready yet. Please wait for the video to load.');
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize 2D canvas context.');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const isAcceptableFrame = (check: PixelInspection) =>
    !check.allTransparent && !check.isUniformColor;

  // --- STAGE 1: Standard Canvas 2D drawImage ---
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(video, 0, 0, width, height);
  let check = inspectCanvasPixels(ctx, width, height);
  if (isAcceptableFrame(check)) {
    return {
      dataUrl: canvas.toDataURL('image/png'),
      width,
      height,
      method: 'canvas2d',
      isSolidBlack: false,
      isFirefox,
    };
  }

  // Resolve underlying Blob early so we can check fast-path caches
  let resolvedBlob: Blob | null = sourceBlob ?? null;
  if (!resolvedBlob && video.currentSrc) {
    try {
      resolvedBlob = await fetch(video.currentSrc).then((r) => r.blob());
    } catch {
      resolvedBlob = null;
    }
  }

  const targetTimestamp = video.currentTime;
  let wasmFallbackError = '';
  let serverFallbackError = '';

  // Fast-path A: Client-side WASM FFmpeg already succeeded for this video
  if (resolvedBlob && wasmFallbackPreferredSet.has(resolvedBlob)) {
    const wasmRes = await captureViaClientWasmFFmpeg(resolvedBlob, targetTimestamp, onProgress);
    if ('dataUrl' in wasmRes) {
      return {
        dataUrl: wasmRes.dataUrl,
        width: wasmRes.width || width,
        height: wasmRes.height || height,
        method: 'wasm-ffmpeg',
        isSolidBlack: false,
        isFirefox,
      };
    }
    wasmFallbackError = wasmRes.error;
  }

  // Fast-path B: Server FFmpeg already succeeded for this video
  if (resolvedBlob && serverFallbackPreferredSet.has(resolvedBlob) && !serverBackendUnavailable) {
    const ffmpegRes = await captureViaServerFFmpeg(resolvedBlob, targetTimestamp, onProgress);
    if ('dataUrl' in ffmpegRes) {
      return {
        dataUrl: ffmpegRes.dataUrl,
        width: ffmpegRes.width || width,
        height: ffmpegRes.height || height,
        method: 'server-ffmpeg',
        isSolidBlack: false,
        isFirefox,
      };
    }
    serverFallbackError = ffmpegRes.error;
  }

  // --- STAGE 2: ImageBitmap Extraction ---
  if (await drawVideoViaImageBitmap(video, ctx, width, height)) {
    check = inspectCanvasPixels(ctx, width, height);
    if (isAcceptableFrame(check)) {
      return {
        dataUrl: canvas.toDataURL('image/png'),
        width,
        height,
        method: 'imagebitmap',
        isSolidBlack: false,
        isFirefox,
      };
    }
  }

  // --- STAGE 3: WebGL GPU Texture Copy (Strictly reject solid-color/purple YUV glitches) ---
  if (drawVideoViaWebGL(video, ctx, width, height)) {
    check = inspectCanvasPixels(ctx, width, height);
    if (isAcceptableFrame(check)) {
      return {
        dataUrl: canvas.toDataURL('image/png'),
        width,
        height,
        method: 'webgl',
        isSolidBlack: false,
        isFirefox,
      };
    }
  }

  // --- STAGE 4: Decoder Nudge (Muted micro-play/pause or seek nudge for stalled Firefox decoder) ---
  const prevTime = video.currentTime;
  const prevMuted = video.muted;
  try {
    const nudgeTime = prevTime > 0.01 ? prevTime - 0.002 : Math.min(videoDuration, prevTime + 0.002);
    video.currentTime = nudgeTime;
    await waitForVideoFrameReady(video, 1500);

    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(video, 0, 0, width, height);
    check = inspectCanvasPixels(ctx, width, height);

    if (!isAcceptableFrame(check)) {
      video.muted = true;
      await video.play().catch(() => {});
      await new Promise<void>((r) => setTimeout(r, 60));
      video.pause();
      await waitForVideoFrameReady(video, 1500);

      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(video, 0, 0, width, height);
      check = inspectCanvasPixels(ctx, width, height);
    }

    if (isAcceptableFrame(check)) {
      return {
        dataUrl: canvas.toDataURL('image/png'),
        width,
        height,
        method: 'nudged-canvas2d',
        isSolidBlack: false,
        isFirefox,
      };
    }
  } finally {
    video.muted = prevMuted;
    if (Math.abs(video.currentTime - prevTime) > 0.01) {
      video.currentTime = prevTime;
    }
  }

  // --- STAGE 5: Pure Software MP4 Decode via mp4box + WebCodecs VideoDecoder ---
  if (resolvedBlob) {
    const webcodecsOk = await drawVideoViaWebCodecsSoftware(
      resolvedBlob,
      prevTime,
      ctx,
      width,
      height
    );
    if (webcodecsOk) {
      check = inspectCanvasPixels(ctx, width, height);
      if (!check.allTransparent && !check.isUniformColor) {
        return {
          dataUrl: canvas.toDataURL('image/png'),
          width,
          height,
          method: 'webcodecs-software',
          isSolidBlack: false,
          isFirefox,
        };
      }
    }

    // --- STAGE 6: Client-Side WASM FFmpeg (Zero-Server, Works on Vercel & HarmonyOS Firefox) ---
    const wasmRes = await captureViaClientWasmFFmpeg(resolvedBlob, prevTime, onProgress);
    if ('dataUrl' in wasmRes) {
      wasmFallbackPreferredSet.add(resolvedBlob);
      return {
        dataUrl: wasmRes.dataUrl,
        width: wasmRes.width || width,
        height: wasmRes.height || height,
        method: 'wasm-ffmpeg',
        isSolidBlack: false,
        isFirefox,
      };
    }
    wasmFallbackError = wasmRes.error;

    // --- STAGE 7: Server-Side FFmpeg Frame Extraction Fallback (when Express backend is available) ---
    if (!serverBackendUnavailable) {
      const ffmpegRes = await captureViaServerFFmpeg(resolvedBlob, prevTime, onProgress);
      if ('dataUrl' in ffmpegRes) {
        serverFallbackPreferredSet.add(resolvedBlob);
        return {
          dataUrl: ffmpegRes.dataUrl,
          width: ffmpegRes.width || width,
          height: ffmpegRes.height || height,
          method: 'server-ffmpeg',
          isSolidBlack: false,
          isFirefox,
        };
      }
      serverFallbackError = ffmpegRes.error;
    }
  } else {
    wasmFallbackError = 'Source video blob unavailable (please re-select the .mp4 file).';
  }

  // Re-draw clean Canvas2D one last time so we never accidentally return a purple WebGL glitch
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(video, 0, 0, width, height);
  check = inspectCanvasPixels(ctx, width, height);

  if (check.allTransparent || (check.isUniformColor && !check.allBlack)) {
    const diag =
      serverFallbackError && serverFallbackError !== 'BACKEND_NOT_FOUND'
        ? `WASM FFmpeg: ${wasmFallbackError || 'failed'} | Server FFmpeg: ${serverFallbackError}`
        : `In-browser FFmpeg decoder failed: ${wasmFallbackError || 'unknown error'}`;

    throw new Error(
      isFirefox
        ? `Firefox blocked client pixel readback and fallback could not decode frame (${diag})`
        : `Video frame buffer could not be read (${diag}).`
    );
  }

  const dataUrl = canvas.toDataURL('image/png');
  if (!dataUrl || dataUrl === 'data:,') {
    throw new Error('Canvas generated empty data URL.');
  }

  return {
    dataUrl,
    width,
    height,
    method: 'canvas2d',
    isSolidBlack: check.allBlack,
    isFirefox,
  };
}
