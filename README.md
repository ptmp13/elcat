# elcat

Electron app for viewing Elasticsearch cluster info, built with [Elastic UI](https://eui.elastic.co).

## From me

This is my for fun application building with AI. For view some information about elasticsearch cluster.
Join to this fun proccess fork/merge/subscribe=)

## Screenshots

![elcat screenshot 1](docs/screenshots/SCR-20261230-pxnn.png)

![elcat screenshot 2](docs/screenshots/SCR-20261230-pyej.png)

![elcat screenshot 3](docs/screenshots/SCR-20261230-pzoc.png)

## Run

```
npm install
npm start        # builds the renderer bundle (dist/) and launches Electron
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

The sidebar lists the pages in this order:

- Cluster - `GET _cluster/stats`: status, node, index, shard, document and storage totals, plus node versions, JVM, plugins, mapping field types, analysis components, ingest processors and repositories. Auto refresh is available.
- Tasks - `GET _tasks` (optional `detailed=true`, auto refresh, search, sorting, paging)
- Nodes - `GET _nodes/stats/discovery` (published/serialized cluster states per node): totals, per-node table, bar charts and (with auto refresh) per-minute rate line charts, since the counters only grow from node start. Also shows node attributes and per-node disk usage by data stream and shard.
- Check remove node - IN WORK! simulates what happens to shards and cluster status when nodes disappear. Uses `GET _nodes/stats/fs`, `_cat/master` and `_cat/nodeattrs`.
- Indices - IN WORK! index statistics (`_stats`) in tabs per section, with a searchable table of all indices and column selection.
- Datastream - `GET _data_stream` with size, shard and document counts from `_stats`. Expand a row for the per-backing-index details. You can edit the slow log thresholds (`PUT <datastream>/_settings`), change the ILM policy, and delete a data stream after confirmation.
- Slowlog - searches the `elk-clusters-slowlogs` data stream (`POST <stream>/_search`) for the selected time range, with auto refresh, sorting and paging.
- Shards - primary/replica shard counts per node and the `_cluster/state/routing_table` table with node names (from `_nodes`) instead of node ids
- Transport - `GET _nodes/stats/transport`: totals, per-node connections/rx/tx table, bar charts and (with auto refresh) a throughput line chart
- HTTP - `GET _nodes/stats/http`: totals, per-node statistics, HTTP clients and routes, with an optional filter by client IP or node.
- Recovery - `GET _recovery` (the "Only Active" button switches to `_recovery?active_only=true`): totals, progress bars of the active recoveries, per-shard table and (with auto refresh) line charts of the recovery speed (bytes/s, translog ops/s) and the number of active recoveries

