# elcat

Electron app for viewing Elasticsearch cluster info, built with [Elastic UI](https://eui.elastic.co).

## Run

```
npm install
npm start        # builds the renderer bundle (dist/) and launches Electron
```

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
