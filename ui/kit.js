const find = query => document.querySelector(query)
const drawing = 'http://www.w3.org/2000/svg'

function make(tag, text = '', name = '') {
  const el = document.createElement(tag)
  el.textContent = text
  if (name) el.className = name
  return el
}

function draw(name, box, paths) {
  const svg = document.createElementNS(drawing, 'svg')
  svg.setAttribute('class', name)
  svg.setAttribute('viewBox', box)
  for (const [d, solid] of paths) {
    const path = document.createElementNS(drawing, 'path')
    path.setAttribute('d', d)
    if (solid) {
      path.setAttribute('fill', 'var(--gold)')
      path.setAttribute('stroke', 'none')
    }
    svg.append(path)
  }
  return svg
}

const corner = () => draw('corner', '0 0 46 46', [['M.7 45V.7H45M7 34V7H34'], ['M14 10.5L17.5 14 14 17.5 10.5 14z', true]])
const gem = () => draw('gem', '0 0 300 10', [
  ['M0 5H132M168 5H300M150 1L154 5 150 9 146 5z'], ['M139 3l2 2-2 2-2-2zM161 3l2 2-2 2-2-2z', true]
])

function button(text, press, main) {
  const el = make('button', text, main ? 'btn main' : 'btn')
  el.type = 'button'
  el.onclick = press
  return el
}

function pair(...items) {
  const el = make('div', '', 'pair')
  el.append(...items)
  return el
}

function facts(rows) {
  const el = make('dl', '', 'facts')
  for (const [name, value] of rows) el.append(make('dt', name), make('dd', value))
  return el
}

function paint(el, key, build) {
  const text = JSON.stringify(key)
  if (el.drawn === text) return
  el.drawn = text
  el.replaceChildren(...build().filter(Boolean))
}

function showStats(rows) {
  paint(find('.stats'), rows, () => rows.map(([value, unit, name, part]) => {
    const cell = make('div'), main = make('b', String(value))
    if (String(value).length > 9) main.className = 'long'
    if (unit) main.append(make('small', unit))
    cell.append(main, make('span', name))
    if (part !== undefined) {
      const bar = make('div', '', 'life'), fill = make('i')
      fill.style.width = Math.round(Math.max(0, Math.min(1, part)) * 100) + '%'
      bar.append(fill)
      cell.append(bar)
    }
    return cell
  }))
}

function showNav(pages, current, open) {
  paint(find('#pages'), [pages, current], () => pages.map(([id, title, count]) => {
    const el = make('button', title, id === current ? 'on' : '')
    if (count !== undefined) el.append(make('span', String(count)))
    el.onclick = () => open(id)
    return el
  }))
}

find('.win').prepend(corner(), corner(), corner(), corner())
for (const el of document.querySelectorAll('.card')) el.prepend(corner(), corner(), corner(), corner())
for (const el of document.querySelectorAll('hr')) el.replaceWith(gem())
