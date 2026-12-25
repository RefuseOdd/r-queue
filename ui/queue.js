const win = find('.win')
const search = find('#search')
const note = find('#note')
const list = find('.scroll')
const listBox = find('.list')
const cols = find('#cols')
const side = find('.side')
const pager = find('#pager')
const toggle = find('#toggle')
const sheet = find('#sheet')
const cardForm = find('#cardForm')
const cardCopy = find('#cardCopy')
const cardErr = find('#cardErr')
const sideErr = find('#sideErr')
const listErrEl = find('#listErr')
const warnEl = find('#warn')

let state = null
let tab = 'waiting'
let picked = null
let open = false
let hist = null
let cursors = []
let histLoading = false
let pendingHistory = null
let listErr = ''
let modal = null

const sentence = text => text ? text[0].toUpperCase() + text.slice(1) : ''
const wait = seconds => seconds < 60 ? seconds + ' s' : Math.floor(seconds / 60) + ' min'

function until(ms) {
  const date = new Date(ms)
  return Number.isFinite(date.getTime())
    ? date.toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
    : 'Unknown'
}

function laneLabel(row) {
  if (row.lane === 'boosted') return row.position ? 'Boosted · #' + row.position : 'Boosted'
  if (row.lane === 'reconnect') return row.position ? 'Reconnect · #' + row.position : 'Reconnect'
  return row.position
    ? sentence(row.lane) + ' · #' + row.position
    : sentence(row.lane)
}

function rowsForTab() {
  if (!state) return []
  if (tab === 'history') return hist?.rows || []
  const source = tab === 'online' ? state.online : state.waiting
  const query = search.value.trim().toLowerCase()
  if (!query) return source
  return source.filter(row => (row.name + ' ' + row.id).toLowerCase().includes(query))
}

function chosen() {
  return rowsForTab().find(row => row.id === picked) || null
}

function setError(text) {
  if (modal) {
    cardErr.textContent = text || ''
    cardErr.hidden = !text
    sideErr.hidden = true
    listErr = ''
  } else if (chosen()) {
    sideErr.textContent = text || ''
    sideErr.hidden = !text
    cardErr.hidden = true
    listErr = ''
  } else {
    listErr = text || ''
    sideErr.hidden = true
    cardErr.hidden = true
  }
  listErrEl.textContent = listErr
  listErrEl.hidden = !listErr
}

function closeModal(notifyServer) {
  if (notifyServer && modal?.kind === 'confirm')
    callEvent('confirm', JSON.stringify({ token: modal.token, ok: false }))
  modal = null
  setError('')
  showModal()
}

function sendPrepare(payload) {
  setError('')
  callEvent('prepare', JSON.stringify(payload))
}

function openForm(kind, target) {
  modal = { kind, target }
  setError('')
  showModal()
  cardForm.querySelector('input')?.focus()
}

function submitForm() {
  if (!modal || modal.kind === 'confirm') return
  const values = {}
  for (const input of cardForm.querySelectorAll('input'))
    values[input.name] = input.value.trim()
  if (modal.kind === 'pause') {
    if (!values.minutes) return cardForm.querySelector('[name="minutes"]')?.focus()
    if (!values.reason) return cardForm.querySelector('[name="reason"]')?.focus()
    return sendPrepare({ action: 'pause', minutes: Number(values.minutes), reason: values.reason })
  }
  if (modal.kind === 'resume') {
    if (!values.reason) return cardForm.querySelector('[name="reason"]')?.focus()
    return sendPrepare({ action: 'resume', reason: values.reason })
  }
  if (modal.kind === 'grant') {
    if (!values.priority) return cardForm.querySelector('[name="priority"]')?.focus()
    if (!values.reason) return cardForm.querySelector('[name="reason"]')?.focus()
    note.value = values.reason
    const permanent = !values.minutes
    return sendPrepare({
      action: permanent ? 'permanent' : 'grant',
      id: modal.target.id,
      online: tab === 'online',
      session: modal.target.session,
      priority: Number(values.priority),
      minutes: permanent ? null : Number(values.minutes),
      reason: values.reason
    })
  }
}

function field(name, label, type, value = '', placeholder = '', max = 160) {
  const wrap = make('label', label, 'lab')
  const input = make('input', '', 'box')
  input.name = name
  input.type = type
  input.value = value
  if (placeholder) input.placeholder = placeholder
  if (type === 'number') {
    input.min = 1
    input.max = max
    input.step = 1
  } else input.maxLength = max
  wrap.append(input)
  return wrap
}

