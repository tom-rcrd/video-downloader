const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');

const VIDEO_EXTENSIONS = new Set(['.mkv', '.mp4', '.avi', '.m4v', '.mov', '.webm']);
const MAX_WIDTH = 1920;
const MAX_BITRATE = 6_000_000;
const PROBE_CONCURRENCY = 4;
// Sous-dossier du dossier analysé qui reçoit les résultats quand on ne choisit pas de
// destination. Il est toujours ignoré par l'analyse.
const OUTPUT_FOLDER = 'aOut';
const HDR_TRANSFERS = new Set(['smpte2084', 'arib-std-b67']);
// Sous-titres que le MKV accepte tels quels. Ceux des MP4 (mov_text) doivent être
// convertis en SRT, sinon ffmpeg refuse tout le fichier. Les autres sont ignorés.
const SUBTITLES_COPY = new Set(['subrip', 'ass', 'ssa', 'webvtt', 'hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle']);
const SUBTITLES_TO_SRT = new Set(['mov_text', 'text']);

function resolveTool(name, binDir) {
  const bundled = path.join(binDir, `${name}.exe`);
  return fs.existsSync(bundled) ? bundled : name;
}

function toolError(err) {
  return err.code === 'ENOENT'
    ? new Error("ffmpeg est introuvable : installe-le (winget install Gyan.FFmpeg) puis relance l'application.")
    : err;
}

function probe(ffprobe, file, signal, options = ['-show_streams', '-show_format']) {
  return new Promise((resolve, reject) => {
    execFile(
      ffprobe,
      ['-v', 'error', ...options, '-of', 'json', file],
      { maxBuffer: 20 * 1024 * 1024, windowsHide: true, signal },
      (err, stdout) => {
        if (err) return reject(toolError(err));
        try {
          resolve(JSON.parse(stdout));
        } catch (parseErr) {
          reject(parseErr);
        }
      }
    );
  });
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

async function listVideos(dir, signal, unreadable) {
  signal?.throwIfAborted();
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    unreadable.push({ rel: dir, error: err.message });
    return [];
  }
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== OUTPUT_FOLDER) files.push(...(await listVideos(full, signal, unreadable)));
    } else if (entry.isFile() && VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) files.push(full);
  }
  return files;
}

// film.avi et film.mp4 dans le même dossier donneraient tous deux film.mkv :
// dans ce cas seulement, on garde l'ancienne extension dans le nom.
function planOutputs(src, dst, files) {
  const stemOf = (file) => {
    const rel = path.relative(src, file);
    return rel.slice(0, rel.length - path.extname(rel).length);
  };
  const counts = new Map();
  for (const file of files) {
    const key = stemOf(file).toLowerCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return files.map((file) => {
    const stem = stemOf(file);
    const name = counts.get(stem.toLowerCase()) > 1 ? path.relative(src, file) : stem;
    return path.join(dst, `${name}.mkv`);
  });
}

function describe(info) {
  const streams = info.streams || [];
  // Les miniatures intégrées sont exposées comme des pistes vidéo.
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!video) return null;

  const width = video.width || 0;
  const bitrate = Number(info.format?.bit_rate) || 0;
  const tenBit = /1[0-6](le|be)$/.test(video.pix_fmt || '');
  const dolbyVision = (video.side_data_list || []).find((d) => d.dv_profile !== undefined);

  const reasons = [];
  if (video.codec_name !== 'h264') reasons.push(`codec ${(video.codec_name || 'inconnu').toUpperCase()}`);
  if (width > MAX_WIDTH) reasons.push(`${width} px de large`);
  if (bitrate > MAX_BITRATE) reasons.push(`${(bitrate / 1e6).toFixed(1)} Mbit/s`);
  if (!bitrate) reasons.push('débit inconnu');
  if (tenBit) reasons.push('10 bits');

  return {
    reasons,
    duration: Number(info.format?.duration) || 0,
    tenBit,
    transfer: video.color_transfer,
    videoIndex: video.index,
    // Le profil 5 n'a pas d'image de base exploitable : couleurs vertes/violettes.
    unsupported: dolbyVision?.dv_profile === 5 ? 'Dolby Vision profil 5 non pris en charge' : null,
    audio: streams.filter((s) => s.codec_type === 'audio').map((s) => s.index),
    subtitles: streams
      .filter((s) => s.codec_type === 'subtitle')
      .map((s) => ({
        index: s.index,
        codec: SUBTITLES_COPY.has(s.codec_name) ? 'copy' : SUBTITLES_TO_SRT.has(s.codec_name) ? 'srt' : null,
      })),
    // Polices des sous-titres ASS ; le MKV exige un nom et un type MIME.
    attachments: streams
      .filter((s) => s.codec_type === 'attachment' && s.tags?.filename && s.tags?.mimetype)
      .map((s) => s.index),
  };
}

