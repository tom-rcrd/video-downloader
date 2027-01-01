(() => {
  const $ = (id) => document.getElementById(`services-${id}`);
  const panel = $('panel');
  const listEl = $('list');
  const errorEl = $('error');
  const refreshBtn = $('refresh-btn');
  const SEEN_KEY = 'services-seen';
  const MODELS = [
    ['qwen2.5:7b', 'qwen2.5:7b - recommandé (4,7 Go)'],
    ['qwen2.5:3b', 'qwen2.5:3b - PC modeste (1,9 Go)'],
  ];

  let status = null;
  let busy = null;
  let progress = null;
  let chosenModel = MODELS[0][0];

  // Chaque fonction annonce ce qu'elle apporte, ce qu'on perd sans elle, et les
  // programmes dont elle dépend.
  function describe(s) {
    const aiReady = s.ollama.ready && s.model.ready;
    return [
      {
        name: 'Télécharger des vidéos',
        gives: 'YouTube, Vimeo, TikTok, Twitter/X...',
        needs: [{
          name: 'yt-dlp', ready: s.ytdlp.ready,
          detail: s.ytdlp.ready ? `Version ${s.ytdlp.version}. À mettre à jour si des téléchargements échouent.` : "Absent : réinstalle l'application.",
          action: s.ytdlp.ready && ['ytdlp-update', 'Mettre à jour', 'Mise à jour...'],
        }],
      },
      {
        name: 'Optimiser une médiathèque',
        gives: 'Convertit les vidéos trop lourdes en H.264 1080p.',
        needs: [{
          name: 'FFmpeg', ready: s.ffmpeg.ready,
          detail: s.ffmpeg.ready ? 'Prêt' : "Absent : réinstalle l'application.",
        }],
      },
      {
        name: 'Assistant IA', feature: 'ai', enabled: s.features.ai,
        gives: 'Remplit la fiche à partir de la description (réalisateur, année, genre...) et nettoie le synopsis.',
        without: "Sans lui : tu remplis la fiche à la main, et la recherche de source alternative n'est pas disponible.",
        requires: s.ollama.installed ? 'Utilise Ollama, déjà installé.' : 'Nécessite Ollama et un modèle IA (plusieurs Go à télécharger).',
        needs: [
          {
            name: 'Ollama', ready: s.ollama.ready,
            detail: s.ollama.ready ? 'En marche' : s.ollama.installed ? 'Installé, mais arrêté' : "Fait tourner l'IA sur ton PC. Non installé, plus de 1 Go à télécharger.",
            action: !s.ollama.ready && (s.ollama.installed
              ? ['ollama-start', 'Démarrer', 'Démarrage...']
              : ['ollama-install', 'Installer', 'Téléchargement et installation, cela peut prendre plusieurs minutes...']),
          },
          {
            name: 'Modèle IA', ready: s.model.ready,
            detail: s.model.ready ? s.model.models.join(', ') : s.ollama.ready ? 'Aucun modèle installé' : "Disponible une fois Ollama en marche",
            models: s.ollama.ready && !s.model.ready,
            action: s.ollama.ready && !s.model.ready && ['model-pull', 'Télécharger', 'Téléchargement...'],
          },
        ],
      },
      {
        name: 'Recherche de source alternative', feature: 'search', enabled: s.features.search,
        gives: 'Cherche sur le web la page officielle de la vidéo (ARTE, INA...) et propose de compléter la fiche avec.',
        without: "Sans elle : seules les informations du lien collé sont utilisées.",
        requires: s.docker.installed
          ? "Utilise Docker Desktop, déjà installé, et l'Assistant IA."
          : "Nécessite l'Assistant IA et Docker Desktop (plusieurs Go, redémarrage de Windows).",
        needs: [
          { name: 'Assistant IA', ready: aiReady, detail: aiReady ? 'Prêt' : 'À terminer ci-dessus' },
          {
            name: 'Docker Desktop', ready: s.docker.ready,
            detail: s.docker.ready ? 'En marche' : s.docker.installed
              ? 'Installé, mais arrêté. Juste après son installation, redémarre Windows.'
              : "Fait tourner le moteur de recherche. Windows demandera une autorisation, puis un redémarrage. L'installer vaut acceptation de ses conditions d'utilisation (gratuit pour un usage personnel).",
            action: !s.docker.installed && ['docker-install', 'Installer', 'Téléchargement et installation, accepte la demande de Windows...'],
          },
          {
            name: 'SearxNG', ready: s.search.ready,
            detail: s.search.ready ? 'En marche' : s.docker.installed ? 'Arrêté. Au premier lancement, accepte les conditions dans la fenêtre de Docker.' : 'Le moteur de recherche, disponible une fois Docker installé',
            action: s.docker.installed && !s.search.ready && ['search-start', 'Démarrer', 'Démarrage...'],
          },
        ],
      },
    ];
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function renderNeed(need) {
    const li = el('li', need.ready ? 'ready' : '');
    const info = el('div', 'services-info');
    info.append(el('p', 'services-need-name', need.name));

    const [action, label, pending] = need.action || [];
    const active = action && busy === action;
    info.append(el('p', 'optimize-detail', active ? (progress?.message || pending) : need.detail));
    if (active && progress?.percent !== undefined) {
      const bar = el('div', 'progress-bar');
      const fill = el('div', 'progress-fill');
      fill.style.width = `${progress.percent}%`;
      bar.append(fill);
      info.append(bar, el('p', 'optimize-detail', `${progress.percent.toFixed(1)}% de ${(progress.total / 1e9).toFixed(1)} Go`));
    }
    if (need.models && !active) {
      const select = el('select');
      select.append(...MODELS.map(([value, text]) => new Option(text, value, false, value === chosenModel)));
      select.disabled = !!busy;
      select.addEventListener('change', () => (chosenModel = select.value));
      info.append(select);
    }
    li.append(el('span', 'services-dot'), info);

    if (active && action === 'model-pull') {
      const cancel = el('button', '', 'Annuler');
      cancel.type = 'button';
      cancel.addEventListener('click', () => window.api.servicesCancel());
      li.append(cancel);
    } else if (action) {
      const button = el('button', 'primary subtle', label);
      button.type = 'button';
      button.disabled = !!busy;
      button.addEventListener('click', () => runAction(action));
      li.append(button);
    }
    return li;
  }

  function renderFeature(item) {
    const li = el('li');
    const included = !item.feature;
    const ready = item.needs.every((need) => need.ready);
    const on = included || item.enabled;

    const header = el('label', 'services-header');
    const title = el('span', 'services-name', item.name);
    const [stateClass, stateText] = included ? ['ok', 'Inclus']
      : !on ? ['', 'Désactivé']
      : ready ? ['ok', 'Prêt'] : ['todo', 'À terminer'];
    header.append(title, el('span', `services-state ${stateClass}`, stateText));
    if (!included) {
      const toggle = el('input', 'services-switch');
      toggle.type = 'checkbox';
      toggle.setAttribute('role', 'switch');
      toggle.setAttribute('aria-label', item.name);
      toggle.checked = on;
      toggle.disabled = !!busy;
      toggle.addEventListener('change', () => setFeature(item.feature, toggle.checked));
      header.append(toggle);
    }
    li.append(header, el('p', 'optimize-detail', item.gives));
    if (!on) li.append(el('p', 'optimize-detail', item.without), el('p', 'optimize-detail', item.requires));
    if (on) {
      const needs = el('ul', 'services-needs');
      needs.append(...item.needs.map(renderNeed));
      li.append(needs);
    }
    return li;
  }

  function render() {
    if (status) listEl.replaceChildren(...describe(status).map(renderFeature));
  }

  function setError(message) {
    errorEl.textContent = message || '';
    errorEl.classList.toggle('hidden', !message);
  }

  async function refresh() {
    refreshBtn.disabled = true;
    refreshBtn.textContent = 'Vérification...';
    try {
      status = await window.api.servicesStatus();
      render();
    } finally {
      refreshBtn.disabled = false;
      refreshBtn.textContent = 'Actualiser';
    }
  }

  async function runAction(action) {
    setError('');
    busy = action;
    progress = null;
    render();
    try {
      await window.api.servicesRun({ action, model: chosenModel });
    } catch (err) {
      setError(String(err.message || err).replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, ''));
    } finally {
      busy = null;
      progress = null;
      await refresh();
      // Active les boutons IA sans redémarrer l'application.
      if (/^(ollama|model)-/.test(action)) await loadSettings();
    }
  }

  async function setFeature(name, enabled) {
    setError('');
    status.features = await window.api.servicesSetFeature({ name, enabled });
    render();
    await loadSettings();
    if (!enabled) return;
    // Ce qui est déjà installé démarre tout de suite ; le reste attend un clic.
    if (status.ollama.installed && !status.ollama.ready) await runAction('ollama-start');
    if (name === 'search' && status.docker.installed) await runAction('search-start');
  }

  window.openServices = () => {
    panel.classList.remove('hidden');
    setError('');
    refresh();
  };

  $('toggle').addEventListener('click', window.openServices);
  $('close-btn').addEventListener('click', () => panel.classList.add('hidden'));
  panel.addEventListener('click', (e) => {
    if (e.target === panel) panel.classList.add('hidden');
  });
  refreshBtn.addEventListener('click', refresh);
  window.api.onServicesProgress((data) => {
    if (data.action !== busy) return;
    progress = data;
    render();
  });

  // Au premier lancement, on montre ce qui reste à installer.
  if (!localStorage.getItem(SEEN_KEY)) {
    localStorage.setItem(SEEN_KEY, '1');
    window.openServices();
  }
})();
