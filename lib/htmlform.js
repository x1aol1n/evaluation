// 从评教问卷 HTML 中解析表单，并按 hust-pj 的策略作答。
// 纯函数，不依赖第三方库；逻辑对齐 bigsuperplum/hust-pj 的 cli/hust_auto_pj.py。

const UNSUPPORTED_MARKERS = ['q_scale_ul', 'matrix', 'single-slider', 'zs_t_r', 'starLength']
const FILL_TEXT = '无'
const NEED_TEXT_HINTS = ['必答', '不能为空', '简答']

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

export function decodeEntities (input) {
  return String(input).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m
    }
    const v = NAMED_ENTITIES[code.toLowerCase()]
    return v === undefined ? m : v
  })
}

/** 解析标签属性串（不含标签名）。布尔属性值为空串。 */
export function parseAttrs (text) {
  const out = {}
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let m
  while ((m = re.exec(text))) {
    out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')
    if (m.index === re.lastIndex) re.lastIndex += 1
  }
  return out
}

/** 找到第一个 <form> 的 action；没有就返回空串。 */
export function formAction (html) {
  const re = /<form\b([^>]*)>/gi
  const m = re.exec(html)
  if (!m) return ''
  return parseAttrs(m[1]).action || ''
}

/** 解析第一个 <form> 内的所有 input/select/option/textarea。 */
export function parseFirstForm (html) {
  const elements = []
  const classes = new Set()
  let inForm = false
  let formSeen = false
  let selectEl = null
  let optionEl = null
  let textareaEl = null
  const labelStack = []
  const forLabels = new Map()

  const appendText = (chunk) => {
    if (!chunk) return
    if (textareaEl) textareaEl.text += decodeEntities(chunk)
    else if (optionEl) optionEl.text += decodeEntities(chunk)
    else if (labelStack.length) labelStack[labelStack.length - 1].text += decodeEntities(chunk)
  }

  let i = 0
  while (i < html.length) {
    const lt = html.indexOf('<', i)
    if (lt < 0) { appendText(html.slice(i)); break }
    appendText(html.slice(i, lt))
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      i = end < 0 ? html.length : end + 3
      continue
    }
    let j = lt + 1
    let quote = ''
    while (j < html.length) {
      const ch = html[j]
      if (quote) { if (ch === quote) quote = '' }
      else if (ch === '"' || ch === "'") quote = ch
      else if (ch === '>') break
      j += 1
    }
    if (j >= html.length) break
    let raw = html.slice(lt + 1, j).trim()
    i = j + 1
    if (!raw || raw.startsWith('!') || raw.startsWith('?')) continue
    const closing = raw.startsWith('/')
    if (closing) raw = raw.slice(1).trim()
    const nm = raw.match(/^([a-zA-Z][a-zA-Z0-9:-]*)/)
    if (!nm) continue
    const tag = nm[1].toLowerCase()
    const rest = raw.slice(nm[0].length)

    if (closing) {
      if (tag === 'form') inForm = false
      else if (tag === 'select') { selectEl = null; optionEl = null }
      else if (tag === 'option') optionEl = null
      else if (tag === 'textarea') textareaEl = null
      else if (tag === 'label' && labelStack.length) {
        const label = labelStack.pop()
        const text = label.text.replace(/\s+/g, ' ').trim()
        for (const el of label.inputs) {
          if (!el.labelText) el.labelText = text
        }
        if (label.for && !label.inputs.length) forLabels.set(label.for, text)
      }
      continue
    }

    if (tag === 'form') {
      if (!formSeen) { formSeen = true; inForm = true }
      continue
    }
    if (!inForm) continue

    const attrs = parseAttrs(rest)
    if (attrs.class) {
      for (const c of attrs.class.split(/\s+/)) if (c) classes.add(c)
    }
    if (tag === 'label') {
      labelStack.push({ text: '', inputs: [], for: attrs.for || '' })
      continue
    }

    if (tag === 'input') {
      const type = String(attrs.type || 'text').toLowerCase()
      const el = {
        kind: 'input',
        type,
        name: attrs.name || '',
        id: attrs.id || '',
        value: attrs.value === undefined ? '' : attrs.value,
        checked: Object.prototype.hasOwnProperty.call(attrs, 'checked'),
        disabled: Object.prototype.hasOwnProperty.call(attrs, 'disabled'),
        class: attrs.class || '',
        score: attrs.score,
        weight: attrs.weight,
        qtype: attrs.qtype,
        isother: attrs.isother,
        max: attrs.max,
        text: '',
        options: [],
        labelText: '',
      }
      elements.push(el)
      if (labelStack.length && (type === 'radio' || type === 'checkbox')) {
        labelStack[labelStack.length - 1].inputs.push(el)
      }
    } else if (tag === 'select') {
      selectEl = { kind: 'select', name: attrs.name || '', class: attrs.class || '', value: '', checked: false, disabled: Object.prototype.hasOwnProperty.call(attrs, 'disabled'), options: [] }
      elements.push(selectEl)
      optionEl = null
    } else if (tag === 'option') {
      if (selectEl) {
        optionEl = { value: attrs.value === undefined ? '' : attrs.value, selected: Object.prototype.hasOwnProperty.call(attrs, 'selected'), text: '' }
        selectEl.options.push(optionEl)
      }
    } else if (tag === 'textarea') {
      textareaEl = { kind: 'textarea', name: attrs.name || '', class: attrs.class || '', text: '', disabled: Object.prototype.hasOwnProperty.call(attrs, 'disabled') }
      elements.push(textareaEl)
    }
  }

  if (forLabels.size) {
    for (const el of elements) {
      if (el.kind === 'input' && el.id && !el.labelText && forLabels.has(el.id)) el.labelText = forLabels.get(el.id)
    }
  }

  return { elements, classes }
}

