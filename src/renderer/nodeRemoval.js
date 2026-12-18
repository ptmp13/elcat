// Pure simulation of "what happens if these nodes disappear": no requests are made here.
// The model is built from _cluster/state (routing_table + metadata), _cluster/settings and _cat/indices.

export const ENABLE_VALUES = ['all', 'primaries', 'new_primaries', 'none']
export const REBALANCE_VALUES = ['all', 'primaries', 'replicas', 'none']

const DATA_ROLES = ['data', 'data_content', 'data_hot', 'data_warm', 'data_cold', 'data_frozen']
const RANK = { green: 0, yellow: 1, red: 2 }
const worst = (a, b) => (RANK[a] >= RANK[b] ? a : b)

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v)

export function flatten(obj, prefix = '', out = {}) {
  Object.entries(obj || {}).forEach(([k, v]) => {
    const p = prefix ? `${prefix}.${k}` : k
    if (isObj(v)) flatten(v, p, out)
    else out[p] = v
  })
  return out
}

// _cluster/settings?include_defaults -> one flat map, transient > persistent > defaults
export function parseClusterSettings(res) {
  return { ...flatten(res && res.defaults), ...flatten(res && res.persistent), ...flatten(res && res.transient) }
}

const num = (v, d) => {
  const n = parseFloat(v)
  return Number.isNaN(n) ? d : n
}
const list = (v) =>
  Array.isArray(v)
    ? v.map(String)
    : v == null || v === ''
      ? []
      : String(v)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)

const wildcard = (pattern) =>
  new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)

function filtersFrom(flat, prefix) {
  const f = { include: [], exclude: [], require: [] }
  Object.keys(flat).forEach((key) => {
    if (!key.startsWith(`${prefix}.`)) return
    const m = /^(include|exclude|require)\.(.+)$/.exec(key.slice(prefix.length + 1))
    if (!m || m[2].startsWith('_tier')) return
    const value = list(flat[key]).join(',')
    if (value) f[m[1]].push([m[2], value])
  })
  return f
}

const attrMatches = (node, [attr, csv]) => {
  const v = node.attrs[attr]
  return v != null && csv.split(',').some((p) => wildcard(p.trim()).test(String(v)))
}

const passesFilters = (node, f) =>
  f.require.every((x) => attrMatches(node, x)) &&
  !f.exclude.some((x) => attrMatches(node, x)) &&
  (f.include.length === 0 || f.include.some((x) => attrMatches(node, x)))

const supportsTier = (node, tier) => node.roles.includes(tier) || node.roles.includes('data')

const BYTE_UNITS = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4, pb: 1024 ** 5 }

// watermark setting ("85%", "0.85" or "100gb") -> free bytes that must remain on a disk of that size
function freeRequired(value, total) {
  const s = String(value).trim()
  if (s.endsWith('%')) return total * (1 - parseFloat(s) / 100)
  if (/^[\d.]+$/.test(s)) return total * (1 - parseFloat(s))
  const m = /^([\d.]+)\s*(b|kb|mb|gb|tb|pb)$/i.exec(s)
  return m ? parseFloat(m[1]) * BYTE_UNITS[m[2].toLowerCase()] : 0
}

export function readClusterSettings(flat) {
  const p = 'cluster.routing.allocation'
  const forced = {}
  Object.keys(flat).forEach((key) => {
    const m = new RegExp(`^${p.replace(/\./g, '\\.')}\\.awareness\\.force\\.(.+)\\.values$`).exec(key)
    if (m) forced[m[1]] = list(flat[key])
  })
  return {
    enable: flat[`${p}.enable`] || 'all',
    rebalance: flat['cluster.routing.rebalance.enable'] || 'all',
    allowRebalance: flat[`${p}.allow_rebalance`] || 'indices_all_active',
    concurrentRecoveries: num(flat[`${p}.node_concurrent_recoveries`], 2),
    totalPerNode: num(flat[`${p}.total_shards_per_node`], -1),
    awareness: list(flat[`${p}.awareness.attributes`]),
    forced,
    filters: filtersFrom(flat, p),
    diskEnabled: String(flat[`${p}.disk.threshold_enabled`]) !== 'false',
    low: flat[`${p}.disk.watermark.low`] || '85%',
    high: flat[`${p}.disk.watermark.high`] || '90%',
    sf: num(flat[`${p}.balance.shard`], 0.45),
    xf: num(flat[`${p}.balance.index`], 0.55),
    threshold: num(flat[`${p}.balance.threshold`], 1)
  }
}

