import React, { useState } from 'react'
import { EuiConfirmModal, EuiFormRow, EuiGlobalToastList, EuiTextArea } from '@elastic/eui'

const SETTINGS_PATH = '_cluster/settings'

const KINDS = {
  allocation: {
    noun: 'shard allocation',
    lock: {
      transient: {
        'cluster.routing.allocation.enable': 'none'
      }
    },
    unlock: {
      transient: {
        cluster: {
          routing: {
            'allocation.cluster_concurrent_rebalance': 10,
            'allocation.node_concurrent_recoveries': 10,
            'allocation.enable': 'all',
            'rebalance.enable': 'primaries'
          }
        },
        indices: {
          breaker: {
            'total.limit': '95%'
          }
        }
      }
    }
  },
  rebalance: {
    noun: 'shard rebalance',
    lock: {
      transient: {
        'cluster.routing.rebalance.enable': 'none'
      }
    },
    unlock: {
      transient: {
        'cluster.routing.rebalance.enable': 'all'
      }
    }
  }
}

// lock / unlock flow for the Allocation and Rebalance badges in the top row: confirm modal, PUT call and result toasts
export function useShardAllocation(cluster, refreshRouting) {
  const [pending, setPending] = useState(null) // { kind: 'allocation' | 'rebalance', action: 'lock' | 'unlock' }
  const [text, setText] = useState('') // editable request body
  const [applying, setApplying] = useState(false)
  const [toasts, setToasts] = useState([])

  const addToast = (color, title, text) =>
    setToasts((t) => [...t, { id: `${Date.now()}-${t.length}`, color, title, text }])

  let parseError = null
  let parsed = null
  if (pending) {
    try {
      parsed = JSON.parse(text)
    } catch (e) {
      parseError = e.message
    }
  }

  const applyChange = async () => {
    if (parseError) return
    const { kind, action } = pending
    const { noun } = KINDS[kind]
    const settings = parsed
    const verb = action === 'lock' ? 'locked' : 'unlocked'
    setApplying(true)
    try {
      await window.elcat.put(cluster.name, SETTINGS_PATH, settings)
      addToast('success', `${noun[0].toUpperCase()}${noun.slice(1)} ${verb}`, `PUT ${SETTINGS_PATH} succeeded.`)
    } catch (e) {
      addToast('danger', `Failed to ${action} ${noun}`, e.message)
    } finally {
      setApplying(false)
      setPending(null)
      if (refreshRouting) refreshRouting()
    }
  }

  const locking = pending && pending.action === 'lock'

  const dialogs = (
    <>
      {cluster && pending && (
        <EuiConfirmModal
          title={`${locking ? 'Lock' : 'Unlock'} ${KINDS[pending.kind].noun}?`}
          onCancel={() => setPending(null)}
          onConfirm={applyChange}
          cancelButtonText="Cancel"
          confirmButtonText={locking ? 'Apply' : 'Apply'}
          buttonColor={locking ? 'warning' : 'success'}
          isLoading={applying}
          confirmButtonDisabled={!!parseError}
        >
          <p>
            <code>PUT {SETTINGS_PATH}</code> on {cluster.name} ({cluster.address}) with:
          </p>
          <EuiFormRow
            label="Request body (editable)"
            fullWidth
            isInvalid={!!parseError}
            error={parseError ? `Invalid JSON: ${parseError}` : undefined}
          >
            <EuiTextArea
              fullWidth
              rows={14}
              value={text}
              onChange={(e) => setText(e.target.value)}
              isInvalid={!!parseError}
              spellCheck={false}
              style={{ fontFamily: 'monospace', fontSize: 12 }}
            />
          </EuiFormRow>
        </EuiConfirmModal>
      )}
      <EuiGlobalToastList
        toasts={toasts.map((t) => ({ id: t.id, color: t.color, title: t.title, text: t.text }))}
        dismissToast={(toast) => setToasts((t) => t.filter((x) => x.id !== toast.id))}
        toastLifeTimeMs={6000}
      />
    </>
  )

  const request = (kind, action) => {
    setText(JSON.stringify(KINDS[kind][action], null, 2))
    setPending({ kind, action })
  }

  return { request, dialogs }
}