// Certains fichiers n'indiquent le HDR que dans les images, pas dans l'en-tête.
async function detectHdr(ffprobe, file, media, signal) {
  let { transfer } = media;
  if (media.tenBit && (!transfer || transfer === 'unknown')) {
    const info = await probe(ffprobe, file, signal, [
      '-select_streams', String(media.videoIndex),
      '-read_intervals', '%+#1',
      '-show_entries', 'frame=color_transfer',
    ]);
    transfer = info.frames?.[0]?.color_transfer;
  }
  return HDR_TRANSFERS.has(transfer) ? transfer : null;
}

async function scan({ source, destination, sameFolder = false, ffprobe, signal, onProgress = () => {} }) {
  if (!source) throw new Error('Choisis un dossier à analyser.');
  if (!sameFolder && !destination) throw new Error('Choisis un dossier de destination.');
  const src = path.resolve(source);
  const dst = sameFolder ? path.join(src, OUTPUT_FOLDER) : path.resolve(destination);
  if (!fs.existsSync(src)) throw new Error('Le dossier source est introuvable.');
  if (!sameFolder && isInside(src, dst)) throw new Error('La destination doit être hors du dossier source.');

  const errors = [];
  const files = await listVideos(src, signal, errors);
  const outputs = planOutputs(src, dst, files);
  const items = [];
  let light = 0;
  let alreadyDone = 0;
  let done = 0;
  let next = 0;

  async function worker() {
    while (next < files.length) {
      signal?.throwIfAborted();
      const i = next++;
      const input = files[i];
      const rel = path.relative(src, input);
      if (fs.existsSync(outputs[i])) {
        alreadyDone++;
      } else {
        try {
          const media = describe(await probe(ffprobe, input, signal));
          if (!media) errors.push({ rel, error: 'aucune piste vidéo' });
          else if (media.reasons.length === 0) light++;
          else if (media.unsupported) errors.push({ rel, error: media.unsupported });
          else {
            const { size } = await fs.promises.stat(input);
            const hdr = await detectHdr(ffprobe, input, media, signal);
            items.push({ id: i, rel, input, output: outputs[i], size, hdr, ...media });
          }
        } catch (err) {
          if (signal?.aborted || /^ffmpeg est introuvable/.test(err.message)) throw err;
          errors.push({ rel, error: 'fichier illisible' });
        }
      }
      onProgress({ done: ++done, total: files.length });
    }
  }
  await Promise.all(Array.from({ length: PROBE_CONCURRENCY }, worker));

  items.sort((a, b) => a.id - b.id);
  return { items, destination: dst, total: files.length, light, alreadyDone, errors };
}

function buildArgs(item, output, encoder) {
  const filters = [`scale=w='min(${MAX_WIDTH},trunc(iw/2)*2)':h=-2`];
  if (item.hdr) {
    filters.push(
      `zscale=tin=${item.hdr}:pin=bt2020:min=bt2020nc:t=linear:npl=100`,
      'format=gbrpf32le',
      'zscale=p=bt709',
      'tonemap=hable:desat=0',
      'zscale=t=bt709:m=bt709:r=tv',
      // Sans cela, la sortie garde l'étiquette et les métadonnées HDR de la source.
      'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709',
      'sidedata=mode=delete:type=MASTERING_DISPLAY_METADATA',
      'sidedata=mode=delete:type=CONTENT_LIGHT_LEVEL'
    );
  }
  filters.push('format=yuv420p');

  const args = ['-nostdin', '-v', 'error', '-nostats', '-progress', 'pipe:1', '-y', '-i', item.input];
  args.push('-map', `0:${item.videoIndex}`);
  for (const index of item.audio) args.push('-map', `0:${index}`);
  const subtitles = item.subtitles.filter((s) => s.codec);
  for (const s of subtitles) args.push('-map', `0:${s.index}`);
  for (const index of item.attachments) args.push('-map', `0:${index}`);

  args.push('-vf', filters.join(','));
  if (encoder === 'gpu') {
    args.push('-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', '23', '-b:v', '0', '-spatial-aq', '1');
  } else {
    args.push('-c:v', 'libx264', '-preset', 'medium', '-crf', '21');
  }
  args.push('-maxrate', '5M', '-bufsize', '10M');
  args.push('-c:a', 'aac', '-ac', '2', '-b:a', '192k');
  subtitles.forEach((s, i) => args.push(`-c:s:${i}`, s.codec));
  args.push('-c:t', 'copy', '-f', 'matroska', output);
  return args;
}

function runFfmpeg(ffmpeg, args, duration, signal, onProgress) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(ffmpeg, args, { windowsHide: true });
    const abort = () => child.kill();
    signal?.addEventListener('abort', abort, { once: true });
    let stderr = '';
    let buffer = '';
    let time = 0;
    child.stdout.on('data', (data) => {
      buffer += data;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      for (const line of lines) {
        const [key, value] = line.split('=');
        if (key === 'out_time_us') time = Number(value) / 1e6 || time;
        if (key === 'speed') {
          const speed = parseFloat(value) || 0;
          onProgress({
            percent: duration ? Math.min(100, (time / duration) * 100) : 0,
            speed,
            eta: duration && speed ? Math.max(0, (duration - time) / speed) : null,
          });
        }
      }
    });
    child.stderr.on('data', (data) => (stderr = (stderr + data).slice(-4000)));
    child.on('error', (err) => {
      signal?.removeEventListener('abort', abort);
      reject(toolError(err));
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else if (code !== 0) reject(new Error(stderr.trim().split(/\r?\n/).pop() || `ffmpeg a échoué (code ${code}).`));
      else resolve();
    });
  });
}

