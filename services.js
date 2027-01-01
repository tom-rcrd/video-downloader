const path = require('path');
const fs = require('fs');
const { execFile, spawn } = require('child_process');

// Programmes trop lourds ou interdits de redistribution (Docker Desktop) : ils ne
// peuvent pas être embarqués, l'appli les fait donc installer par winget.
const PACKAGES = {
  ollama: { id: 'Ollama.Ollama', page: 'https://ollama.com/download' },
  docker: { id: 'Docker.DockerDesktop', page: 'https://www.docker.com/products/docker-desktop/' },
};
const MODELS = new Set(['qwen2.5:7b', 'qwen2.5:3b']);

// yt-dlp doit suivre les changements des sites : la version embarquée vieillit vite
// et le dossier d'installation peut être en lecture seule. On met donc à jour une
// copie dans les données utilisateur, et la plus récente des deux est utilisée.
function createYtDlp({ binDir, userBinDir }) {
  const bundled = path.join(binDir, 'yt-dlp.exe');
  const updated = path.join(userBinDir, 'yt-dlp.exe');

  function currentPath() {
    try {
      const own = fs.statSync(updated).mtimeMs;
      return !fs.existsSync(bundled) || own >= fs.statSync(bundled).mtimeMs ? updated : bundled;
    } catch {
      return bundled;
    }
  }

  function update() {
    fs.mkdirSync(userBinDir, { recursive: true });
    const source = currentPath();
    if (source !== updated) fs.copyFileSync(source, updated);
    return new Promise((resolve, reject) => {
      execFile(updated, ['-U'], { windowsHide: true, timeout: 180000 }, (err, _stdout, stderr) => {
        if (err) reject(new Error(stderr.trim().split(/\r?\n/).pop() || 'La mise à jour de yt-dlp a échoué.'));
        else resolve();
      });
    });
  }

  return { currentPath, update };
}

function run(cmd, args, timeout = 10000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout }, (err, stdout) => resolve(err ? null : stdout.trim()));
  });
}

function wingetInstall(packageId) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'winget',
      [
        'install', '--exact', '--id', packageId, '--source', 'winget', '--silent',
        '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity',
      ],
      { windowsHide: true, stdio: 'ignore' }
    );
    child.on('error', reject);
    child.on('close', resolve);
  });
}

async function pullModel(baseUrl, model, signal, onProgress) {
  const res = await fetch(`${baseUrl}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model }),
    signal,
  });
  if (!res.ok) throw new Error(`Ollama a refusé le téléchargement (HTTP ${res.status}).`);

  const decoder = new TextDecoder();
  let buffer = '';
  let success = false;
  const handle = (line) => {
    if (!line.trim()) return;
    const data = JSON.parse(line);
    if (data.error) throw new Error(data.error);
    if (data.status === 'success') success = true;
    if (data.total) onProgress({ percent: ((data.completed || 0) / data.total) * 100, total: data.total });
  };
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    lines.forEach(handle);
  }
  handle(buffer);
  if (!success) throw new Error('Le téléchargement du modèle a été interrompu.');
}

function registerServices({
  ipcMain, shell, binDir, ytDlp, ollamaUrl, ollamaAppPath, dockerDesktopPath,
  getFeatures, setFeature, listModels, isOllamaReady, isDockerReady, isSearchReady, startOllama, startSearch,
}) {
  let running = null;

  async function getStatus() {
    const has = (file) => fs.existsSync(path.join(binDir, file));
    const ytDlpPath = ytDlp.currentPath();
    const [version, ollamaReady, models, dockerReady, searchReady] = await Promise.all([
      fs.existsSync(ytDlpPath) ? run(ytDlpPath, ['--version'], 30000) : null,
      isOllamaReady(), listModels(), isDockerReady(), isSearchReady(),
    ]);
    return {
      ytdlp: { ready: !!version, version },
      ffmpeg: { ready: (has('ffmpeg.exe') && has('ffprobe.exe')) || (await run('ffprobe', ['-version'])) !== null },
      ollama: { ready: ollamaReady, installed: ollamaReady || fs.existsSync(ollamaAppPath) },
      model: { ready: models.length > 0, models },
      docker: { ready: dockerReady, installed: dockerReady || fs.existsSync(dockerDesktopPath) },
      search: { ready: searchReady },
      features: getFeatures(),
      running,
    };
  }

  async function install(name, installedPath) {
    const { id, page } = PACKAGES[name];
    let code;
    try {
      code = await wingetInstall(id);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      shell.openExternal(page);
      throw new Error("L'installation automatique (winget) n'est pas disponible sur ce PC : la page de téléchargement officielle vient de s'ouvrir.");
    }
    // Certains codes de sortie signalent seulement un redémarrage à faire : la
    // présence du programme est plus fiable.
    if (!fs.existsSync(installedPath)) {
      throw new Error(`L'installation n'a pas abouti (code 0x${(code >>> 0).toString(16)}). Vérifie ta connexion et accepte la demande d'autorisation de Windows, puis réessaie.`);
    }
  }

  const actions = {
    'ytdlp-update': () => ytDlp.update(),
    'ollama-install': async (_opts, _signal, send) => {
      await install('ollama', ollamaAppPath);
      send({ message: "Lancement d'Ollama..." });
      await startOllama();
    },
    'ollama-start': () => startOllama(),
    'model-pull': ({ model }, signal, send) => {
      if (!MODELS.has(model)) throw new Error('Modèle inconnu.');
      return pullModel(ollamaUrl, model, signal, send);
    },
    'docker-install': () => install('docker', dockerDesktopPath),
    'search-start': (_opts, _signal, send) => startSearch((message) => send({ message })),
  };

  ipcMain.handle('services-status', getStatus);
  ipcMain.handle('services-set-feature', (_event, { name, enabled }) => setFeature(name, enabled));

  ipcMain.handle('services-run', async (event, { action, ...options }) => {
    if (!Object.hasOwn(actions, action)) throw new Error('Action inconnue.');
    if (running) throw new Error('Une installation est déjà en cours.');
    const controller = new AbortController();
    running = action;
    const cancel = () => controller.abort();
    ipcMain.on('services-cancel', cancel);
    const send = (data) => {
      if (!event.sender.isDestroyed()) event.sender.send('services-progress', { action, ...data });
    };
    try {
      await actions[action](options, controller.signal, send);
      return { cancelled: false };
    } catch (err) {
      if (controller.signal.aborted) return { cancelled: true };
      throw err;
    } finally {
      ipcMain.removeListener('services-cancel', cancel);
      running = null;
    }
  });
}

module.exports = { createYtDlp, registerServices };