function showModal() {
  sheet.hidden = !modal
  if (!modal) return
  const title = find('#cardTitle')
  const btns = find('#cardBtns')
  if (modal.kind === 'confirm') {
    title.textContent = modal.title
    cardCopy.textContent = modal.text
    cardCopy.hidden = false
    cardForm.hidden = true
    if (modal.stale) {
      btns.replaceChildren(button('Close', () => closeModal(false), true))
      return
    }
    btns.replaceChildren(
      button(modal.submit, () => callEvent('confirm', JSON.stringify({ token: modal.token, ok: true })), true),
      button('Cancel', () => closeModal(true))
    )
    return
  }
  cardCopy.hidden = true
  cardForm.hidden = false
  if (modal.kind === 'pause') {
    title.textContent = 'Pause joins'
    cardForm.replaceChildren(
      field('minutes', 'Duration (minutes)', 'number', '10', '1–60', 60),
      field('reason', 'Reason', 'text', '', 'Enter a reason...', 160)
    )
  } else if (modal.kind === 'resume') {
    title.textContent = 'Resume joins'
    cardForm.replaceChildren(
      field('reason', 'Reason', 'text', '', 'Enter a reason...', 160)
    )
  } else if (modal.kind === 'grant') {
    title.textContent = 'Grant priority'
    cardForm.replaceChildren(
      field('priority', 'Priority rank', 'number', '', '1–100', 100),
      field('minutes', 'Duration (minutes)', 'number', '', 'Leave blank for permanent', 525600),
      field('reason', 'Reason', 'text', note.value.trim(), 'Enter a reason...', 160)
    )
  }
  btns.replaceChildren(
    button('Continue', submitForm, true),
    button('Cancel', () => closeModal(false))
  )
}

function runDirect(action, row) {
  const reason = note.value.trim()
  if (!reason) {
    setError('Enter a reason first.')
    return note.focus()
  }
  sendPrepare({
    action,
    id: row.id,
    online: tab === 'online',
    session: row.session,
    reason
  })
}

function loadHistory(cursor, nextCursors) {
  histLoading = true
  pendingHistory = { cursor, nextCursors }
  setError('')
  show()
  callEvent('history', JSON.stringify({ cursor }))
}

function switchTab(next) {
  tab = next
  search.value = ''
  setError('')
  if (tab === 'history') {
    cursors = []
    hist = null
    picked = null
    return loadHistory(null, [])
  }
  histLoading = false
  pendingHistory = null
  picked = rowsForTab()[0]?.id ?? null
  show()
}

function numbers() {
  const s = state.status
  return [
    [s.online, 'of ' + s.capacity, 'Online'],
    [s.admitting, '', 'Joining'],
    [s.waiting, '', 'Waiting'],
    s.paused
      ? [s.remaining != null ? wait(s.remaining) : 'Paused', s.remaining != null ? 'left' : '', 'Joins paused']
      : [s.peakWaiting, '', 'Peak queue']
  ]
}

function showCols() {
  const names = tab === 'waiting'
    ? ['Name', 'Lane', 'Waiting']
    : tab === 'online'
      ? ['Name', 'Priority', 'Discord']
      : ['Action', 'Outcome', 'When']
  paint(cols, names, () => names.map(label => make('div', label)))
}

function showList() {
  listBox.className = tab === 'history' ? 'list hist' : 'list'
  showCols()
  const rows = rowsForTab()
  const query = search.value.trim()
  const total = tab === 'online' ? state.totalOnline : state.totalWaiting
  paint(list, [tab, rows, picked, query, histLoading, total], () => {
    if (tab === 'history' && histLoading && !rows.length)
      return [make('p', 'Loading history…', 'none')]
    if (!rows.length) {
      const text = query
        ? 'No players match "' + query + '".'
        : tab === 'waiting'
          ? 'No players in queue.'
          : tab === 'online'
            ? 'No players online.'
            : 'No staff actions recorded yet.'
      return [make('p', text, 'none')]
    }
    const items = rows.map(row => {
      const el = make('div', '', row.id === picked ? 'row on' : 'row')
      if (tab === 'waiting') {
        const name = make('b', row.name || 'Unnamed')
        el.append(name, make('div', sentence(row.lane)), make('div', wait(row.waitSeconds)))
      } else if (tab === 'online') {
        const name = make('b', row.name || 'Unnamed')
        const rankText = row.rank.priority ? 'Rank ' + row.rank.priority : 'None'
        el.append(name, make('div', rankText), make('div', row.linked ? 'Linked' : 'None'))
      } else {
        el.append(make('b', row.title), make('div', row.outcome), make('div', row.when))
      }
      el.onmousedown = () => {
        picked = row.id
        setError('')
        show()
      }
      return el
    })
    if ((tab === 'waiting' || tab === 'online') && total > rows.length && !query)
      items.push(make('div', 'Showing the first ' + rows.length + ' of ' + total + '.', 'cap'))
    return items
  })
}

