(() => {
  const $ = (id) => document.getElementById(`optimize-${id}`);
  const toggle = $('toggle');
  const panel = $('panel');
  const sourceInput = $('source');
  const destinationInput = $('destination');
  const sameFolderInput = $('same-folder');
  const encoderSelect = $('encoder');
  const errorEl = $('error');
  const summaryEl = $('summary');
  const listEl = $('list');
  const progressEl = $('progress');
  const progressFill = $('progress-fill');
  const progressText = $('progress-text');
  const scanBtn = $('scan-btn');
  const startBtn = $('start-btn');
  const openBtn = $('open-btn');
  const cancelBtn = $('cancel-btn');

  const FOLDERS_KEY = 'optimize-folders';
  let rows = new Map();
  let outputFolder = '';
  let gpuChecked = false;

  function formatSize(bytes) {
    return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} Go` : `${Math.max(1, Math.round(bytes / 1e6))} Mo`;
  }

  // Electron préfixe les erreurs venues du processus principal.
  function cleanError(err) {
    return String(err.message || err).replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');
  }

  function setError(message) {
    errorEl.textContent = message || '';
    errorEl.classList.toggle('hidden', !message);
  }

  function setSummary(message) {
    summaryEl.textContent = message || '';
    summaryEl.classList.toggle('hidden', !message);
  }

  function selectedIds() {
    return [...rows].filter(([, row]) => !row.done && row.checkbox.checked).map(([id]) => id);
  }

  function updateStartButton() {
    const count = selectedIds().length;
    startBtn.textContent = `Convertir (${count})`;
    startBtn.disabled = count === 0;
  }

  function setBusy(busy) {
    scanBtn.classList.toggle('hidden', busy);
    startBtn.classList.toggle('hidden', busy || ![...rows.values()].some((row) => !row.done));
    cancelBtn.classList.toggle('hidden', !busy);
    cancelBtn.disabled = false;
    progressEl.classList.toggle('hidden', !busy);
    for (const el of [$('source-btn'), $('destination-btn'), sameFolderInput, encoderSelect]) el.disabled = busy;
    for (const row of rows.values()) row.checkbox.disabled = busy || row.done;
    if (!busy) toggle.textContent = 'Optimiser';
    updateStartButton();
  }

  function setProgress(percent, text) {
    progressFill.style.width = `${percent}%`;
    progressText.textContent = text;
  }

  function resetResults() {
    rows = new Map();
    listEl.replaceChildren();
    listEl.classList.add('hidden');
    openBtn.classList.add('hidden');
    startBtn.classList.add('hidden');
    setSummary('');
    setError('');
  }

  function addRow(name, detail, item) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const text = document.createElement('span');
    const nameEl = document.createElement('span');
    const detailEl = document.createElement('span');
    nameEl.className = 'optimize-name';
    nameEl.textContent = name;
    detailEl.className = 'optimize-detail';
    detailEl.textContent = detail;
    text.append(nameEl, detailEl);
    if (item) {
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = true;
      checkbox.addEventListener('change', updateStartButton);
      label.append(checkbox);
      rows.set(item.id, { li, checkbox, detailEl, name, size: item.size, done: false });
    } else {
      li.className = 'failed';
    }
    label.append(text);
    li.append(label);
    listEl.append(li);
  }

  function renderScan(result) {
    outputFolder = result.destination;
    for (const item of result.items) {
      const details = [formatSize(item.size), ...item.reasons];
      if (item.hdr) details.push('HDR converti en SDR');
      if (item.droppedSubtitles) details.push(`${item.droppedSubtitles} sous-titre(s) incompatible(s) ignoré(s)`);
      addRow(item.rel, details.join(' · '), item);
    }
    for (const { rel, error } of result.errors) addRow(rel, `Ignoré : ${error}`);
    listEl.classList.toggle('hidden', listEl.children.length === 0);

    const size = result.items.reduce((sum, item) => sum + item.size, 0);
    const parts = [
      `${result.total} vidéo(s) trouvée(s)`,
      `${result.items.length} à convertir${result.items.length ? ` (${formatSize(size)})` : ''}`,
      `${result.light} déjà légère(s)`,
    ];
    if (result.alreadyDone) parts.push(`${result.alreadyDone} déjà convertie(s)`);
    if (result.errors.length) parts.push(`${result.errors.length} ignorée(s)`);
    setSummary(parts.join(', ') + '.');
  }

  async function checkGpu() {
    if (gpuChecked) return;
    gpuChecked = true;
    if (!(await window.api.optimizeHasGpu())) return;
    encoderSelect.prepend(new Option('Carte graphique NVIDIA (rapide)', 'gpu'));
    encoderSelect.value = 'gpu';
  }

  async function chooseInto(input) {
    const folder = await window.api.chooseFolder();
    if (!folder) return;
    input.value = folder;
    foldersChanged();
  }

  function showDestination() {
    for (const id of ['destination-label', 'destination-row']) $(id).classList.toggle('hidden', sameFolderInput.checked);
  }

  // Une analyse ne vaut que pour les dossiers avec lesquels elle a été faite.
  function foldersChanged() {
    localStorage.setItem(FOLDERS_KEY, JSON.stringify({
      source: sourceInput.value,
      destination: destinationInput.value,
      sameFolder: sameFolderInput.checked,
    }));
    showDestination();
    resetResults();
  }

  const saved = JSON.parse(localStorage.getItem(FOLDERS_KEY) || '{}');
  sourceInput.value = saved.source || '';
  destinationInput.value = saved.destination || '';
  sameFolderInput.checked = !!saved.sameFolder;
  showDestination();
  sameFolderInput.addEventListener('change', foldersChanged);

  toggle.addEventListener('click', () => {
    panel.classList.remove('hidden');
    checkGpu();
  });
  // Fermer la fenêtre n'interrompt pas la conversion : le bouton en affiche l'avancement.
  $('close-btn').addEventListener('click', () => panel.classList.add('hidden'));
  panel.addEventListener('click', (e) => {
    if (e.target === panel) panel.classList.add('hidden');
  });
  $('source-btn').addEventListener('click', () => chooseInto(sourceInput));
  $('destination-btn').addEventListener('click', () => chooseInto(destinationInput));
  openBtn.addEventListener('click', () => window.api.openFolder(outputFolder));
  cancelBtn.addEventListener('click', () => {
    cancelBtn.disabled = true;
    window.api.optimizeCancel();
  });

  scanBtn.addEventListener('click', async () => {
    resetResults();
    setBusy(true);
    setProgress(0, 'Recherche des vidéos...');
    try {
      const result = await window.api.optimizeScan({
        source: sourceInput.value,
        destination: destinationInput.value,
        sameFolder: sameFolderInput.checked,
      });
      if (result.cancelled) setSummary('Analyse annulée.');
      else renderScan(result);
    } catch (err) {
      setError(cleanError(err));
    } finally {
      setBusy(false);
    }
  });

  startBtn.addEventListener('click', async () => {
    const ids = selectedIds();
    setError('');
    setBusy(true);
    setProgress(0, 'Démarrage...');
    try {
      const result = await window.api.optimizeStart({ ids, encoder: encoderSelect.value });
      const parts = [`${result.converted} vidéo(s) convertie(s)`];
      if (result.converted) parts.push(`${formatSize(result.before)} → ${formatSize(result.after)}`);
      if (result.failed) parts.push(`${result.failed} échec(s)`);
      setSummary(`${result.cancelled ? 'Conversion annulée : ' : 'Terminé : '}${parts.join(', ')}.`);
      openBtn.classList.toggle('hidden', !result.converted);
    } catch (err) {
      setError(cleanError(err));
    } finally {
      for (const row of rows.values()) row.li.classList.remove('current');
      setBusy(false);
    }
  });

  window.api.onOptimizeProgress((data) => {
    if (data.type === 'scan') {
      setProgress((data.done / data.total) * 100, `Analyse ${data.done} / ${data.total}`);
      return;
    }
    const row = rows.get(data.id);
    if (!row) return;
    if (data.type === 'file') {
      if (!row.li.classList.contains('current')) {
        row.li.classList.remove('failed');
        row.li.classList.add('current');
        row.li.scrollIntoView({ block: 'nearest' });
      }
      const parts = [`Vidéo ${data.position} / ${data.total}`, `${data.percent.toFixed(1)}%`];
      if (data.speed) parts.push(`${data.speed.toFixed(1)}x`);
      if (data.eta != null) parts.push(`reste ${formatDuration(data.eta)}`);
      setProgress(data.percent, parts.join(' - '));
      toggle.textContent = `Optimiser (${data.position}/${data.total})`;
      return;
    }
    row.li.classList.remove('current');
    if (data.type === 'file-done') {
      row.done = true;
      row.checkbox.checked = false;
      row.li.classList.add('done');
      row.detailEl.textContent = `Converti : ${formatSize(row.size)} → ${formatSize(data.size)}`;
    } else {
      row.li.classList.add('failed');
      row.detailEl.textContent = `Échec : ${data.error}`;
    }
  });
})();
