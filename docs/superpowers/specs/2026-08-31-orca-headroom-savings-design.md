# Orca Headroom Savings — design

Data: 2026-08-31
Status: zatwierdzony w rozmowie, przed planem implementacji
Autor decyzji: Max Malecki (emgiezet)

## 1. Cel

Plugin do Orca ADE pokazujący, ile [headroom](https://github.com/headroomlabs-ai/headroom)
naprawdę wycina z kontekstu wysyłanego do modeli — z użytecznością na poziomie
natywnego `UsageRosterPanel` Orki, w wariancie **publikowalnym** (instalacja
hash-addressed, marketplace), bez udawania danych, których platforma nie
przepuści.

Metryka główna: **tokeny usunięte + % wyciętego wejścia**. Dolary z kompresji są
drugorzędne, oszczędność z cache jest pokazywana osobno i wprost opisana jako
zasługa prompt cachingu providera, nie kompresji headrooma.

## 2. Zakres

W zakresie:

- dashboard na `http://127.0.0.1` serwowany przez workera plugina, otwierany we
  wbudowanej przeglądarce Orki
- statyczny panel w sidebarze Orki jako launcher dashboardu i opis metryk
- trzy komendy w palecie: otwarcie dashboardu, notyfikacja z podsumowaniem,
  status integracji
- czytanie danych headrooma bez ich modyfikowania

Nie w zakresie (świadome nie-cele):

- liczba na pasku statusu Orki — `contributes` w `pluginApi 1` nie ma
  `statusBar`, fizycznie niemożliwe
- liczby wewnątrz panelu-iframe’a — niemożliwe w instalacji hash-addressed
  (§3.2)
- cykliczne notyfikacje z oszczędnościami — antywzorzec, nie funkcja
- rozbicie oszczędności per worktree — dane headrooma na to nie pozwalają (§4.5)
- jakikolwiek zapis do `~/.headroom` **kodem pluginu**, w szczególności
  `headroom savings --reset`. Zastrzeżenie: `headroom savings` uruchamiany przez
  użytkownika w terminalu jest ścieżką odczytu headrooma, ale headroom może przy
  niej sam skompaktować własny ledger (`savings_ledger.py:384-406`, rewrite przy
  > 1 MiB). To zachowanie headrooma, nie nasz zapis — i tak ma być opisane w
  README, żeby nikt nie zarzucił nam cichej modyfikacji danych.

## 3. Ograniczenia platformy

Wszystko poniżej zweryfikowane w zainstalowanej Orce **1.4.192**
(`X-AppImage-Version` w `orca-ide.desktop`), pliki:
`resources/app.asar` → `out/main/index.js`, `out/renderer/assets/PluginPanel-*.js`,
oraz `resources/app.asar.unpacked/out/shared/plugins/*`.

### 3.1 Panel jest piaskownicą bez danych

- `plugin-panel-shell.js:55` `buildPluginPanelShellHtml()` owija HTML pluginu
  nagłówkiem z CSP:
  `default-src 'none'; connect-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'`.
  Renderer montuje to jako `srcDoc` w `<iframe sandbox="allow-scripts">`
  (`PluginPanel-*.js`). Brak sieci, brak plików, brak storage.
- `plugin-host-api.js:228`:
  `PLUGIN_PANEL_ACTIONS = PLUGIN_HOST_API_V0.filter(entry => entry.panel).map(entry => entry.name)`.
  Panel może wywołać dokładnie trzy metody: `workspace.readContext`,
  `terminal.sendText`, `notifications.show`. `storage.*`, `settings.*`,
  `secrets.*`, `events.subscribe` mają `panel: false`.
- `plugin-panel-bridge.js:42` waliduje akcję przez `isPluginPanelAction`, więc
  nie ma kanału panel → worker.
- Limit HTML panelu: `PLUGIN_PANEL_ENTRY_MAX_BYTES = 10 MiB`.

### 3.2 Dlaczego panel nie może pokazywać liczb w instalacji z marketplace

`PluginPanelController.load()` czyta plik `entry` z dysku przy **każdym**
`plugins:readPanelEntry` (brak cache HTML), ale wcześniej woła
`contentVerifier.verify(plugin)`:

- `verifyHashAddressedPluginContent()` → `hashPluginTree(rootDir)`, sha256 z
  prefiksem `orca-plugin-tree-v1\0`, ramkowane per plik (ścieżka + rozmiar +
  bajty). Niezgodność z `contentHash` = `panel entry … rejected`, panel pokazuje
  „The plugin panel could not be loaded".
- Instalacja jest hash-addressed: `<userData>/plugins/<pluginKey>/<contentHash>/`
  (`readInstalledPlugin`, wskaźnik `current`).
- Escape symlinkiem nie działa: `resolvePathFromRealRoot()` robi `realpath` na
  roocie i artefakcie, potem `path.relative` → „resolves outside the plugin
  directory".
- Wyjątek istnieje tylko dla dev-path: `if (plugin.contentHash === null) return { ok: true }`
  (`readManifestDir(devPath, hostVersion, true)` nie ustawia `contentHash`).
  W tym trybie worker mógłby przepisywać HTML panelu, a `PluginDevWatcher`
  (debounce 300 ms) → `PluginService.refresh()` → `notifyChanged()` →
  `pluginsApi.onChanged(load)` w `PluginPanel-*.js` przemontowałby iframe.
  **Odrzucone**, bo wyklucza publikację (§11).

### 3.3 Worker jest ubijany po 5 minutach bezczynności

`PluginWorkerManager.reapIdle()`:

```js
if (record.handle.inFlightCount() !== 0 || now - record.handle.lastActivityAt() <= this.idleReapMs) continue;
```

`idleReapMs = options.idleReapMs ?? 3e5` (5 min), `reapIdle` wołane z
`PluginServiceHousekeeping` przez `setInterval(..., 6e4)`. Po reapie
`supervisor.markExited(pluginKey, { crashed: false })` → brak automatycznego
restartu; worker wraca dopiero przy kolejnym wywołaniu komendy.

Ratunek w tym samym pliku — handle workera bumpuje licznik na call **wychodzący
z workera**:

```js
case "hostCall":
  lastActivityAt = Date.now();
```

Stąd keepalive: worker woła `settings.get` co `keepaliveSeconds` (domyślnie 120,
próg 300). Bez tego serwer dashboardu umiera po 5 minutach ciszy.

### 3.4 Refresh pluginu nie restartuje workera

`pluginWorkerSpawnSpecsEqual()` porównuje `pluginKey`, `rootDir`, `mainEntry`,
`manifestRevision` (`JSON.stringify(manifest)`) i capabilities. Zapisy do plików
poza manifestem nie powodują restartu workera.

### 3.5 Sesja panelu jest wiązana z rewizją manifestu

`PluginPanelController.execute()` odrzuca wywołanie, gdy
`JSON.stringify(plugin.manifest) !== binding.manifestRevision`, `rootDir` się
zmienił, albo panel zniknął z manifestu → `panel session is no longer available`.
Panel musi to obsłużyć w UI.

### 3.6 Storage pluginu — limity

`PluginKvStore`: wartość ≤ 262 144 B, ≤ 1024 kluczy, plik ≤ 5 MiB, zapis przez
`writeSecureFile`. Trzymamy tam wyłącznie: ścieżki worktree (dla `cwd` CLI),
ostatni port, ostatni dobry snapshot metryk do delt w notyfikacjach.

### 3.7 CLI Orki

- shim `~/.config/orca/linux-orca-cli-shim/orca` odpala AppImage z
  `ELECTRON_RUN_AS_NODE=1` → `out/cli/index.js`, komunikacja przez daemona
  (`~/.config/orca/daemon/daemon-v36.{pid,token}`).
- `out/cli/handlers/browser-nav.js`: `goto` → `client.call('browser.goto', { url, ...target })`.
- `out/cli/selectors.js`: `getBrowserCommandTarget()` / `getBrowserWorktreeSelector()`
  domyślnie rozwiązują worktree z `cwd` (`path:` selector). Dlatego komenda
  wysyłana do terminala „po prostu działa", a worker musi podać `cwd` jawnie.
- Brak handlera `plugins` w CLI → nie da się z panelu wywołać komendy workera
  przez `orca`.

## 4. Dane i definicje metryk

### 4.1 Źródło prawdy

`~/.headroom/proxy_savings.json`, `schema_version: 5`. Zapis atomowy:
`savings_tracker.py:1557` `tempfile.mkstemp()` + `rename` + `fsync` pliku i
katalogu → czytelnik przy pollingu widzi stan stary albo nowy, nigdy częściowy.
Locka nie potrzebujemy.

`~/.headroom/savings_events.jsonl` — ledger append-only pod `fcntl.LOCK_EX`
(`savings_ledger.py:154-169`), retencja `MAX_RETENTION_DAYS = 30`
(`savings_ledger.py:76`), kompaktowany przy > 1 MiB. Rola: (a) doliczanie
świeżych zdarzeń (§4.4), (b) tryb degradowany bez proxy.

### 4.2 Dlaczego źródła różnią się 7.8x

To nie błąd, to inny zakres:

- ledger: `prometheus_metrics.py:994` rekonstruuje
  `before = ledger_input_tokens + (tokens_saved + tool_search_saved)`,
  `after = ledger_input_tokens` → jedna linia = kompresja wiadomości **plus**
  deferral schematów narzędzi
- `proxy_savings.json`: `display_session.tokens_saved` to **tylko** kompresja
  wiadomości; deferral siedzi osobno w `by_model[model].tool_tokens_saved`
  (`savings_tracker.py:927`)

Przykładowy odczyt, na którym oparty jest fixture testowy
(`test/fixtures/proxy_savings.json`) — liczby są ilustracją relacji między
kubełkami, nie deklaracją czyjegokolwiek zużycia:

```
475 476  lifetime.tokens_saved              (kompresja wiadomości)
3 100 116  Σ by_model[*].tool_tokens_saved   (deferral narzędzi)
---------
3 575 592  suma
3 704 222  Σ ledger.saved
  128 630  różnica = zdarzenia z 75 minut między ostatnim flushem proxy
           (last_activity_at 09:32:30Z) i ostatnim wpisem ledgera (10:47:08Z)
```

Dolary zgadzają się niezależnie (proxy $15.65 vs ledger $16.29), bo oba
źródła wliczają deferral do wyceny.

### 4.3 Pola renderowane

| Element UI | Wyliczenie | Wartość w fixture'cie |
| --- | --- | --- |
| Tokeny usunięte (headline) | `lifetime.tokens_saved` + Σ`by_model[*].tool_tokens_saved` + doliczenie z ledgera (§4.4) | 3 575 592 |
| % wyciętego wejścia | `usunięte / (usunięte + lifetime.total_input_tokens)`, wzór z `savings_tracker.py:1142-1149` | 3.7 % |
| Oszczędność z kompresji | `lifetime.compression_savings_usd` | $15.65 |
| Cache (osobny wiersz) | `lifetime.cache_savings_usd`, `lifetime_metrics.prefix_cache.{requests,hit_requests,cache_read_tokens}` | $376.01, 492/652 (75.5 %), 89.4 M |
| Sesja bieżąca | `display_session.*`, `started_at`, `last_activity_at` | 332 req, 222 661 tok |
| Per model | `by_model[*]`: `tokens_saved` + `tool_tokens_saved`, `total_input_tokens` | opus 2.85 M, sonnet 0.68 M |
| Historia | `history[]` **różnicowane** (snapshoty kumulatywne), ≤ 5000 pkt / 365 dni (`savings_tracker.py:638-639`) | 520 pkt |

### 4.4 Doliczanie świeżości z ledgera

Jeśli w `savings_events.jsonl` są zdarzenia z `ts > lifetime_metrics.last_activity_at`,
ich `saved` i `cost_usd` są doliczane do headline’u i oznaczone w UI jako „na
żywo". Legalne, bo zakres `ledger.saved` = `tokens_saved + tool_tokens_saved`
(§4.2). Bez tego dashboard wygląda na zamarły dokładnie w szczycie pracy.

### 4.5 Czego nie da się pokazać

- **Per worktree / repo.** `projects` jest limitowane do 50 z eksmisją LRU
  (`savings_tracker.py:1025-1055`) i w praktyce puste (3 wpisy po 1 requeście).
  Ledger ma tylko `model`, `client`, `pid`. Rozbicie robimy per model i per
  klient.
- **Konta / „not signed in".** Headroom nie ma pojęcia konta providera.

### 4.6 Znany rozjazd wewnątrz schematu v5

`lifetime.compression_savings_usd` = $15.65 vs
`lifetime_metrics.cost.compression_savings_usd` = $1.886. Bierzemy pierwsze
(spójne z Σ`by_model` i z `headroom savings --json`: $16.29), pokazujemy w
tooltipie **które pole liczymy**, i przy braku tego pola **ukrywamy wiersz z
dolarem** zamiast cicho podstawiać drugie.

## 5. Architektura

```
headroom                          worker plugina (Node, out-of-process)
  proxy_savings.json  ──watch──►  watcher.js ──► sources.js ──► server.js ──► SSE
  savings_events.jsonl ─fallback►                                  │
                                  keepalive: settings.get / 120 s  │
                                  cli.js (lokalizacja orca)        ▼
                                                    dashboard.url (XDG_STATE_HOME)
                                                                   │
panel/index.html ──terminal.sendText──► terminal w worktree ──orca browser goto──►
                                                        wbudowana przeglądarka Orki
```

### 5.1 Obserwacja plików

`fs.watch` na **katalogu** `~/.headroom`, nie na pliku — `mkstemp` + `rename`
podmienia inode, więc watch na pliku ogłuchłby po pierwszym zapisie. Debounce
250 ms. Stat-poll co 5 s jako pas bezpieczeństwa (watch bywa zawodny na części
systemów plików).

### 5.2 Serwer i URL

- `server.listen(0, '127.0.0.1')` — port efemeryczny; przy reaktywacji najpierw
  próba portu zapamiętanego w `storage`, potem `0`
- ścieżki: `/d/<token>`, `/d/<token>/api/stats`, `/d/<token>/api/stream` (SSE);
  token 32 hex z `crypto.randomBytes`; zły token → 404
- URL zapisywany do `${XDG_STATE_HOME:-~/.local/state}/orca-headroom/dashboard.url`,
  tryb 0600, usuwany na `shutdown`

### 5.3 Otwieranie dashboardu

Dwie drogi, obie bez zgadywania portu:

1. **Panel** wstrzykuje do terminala jednolinijkowiec, który rozwiązuje URL w
   momencie uruchomienia:

   ```sh
   f="${XDG_STATE_HOME:-$HOME/.local/state}/orca-headroom/dashboard.url"; [ -s "$f" ] && orca browser goto --url "$(cat "$f")" || echo "Headroom: dashboard nie działa — uruchom komendę Headroom: Status"
   ```

2. **Komenda `headroom.dashboard`** — worker odpala `orca browser goto --url <url>`
   z `cwd` ustawionym na ścieżkę worktree nauczoną z `worktree.created`
   (trzymaną w `storage`); gdy CLI nie ma, notyfikacja z URL do wklejenia.

### 5.4 Moduły

| Plik | Odpowiedzialność |
| --- | --- |
| `src/sources.js` | parsowanie `proxy_savings.json`, metryki §4, fallback na ledger — czyste funkcje |
| `src/watcher.js` | watch katalogu + debounce + poll |
| `src/server.js` | HTTP na loopbacku, `/api/stats`, SSE |
| `src/dashboard/*` | HTML/CSS/JS dashboardu (serwowane przez workera, bez ograniczeń CSP) |
| `src/url-state.js` | zapis i sprzątanie `dashboard.url` |
| `src/cli.js` | wykrycie `orca`: setting → PATH → shim `~/.config/orca/linux-orca-cli-shim/orca` |
| `src/keepalive.js` | `settings.get` co `keepaliveSeconds` |
| `src/index.js` | `activate`: komendy, zdarzenia, notyfikacje, montaż powyższych |
| `panel/index.html` | statyczny launcher + wybór terminala + opis metryk |

Bez zależności runtime, bez build stepu — Orca importuje `src/index.js`
bezpośrednio.

### 5.5 Manifest

```json
{
  "manifestVersion": 1,
  "id": "headroom",
  "publisher": "emgiezet",
  "name": "Headroom Savings",
  "version": "0.1.0",
  "engines": { "orca": ">=1.4.192" },
  "pluginApi": 1,
  "main": "src/index.js",
  "contributes": {
    "panels": [
      { "id": "savings", "title": "Headroom Savings", "entry": "panel/index.html" }
    ],
    "commands": [
      { "id": "headroom.dashboard", "title": "Headroom: Open savings dashboard", "context": "global" },
      { "id": "headroom.savings", "title": "Headroom: Show savings summary", "context": "global" },
      { "id": "headroom.status", "title": "Headroom: Show integration status", "context": "global" }
    ],
    "events": [
      { "on": "worktree.created" },
      { "on": "worktree.removed" }
    ]
  },
  "capabilities": [
    { "kind": "workspace:read" },
    { "kind": "terminal:send" },
    { "kind": "notifications:show" },
    { "kind": "settings:own" },
    { "kind": "storage" },
    { "kind": "events:subscribe" }
  ]
}
```

Sześć z siedmiu capabilities to dużo i README musi to uzasadnić wiersz po
wierszu, tak jak `orca-wakatime` uzasadnia swoje pięć. Dodatkowo worker działa
jako zaufany Node **nasłuchujący na sockecie** — API v0 nie ma `net:listen` ani
`process:exec`, więc nie da się tego zawęzić deklaratywnie i trzeba to powiedzieć
wprost.

### 5.6 Ustawienia

Domyślne wartości wymuszane w kodzie (manifest nie deklaruje schematu ustawień):

| Ustawienie | Domyślnie | Znaczenie |
| --- | --- | --- |
| `headroomDir` | `~/.headroom` | katalog danych headrooma |
| `pollSeconds` | `5` | fallback pollingu, gdy watch nie działa |
| `keepaliveSeconds` | `120` | musi być < 300 (próg reapa) |
| `orcaCliPath` | `""` | pusty = wykrywanie |
| `port` | `0` | 0 = efemeryczny |
| `debug` | `false` | logi przez log pluginu |

## 6. Dashboard — treść

Mapowanie 1:1 na natywny `UsageRosterPanel` (stringi z
`out/renderer/assets/StatusBar-*.js`):

| Natywne | Nasze |
| --- | --- |
| `Usage` + `{{value0}}% used` | headline: tokeny usunięte + % wyciętego wejścia |
| paski per konto/agent | paski per model, malejąco |
| `Compact` („only the tightest window") | headline + sesja bieżąca |
| `Detailed` („bars, labels, and percentages") | + per model, per klient, historia, wiersz cache |
| `Usage details & history` | sparkline z `history[]`, do 365 dni, `<canvas>`, downsampling do szerokości |
| `No usage data` | „headroom jeszcze nic nie zapisał" + jak włączyć proxy |
| `Usage unavailable` | „dane nieaktualne, ostatni zapis N minut temu" z licznikiem |
| `Loading usage…` | skeleton do pierwszego SSE |
| `not signed in`, przełączanie kont | nie dotyczy — nie udajemy |
| liczba na pasku statusu | niemożliwe (§2) |

Dodatkowo, czego natywny panel nie ma: wiersz sesji z jawnym „reset po 60 min
bezczynności" (`savings_tracker.py:886-892`) i wiersz cache podpisany jako
prompt caching providera.

Przełącznik compact/detailed w `localStorage` (dashboard jest zwykłym originem
`http://`, nie piaskownicą panelu). Paleta kolorów przepisana ręcznie — tokeny
designu Orki (`PANEL_SHELL_TOKENS_PLACEHOLDER`) wstrzykiwane są tylko do
panelu-iframe’a; to świadomy koszt utrzymania przy zmianie motywu Orki.

## 7. Panel w sidebarze

Statyczny HTML, bez liczb (§3.2). Zawiera:

- przycisk „Open dashboard" → `terminal.sendText` z jednolinijkowcem z §5.3
- wybór terminala z `workspace.readContext().terminals[]`; gdy pusto lub
  `readContext` zwraca `null` — przycisk nieaktywny z wyjaśnieniem
- przycisk „Print savings in terminal" → `headroom savings --days 7`
- widoczny tekst komendy do skopiowania ręcznie (clipboard API w piaskownicy jest
  niepewny)
- krótki opis metryk: co znaczy „tokeny usunięte", czym różni się cache od
  kompresji, dlaczego liczb nie ma w panelu
- obsługa `panel session is no longer available` (§3.5) → komunikat „otwórz panel
  ponownie"

## 8. Komendy

| Komenda | Efekt |
| --- | --- |
| `headroom.dashboard` | otwiera dashboard (§5.3), fallback: notyfikacja z URL |
| `headroom.savings` | notyfikacja: tokeny usunięte, %, $ z kompresji, delta wobec ostatniego snapshotu ze `storage`; limity 120/1000 znaków |
| `headroom.status` | wiek `proxy_savings.json`, `schema_version`, czy ledger wyprzedza proxy, port, URL, wykryte CLI, ostatni błąd |

## 9. Błędy i stany brzegowe

Zasada: **zero zamiast liczby, nigdy zero jako liczba** — brakujące pole ukrywa
wiersz.

| Sytuacja | Zachowanie |
| --- | --- |
| brak `~/.headroom` | dashboard: instrukcja instalacji; **jedna** notyfikacja; `headroom.status` mówi czego brak |
| brak `proxy_savings.json`, jest ledger | tryb degradowany: 30 dni z ledgera + banner „brak proxy: brak danych o cache i o sesji" |
| `schema_version` ≠ 5 | renderowane tylko rozpoznane pola + banner „schemat N, obsługuję 5" |
| brak `lifetime.compression_savings_usd` | wiersz z dolarem znika; **żadnego** podstawiania `lifetime_metrics.cost.*` (§4.6) |
| uszkodzony JSON | ostatni dobry snapshot w pamięci + banner |
| niedopisana ostatnia linia ledgera | ignorowana (czytamy bez `LOCK_SH`, plik jest append-only) |
| `listen()` padnie | brak serwera; komendy → notyfikacja; jednolinijkowiec panelu wypisuje komunikat, nie śmieciowy URL |
| brak `orca` w PATH | notyfikacja z URL do wklejenia |
| worker ubity mimo keepalive (sleep) | reaktywacja próbuje portu ze `storage`, potem `0`; dashboard reconnectuje SSE |
| dwie instancje Orki | dwa workery, `listen(0)`, `dashboard.url` — ostatni wygrywa; dashboardy równoważne |
| sesja panelu unieważniona | komunikat „otwórz panel ponownie" (§3.5) |
| `terminals: []` / `readContext → null` | przycisk nieaktywny z wyjaśnieniem |
| notyfikacje | wyłącznie na żądanie, żadnych cyklicznych |
| bezpieczeństwo | bind tylko `127.0.0.1`, token w ścieżce, zły token → 404, limit równoległych SSE, zamknięcie na `shutdown` |

## 10. Testy

`node:test`, zero zależności, plus harness na prawdziwym hoście Orki (wzór
`orca-wakatime/tools/harness.mjs`).

- **`sources.js`** — fixture’y z odkażonych kopii realnych plików. Pilnowana
  arytmetyka: `475 476 + 3 100 116 = 3 575 592`; doliczanie zdarzeń
  `ts > last_activity_at` (przypadek 75 minut); ukrywanie wierszy przy brakach;
  guard `schema_version`; ignorowanie niedopisanej linii ledgera.
- **`watcher.js`** — tmpdir, zapis `mkstemp` + `rename`; test **dowodzi**, że
  watch na katalogu łapie podmianę inode’a. Plus debounce i fallback pollingu.
- **`server.js`** — prawdziwy `http` na porcie 0: zły token → 404, kształt
  `/api/stats`, ramka SSE po podmianie pliku (cały łańcuch watcher → sources →
  serwer).
- **`panel/index.html`** — test markupu: brak `fetch`, brak zewnętrznych URL-i,
  wywołania wyłącznie z trzech dozwolonych akcji.
- **`manifest.test.js`** — walidacja `orca-plugin.json` schematem zod z wnętrza
  zainstalowanej Orki; skip z powodem, gdy Orki nie ma.
- **`host-contract.test.js`** (harness) — zadeklarowane komendy == zarejestrowane
  (host ubija plugin za nadmiarową komendę), keepalive strzela w okno < 300 s,
  żadna capability poza manifestem nie jest wołana.
- **Weryfikacja końcowa** — dashboard sterowany realną przeglądarką pod
  `http://127.0.0.1:PORT` ze zrzutem ekranu; panel i komendy: ręczna checklista w
  Orce.

## 11. Odrzucone warianty

| Wariant | Dlaczego odrzucony |
| --- | --- |
| Żywy panel w sidebarze przez dev-path (worker przepisuje `panel/index.html`, `PluginDevWatcher` → `onChanged`) | działa, ale tylko bez `contentHash`; wyklucza marketplace (§3.2) |
| Statyczny HTML w `/tmp` + `file://` + `<meta http-equiv="refresh">` | przeładowanie miga, gubi stan przełącznika i scroll; keepalive workera potrzebny tak samo, więc oszczędność pozorna |
| Ledger jako źródło headline’u | 30 dni retencji, inny mianownik `savings_percent`, fuzja kompresji z deferralem w jednej linii |
| Suma $ (kompresja + cache) jako headline | cache to zasługa prompt cachingu providera; pierwszy człowiek, który to sprawdzi, przestanie wierzyć całemu panelowi |
| Tylko $ z kompresji jako headline | sprzedaje narzędzie poniżej jego wartości ($1.20 na sesję) |
| Rozbicie per worktree z `pid` → drzewo procesów | kruche, dane `projects` w praktyce martwe (§4.5) |
| Panel → `orca` CLI → komenda workera | brak handlera `plugins` w CLI (§3.7) |

## 12. Kryteria akceptacji

1. Instalacja hash-addressed (nie dev-path) działa: panel się ładuje, przycisk
   otwiera dashboard, żadnej awarii weryfikacji integralności.
2. Headline dashboardu równa się `lifetime.tokens_saved` + Σ`tool_tokens_saved`
   + zdarzenia z ledgera świeższe niż `last_activity_at`, z tolerancją 0.
3. Zapis `proxy_savings.json` przez `rename` powoduje update w otwartym
   dashboardzie w < 1 s bez przeładowania strony.
4. Dashboard żyje po 10 minutach bezczynności Orki (dowód, że keepalive działa).
5. Brak `~/.headroom` → dashboard z instrukcją, dokładnie jedna notyfikacja,
   zero wyjątków w logu pluginu.
6. Cache i kompresja są w osobnych wierszach, a wiersz cache mówi wprost, że to
   prompt caching providera.
7. Żadnej liczby wyrenderowanej jako `0` z powodu brakującego pola.
8. Kod pluginu nie otwiera żadnego pliku w `~/.headroom` w trybie zapisu
   (weryfikowalne przeglądem: wyłącznie `createReadStream` / `readFile` /
   `stat` / `watch`), i nigdy nie woła `headroom` z flagą modyfikującą.

## 13. Kwestie otwarte

1. **Fish shell.** Jednolinijkowiec z §5.3 używa `$(...)` (fish ≥ 3.4) i
   `[ -s ]`. Do sprawdzenia na fish i pwsh; jeśli zawiedzie — ustawienie
   wybierające prostszą formę albo tekst do skopiowania.
2. **Dostępność `orca` z procesu workera.** Shim istnieje i gada z daemonem, ale
   czy `spawn` z workera trafia w ten sam daemon — do zweryfikowania w
   implementacji; fallback (notyfikacja z URL) już jest w designie.
3. **Zmiana motywu Orki.** Paleta dashboardu jest przepisana ręcznie; przy
   redesignie Orki rozjedzie się wizualnie.
4. **Windows / WSL.** Design pisany pod Linuksa (ścieżki XDG, shim). Wsparcie
   innych platform to osobna decyzja.