function showSide() {
  const row = chosen()
  side.hidden = !row
  if (!row) return
  if (tab === 'history') {
    find('.side h2').textContent = row.title
    find('.sub').textContent = row.when
    const info = [
      ['Outcome', row.outcome],
      row.change ? ['Change', row.change] : null,
      ['Staff', row.staff],
      ['Player', row.player],
      ['Reason', row.reason]
    ].filter(Boolean)
    paint(find('#facts'), info, () => [facts(info)])
    find('#hint').hidden = true
    find('#noteWrap').hidden = true
    paint(find('#does'), ['history'], () => [])
    return
  }
  const self = row.id === state.actor
  const r = state.rights
  const canBoost = tab === 'waiting' && !self && r.boost
  const canGrant = !self && r.grant
  const canUnlink = !self && r.unlink && row.linked
  const canAct = canBoost || canGrant || canUnlink

  find('.side h2').textContent = row.name || 'Unnamed player'
  find('.sub').textContent = tab === 'waiting' ? laneLabel(row) : 'Online'

  const priority = row.rank.priority
    ? 'Rank ' + row.rank.priority + ' (' + row.rank.reason + ')'
    : 'None'
  const info = [['Priority', priority]]
  if (row.manual?.active) {
    const manualText = 'Rank ' + row.manual.priority + (row.manual.expired
      ? ', expired'
      : row.manual.expiresAt ? ' until ' + until(row.manual.expiresAt) : ', permanent')
    info.push(['Manual', manualText])
  }
  info.push(['Discord', row.linked ? 'Linked' : 'Not linked'], ['Account', row.id])
  if (row.boosted) info.push(['Boost', 'This join only'])
  paint(find('#facts'), info, () => [facts(info)])

  const hint = find('#hint')
  hint.textContent = self
    ? 'You cannot modify your own account.'
    : tab === 'waiting'
      ? 'Name is unverified — check the account ID before acting.'
      : 'Changes take effect on their next join.'
  hint.hidden = false
  find('#noteWrap').hidden = !canAct

  paint(find('#does'), [tab, row.id, row.session, row.boosted, row.linked, !!row.manual?.active, canBoost, canGrant, canUnlink], () => {
    if (!canAct) return []
    const buttons = []
    if (canBoost)
      buttons.push([row.boosted ? 'Remove boost' : 'Boost to front', () => {
        const live = chosen()
        if (live) runDirect(live.boosted ? 'unboost' : 'boost', live)
      }])
    if (canGrant)
      buttons.push(['Grant priority', () => {
        const live = chosen()
        if (live) openForm('grant', live)
      }])
    if (canGrant && row.manual?.active)
      buttons.push(['Remove priority', () => {
        const live = chosen()
        if (live) runDirect('revoke', live)
      }])
    if (canUnlink)
      buttons.push(['Unlink Discord', () => {
        const live = chosen()
        if (live) runDirect('unlink', live)
      }])
    const [first, ...rest] = buttons
    const out = [button(first[0], first[1], true)]
    if (rest.length) out.push(pair(...rest.map(([label, fn]) => button(label, fn))))
    return out
  })
}

function showPager() {
  const onHistory = tab === 'history'
  pager.hidden = !onHistory
  if (!onHistory) return
  const hasPrev = cursors.length > 0
  const hasNext = !!hist?.more
  paint(pager, [hasPrev, hasNext, histLoading], () => {
    const prev = button('Newer', () => {
      const nextCursors = cursors.slice(0, -1)
      loadHistory(nextCursors.at(-1) ?? null, nextCursors)
    })
    prev.disabled = !hasPrev || histLoading
    const next = button('Older', () => {
      const last = hist?.rows?.at(-1)?.id
      if (!last) return
      loadHistory(last, [...cursors, last])
    })
    next.disabled = !hasNext || histLoading
    return [prev, next]
  })
}

