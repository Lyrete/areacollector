# Area Collector

Upload GPS tracks (GPX, KML, TCX, GeoJSON) and collect the administrative areas they pass through, per boundary layer (a country + OSM admin level, e.g. Finnish municipalities `FI/8`). Fetch whichever layers you want; the **Layers** menu on the map toggles them, and each layer keeps its own collected count.

Mockup stage: there is no database yet, so collected areas and tracks are stored in the browser's localStorage.

## Setup

Requires Node 26 (`engines` in package.json, also used by Vercel; `.nvmrc` for nvm).

```sh
nvm use
pnpm install
pnpm data:fetch          # fetch boundaries once into data/boundaries/ (gitignored)
pnpm dev
```

## Boundary data

Boundaries come from OpenStreetMap via the Overpass API and are **not committed** to the repo.

- `pnpm data:fetch [COUNTRY] [LEVEL[,LEVEL…]] [--force]`: e.g. `pnpm data:fetch FI 8`, or `pnpm data:fetch SE 4,7,8` for several levels in one Overpass query. Writes `data/boundaries/FI/8.geojson` (one folder per country, one file per admin level), simplified for rendering. Borders are simplified as a shared topology (TopoJSON), so neighbouring areas keep identical borders: no overlaps, no gaps.
- The raw Overpass response is kept in `data/raw/<COUNTRY>/<LEVEL>.osm.json.gz`. `pnpm data:fetch FI 8 --reprocess` rebuilds the boundary file from it without querying Overpass; `--all --reprocess` rebuilds every layer that has one.
- `pnpm data:fetch --all --force` re-fetches every cached layer (add a country, e.g. `SE --all --force`, to limit it). It sends one batched query per country covering all its levels, splits the response back into per-level raw files, and falls back to one query per level if the batched query keeps failing. Layers fetched before raw responses were kept need one `--force` re-fetch. It takes about a minute and skips the fetch if the file already exists. If Overpass returns no boundaries (the country doesn't use that admin level), nothing is written; existing empty files are hidden from the app.
- The app loads `/api/boundaries/<COUNTRY>/<LEVEL>`. That endpoint serves the local file if it exists. In the deployment, default layers come from the boundary store (see Deploying); anything else is queried from Overpass live and returned with a week-long CDN cache header.
- `GET /api/boundaries` lists the cached layers, which become the entries of the Layers menu. If nothing is cached (e.g. on Vercel), it lists the defaults from `DEFAULT_LAYERS` in `src/lib/config.ts`.
- **Layer names** are derived when a layer is fetched or reprocessed. Wikidata comes first: the most common "instance of" among the boundaries' `wikidata=*` items (e.g. _municipality of Finland_ → "Municipalities"). The fallback is OSM's `border_type`/`designation` tags. The result is stored in `data/boundaries/<CC>/<level>.meta.json`. Set `WIKIDATA_API_URL` to use another endpoint.
  - The label shown is, in order: `LAYER_LABEL_OVERRIDES` (`src/lib/config.ts`, for fixing an awkward name), the derived name, `LAYER_LABELS` (fallbacks for layers without a derived name), then "Level N".
- Collecting is **incremental**: every track records its areas per layer, together with the layer's version (file mtime + size). Only missing track + layer pairs get collected: new tracks, new layers, or re-fetched layers. `boundaryIds` stays the union of all layers (OSM relation ids are globally unique).
  - **Uploaded tracks** (browser) are collected against a layer when it loads, and only if they haven't been collected against that version yet.
  - **Synced activities** are collected by the sync itself. Afterwards the **background collector** in the server process (`pnpm dev`/`preview`, started on the first request through `src/hooks.server.ts`) watches `data/` and collects whatever is pending when a layer is added or changed. It pushes progress and change events to open pages over Server-Sent Events (`/api/events`), so the map updates without a reload. It doesn't run on Vercel.
  - **Without the server:** `pnpm collect [connector…] [--force]` does a one-off run.
  - **Locking:** a sync holds `data/tracks/<id>/.sync.lock`, and the collector skips that connector until the sync is done.
- `DATA_DIR` overrides where the cache lives (default `data`).
- Set `OVERPASS_URL` to use a different Overpass instance (default `https://overpass.private.coffee/api`).

## Connectors

Connectors pull activities from other services into local files under `data/tracks/<connector>/` (gitignored), until there's a database. The app draws all synced tracks and counts them towards collected areas.

For now connectors are only enabled in `pnpm dev` (`CONNECTORS_ENABLED` in `src/lib/features.ts`). Elsewhere, e.g. the Vercel deployment, the Connectors box is hidden and the page doesn't call the connector APIs (`/api/tracks*`, `/api/events`).

### intervals.icu

1. Copy `.env.example` to `.env` and set `INTERVALS_API_KEY` (intervals.icu → Settings → Developer Settings).
2. Run `pnpm data:fetch` first, so activities can be matched to municipalities.
3. Run `pnpm connector:sync intervals`.

| Option                     | Meaning                                                                                                              |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `--since YYYY-MM-DD`       | List activities from this date. The default is the last synced activity minus 7 days, or everything on the first run |
| `--limit N`                | Fetch at most N new tracks (trial runs)                                                                              |
| `--force`                  | Re-fetch tracks that are already synced (with `--recollect`: re-collect every layer)                                 |
| `--recollect`              | Collect stored tracks against layers they're missing, without calling the API (same as `pnpm collect <id>`)          |
| `--progress=auto\|bar\|ci` | Progress display (see below)                                                                                         |
| `--progress-interval N`    | Seconds between status lines in `ci` mode (default 10)                                                               |

Notes:

- The API allows 5000 requests a day, and each track is one request. The sync stops cleanly near the limit; run it again to continue.
- Activities that reached intervals.icu via **Strava** have no data in the API (Strava's terms), so they are skipped and counted in the summary. Indoor activities without GPS are skipped too.
- Output: `activities/<id>.geojson` (full resolution), `manifest.json` (status and collected areas per activity), and `combined.geojson` (simplified, used for drawing via `/api/tracks/lines`).

### Progress output

Both `pnpm data:fetch` and `pnpm connector:sync` report progress on stderr. They accept `--progress` and `--progress-interval`:

- `bar`: a single line redrawn in place, with a bar, time remaining and the current item. Used in interactive terminals.
- `ci`: a plain status line every `--progress-interval` seconds (default 10), plus one at each phase start and end. Nothing is redrawn, so it works in CI logs and pipes.
- `auto` (default): `ci` when the `CI` env var is set or the output isn't a terminal, otherwise `bar`.

### Adding a connector

1. Implement the `Connector` interface (`src/lib/server/connectors/types.ts`) in `src/lib/server/connectors/<id>.ts`: `listActivities()` yields activity summaries and `fetchTrack()` returns lines. Use `createHttpClient()` from `http.ts` for throttling and rate-limit handling.
2. Register it in `src/lib/server/connectors/index.ts`.
3. List its env vars in the connector's `env` array and in `.env.example`.
4. Run `pnpm connector:sync <id>`. Storage, collecting and the map work unchanged.

## UI

**Theme:** light, dark or system, picked from the settings button under the zoom controls (`src/lib/components/SettingsMenu.svelte`, more settings go there too). The choice is stored in localStorage (`src/lib/theme.svelte.ts`), and an inline script in `src/app.html` applies it before first paint. Dark mode also switches to OpenFreeMap's dark basemap. Basemaps and all map colours, per theme, live in `src/lib/map-style.ts`.

Components come from [shadcn-svelte](https://shadcn-svelte.com) (`nova` style, neutral base colour; Tailwind v4, bits-ui, lucide icons, Geist font), configured in `components.json`. Add more with:

```sh
pnpm dlx shadcn-svelte@latest add <component>
sed -i 's#"\#lib/utils.js"#"\#lib/utils.ts"#' src/lib/components/ui/<component>/*   # SvelteKit 3 imports need .ts
```

## Deploying

Uses `@sveltejs/adapter-vercel`; SvelteKit config lives in `vite.config.ts` (SvelteKit 3 no longer reads `svelte.config.js`).

- **Which layers the deployment has:** `DEFAULT_LAYERS` in `src/lib/config.ts` (currently FI 8, NO 7, SE 7). Their menu labels come from `LAYER_LABELS` in the same file.
- **Boundary store (Vercel Blob):** default layers are fetched in the background and kept in Blob, so builds never wait on Overpass and the data survives deploys. Setup, once:
  - connect a Blob store to the project (Vercel → Storage), which sets `BLOB_READ_WRITE_TOKEN`;
  - add a `CRON_SECRET` environment variable: `pnpm vercel:cron-secret` generates a random one and stores it in the Vercel project (Production, as a Secret) without printing it. Run it again to rotate the secret, then redeploy.
- **Refresh lifecycle:** when `/api/boundaries` finds a default layer missing, older than a week, processed by an older `PROCESSING_VERSION` (`src/lib/server/boundary-store.ts`), or failed more than 10 minutes ago, it starts a refresh: a separate call to `/api/boundaries/refresh?layer=<ID>` (one Overpass query, up to 300 s) that stores the result. Until then the page shows "Updating boundary data" and checks every 10 s; existing data stays in use while a layer refreshes or after a failed refresh. A weekly Vercel Cron (`vercel.json`) refreshes the default layers that are due. Layers uploaded from Geofabrik (below) are never refreshed from Overpass automatically; only a layer with no data at all falls back to Overpass. A refresh that finds newer data stored while it ran (e.g. a Geofabrik upload) leaves it in place instead of writing its own result or error.
- **Serving:** the Blob store is private, so the app streams each layer from it through `/api/boundaries/<CC>/<LEVEL>?v=<version>`. The version is a hash of the data, so a refresh that finds nothing changed keeps it (browsers don't redo track matching, and cached responses stay valid). Responses for the current version are cached at the CDN as immutable, so after the first request per region a layer doesn't touch the function again. Layers are stored as gzipped TopoJSON (shared borders kept once, coordinates on a ~10 m grid, ten times finer than the simplification), 8–11× smaller than GeoJSON: FI-8 is under 100 kB. They're sent as stored with `content-encoding: gzip`, and the browser turns them back into GeoJSON (`src/lib/boundary-format.ts`); layers stored before this are plain GeoJSON and still load. Vercel caps buffered Function responses at 4.5 MB but, by its own guidance, not streamed ones like these, so a layer is refused only over 20 MB compressed (`MAX_LAYER_BYTES`). If a layer between 4.5 and 20 MB fails to load with `FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE`, that assumption was wrong.
- **Manual refresh:** `curl -H "Authorization: Bearer $CRON_SECRET" https://<domain>/api/boundaries/refresh` (all default layers) or `…/refresh?layer=FI-8`. Refreshing one layer explicitly always queries Overpass, even for a Geofabrik layer (the next Geofabrik run then rebuilds it).
- **Updating from Geofabrik** (an alternative to Overpass, run on your own machine): `pnpm data:geofabrik:docker` downloads the countries' extracts from [Geofabrik](https://download.geofabrik.de/europe/), keeps the boundary relations with osmium, processes them exactly like Overpass data and uploads them to Blob. It runs in Docker (`docker/geofabrik/Dockerfile`, Node + osmium), so there's nothing to install.
  - Setup, once: copy `BLOB_READ_WRITE_TOKEN` from the Blob store in the Vercel dashboard into `.env.local` (it's a sensitive variable, so `vercel env pull` can't fetch it).
  - `pnpm data:geofabrik:docker` refreshes every layer already in the store plus the default layers (so a layer added once, e.g. `… IS-6`, is kept up to date by later runs; to drop one, see `--delete` below); `… FI-8 SE-7` only those; `--force` rebuilds even if nothing changed; `--local` also writes `data/boundaries/` for local dev. Without Docker: `pnpm data:geofabrik` (needs `osmium` on the PATH).
  - Each run first checks Geofabrik's daily diffs (`<region>/updates/`, about 1 MB a day per country) since the country's last build, and only rebuilds if they touch a boundary relation at the layers' levels (or level 2, the border) or one of its ways or nodes. For that, each build stores the country's boundary objects as `boundaries/<CC>/source.osm.pbf` (a few MB) and records the extract's sequence number in the layer status; a check that finds nothing records how far it looked (`checkedSequence`). Layers without that history (built before this, or from Overpass) are rebuilt once. A rebuild normally doesn't download the extract: it applies the diffs to the stored boundary objects and checks that every boundary at the layers' levels still has all its ways and nodes. Only if a change uses objects that file doesn't hold (say a border moved onto an existing road), and for first builds, forced runs, gaps of more than 90 days or missing diffs, is the whole extract downloaded (`--full` forces that for changed countries). `--check --output file.json` only decides (and writes `file.md`, a summary table); `--force` skips the check. `--reprocess` regenerates the layers from the stored `source.osm.pbf` instead (with the daily diffs since applied), for changes to how layers are generated; it downloads the extract only if that file can't be used (missing, too old, or a change needs objects it doesn't hold). `PROCESSING_VERSION` is only bumped when that stored file itself would hold different data, since it forces full downloads. Extracts are cached in `data/geofabrik/` (FI about 0.7 GB, SE 1.0 GB, NO 1.3 GB) and downloaded two at a time (`--jobs 1` to `4`; Geofabrik is a free service, so keep it low); the countries are then processed one by one. Layers can name the country by 2- or 3-letter ISO code or English name (`FI-8`, `FIN-8`, `finland-8`). Each country's extract is looked up in Geofabrik's region index (cached for a day), so combined extracts work too (IE → ireland-and-northern-ireland, downloaded once for countries that share one); for a code that several regions cover (only PF so far), pick one in `GEOFABRIK_REGIONS` in `scripts/geofabrik/regions.ts`.
  - A run that decides on a rebuild saves its decision in `data/geofabrik/decisions/` (with the patched boundaries), and the next run uses it while nothing it was made on has changed (the layers' statuses, the country's latest diff, the flags) and for 12 hours at most: the workflow's build step doesn't apply the diffs its check just applied, and only downloads what the check decided on. `--force` ignores saved decisions; a country's is deleted once it's built.
  - Countries Geofabrik splits into sub-regions (DE, FR, ES, IT, NO, PL, GB, NL… any country its index lists children for) are downloaded region by region instead of as one file: each region is cut down to its boundary objects as soon as it's in (kept in `data/geofabrik/regions/`), and the pieces are merged into the country's. The regions must all be from the same daily update as the country's diffs; if Geofabrik is midway through one, that country fails with a message to run again later. When a change uses objects the stored boundaries don't hold, only the regions around the boundaries that use them are downloaded (located with the regions' `.poly` outlines), and the missing objects are added from those; only if they aren't there is the whole country downloaded. `--prune-cache` deletes each region's extract once its boundary objects are kept (the GitHub workflow uses it, for the runner's disk).
  - **GitHub Actions:** `.github/workflows/geofabrik.yml` runs the same container every 6 days or less (days 1, 7, 13, 19, 25 and 31 of the month, so its image cache never expires; in two steps: _Check for updates_ lists the layers to rebuild (with a summary table on the run's page), then _Download, process and upload_ rebuilds only those, and is skipped when there's nothing to do) and on demand: Actions → Geofabrik → Run workflow, with optional layers and force, or `gh workflow run geofabrik.yml -f layers="FI-8"`. It needs the repository secret `BLOB_READ_WRITE_TOKEN` (Settings → Secrets and variables → Actions; the same value as in `.env.local`). A rebuild from full extracts downloads about 3 GB and fits a standard runner's disk and memory. The image's layers are cached between runs, so osmium and the dependencies are only reinstalled when the Dockerfile, base image or lockfile change. The image holds the script bundled with its dependencies (esbuild, one file of about 3 MB) rather than the app's `node_modules`, so a cached build only has to move about 12 MB on top of the Node base image.
  - Requests to Geofabrik are retried a few times with growing waits (respecting `Retry-After`), which covers brief outages. If every Geofabrik server refuses the connection, Geofabrik is most likely limiting your address (for example after several full downloads in a short time): wait a few hours or days before running again, and avoid `--force`.
  - Large countries: only the layers' levels (plus the border and the regions) are assembled and read, line by line, so France-sized extracts fit in memory. If the country's border relation is cut off in the extract (Spain without the Canaries, Norway without Svalbard), its regions (admin_level 3–4 with `ISO3166-2=<CC>-…`) stand in for it to keep neighbours' boundaries out.
  - osmium skips boundaries whose polygons are invalid in OSM (the Overpass path keeps them as they are); the run lists any it couldn't assemble.
- **Uploaded layers:** besides the defaults, the deployed menu lists every layer the Geofabrik upload has put in Blob (e.g. `IS-6`), served from the store like the defaults and named from Wikidata or OSM tags during the upload (names in `config.ts` still win). The upload writes the list to `boundaries/layers.json`, so the app reads one file instead of listing the store. Uploaded layers are never refreshed from Overpass. An open tab rechecks the list and the layers' versions when it comes back after 10 minutes, so new and updated layers show up without a reload. To remove a layer: `pnpm data:geofabrik:docker --delete IS-6` lists what it will do and asks first (`--yes` skips the question). It moves the layer's status and data to `deleted/boundaries/…` in the store, which the app never reads, and rewrites the list, so the layer disappears from the menu. Building it again later (`… IS-6`) restores that backup without downloading anything if Geofabrik's daily diffs since show no change to its boundaries; otherwise it's rebuilt as usual and the backup removed. `--delete --hard` deletes the layer and any backup for good. Either way the country's `source.osm.pbf` stays, so a rebuild can still patch it instead of downloading the whole extract. A deleted default layer is rebuilt from Overpass by the site.
- **Other layers** go through the live boundaries function (`maxDuration: 300`, since a cold Overpass query for a whole country can take around a minute), cached at the CDN for a week.
- **Testing the store locally:** set `BOUNDARY_STORE_DIR=<folder>` and `CRON_SECRET` (with an empty `DATA_DIR`) to use a folder instead of Blob.
- **pnpm version:** pinned by `packageManager` in `package.json`; `vercel.json` installs with exactly that version (Vercel would otherwise pick its own, e.g. pnpm 10, and throw away its cached `node_modules` every build). To bump it, change `packageManager` and run `pnpm install` locally to refresh the lockfile.
