import syncConfig from './sync.config.ts'
import { createBrowserSyncEngine } from '@mintcd/sync-engine/client'

const SCOPE = 'acme'
const ACCOUNT = 'demo-user'

const statusEl = document.getElementById('status')!
const swEl = document.getElementById('sw-state')!
const conflictsEl = document.getElementById('conflicts')!
const empRowsEl = document.getElementById('emp-rows')!
const deptRowsEl = document.getElementById('dept-rows')!

function showConflict(message: string) {
  conflictsEl.hidden = false
  conflictsEl.textContent = message
}

function clearConflict() {
  conflictsEl.hidden = true
  conflictsEl.textContent = ''
}

async function main() {
  // 1. Obtain the HttpOnly demo session cookie so both tab fetch and Service Worker authenticate safely.
  await fetch('/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scope: SCOPE }),
  })

  // 2. Register the generated Service Worker (progressively enhanced; falls back cleanly in-tab if unsupported).
  if ('serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.register('/sync-sw.js', { type: 'module' })
      swEl.textContent = `SW: ${reg.active ? 'active' : 'registered'}`
    } catch {
      swEl.textContent = 'SW: fallback (in-tab)'
    }
  } else {
    swEl.textContent = 'SW: unsupported (in-tab)'
  }

  // 3. Start the account-scoped browser SyncEngine using the shared sync.config.ts.
  const engine = createBrowserSyncEngine(syncConfig, {
    scope: SCOPE,
    account: ACCOUNT,
    autoSync: true,
    onConflict(conflict) {
      showConflict(
        `Conflict (${conflict.source}) on tx ${conflict.transaction.meta.txId}: ${conflict.reason.kind}`,
      )
    },
  })

  const renderStatus = () => {
    const s = engine.status()
    statusEl.textContent =
      `state: ${s.state} · seq: ${s.confirmedSeq} · pending: ${s.pendingCount} · streams: ${s.activeStreams.length}`
  }
  engine.onStatusChange(renderStatus)

  await engine.initialize()
  renderStatus()

  // 4. Attach reactive live queries (autoSubscribe pulls covering streams from D1 automatically).
  const empLive = engine.watch(db => db.from('Employee').select(), { syncOnMount: true })
  const deptLive = engine.watch(db => db.from('Department').select())

  const renderEmployees = () => {
    const snap = empLive.getSnapshot()
    if (snap.status === 'loading') {
      empRowsEl.innerHTML = '<tr><td colspan="5">Loading…</td></tr>'
      return
    }
    if (snap.rows.length === 0) {
      empRowsEl.innerHTML = '<tr><td colspan="5">No employees yet — click "Seed cyclic company".</td></tr>'
      return
    }
    empRowsEl.innerHTML = snap.rows.map(r =>
      `<tr><td><code>${r.id}</code></td><td><code>${r.values.manager}</code></td>` +
      `<td><code>${r.values.worksIn}</code></td><td>${r.values.salary}</td><td>${r.rev}</td></tr>`,
    ).join('')
  }

  const renderDepartments = () => {
    const snap = deptLive.getSnapshot()
    if (snap.rows.length === 0) {
      deptRowsEl.innerHTML = '<tr><td colspan="4">No departments yet.</td></tr>'
      return
    }
    deptRowsEl.innerHTML = snap.rows.map(r =>
      `<tr><td><code>${r.id}</code></td><td>${r.values.departmentName}</td>` +
      `<td><code>${r.values.secretary}</code></td><td>${r.rev}</td></tr>`,
    ).join('')
  }

  empLive.subscribe(renderEmployees)
  deptLive.subscribe(renderDepartments)

  // 5. Wire interactive demo buttons.
  document.getElementById('btn-seed')!.addEventListener('click', async () => {
    clearConflict()
    const res = await engine.database.transaction(tx => {
      tx.from('Department').insert('sales', { secretary: 'sam', departmentName: 'Sales' })
      tx.from('Department').insert('eng', { secretary: 'jo', departmentName: 'Engineering' })
      tx.from('Employee').insert('ada', { manager: 'ada', worksIn: 'sales', salary: 100 })
      tx.from('Employee').insert('sam', { manager: 'ada', worksIn: 'sales', salary: 70 })
      tx.from('Employee').insert('jo', { manager: 'jo', worksIn: 'eng', salary: 110 })
    })
    if (!res.ok) showConflict(`Seed rejected: ${res.reason.kind}`)
  })

  document.getElementById('btn-raise-sam')!.addEventListener('click', async () => {
    clearConflict()
    const current = await engine.database.from('Employee').select().whereId('sam').exec()
    const sam = current.rows[0]
    if (!sam) return showConflict('Seed the company first.')
    const res = await engine.database.from('Employee')
      .update({ salary: sam.values.salary + 10 })
      .whereId('sam')
      .exec()
    if (!res.ok) showConflict(`Rejected locally: ${res.reason.kind} (Sam cannot exceed Ada's salary)`)
  })

  document.getElementById('btn-bad-ada')!.addEventListener('click', async () => {
    clearConflict()
    const res = await engine.database.from('Employee').update({ salary: 60 }).whereId('ada').exec()
    if (!res.ok) {
      showConflict(`Rejected (${res.reason.kind}): lowering Ada to 60 violates Sam.salary <= Sam.manager.salary!`)
    }
  })

  document.getElementById('btn-sync')!.addEventListener('click', async () => {
    clearConflict()
    try {
      await engine.sync()
    } catch (err) {
      showConflict(`Sync paused: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
}

void main()
