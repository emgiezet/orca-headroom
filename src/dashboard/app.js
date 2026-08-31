// Stale data threshold: 2 hours (see README)
const STALE_THRESHOLD_MS = 2 * 60 * 60 * 1000;

const UNITS = [
  { limit: 1e9, suffix: ' B', digits: 2 },
  { limit: 1e6, suffix: ' M', digits: 2 },
  { limit: 1e3, suffix: ' K', digits: 1 },
];

function tokens(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  for (const unit of UNITS) {
    if (Math.abs(value) >= unit.limit) return `${(value / unit.limit).toFixed(unit.digits)}${unit.suffix}`;
  }
  return String(Math.round(value));
}

function usd(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `$${value.toFixed(2)}` : null;
}

function percent(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(2)}%` : null;
}

function setText(id, text) {
  const node = document.getElementById(id);
  if (text === null || text === undefined) {
    node.hidden = true;
    return;
  }
  node.hidden = false;
  node.textContent = text;
}

function setBlock(id, visible) {
  document.getElementById(id).hidden = !visible;
}

const BANNERS = {
  'schema-mismatch': 'Nierozpoznany schemat danych headrooma — pokazuję tylko pola, które rozumiem.',
  'no-proxy': 'Brak proxy headrooma: dane z 30-dniowego ledgera, bez cache i bez sesji.',
  'no-data': (headroomDir) => `headroom jeszcze nic nie zapisał w ${headroomDir}. Włącz proxy headrooma (ustaw HEADROOM_PROXY_URL w zmiennych środowiskowych) lub sprawdź ustawienie headroomDir pluginu.`,
  'proxy-unparsable': 'proxy_savings.json nie dał się sparsować — pokazuję ostatni dobry stan.',
};

function renderBanners(warnings, headroomDir) {
  const node = document.getElementById('banners');
  const messages = warnings.map((code) => {
    const banner = BANNERS[code];
    return typeof banner === 'function' ? banner(headroomDir) : banner;
  }).filter(Boolean);
  node.hidden = messages.length === 0;
  node.textContent = messages.join(' ');
}

function renderRows(listId, blockId, rows, total) {
  const list = document.getElementById(listId);
  list.textContent = '';
  setBlock(blockId, rows.length > 0);
  for (const row of rows) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = row.label;
    const bar = document.createElement('span');
    bar.className = 'bar';
    const fill = document.createElement('span');
    fill.style.width = total > 0 ? `${Math.max(1, Math.round((row.value / total) * 100))}%` : '0%';
    bar.append(fill);
    const value = document.createElement('span');
    value.className = 'value';
    value.textContent = row.detail;
    item.append(label, bar, value);
    list.append(item);
  }
}

function renderHistory(points) {
  const valid = points.filter((point) => Number.isFinite(point?.tokensRemoved));
  setBlock('history-block', valid.length > 0);
  if (valid.length === 0) return;
  const canvas = document.getElementById('history');
  const context = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  context.clearRect(0, 0, width, height);
  const step = Math.max(1, Math.ceil(valid.length / width));
  const sampled = [];
  for (let i = 0; i < valid.length; i += step) {
    sampled.push(valid.slice(i, i + step).reduce((sum, point) => sum + point.tokensRemoved, 0));
  }
  const peak = Math.max(...sampled, 1);
  const barWidth = width / sampled.length;
  context.fillStyle = '#7aa2f7';
  sampled.forEach((value, index) => {
    const barHeight = Math.max(1, (value / peak) * (height - 4));
    context.fillRect(index * barWidth, height - barHeight, Math.max(1, barWidth - 1), barHeight);
  });
}

function render(snapshot) {
  renderBanners(snapshot.warnings ?? [], snapshot.headroomDir);
  const headlineTokens = tokens(snapshot.headline.tokensRemoved);
  setText('tokens', snapshot.mode === 'missing' ? 'brak danych' : (headlineTokens ? `${headlineTokens} tokenów usuniętych` : null));
  const headlinePercent = percent(snapshot.headline.percent);
  setText('percent', headlinePercent ? `${headlinePercent} wejścia wyciętego` : null);
  const compressionValue = usd(snapshot.compressionUsd);
  setText('compression', compressionValue ? `${compressionValue} oszczędności z kompresji (lifetime.compression_savings_usd)` : null);
  const liveTokens = tokens(snapshot.headline.liveTokens);
  setText('live', snapshot.headline.liveEvents > 0 && liveTokens ? `+${liveTokens} doliczone z ledgera na żywo` : null);

  const session = snapshot.session;
  setBlock('session-block', Boolean(session && session.tokensSaved !== null));
  if (session && session.tokensSaved !== null) {
    const parts = [`${tokens(session.tokensSaved)} tokenów`];
    if (session.requests !== null) parts.push(`${session.requests} requestów`);
    if (usd(session.compressionUsd)) parts.push(usd(session.compressionUsd));
    if (session.startedAt) parts.push(`od ${new Date(session.startedAt).toLocaleString()}`);
    setText('session', parts.join(' · '));
  }

  const cache = snapshot.cache;
  const hasCache = Boolean(cache && cache.savingsUsd !== null);
  setBlock('cache-block', hasCache);
  if (hasCache) {
    const parts = [`${usd(cache.savingsUsd)} z prompt caching`];
    if (percent(cache.hitRate)) parts.push(`hit rate ${percent(cache.hitRate)}`);
    if (tokens(cache.readTokens)) parts.push(`${tokens(cache.readTokens)} tokenów z cache`);
    setText('cache', parts.join(' · '));
  }

  const models = (snapshot.models ?? []).map((row) => ({
    label: row.model,
    value: row.tokensRemoved,
    detail: [tokens(row.tokensRemoved), percent(row.percent)].filter(Boolean).join(' · '),
  }));
  renderRows('models', 'models-block', models, models.reduce((sum, row) => sum + row.value, 0));

  const clients = (snapshot.clients ?? []).map((row) => ({
    label: row.client,
    value: row.tokensRemoved,
    detail: [tokens(row.tokensRemoved), `${row.calls} wywołań`].filter(Boolean).join(' · '),
  }));
  renderRows('clients', 'clients-block', clients, clients.reduce((sum, row) => sum + row.value, 0));

  renderHistory(snapshot.history ?? []);

  const freshness = document.getElementById('freshness');
  if (!snapshot.lastActivityMs) {
    freshness.textContent = 'brak znacznika czasu';
  } else {
    const ageMs = Date.now() - snapshot.lastActivityMs;
    const ageMinutes = Math.floor(ageMs / 60_000);
    const date = new Date(snapshot.lastActivityMs);
    const time = date.toLocaleTimeString();
    const dateStr = date.toLocaleDateString();
    const today = new Date().toLocaleDateString();
    
    if (ageMs > STALE_THRESHOLD_MS) {
      const ageHours = Math.floor(ageMinutes / 60);
      const ageDays = Math.floor(ageHours / 24);
      let ageText;
      if (ageDays > 0) {
        ageText = `${ageDays} ${ageDays === 1 ? 'dzień' : 'dni'}`;
      } else if (ageHours > 0) {
        ageText = `${ageHours} ${ageHours === 1 ? 'godzinę' : 'godzin'}`;
      } else {
        ageText = `${ageMinutes} minut`;
      }
      freshness.textContent = `dane nieaktualne, ostatni zapis ${ageText} temu (${dateStr !== today ? dateStr + ' ' : ''}${time})`;
    } else {
      freshness.textContent = `dane z ${dateStr !== today ? dateStr + ' ' : ''}${time}${ageMinutes > 0 ? ` (${ageMinutes} min temu)` : ''}`;
    }
  }
}

const DENSITY_KEY = 'orca-headroom-density';
const densityButton = document.getElementById('density');

function applyDensity(density) {
  document.documentElement.dataset.density = density;
  densityButton.textContent = density === 'compact' ? 'Detailed' : 'Compact';
}

densityButton.addEventListener('click', () => {
  const next = document.documentElement.dataset.density === 'compact' ? 'detailed' : 'compact';
  localStorage.setItem(DENSITY_KEY, next);
  applyDensity(next);
});

applyDensity(localStorage.getItem(DENSITY_KEY) === 'compact' ? 'compact' : 'detailed');

fetch('api/stats')
  .then((response) => response.json())
  .then(render)
  .catch(() => renderBanners(['no-data'], '~/.headroom'));

const stream = new EventSource('api/stream');
stream.addEventListener('message', (event) => {
  try {
    render(JSON.parse(event.data));
  } catch {
    // pojedyncza uszkodzona ramka nie może zabić widoku
  }
});