function trailingNumber (s) {
  const m = String(s == null ? '' : s).match(/-?\d+(?:\.\d+)?$/)
  return m ? Number(m[0]) : null
}

/** 选项的值：优先看 score 属性，其次看 value 末尾数字。 */
function radioScore (el) {
  const sa = el.score === undefined || el.score === null ? '' : String(el.score).trim()
  if (sa !== '') {
    const n = Number(sa)
    if (Number.isFinite(n)) return n
  }
  const n = trailingNumber(el.value)
  if (n !== null) return n
  return labelScore(el.labelText || '')
}

/** select option 文本的打分（越正向越高）。 */
function labelScore (text) {
  const t = String(text || '')
  if (!t) return 0
  let s = 0
  const nums = t.match(/-?\d+(?:\.\d+)?/g)
  if (nums && nums.length) s += Math.max(...nums.map(Number)) * 2
  const pos = ['非常满意', '很满意', '非常好', '很好', '满意', '优秀', '符合', '同意', '好']
  const neg = ['不满意', '很差', '较差', '不符合', '不同意', '差', '一般']
  pos.forEach((w, i) => { if (t.includes(w)) s += (pos.length - i) + 20 })
  neg.forEach((w) => { if (t.includes(w)) s -= 30 })
  return s
}

function pickBest (group) {
  const pref = group.filter((r) => r.isother !== '1')
  const pool = pref.length ? pref : group
  let best = pool[0]
  let bs = -Infinity
  for (const r of pool) {
    const s = radioScore(r)
    if (s > bs) { bs = s; best = r }
  }
  return best
}

