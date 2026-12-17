# elcat

Electron app for viewing Elasticsearch cluster info, built with [Elastic UI](https://eui.elastic.co).

## Run

```
npm install
npm start        # builds the renderer bundle (dist/) and launches Electron
```

## Kibana links

On the Slowlog page an expanded row that came from Kibana (its `elasticsearch.slowlog.id` contains dashboard / lens ids)
shows links to the dashboard, the dashboard with the panel maximized, and Lens. The Kibana url is taken from the optional
`kibana` option of a cluster in `config.yml`; if it is not set, `/elastic` at the end of `address` is replaced by `/kibana`.

```yaml
clusters:
  - name: prod
    address: https://host/elastic
    kibana: https://host/kibana
```

## Build

Build a standalone macOS app (`elcat.app`) with [`@electron/packager`](https://github.com/electron/packager):

```
npm install          # first time only
npm run package      # builds dist/ with esbuild, then packages the app
```

The result is `out/elcat-darwin-arm64/elcat.app`. Drag it into `/Applications`.

- Intel Mac build: `ELCAT_ARCH=x64 npm run package` (output in `out/elcat-darwin-x64/`).
- `config.yml` is not bundled, so credentials stay out of the app. Put your config at
  `~/Library/Application Support/elcat/config.yml`, or set `ELCAT_CONFIG` to its path.
- The app is unsigned. If macOS blocks it, right-click it and choose Open, or run
  `xattr -cr /Applications/elcat.app`.
- The app icon is `assets/icon.icns` (generated from `assets/icon.png` with `sips` and `iconutil`).
  Replace it and rebuild to change the icon.

## Configuration

Clusters are read from `config.yml` (current directory, app directory or the Electron `userData`
directory). Set `ELCAT_CONFIG=/path/to/config.yml` to use another file.

```yaml
clusters:
  - name: orbcluster
    address: http://192.168.97.10:9200
  - name: test
    address: https://trorlor/elastic   # base paths are supported
    insecure: true                     # skip TLS certificate verification
    # username: elastic                # optional basic auth
    # password: changeme
    # apiKey: <base64 api key>         # optional, instead of basic auth
```

Requests are made from the Electron main process; credentials never reach the renderer.

## Pages

- Tasks - `GET _tasks` (optional `detailed=true`, auto refresh, search, sorting, paging)
- Shards - primary/replica shard counts per node and the `_cluster/state/routing_table` table with node names (from `_nodes`) instead of node ids
- Transport - `GET _nodes/stats/transport`: totals, per-node connections/rx/tx table, bar charts and (with auto refresh) a throughput line chart
- Nodes - `GET _nodes/stats/discovery` (published/serialized cluster states per node): totals, per-node table, bar charts and (with auto refresh) per-minute rate line charts, since the counters only grow from node start
- Recovery - `GET _recovery` (the "Only Active" button switches to `_recovery?active_only=true`): totals, progress bars of the active recoveries, per-shard table and (with auto refresh) line charts of the recovery speed (bytes/s, translog ops/s) and the number of active recoveries
- Cluster, Indices - placeholders