export function buildModel(stateRes, indicesCat) {
  const rt = (stateRes && stateRes.routing_table && stateRes.routing_table.indices) || {}
  const md = (stateRes && stateRes.metadata && stateRes.metadata.indices) || {}
  const shardBytes = {}
  ;(Array.isArray(indicesCat) ? indicesCat : []).forEach((r) => {
    const pri = parseInt(r.pri, 10)
    const size = Number(r['pri.store.size'])
    if (pri > 0 && Number.isFinite(size)) shardBytes[r.index] = size / pri
  })
  const indices = {}
  const groups = []
  Object.entries(rt).forEach(([name, idx]) => {
    const meta = md[name] || {}
    const settings = flatten(meta.settings || {})
    const created = Number(settings['index.creation_date'])
    indices[name] = { name, settings, shardBytes: shardBytes[name] || 0, created: Number.isFinite(created) ? created : null }
    Object.entries(idx.shards || {}).forEach(([num, copies]) => {
      const g = { index: name, shard: num, primary: null, replicas: [], wanted: 0 }
      copies.forEach((c) => {
        // the target of a relocation is listed next to its source; count the shard once
        if (c.state === 'INITIALIZING' && c.relocating_node) return
        const copy = c.node ? { node: c.node, active: c.state !== 'INITIALIZING' } : null
        if (c.primary) g.primary = copy
        else {
          g.wanted += 1
          if (copy) g.replicas.push(copy)
        }
      })
      groups.push(g)
    })
  })
  return { indices, groups }
}

// drops the indices created before the cutoff (epoch ms); indices without a creation date are kept
export function filterModel(model, cutoff) {
  if (!model || !Number.isFinite(cutoff)) return { model, ignored: 0 }
  const keep = {}
  let ignored = 0
  Object.entries(model.indices).forEach(([name, meta]) => {
    if (meta.created != null && meta.created < cutoff) ignored += 1
    else keep[name] = meta
  })
  if (ignored === 0) return { model, ignored }
  return { model: { indices: keep, groups: model.groups.filter((g) => keep[g.index]) }, ignored }
}

const allowsAlloc = (enable, primary) => enable === 'all' || (enable === 'primaries' && primary)
const allowsRebalance = (enable, primary) =>
  enable === 'all' || (enable === 'primaries' && primary) || (enable === 'replicas' && !primary)

function groupStatus(g) {
  if (!g.primary || !g.primary.active) return 'red'
  if (g.missing > 0 || g.replicas.some((r) => !r.active)) return 'yellow'
  return 'green'
}

function summarize(groups) {
  const s = { status: 'green', primaries: 0, replicas: 0, primariesUnassigned: 0, replicasUnassigned: 0, initializing: 0, byIndex: {} }
  groups.forEach((g) => {
    const st = groupStatus(g)
    s.status = worst(s.status, st)
    s.byIndex[g.index] = worst(s.byIndex[g.index] || 'green', st)
    if (g.primary) {
      s.primaries += 1
      if (!g.primary.active) s.initializing += 1
    } else s.primariesUnassigned += 1
    s.replicas += g.replicas.length
    s.initializing += g.replicas.filter((r) => !r.active).length
    s.replicasUnassigned += g.missing
  })
  return s
}

function computeLoad(groups) {
  const total = {}
  const idx = {}
  const add = (node, index) => {
    total[node] = (total[node] || 0) + 1
    const m = idx[index] || (idx[index] = {})
    m[node] = (m[node] || 0) + 1
  }
  groups.forEach((g) => {
    if (g.primary) add(g.primary.node, g.index)
    g.replicas.forEach((r) => add(r.node, g.index))
  })
  return { total, idx }
}