/** 改写成 jQuery.serialize() 兼容的字符串。 */
export function serialize (elements) {
  const params = new URLSearchParams()
  for (const el of elements) {
    if (el.kind === 'select') {
      if (!el.name) continue
      for (const o of el.options) {
        if (o.selected) params.append(el.name, o.value)
      }
      continue
    }
    if (el.kind === 'textarea') {
      if (el.name) params.append(el.name, el.text || '')
      continue
    }
    const name = el.name
    if (!name) continue
    if (el.disabled) continue
    const typ = (el.type || 'text').toLowerCase()
    if (typ === 'submit' || typ === 'button' || typ === 'reset' || typ === 'file') continue
    if ((typ === 'radio' || typ === 'checkbox') && !el.checked) continue
    params.append(name, el.value == null ? '' : el.value)
  }
  return params.toString()
}

/** 计算 checkScore（对齐 hust_auto_pj.py 的 compute_score）。 */
export function computeScore (elements) {
  const BIG = 1e12
  let total = 0
  for (const el of elements) {
    if (el.kind !== 'input') continue
    const cls = el.class || ''
    if (cls.includes('inputvalue') && el.checked) {
      const sc = Number(el.score)
      if (!Number.isFinite(sc)) continue
      let w = Number(el.weight)
      if (!Number.isFinite(w)) w = 0
      if (el.qtype === '1' && w > 0) total += sc * BIG * w / 100
      else total += sc * BIG
    } else if (cls.includes('dafen')) {
      const dv = Number(el.value || 0) * BIG
      if (dv > 0) {
        let w = Number(el.weight)
        if (!Number.isFinite(w)) w = 0
        total += w > 0 ? dv * w / 100 : dv
      }
    }
  }
  return total / BIG
}

/**
 * 改写 elements：单选/多选/下拉选最高分，打分题填最高分，
 * 空白问答填“无”（可选），saveType 置 2。
 */
export function answer (elements, classes, { fillText = false } = {}) {
  const unsupported = UNSUPPORTED_MARKERS.filter((m) => classes && classes.has(m))

  const groups = new Map()
  for (const el of elements) {
    if (el.kind === 'input' && el.type === 'radio' && el.name) {
      if (!groups.has(el.name)) groups.set(el.name, [])
      groups.get(el.name).push(el)
    }
  }
  for (const g of groups.values()) {
    const best = pickBest(g)
    for (const r of g) {
      r.checked = r === best
      if (r === best) r.disabled = false
    }
  }

  const cgroups = new Map()
  for (const el of elements) {
    if (el.kind === 'input' && el.type === 'checkbox' && el.name) {
      if (!cgroups.has(el.name)) cgroups.set(el.name, [])
      cgroups.get(el.name).push(el)
    }
  }
  for (const g of cgroups.values()) {
    const best = pickBest(g)
    for (const c of g) {
      c.checked = c === best
      if (c === best) c.disabled = false
    }
  }

  for (const el of elements) {
    if (el.kind === 'select' && el.options.length) {
      const opts = el.options.filter((o) => o.value !== '')
      if (!opts.length) continue
      let best = opts[0]
      let bs = -Infinity
      for (const o of opts) {
        const s = labelScore(o.text)
        if (s > bs) { bs = s; best = o }
      }
      for (const o of el.options) o.selected = o === best
    }
  }

  for (const el of elements) {
    if (el.kind === 'input' && (el.class || '').includes('dafen')) {
      const mx = el.max === undefined || el.max === null ? '' : String(el.max).trim()
      if (mx && Number.isFinite(Number(mx))) el.value = String(Number(mx))
      else el.value = '100'
    }
  }

  if (fillText) {
    for (const el of elements) {
      if (el.kind === 'textarea' && !(el.text || '').trim()) el.text = FILL_TEXT
      else if (el.kind === 'input' && el.type === 'text' && !(el.class || '').includes('dafen') && !(el.value || '').trim()) el.value = FILL_TEXT
    }
  }

  for (const el of elements) {
    if (el.kind === 'input' && (el.id === 'saveType' || el.name === 'saveType')) el.value = '2'
  }

  return { unsupported, score: computeScore(elements) }
}

export { NEED_TEXT_HINTS }
