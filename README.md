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
- Cluster, Nodes, Indices - placeholders