function show() {
  win.hidden = !state
  if (!state) return
  if (tab === 'history' && !state.rights.history) tab = 'waiting'
  const pages = [
    ['waiting', 'Waiting', state.totalWaiting],
    ['online', 'Online', state.totalOnline]
  ]
  if (state.rights.history) pages.push(['history', 'History'])
  showNav(pages, tab, switchTab)

  const titles = { waiting: 'Waiting', online: 'Online', history: 'History' }
  find('h1').textContent = titles[tab]

  search.hidden = tab === 'history'
  toggle.hidden = !state.rights.control
  toggle.textContent = state.status.paused ? 'Resume joins' : 'Pause joins'
  showPager()

  const rows = rowsForTab()
  if (!rows.some(row => row.id === picked)) picked = rows[0]?.id ?? null

  warnEl.textContent = state.warning || ''
  warnEl.hidden = !state.warning
  listErrEl.textContent = listErr
  listErrEl.hidden = !listErr

  showStats(numbers())
  showList()
  showSide()
}

function move(step) {
  const rows = rowsForTab()
  if (!rows.length) return
  const at = rows.findIndex(row => row.id === picked)
  picked = rows[Math.max(0, Math.min(rows.length - 1, at + step))].id
  setError('')
  show()
  list.querySelector('.on')?.scrollIntoView?.({ block: 'nearest' })
}

window.addEventListener('state', event => {
  state = event.detail
  const fresh = !open
  open = true
  if (fresh) {
    tab = 'waiting'
    search.value = ''
    note.value = ''
    modal = null
    hist = null
    cursors = []
    histLoading = false
    pendingHistory = null
    picked = state.waiting[0]?.id ?? null
    setError('')
    showModal()
  }
  show()
  if (fresh) search.focus()
})

window.addEventListener('history', event => {
  if (pendingHistory) {
    if (event.detail.cursor !== pendingHistory.cursor) return
    cursors = pendingHistory.nextCursors
    pendingHistory = null
  }
  hist = event.detail
  histLoading = false
  listErr = ''
  if (tab === 'history') {
    picked = hist.rows[0]?.id ?? null
    show()
  }
})

window.addEventListener('confirm', event => {
  modal = { kind: 'confirm', ...event.detail }
  setError('')
  showModal()
})

window.addEventListener('error', event => {
  const wasLoading = histLoading
  histLoading = false
  pendingHistory = null
  if (modal?.kind === 'confirm') {
    modal = { ...modal, stale: true }
    showModal()
  }
  setError(event.detail?.text || 'Action failed.')
  if (wasLoading && tab === 'history') show()
})

window.addEventListener('done', () => {
  modal = null
  note.value = ''
  setError('')
  showModal()
})

window.addEventListener('reset', () => {
  state = null
  open = false
  modal = null
  hist = null
  cursors = []
  histLoading = false
  pendingHistory = null
  listErr = ''
  picked = null
  win.hidden = true
  showModal()
})

search.oninput = () => {
  const rows = rowsForTab()
  if (!rows.some(row => row.id === picked)) picked = rows[0]?.id ?? null
  show()
}
toggle.onclick = () => {
  if (!state?.rights.control) return
  openForm(state.status.paused ? 'resume' : 'pause', null)
}
cardForm.onsubmit = event => {
  event.preventDefault()
  submitForm()
}
find('.leave').onclick = () => {
  open = false
  callEvent('close', null)
}
window.addEventListener('keydown', event => {
  if (!state) return
  if (event.key === 'Escape') {
    if (modal) return closeModal(!modal.stale)
    open = false
    return callEvent('close', null)
  }
  if (modal) {
    if (event.key === 'Enter') {
      if (event.target?.tagName === 'BUTTON') return
      event.preventDefault()
      if (modal.kind === 'confirm') {
        if (modal.stale) closeModal(false)
        else callEvent('confirm', JSON.stringify({ token: modal.token, ok: true }))
      } else submitForm()
    }
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    move(event.key === 'ArrowDown' ? 1 : -1)
  }
})
callEvent('ready', null)
