import React, { useCallback, useEffect, useState } from 'react'
import { EuiButton, EuiCallOut, EuiFlexGroup, EuiFlexItem, EuiPageTemplate, EuiSpacer } from '@elastic/eui'
import NodeRemovalSimulator from '../NodeRemovalSimulator'

// only what the simulation needs: names, addresses, roles and disk space of the nodes
const NODES_PATH =
  '_nodes/stats/fs?filter_path=nodes.*.name,nodes.*.host,nodes.*.ip,nodes.*.roles,nodes.*.fs.total.total_in_bytes,nodes.*.fs.total.available_in_bytes'
const MASTER_PATH = '_cat/master?format=json'
const ATTRS_PATH = '_cat/nodeattrs?format=json&h=node,id,host,ip,port,attr,value'

function toRows(response, masterId) {
  return Object.entries((response && response.nodes) || {}).map(([id, n]) => {
    const roles = n.roles || []
    const fs = (n.fs && n.fs.total) || {}
    return {
      id,
      node: n.name || id,
      isMaster: masterId != null && id === masterId,
      masterEligible: roles.includes('master'),
      host: n.host,
      ip: n.ip,
      roles,
      diskTotal: fs.total_in_bytes,
      diskAvailable: fs.available_in_bytes
    }
  })
}

export default function NodeRemoval({ cluster }) {
  const [rows, setRows] = useState([])
  const [attributes, setAttributes] = useState([])
  const [attributesMissing, setAttributesMissing] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [res, master, attrs] = await Promise.all([
        window.elcat.get(cluster.name, NODES_PATH),
        // there is no master during an election
        window.elcat.get(cluster.name, MASTER_PATH).catch(() => null),
        window.elcat.get(cluster.name, ATTRS_PATH).catch(() => null)
      ])
      const masterId = Array.isArray(master) && master.length > 0 ? master[0].id : null
      setAttributes(Array.isArray(attrs) ? attrs : [])
      setAttributesMissing(!Array.isArray(attrs))
      setRows(toRows(res, masterId))
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [cluster.name])

  useEffect(() => {
    load()
  }, [load])

  return (
    <>
      <EuiPageTemplate.Header
        pageTitle="Check remove node"
        description={`Simulates what happens to shards and cluster status when nodes disappear · GET ${NODES_PATH.split('?')[0]} + GET ${MASTER_PATH} + GET ${ATTRS_PATH} · ${cluster.name} (${cluster.address})`}
      >
        <EuiFlexGroup gutterSize="s" responsive={false} wrap={false} alignItems="center">
          <EuiFlexItem grow={false}>
            <EuiButton size="s" iconType="refresh" onClick={load} isLoading={loading}>
              Refresh nodes
            </EuiButton>
          </EuiFlexItem>
        </EuiFlexGroup>
      </EuiPageTemplate.Header>
      <EuiPageTemplate.Section>
        {error && (
          <>
            <EuiCallOut title="Request failed" color="danger" iconType="warning">
              <p>{error}</p>
            </EuiCallOut>
            <EuiSpacer />
          </>
        )}
        <NodeRemovalSimulator cluster={cluster} rows={rows} attributes={attributes} attributesMissing={attributesMissing} />
      </EuiPageTemplate.Section>
    </>
  )
}