export function simulate({ model, nodes, offIds, clusterSettings, enable, rebalance, skipRebalance }) {
  const off = new Set(offIds)
  const cs = readClusterSettings(clusterSettings)
  if (enable) cs.enable = enable
  if (rebalance) cs.rebalance = rebalance
  const nameOf = (id) => (nodes.find((n) => n.id === id) || {}).name || id
  const remaining = nodes.filter((n) => !off.has(n.id))
  const dataNodes = remaining
    .filter((n) => n.roles.some((r) => DATA_ROLES.includes(r)))
    .map((n) => ({ ...n, extra: 0 }))
  const byId = {}
  remaining.forEach((n) => {
    byId[n.id] = n
  })

  const ixCache = {}
  const ix = (name) => {
    if (ixCache[name]) return ixCache[name]
    const meta = model.indices[name] || { settings: {}, shardBytes: 0 }
    const s = meta.settings
    const prefs = list(s['index.routing.allocation.include._tier_preference'])
    const ae = /^(\d+)-(\d+|all)$/.exec(String(s['index.auto_expand_replicas'] || ''))
    const filters = filtersFrom(s, 'index.routing.allocation')
    const info = {
      filters,
      enable: s['index.routing.allocation.enable'] != null ? String(s['index.routing.allocation.enable']) : null,
      rebalance: s['index.routing.rebalance.enable'] != null ? String(s['index.routing.rebalance.enable']) : null,
      prefs,
      tier: prefs.length ? prefs.find((t) => dataNodes.some((n) => supportsTier(n, t))) || null : null,
      limit: num(s['index.routing.allocation.total_shards_per_node'], -1),
      autoExpand: ae ? { min: Number(ae[1]), max: ae[2] === 'all' ? Infinity : Number(ae[2]) } : null,
      bytes: meta.shardBytes
    }
    info.eligible = dataNodes.filter((n) => passesFilters(n, cs.filters) && passesFilters(n, filters)).length
    ixCache[name] = info
    return info
  }
  const enableFor = (index) => ix(index).enable || cs.enable
  const rebalanceFor = (index) => ix(index).rebalance || cs.rebalance

  const copyNodes = (g, skip) => {
    const ids = g.replicas.map((r) => r.node)
    if (g.primary) ids.push(g.primary.node)
    return skip ? ids.filter((id) => id !== skip) : ids
  }

  // null when the node can take a copy of the shard, otherwise the code of the decider that says no
  const check = (g, node, others) => {
    const info = ix(g.index)
    if (others.includes(node.id)) return 'same_shard'
    if (!passesFilters(node, cs.filters) || !passesFilters(node, info.filters)) return 'filter'
    if (info.prefs.length && (!info.tier || !supportsTier(node, info.tier))) return 'tier'
    for (const attr of cs.awareness) {
      const val = node.attrs[attr]
      if (val == null) return 'awareness'
      const values = new Set(cs.forced[attr] || [])
      dataNodes.forEach((n) => {
        if (n.attrs[attr] != null) values.add(n.attrs[attr])
      })
      const copies = g.copies || others.length + 1
      const here = others.filter((id) => byId[id] && byId[id].attrs[attr] === val).length + 1
      const max = Math.floor(copies / values.size) + (copies % values.size > 0 ? 1 : 0)
      if (here > max) return 'awareness'
    }
    if (cs.totalPerNode > 0 && (load.total[node.id] || 0) >= cs.totalPerNode) return 'limit'
    if (info.limit > 0 && ((load.idx[g.index] || {})[node.id] || 0) >= info.limit) return 'limit'
    if (cs.diskEnabled && node.diskTotal) {
      const free = node.diskAvailable - node.extra
      if (free < freeRequired(cs.low, node.diskTotal) || free - info.bytes < freeRequired(cs.high, node.diskTotal)) {
        return 'disk'
      }
    }
    return null
  }
  const weight = (node, index) =>
    cs.sf * (load.total[node.id] || 0) + cs.xf * ((load.idx[index] || {})[node.id] || 0)

  // current state (before anything is removed)
  const work = model.groups.map((g) => ({
    index: g.index,
    shard: g.shard,
    primary: g.primary && { ...g.primary },
    replicas: g.replicas.map((r) => ({ ...r })),
    wanted: g.wanted,
    missing: Math.max(0, g.wanted - g.replicas.length),
    lostOn: null
  }))
  // where the copies of every shard live in each phase: { p: primary node name, r: [replica node names], missing }
  const placements = {}
  const snapshot = (phase) => {
    work.forEach((g) => {
      const key = `${g.index}|${g.shard}`
      const entry = placements[key] || (placements[key] = {})
      entry[phase] = {
        p: g.primary ? nameOf(g.primary.node) : null,
        r: g.replicas.map((r) => nameOf(r.node)),
        missing: g.missing
      }
    })
  }
  snapshot('now')
  const nowSummary = summarize(work)
  let load = computeLoad(work)
  const nowLoad = load

  // 1. the nodes disappear: replicas are promoted, copies on those nodes are gone
  const loss = { promoted: 0, primariesLost: 0, copiesLost: 0, dropped: 0 }
  // per shard copy: what happens to it (kind: lost | promoted | rebuilt | moved)
  const events = []
  work.forEach((g) => {
    const info = ix(g.index)
    const primaryLost = g.primary && off.has(g.primary.node)
    if (primaryLost) {
      g.lostOn = nameOf(g.primary.node)
      events.push({ kind: 'lost', index: g.index, shard: g.shard, primary: true, from: g.lostOn })
      g.primary = null
      loss.copiesLost += 1
    }
    const before = g.replicas.length
    g.replicas.filter((r) => off.has(r.node)).forEach((r) => {
      events.push({ kind: 'lost', index: g.index, shard: g.shard, primary: false, from: nameOf(r.node) })
    })
    g.replicas = g.replicas.filter((r) => !off.has(r.node))
    loss.copiesLost += before - g.replicas.length
    if (primaryLost) {
      const i = g.replicas.findIndex((r) => r.active)
      if (i >= 0) {
        g.primary = { node: g.replicas[i].node, active: true }
        events.push({ kind: 'promoted', index: g.index, shard: g.shard, primary: true, from: g.lostOn, to: nameOf(g.primary.node) })
        g.replicas.splice(i, 1)
        loss.promoted += 1
      } else {
        loss.primariesLost += 1
        g.replicas = []
      }
    }
    if (info.autoExpand) {
      g.wanted = Math.min(info.autoExpand.max, Math.max(info.autoExpand.min, info.eligible - 1))
    }
    if (g.replicas.length > g.wanted) {
      g.replicas.sort((a, b) => Number(b.active) - Number(a.active))
      loss.dropped += g.replicas.length - g.wanted
      g.replicas.length = g.wanted
    }
    g.missing = Math.max(0, g.wanted - g.replicas.length)
    g.copies = g.wanted + 1
  })
  snapshot('loss')
  const lossSummary = summarize(work)
  load = computeLoad(work)
  const lossLoad = { total: { ...load.total } }

  // 2. allocation: unassigned replicas go to the remaining nodes as far as the settings allow
  const unassigned = []
  const recovery = { allocated: 0, bytes: 0, targets: new Set() }
  work.forEach((g) => {
    if (!g.primary) {
      unassigned.push({
        index: g.index,
        shard: g.shard,
        primary: true,
        reasons: [g.lostOn ? 'primary_lost' : 'primary_unassigned'],
        lostOn: g.lostOn,
        count: 1
      })
      if (g.missing > 0) {
        unassigned.push({ index: g.index, shard: g.shard, primary: false, reasons: ['no_primary'], count: g.missing })
      }
      return
    }
    g.primary.active = true
    g.replicas.forEach((r) => {
      r.active = true
    })
    if (g.missing === 0) return
    // verdict of every remaining data node for one more copy of this shard (like the node decisions of _cluster/allocation/explain)
    const verdicts = (forced) => {
      const others = copyNodes(g)
      return dataNodes.map((n) => ({ id: n.id, name: n.name, attrs: n.attrs, code: forced || check(g, n, others) }))
    }
    const detail = () => ({ wanted: g.wanted, holders: copyNodes(g).map(nameOf), primaryNode: nameOf(g.primary.node) })
    const enableVal = enableFor(g.index)
    if (!allowsAlloc(enableVal, false)) {
      unassigned.push({
        index: g.index,
        shard: g.shard,
        primary: false,
        reasons: ['enable'],
        enable: enableVal,
        count: g.missing,
        ...detail(),
        nodes: verdicts('enable')
      })
      return
    }
    const info = ix(g.index)
    let left = g.missing
    while (left > 0) {
      const others = copyNodes(g)
      const reasons = new Set()
      let best = null
      let bestWeight = Infinity
      dataNodes.forEach((n) => {
        const r = check(g, n, others)
        if (r) reasons.add(r)
        else {
          const w = weight(n, g.index)
          if (w < bestWeight) {
            best = n
            bestWeight = w
          }
        }
      })
      if (!best) {
        unassigned.push({
          index: g.index,
          shard: g.shard,
          primary: false,
          reasons: reasons.size ? [...reasons] : ['no_nodes'],
          count: left,
          ...detail(),
          nodes: verdicts()
        })
        break
      }
      events.push({
        kind: 'rebuilt',
        index: g.index,
        shard: g.shard,
        primary: false,
        from: nameOf(g.primary.node),
        to: best.name,
        bytes: info.bytes
      })
      g.replicas.push({ node: best.id, active: true })
      load.total[best.id] = (load.total[best.id] || 0) + 1
      const m = load.idx[g.index] || (load.idx[g.index] = {})
      m[best.id] = (m[best.id] || 0) + 1
      best.extra += info.bytes
      recovery.allocated += 1
      recovery.bytes += info.bytes
      recovery.targets.add(best.id)
      left -= 1
    }
    g.missing = left
  })
  // shard limits (total_shards_per_node) of the nodes: current, after the node loss and after the allocation
  const copiesOf = (g) => (g.primary ? 1 : 0) + g.replicas.length + g.missing
  const totalCopies = work.reduce((s, g) => s + copiesOf(g), 0)
  unassigned.forEach((u) => {
    if (!u.nodes) return
    const info = ix(u.index)
    const indexCopies = work.reduce((s, g) => (g.index === u.index ? s + copiesOf(g) : s), 0)
    const dn = Math.max(1, dataNodes.length)
    u.limits = {
      cluster: cs.totalPerNode,
      index: info.limit,
      // smallest limit that would let every copy fit on the remaining data nodes
      clusterNeeded: Math.ceil(totalCopies / dn),
      indexNeeded: Math.ceil(indexCopies / dn),
      totalCopies,
      indexCopies,
      dataNodes: dataNodes.length
    }
    u.nodes.forEach((n) => {
      n.shards = {
        now: nowLoad.total[n.id] || 0,
        afterLoss: lossLoad.total[n.id] || 0,
        afterAllocation: load.total[n.id] || 0,
        indexNow: (nowLoad.idx[u.index] || {})[n.id] || 0,
        indexAfter: (load.idx[u.index] || {})[n.id] || 0
      }
    })
  })
  snapshot('allocation')
  const recoverySummary = summarize(work)
  const recoveryLoad = { total: { ...load.total } }
  const rounds = recovery.targets.size
    ? Math.ceil(recovery.allocated / (cs.concurrentRecoveries * recovery.targets.size))
    : 0

  // 3. rebalance (approximation of the balanced shards allocator: shard + index weights)
  const rb = { moves: 0, bytes: 0, blocked: null, truncated: false, skipped: !!skipRebalance }
  if (!skipRebalance && dataNodes.length > 1) {
    if (cs.allowRebalance === 'indices_all_active' && recoverySummary.status !== 'green') {
      rb.blocked = 'cluster.routing.allocation.allow_rebalance = indices_all_active: rebalancing waits until every shard is active'
    } else if (cs.allowRebalance === 'indices_primaries_active' && recoverySummary.primariesUnassigned > 0) {
      rb.blocked = 'cluster.routing.allocation.allow_rebalance = indices_primaries_active: rebalancing waits until every primary is active'
    } else {
      const byIndex = {}
      work.forEach((g) => {
        ;(byIndex[g.index] || (byIndex[g.index] = [])).push(g)
      })
      const names = Object.keys(byIndex)
      const started = Date.now()
      const tryMove = (c) => {
        for (let i = 0; i < c.ws.length; i += 1) {
          for (let j = c.ws.length - 1; j > i; j -= 1) {
            const hi = c.ws[i]
            const lo = c.ws[j]
            if (hi.w - lo.w <= cs.threshold) break
            for (const g of byIndex[c.name]) {
              const copy =
                g.primary && g.primary.node === hi.n.id
                  ? g.primary
                  : g.replicas.find((r) => r.node === hi.n.id)
              if (!copy) continue
              const isPrimary = copy === g.primary
              if (!allowsRebalance(rebalanceFor(g.index), isPrimary) || !allowsAlloc(enableFor(g.index), isPrimary)) continue
              if (check(g, lo.n, copyNodes(g, hi.n.id))) continue
              copy.node = lo.n.id
              const bytes = ix(g.index).bytes
              events.push({ kind: 'moved', index: g.index, shard: g.shard, primary: isPrimary, from: hi.n.name, to: lo.n.name, bytes })
              hi.n.extra -= bytes
              lo.n.extra += bytes
              load.total[hi.n.id] -= 1
              load.total[lo.n.id] = (load.total[lo.n.id] || 0) + 1
              const m = load.idx[g.index]
              m[hi.n.id] -= 1
              m[lo.n.id] = (m[lo.n.id] || 0) + 1
              rb.moves += 1
              rb.bytes += bytes
              return true
            }
          }
        }
        return false
      }
      for (;;) {
        if (rb.moves >= 3000 || Date.now() - started > 700) {
          rb.truncated = true
          break
        }
        const cand = []
        names.forEach((name) => {
          const ws = dataNodes.map((n) => ({ n, w: weight(n, name) })).sort((a, b) => b.w - a.w)
          const delta = ws[0].w - ws[ws.length - 1].w
          if (delta > cs.threshold) cand.push({ name, ws, delta })
        })
        cand.sort((a, b) => b.delta - a.delta)
        if (!cand.some((c) => tryMove(c))) break
      }
    }
  }
  snapshot('rebalance')
  // why a copy of the shard is still unassigned (entries of `unassigned`, which can hold primary and replica of one shard)
  unassigned.forEach((u) => {
    const entry = placements[`${u.index}|${u.shard}`]
    if (entry) (entry.unassigned || (entry.unassigned = [])).push(u)
  })
  const finalLoad = load

  // data that only existed on the removed nodes comes back when a node returns - if the settings allow it
  const redOnLoss = work.filter((g) => !g.primary && g.lostOn)
  const returnRecoverable = redOnLoss.filter((g) => allowsAlloc(enableFor(g.index), true)).length

  const indexOverrides = Object.values(model.indices).filter((i) => i.settings['index.routing.allocation.enable'] != null).length
  const eligible = nodes.filter((n) => n.masterEligible)
  const eligibleLeft = eligible.filter((n) => !off.has(n.id)).length

  return {
    settings: cs,
    indexOverrides,
    offNodes: nodes.filter((n) => off.has(n.id)),
    dataNodesLeft: dataNodes.length,
    quorum: {
      eligible: eligible.length,
      left: eligibleLeft,
      ok: eligible.length === 0 || eligibleLeft > Math.floor(eligible.length / 2)
    },
    masterRemoved: nodes.some((n) => off.has(n.id) && n.isMaster),
    now: nowSummary,
    loss: { ...lossSummary, ...loss },
    recovery: { ...recoverySummary, allocated: recovery.allocated, bytes: recovery.bytes, rounds },
    rebalance: { ...recoverySummary, ...rb },
    perNode: nodes.map((n) => ({
      id: n.id,
      name: n.name,
      off: off.has(n.id),
      now: nowLoad.total[n.id] || 0,
      loss: lossLoad.total[n.id] || 0,
      recovery: recoveryLoad.total[n.id] || 0,
      rebalance: finalLoad.total[n.id] || 0
    })),
    unassigned,
    events,
    placements,
    returning: { red: redOnLoss.length, recoverable: returnRecoverable }
  }
}