async function convert(item, { ffmpeg, ffprobe, encoder, signal, onProgress = () => {} }) {
  const part = `${item.output}.part`;
  await fs.promises.mkdir(path.dirname(item.output), { recursive: true });
  try {
    await runFfmpeg(ffmpeg, buildArgs(item, part, encoder), item.duration, signal, onProgress);
    // Une source abîmée ou un partage réseau coupé peut donner un fichier tronqué
    // sans que ffmpeg ne signale d'échec.
    const result = await probe(ffprobe, part, signal);
    const duration = Number(result.format?.duration) || 0;
    if (item.duration && duration < item.duration - Math.max(5, item.duration * 0.02)) {
      throw new Error('La vidéo obtenue est plus courte que l\'originale (source abîmée ou lecture interrompue).');
    }
    if (fs.existsSync(item.output)) throw new Error('Un fichier du même nom existe déjà dans la destination.');
    await fs.promises.rename(part, item.output);
    return (await fs.promises.stat(item.output)).size;
  } catch (err) {
    await fs.promises.rm(part, { force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    throw err;
  }
}

// La présence de h264_nvenc dans ffmpeg ne dit rien de la carte ni du pilote :
// seul un vrai petit encodage permet de savoir s'il marche.
function hasNvenc(ffmpeg) {
  return new Promise((resolve) => {
    execFile(
      ffmpeg,
      ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=256x256:d=0.2', '-c:v', 'h264_nvenc', '-f', 'null', '-'],
      { windowsHide: true, timeout: 15000 },
      (err) => resolve(!err)
    );
  });
}

function registerOptimizer({ ipcMain, app, powerSaveBlocker, binDir }) {
  const ffmpeg = resolveTool('ffmpeg', binDir);
  const ffprobe = resolveTool('ffprobe', binDir);
  let current = null;
  let plan = new Map();

  async function exclusive(task) {
    if (current) throw new Error('Une optimisation est déjà en cours.');
    const controller = new AbortController();
    current = controller;
    const blocker = powerSaveBlocker.start('prevent-app-suspension');
    try {
      return await task(controller.signal);
    } catch (err) {
      if (controller.signal.aborted) return { cancelled: true };
      throw err;
    } finally {
      powerSaveBlocker.stop(blocker);
      current = null;
    }
  }

  const sender = (event) => (data) => {
    if (!event.sender.isDestroyed()) event.sender.send('optimize-progress', data);
  };

  ipcMain.handle('optimize-has-gpu', () => hasNvenc(ffmpeg));

  ipcMain.handle('optimize-scan', (event, { source, destination, sameFolder }) =>
    exclusive(async (signal) => {
      plan = new Map();
      const send = sender(event);
      const result = await scan({
        source, destination, sameFolder, ffprobe, signal,
        onProgress: (p) => send({ type: 'scan', ...p }),
      });
      plan = new Map(result.items.map((item) => [item.id, item]));
      return {
        ...result,
        items: result.items.map(({ id, rel, size, duration, reasons, hdr, subtitles }) => ({
          id, rel, size, duration, reasons, hdr: !!hdr,
          droppedSubtitles: subtitles.filter((s) => !s.codec).length,
        })),
      };
    })
  );

  ipcMain.handle('optimize-start', (event, { ids, encoder }) =>
    exclusive(async (signal) => {
      const send = sender(event);
      const items = ids.map((id) => plan.get(id)).filter(Boolean);
      const summary = { converted: 0, failed: 0, before: 0, after: 0, cancelled: false };
      for (const [position, item] of items.entries()) {
        if (signal.aborted) break;
        const base = { id: item.id, position: position + 1, total: items.length };
        send({ type: 'file', ...base, percent: 0 });
        try {
          const size = await convert(item, {
            ffmpeg, ffprobe, encoder, signal,
            onProgress: (p) => send({ type: 'file', ...base, ...p }),
          });
          summary.converted++;
          summary.before += item.size;
          summary.after += size;
          plan.delete(item.id);
          send({ type: 'file-done', ...base, size });
        } catch (err) {
          if (signal.aborted) break;
          // Un fichier en échec ne doit pas bloquer le reste de la médiathèque.
          summary.failed++;
          send({ type: 'file-error', ...base, error: err.message });
        }
      }
      summary.cancelled = signal.aborted;
      return summary;
    })
  );

  ipcMain.on('optimize-cancel', () => current?.abort());
  app.on('before-quit', () => current?.abort());
}

module.exports = { registerOptimizer, scan, convert, hasNvenc };
