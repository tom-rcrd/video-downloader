// Récupère dans bin/ les programmes embarqués par l'installateur, depuis leurs
// dépôts officiels, en vérifiant leur empreinte SHA-256.
//   node scripts/fetch-tools.js          -> seulement ce qui manque
//   node scripts/fetch-tools.js --force  -> tout retélécharger (dernières versions)
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const BIN_DIR = path.join(__dirname, '..', 'bin');
// Le tar de Windows lit les .zip ; celui de Git Bash, non.
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const force = process.argv.includes('--force');

const TOOLS = [
  {
    name: 'yt-dlp',
    base: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download',
    asset: 'yt-dlp.exe',
    sums: 'SHA2-256SUMS',
    provides: ['yt-dlp.exe'],
    license: { file: 'yt-dlp.txt', url: 'https://raw.githubusercontent.com/yt-dlp/yt-dlp/master/THIRD_PARTY_LICENSES.txt' },
  },
  {
    name: 'ffmpeg',
    // Version figée volontairement : à partir de la 8.1.2, l'encodage par carte
    // graphique exige un pilote NVIDIA 610 ou plus récent.
    base: 'https://github.com/GyanD/codexffmpeg/releases/download/8.0.1',
    asset: 'ffmpeg-8.0.1-full_build-shared.zip',
    sha256: 'e4a40b46e3a3f3e5f2ed28352bd1fd6c733ae3808a8743682ef7f0d4e20c7d51',
    provides: ['ffmpeg.exe', 'ffprobe.exe'],
    pick: (file) => /\.dll$/i.test(file) || ['ffmpeg.exe', 'ffprobe.exe'].includes(path.basename(file)),
    license: { file: 'ffmpeg.txt', fromArchive: 'LICENSE' },
  },
  {
    name: 'deno',
    base: 'https://github.com/denoland/deno/releases/latest/download',
    asset: 'deno-x86_64-pc-windows-msvc.zip',
    sums: 'deno-x86_64-pc-windows-msvc.zip.sha256sum',
    provides: ['deno.exe'],
    pick: (file) => path.basename(file) === 'deno.exe',
    license: { file: 'deno.txt', url: 'https://raw.githubusercontent.com/denoland/deno/main/LICENSE.md' },
  },
];

const SOURCES = `Programmes tiers distribués avec aDownloader, non modifiés :

- yt-dlp  : https://github.com/yt-dlp/yt-dlp (Unlicense, composants tiers inclus)
- FFmpeg  : https://github.com/GyanD/codexffmpeg/releases/tag/8.0.1 (GPL v3) - sources : https://git.ffmpeg.org/ffmpeg.git
- Deno    : https://github.com/denoland/deno (MIT)
`;

async function get(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} : HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// Deux formats existent : "empreinte  fichier" et la sortie de Get-FileHash (deno).
function expectedHash(text, asset) {
  const line = text.split(/\r?\n/).find((l) => l.trim().split(/[\s*]+/).pop() === asset);
  const match = (line || text).match(/\b[0-9a-f]{64}\b/gi);
  return match && match.length === 1 ? match[0].toLowerCase() : null;
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

async function fetchTool(tool) {
  if (!force && tool.provides.every((f) => fs.existsSync(path.join(BIN_DIR, f)))) {
    console.log(`${tool.name} : déjà présent`);
    return;
  }
  console.log(`${tool.name} : téléchargement...`);
  const [data, sums] = await Promise.all([
    get(`${tool.base}/${tool.asset}`),
    tool.sums ? get(`${tool.base}/${tool.sums}`) : null,
  ]);
  const expected = tool.sha256 || expectedHash(sums.toString('utf8'), tool.asset);
  const actual = crypto.createHash('sha256').update(data).digest('hex');
  if (!expected || actual !== expected) {
    throw new Error(`${tool.name} : empreinte SHA-256 incorrecte (attendue ${expected}, obtenue ${actual})`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adownloader-tools-'));
  try {
    let license;
    if (tool.pick) {
      const archive = path.join(tmp, tool.asset);
      const extracted = path.join(tmp, 'x');
      fs.mkdirSync(extracted);
      fs.writeFileSync(archive, data);
      execFileSync(TAR, ['-xf', archive, '-C', extracted]);
      const files = walk(extracted);
      // Le numéro des DLL de ffmpeg change selon la version.
      if (tool.name === 'ffmpeg') {
        for (const f of fs.readdirSync(BIN_DIR)) if (f.endsWith('.dll')) fs.rmSync(path.join(BIN_DIR, f));
      }
      for (const file of files.filter(tool.pick)) {
        fs.copyFileSync(file, path.join(BIN_DIR, path.basename(file)));
      }
      const licenseFile = files.find((f) => path.basename(f) === tool.license.fromArchive);
      if (licenseFile) license = fs.readFileSync(licenseFile);
    } else {
      fs.writeFileSync(path.join(BIN_DIR, tool.asset), data);
    }
    license = license || (await get(tool.license.url));
    fs.writeFileSync(path.join(BIN_DIR, 'licences', tool.license.file), license);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const missing = tool.provides.filter((f) => !fs.existsSync(path.join(BIN_DIR, f)));
  if (missing.length) throw new Error(`${tool.name} : ${missing.join(', ')} absent de l'archive`);
  console.log(`${tool.name} : OK`);
}

(async () => {
  fs.mkdirSync(path.join(BIN_DIR, 'licences'), { recursive: true });
  fs.writeFileSync(path.join(BIN_DIR, 'licences', 'SOURCES.txt'), SOURCES);
  await Promise.all(TOOLS.map(fetchTool));
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
