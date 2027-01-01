import {particles} from './particles.js'
import {CASES_A} from './app/cases/a.ts'

// Scene order matches SCENES in app/main.tsx.
const SCENES = ['Review a test run', 'Search race', 'Permissions', 'Accounts', 'Changes', 'Tickets board']
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
const canvas = document.getElementById('field')
const field = canvas.getContext('webgl2', {alpha:true}) ? particles(canvas, reduced) : null
const frame = document.getElementById('app')
const dock = document.getElementById('dock')
const note = document.getElementById('note')
const intro = note.textContent
const pane = document.getElementById('explore')
const tasks = [
  ['Review a test run', 'Send the draft, then approve or decline the simulated tests.', 'M3 5h18v14H3zM6 10l3 3 5-5M13 15h5'],
  ['Review a race condition', 'Follow a slow search response back to the request.', 'M9 5h6v5H9zM12 10v4m-8 3v-3h16v3M2 17h4v4H2zM10 17h4v4h-4zM18 17h4v4h-4z'],
  ['Review permissions', 'See when Ante asks before running a command or editing a file.', 'M3 6h6m4 0h8M3 12h12m4 0h2M3 18h3m4 0h11M9 4h4v4H9zM15 10h4v4h-4zM6 16h4v4H6z'],
  ['Inspect accounts', 'Compare OpenAI and Anthropic subscriptions with API keys.', 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0'],
  ['Inspect the changes', 'Read the original and revised lines in comments.js.', 'M3 7h8m-4-4v8m6 6h8M18 3 6 21'],
  ['Organize the board', 'Move a ticket on the board in Notes.', 'M3 4h18v16H3zM9 4v16m6-16v16M5 8h2m4 5h2m4-5h2'],
]

let current = -1, auto = false, timer = 0
let frameQuery = '', failTimer = 0
function stopFrame() {
 if (frame.contentWindow) frame.contentWindow.postMessage({demo:'stop'}, location.protocol==='file:'?'*':location.origin)
}
function openMac(query){
  frameQuery = query
  clearTimeout(failTimer)
  const fallback = document.getElementById('desktop-fallback')
  fallback.hidden = true
  failTimer = setTimeout(() => {
    if (frameQuery === query && !frame.contentDocument?.querySelector('#root>*')) {
      fallback.hidden = false
      note.textContent = 'Still image of a sample session. Reload to try the interactive preview.'
    }
  },9000)
  if(window.anteDesktopFrame) window.anteDesktopFrame(frame,query)
  else frame.src = 'app/index.html'+query
}
const CASES = CASES_A
// Dock tiles open the sample project or a separate workspace.
const GLYPH = {
  Sample: 'M3 19 9 9l4 6 3-4 5 8z',
  'Enterprise IT': 'M4 21V6l8-3v18M12 9h8v12M7 8h2m-2 4h2m-2 4h2m6-3h2m-2 3h2M2 21h20',
  'Open source': 'M8 6 2 12l6 6m8-12 6 6-6 6M14 4l-4 16',
  Platform: 'M4 4h16v6H4zm0 10h16v6H4zM8 7h.01M8 17h.01',
  'Manufacturing RFQ': 'M6 2h9l5 5v15H6zM14 2v6h6M9 13h8m-8 4h5',
}
const HUE = [18, 215, 150, 35, 355]
const icon = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`

function tile(label, kind, glyph, onclick, hue) {
  const b = document.createElement('button')
  b.className = `tile ${kind}`
  b.setAttribute('aria-label', label)
  if (kind !== 'explore') b.setAttribute('aria-pressed', 'false')
  if (hue !== undefined) b.style.setProperty('--h', hue)
  b.innerHTML = `<span class="tip" aria-hidden="true">${label}</span><span class="glyph">${glyph}</span>`
  b.onclick = onclick
  dock.append(b)
  return b
}
const press = (el) => dock.querySelectorAll('.tile[aria-pressed]').forEach((b) => b.setAttribute('aria-pressed', String(b === el)))
const home = tile('Sample workspace', 'home', '<img src="mark.svg" alt="">', () => showFree())
dock.append(document.createElement('hr'))
// Dock: the six scenes (their Explore task icons), the case workspaces, then Explore.
const chips = SCENES.map((name, i) => tile(name, 'scene', icon(tasks[i][2]), () => show(i, auto)))
dock.append(document.createElement('hr'))
const caseTiles = CASES.map((c, i) => tile(`${c.audience} workspace`, 'case', icon(GLYPH[c.audience] ?? GLYPH.Sample), () => showCase(i, c), HUE[i + 1]))
dock.append(document.createElement('hr'))
tile('Explore tasks', 'explore', icon('M7 17 17 7M9 7h8v8'), openExplore).setAttribute('aria-haspopup', 'dialog')
tasks.forEach(([title, hint, glyph], i) => {
  const button = document.createElement('button')
  button.innerHTML = `${icon(glyph)}<strong>${title}</strong><span>${hint}</span>`
  button.onclick = () => show(i, false)
  document.getElementById('tasks').append(button)
})
document.getElementById('start-tour').onclick = () => show(0, true)
// One chip per use case: opens its project with its named Ante agent and a drafted prompt.
;CASES.forEach((c, i) => {
  const button = document.createElement('button')
  button.innerHTML = `<strong>${c.audience}</strong><span>${c.agents.map((a) => a.name).join(' · ')}</span>`
  button.onclick = () => showCase(i, c)
  document.getElementById('cases').append(button)
})

function showCase(i, c) {
  pane.close()
  clearTimeout(timer)
  auto = false
  current = 0
  press(caseTiles[i])
  note.textContent = `${c.audience} workspace · ${c.projects.join(', ')}. Send the draft or click around. Scripted preview · No model connected.`
  openMac(`?scene=0&case=${i}`)
  field?.pulse()
}

// Desktop focuses its composer on mount, even when its parent dialog is modal.
function syncFocus() {
  if (!frame.contentDocument?.body) return
  frame.contentDocument.body.inert = pane.open
  if (pane.open && document.activeElement === frame) pane.querySelector('[autofocus]').focus()
}
frame.onload = syncFocus
pane.onclose = syncFocus

function openExplore() {
  clearTimeout(timer)
  auto = false
  if (!frameQuery.includes('&explore')) stopFrame()
  pane.showModal()
  syncFocus()
  pane.scrollTop = 0
}

function show(i, tour) {
  pane.close()
  clearTimeout(timer)
  auto = tour
  current = i
  press(chips[i])
  note.textContent = tour && i !== 3 ? intro : `${tasks[i][1]} Scripted preview · No model connected.`
  openMac(`?scene=${i}${tour ? '' : '&explore'}`)
  field?.pulse()
}

addEventListener('message', ({source, data, origin}) => {
  if ((origin !== location.origin && !(location.protocol === "file:" && origin === "null")) || source !== frame.contentWindow || data?.scene !== current) return
  if (data.demo === 'ready') {
    clearTimeout(failTimer)
    document.getElementById('desktop-fallback').hidden=true
  }
  if (data.demo === 'unavailable') {
    clearTimeout(timer)
    auto=false
    note.textContent='That step couldn’t open. Choose another task in the dock. Scripted preview.'
  }
  if (data.demo === 'sampleAccounts') {
    note.textContent = 'Sample accounts only. Open Settings → Accounts in Ante Desktop to connect your own provider.'
    return
  }
  if (data.demo === 'manual') {
    clearTimeout(timer)
    auto = false
    note.textContent = 'You have the controls. Responses are scripted.'
  }
  if (data.demo === 'ready' && !auto && !frameQuery.includes('&explore') && !frameQuery.includes('&free') && !frameQuery.includes('&case')) stopFrame()
  if (data.demo === 'done' && auto) timer = setTimeout(() => current === SCENES.length - 1 ? openExplore() : show(current + 1, true), 2500)
})

// Below 1100px the app is laid out at 1100px and scaled down, like a smaller window.
const win = document.getElementById('win'), stage = document.getElementById('stage')
function resizeDesktop(){
  if(!win.clientWidth || !win.clientHeight) return
  if (win.classList.contains('zoom') && win.clientWidth < 1100){
    Object.assign(stage.style,{width:'1100px',height:Math.max(680,win.clientHeight)+'px',transform:'none'})
    return
  }
  const scale = Math.min(1, win.clientWidth / 1100)
  Object.assign(stage.style, {width: `${win.clientWidth / scale}px`, height: `${win.clientHeight / scale}px`, transform: `scale(${scale})`})
}
new ResizeObserver(resizeDesktop).observe(win)

// Freeform by default: the plain app with sample data, no popup and no task. The Explore
// dialog stays available as the opt-in task picker and guided tour.
function showFree() {
  pane.close()
  clearTimeout(timer)
  auto = false
  current = 0
  press(home)
  note.textContent = intro
  openMac('?scene=0&free')
  field?.pulse()
}

const phone = document.querySelector('#ios')
const notice = document.querySelector('#mobile-note')
const toast = document.querySelector('#toast')
const mobileRoute = matchMedia('(max-width:719px)')
const productNames = ['desktop','mobile','box']
const productMap = {desktop:'desk',mobile:'mobile-view',box:'box-view'}
const messages = {
  sessions: 'Tap a session to review the work.',
  new: 'Write a sample prompt to start a session.',
  drawer: 'Choose a sample project.',
  turn: 'Open Changes in the top right to see the files.',
  changes: 'Tap a file to inspect the diff.',
  diff: 'Compare the removed and added lines.',
}
let view = '',phoneStarted = false,macStarted = false,hideTimer = 0
const still = document.getElementById('phone-fallback')
let phoneTimer = 0
function phoneStart(page='sessions'){
  clearTimeout(phoneTimer)
  still.hidden = true
  notice.textContent = 'Opening the sample project…'
  phoneTimer = setTimeout(() => {
    still.hidden = false
    notice.textContent = 'Still image of a sample project. Tap Restart demo to try again.'
  },9000)
  toast.hidden=true
  clearTimeout(hideTimer)
  const query = '?screen='+page+'&sample=retry'
  if (window.anteMobileFrame) window.anteMobileFrame(phone,query)
  else phone.src = 'phone/index.html'+query
  phoneStarted = true
}
function toastMessage(text){
  clearTimeout(hideTimer)
  toast.textContent=text
  toast.hidden=false
  hideTimer=setTimeout(()=>{toast.hidden=true},2900)
}
function route(){
 const key=location.hash.slice(1).toLowerCase()
 const next=productNames.includes(key)?key:mobileRoute.matches?'mobile':'desktop'
 const previous=view
 view=next
 document.body.dataset.view=next
 document.title='Ante '+next[0].toUpperCase()+next.slice(1)+' · Antigma'
 for(const id of productNames){
  document.getElementById(productMap[id]).hidden=id!==next
  const link=document.querySelector('.links [href="#'+id+'"]')
  if(id===next)link.setAttribute('aria-current','page')
  else link.removeAttribute('aria-current')
 }
 if (next!=='desktop') {
   clearTimeout(timer)
   auto=false
   if(pane.open)pane.close()
   if(macStarted)stopFrame()
 }
 if(next==='desktop'&&!macStarted){ macStarted=true;showFree() }
 if(next==='mobile'&&!phoneStarted)phoneStart()
 if(next!=='mobile'){ toast.hidden=true;clearTimeout(hideTimer) }
 if(previous && previous!==next){window.scrollTo(0,0);field?.pulse()}
}
function openPhoneTask(screen) {
  phoneStart(screen)
  // A keyboard or touch activation can leave the app above the viewport.
  const bounds = phone.getBoundingClientRect()
  if (bounds.top < 0 || bounds.bottom > innerHeight) {
    phone.scrollIntoView({block:'nearest', inline:'nearest'})
  }
}
document.querySelector('#restart').addEventListener('click',()=>openPhoneTask('sessions'))
document.querySelector('#jump-diff').addEventListener('click',()=>openPhoneTask('diff'))
addEventListener('message',e=>{
  if(e.source!==phone.contentWindow||(e.origin!==location.origin && !(location.protocol === "file:" && e.origin==="null"))||e.data?.type!=='ante-mobile-preview')return
  const msg=e.data
  if(msg.event==='screen'&&Object.hasOwn(messages,msg.screen)){
   clearTimeout(phoneTimer)
   still.hidden=true
   notice.textContent=messages[msg.screen]+' Sample project with scripted replies.'
  }else if(msg.event==='unavailable'){
    toastMessage('Available in the paired app.')
  }else if(msg.event==='scripted'){
    toastMessage('Scripted reply · No model connected')
  }
})
const grow = document.getElementById('expand')
grow.addEventListener('click',()=>{
 const zoom=win.classList.toggle('zoom')
 grow.textContent=zoom?'Fit window':'View at full size'
 grow.setAttribute('aria-pressed',String(zoom))
 resizeDesktop()
 win.scrollTo(zoom?465:0,0)
 if(zoom)win.focus({preventScroll:true})
})
addEventListener('hashchange',route)
mobileRoute.addEventListener('change',()=>{if(!location.hash)route()})
route()
