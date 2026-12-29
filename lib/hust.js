// 华中科技大学「智慧课程平台」评教接口封装（smartcourse.hust.edu.cn）。
// 登录走智慧华中大统一身份认证（学号 + 密码 + 图形验证码），
// 评教流程与选项策略对齐开源项目 bigsuperplum/hust-pj。

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseAttrs, parseFirstForm, answer, serialize, NEED_TEXT_HINTS } from './htmlform.js'

export const UA = 'Mozilla/5.0 (Linux; Android 14; ALN-AL00) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
export const SMART = 'https://smartcourse.hust.edu.cn'
const START_URL = SMART + '/passport'
const REFERER = SMART + '/pj/frontv2/evaluateList/whatIEvaluated'
const DEVICE_FILE = path.join(os.homedir(), '.dsh', 'dsh-go', 'hust-pj', 'device.json')
let cachedVisitorId = ''

/** 持久化设备指纹里的 visitorId；CAS 用它判断是否信任这台设备，稳定值可减少二次验证。 */
function getVisitorId () {
  if (cachedVisitorId) return cachedVisitorId
  try {
    const saved = JSON.parse(fs.readFileSync(DEVICE_FILE, 'utf8'))
    if (saved && typeof saved.visitorId === 'string' && /^[0-9a-f]{32}$/i.test(saved.visitorId)) {
      cachedVisitorId = saved.visitorId
      return cachedVisitorId
    }
  } catch {}
  const v = crypto.randomBytes(16).toString('hex')
  try {
    fs.mkdirSync(path.dirname(DEVICE_FILE), { recursive: true, mode: 0o700 })
    fs.writeFileSync(DEVICE_FILE, JSON.stringify({ visitorId: v, createdAt: Date.now() }), { mode: 0o600 })
  } catch {}
  cachedVisitorId = v
  return v
}

export const API = {
  semesters: '/pj/semesterV2/findSemesterList',
  list: '/pj/newesReceptionV2/GetMyEvaluationList',
  detail: '/pj/newesReceptionV2/GetMyEvaluationQuestionnaireById',
  qinfo: '/pj/newesReception/questionnaireInfo',
  save: '/pj/newesReception/saveQuestionnaire',
}

export class NeedLoginError extends Error {
  constructor (message = '登录已过期') {
    super(message)
    this.name = 'NeedLoginError'
  }
}

function cookieDomainMatches (domain, host) {
  const d = String(domain || '').replace(/^\./, '').toLowerCase()
  const h = String(host || '').toLowerCase()
  return h === d || h.endsWith('.' + d)
}

function defaultCookiePath (pathname) {
  if (!pathname || pathname[0] !== '/') return '/'
  const i = pathname.lastIndexOf('/')
  return i <= 0 ? '/' : pathname.slice(0, i)
}

/** 极简 Cookie 罐：按域名/路径匹配、处理 Set-Cookie、可序列化。 */
export class CookieJar {
  constructor (cookies = []) {
    this.cookies = []
    for (const c of cookies) {
      if (!c || !c.name) continue
      this.cookies.push({
        name: String(c.name),
        value: String(c.value ?? ''),
        domain: String(c.domain || '').replace(/^\./, '').toLowerCase(),
        path: c.path || '/',
        expires: Number.isFinite(c.expires) ? Number(c.expires) : null,
      })
    }
  }

  set (cookie) {
    if (!cookie || !cookie.name) return
    if (cookie.expires && cookie.expires <= Date.now()) return
    this.cookies = this.cookies.filter((c) => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path))
    this.cookies.push(cookie)
  }

  setFromResponse (url, res) {
    let host
    let pathname
    try {
      const u = new URL(url)
      host = u.hostname.toLowerCase()
      pathname = u.pathname || '/'
    } catch {
      return
    }
    let lines = []
    try {
      lines = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    } catch {}
    if (!lines.length) {
      const raw = res.headers.get('set-cookie')
      if (raw) lines = [raw]
    }
    for (const line of lines) {
      const parts = String(line).split(';').map((s) => s.trim())
      if (!parts[0]) continue
      const eq = parts[0].indexOf('=')
      if (eq <= 0) continue
      const name = parts[0].slice(0, eq).trim()
      const value = parts[0].slice(eq + 1)
      let domain = host
      let path = defaultCookiePath(pathname)
      let expires = null
      for (const attr of parts.slice(1)) {
        const e = attr.indexOf('=')
        const k = (e < 0 ? attr : attr.slice(0, e)).trim().toLowerCase()
        const v = e < 0 ? '' : attr.slice(e + 1).trim()
        if (k === 'domain' && v) domain = v.replace(/^\./, '').toLowerCase()
        else if (k === 'path' && v) path = v
        else if (k === 'max-age') {
          const n = Number(v)
          if (Number.isFinite(n)) expires = Date.now() + n * 1000
        } else if (k === 'expires') {
          const t = Date.parse(v)
          if (Number.isFinite(t)) expires = t
        }
      }
      this.set({ name, value, domain, path, expires })
    }
  }

  usable (cookie, u) {
    if (!cookie) return false
    if (cookie.expires && cookie.expires <= Date.now()) return false
    if (!cookieDomainMatches(cookie.domain, u.hostname)) return false
    const cp = cookie.path || '/'
    const p = u.pathname || '/'
    return p === cp || p.startsWith(cp.endsWith('/') ? cp : cp + '/') || cp === '/'
  }

  headerFor (url) {
    let u
    try { u = new URL(url) } catch { return '' }
    const list = this.cookies
      .filter((c) => this.usable(c, u))
      .sort((a, b) => (b.path || '/').length - (a.path || '/').length)
    const seen = new Set()
    const pairs = []
    for (const c of list) {
      if (seen.has(c.name)) continue
      seen.add(c.name)
      pairs.push(c.name + '=' + c.value)
    }
    return pairs.join('; ')
  }

  value (name, host = 'smartcourse.hust.edu.cn') {
    const u = new URL('https://' + host + '/')
    const hit = this.cookies
      .filter((c) => c.name === name && this.usable(c, u))
      .sort((a, b) => (b.path || '/').length - (a.path || '/').length)[0]
    return hit ? hit.value : ''
  }

  toJSON () {
    return this.cookies.map((c) => ({ ...c }))
  }

  static fromHeader (header, host) {
    const jar = new CookieJar()
    for (const part of String(header || '').split(';')) {
      const s = part.trim()
      if (!s) continue
      const eq = s.indexOf('=')
      if (eq <= 0) continue
      const name = s.slice(0, eq).trim()
      const value = s.slice(eq + 1).trim()
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue
      jar.set({ name, value, domain: host, path: '/', expires: null })
    }
    return jar
  }
}

/** fetch 封装：手动跟随跳转、自动带/收 Cookie、超时保护。 */
export async function httpRequest (jar, url, { method = 'GET', headers = {}, body, timeoutMs = 25000, maxHops = 12 } = {}) {
  let curr = url
  let m = method
  let b = body
  const hdrs = { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6', ...headers }
  for (let hop = 0; hop <= maxHops; hop++) {
    const h = { ...hdrs }
    const ck = jar.headerFor(curr)
    if (ck) h.Cookie = ck
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    let res
    try {
      res = await fetch(curr, { method: m, headers: h, body: b, redirect: 'manual', signal: ac.signal })
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('网络超时')
      throw new Error('网络异常：' + ((e && e.message) || e))
    } finally {
      clearTimeout(timer)
    }
    jar.setFromResponse(curr, res)
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location')
      if (!loc) return { res, url: curr }
      try { await res.arrayBuffer() } catch {}
      const next = new URL(loc, curr).toString()
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && m !== 'GET' && m !== 'HEAD')) {
        m = 'GET'
        b = undefined
        delete hdrs['Content-Type']
        delete hdrs['content-type']
      }
      curr = next
      continue
    }
    return { res, url: curr }
  }
  throw new Error('跳转次数太多')
}

function sniffImage (buf) {
  if (!buf || !buf.length) return ''
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg'
  if (buf.length >= 6 && buf.slice(0, 3).toString('ascii') === 'GIF') return 'image/gif'
  if (buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return ''
}

function inputValue (html, names) {
  const re = /<input\b([^>]*)>/gi
  let m
  while ((m = re.exec(html))) {
    const a = parseAttrs(m[1])
    const name = a.name || ''
    const id = a.id || ''
    if (names.includes(name) || names.includes(id)) {
      if (a.value !== undefined) return a.value
    }
  }
  return ''
}

function errorBoxText (html) {
  const m = String(html).match(/<div[^>]*id=["']errormsg["'][^>]*>([\s\S]*?)<\/div>/i)
  if (m) {
    const t = m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    if (t) return t.slice(0, 120)
  }
  return ''
}

/**
 * 打开登录入口，跟随门户跳转到 CAS 登录页，读取 lt 并抓一张验证码。
 * 返回的 ctx 保存了同一个 Cookie 罐，后续 rsa / 登录 / 回调都用它。
 */
export async function fetchLoginCaptcha () {
  const jar = new CookieJar()
  const first = await httpRequest(jar, START_URL, {
    headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
    timeoutMs: 25000,
  })
  const html = await first.res.text()
  if (!first.res.ok) throw new Error('登录入口打不开（HTTP ' + first.res.status + '）')
  if (!/统一身份认证/.test(html)) throw new Error('没跳到智慧华中大登录页')
  const pageUrl = first.url
  const lt = inputValue(html, ['lt'])
  const execution = inputValue(html, ['execution']) || 'e1s1'
  if (!lt) throw new Error('登录页没拿到 lt，页面结构可能变了')
  let action = ''
  const fm = html.match(/<form\b([^>]*)>/i)
  if (fm) action = parseAttrs(fm[1]).action || ''
  const actionUrl = new URL(action || pageUrl, pageUrl).toString()
  const rsaUrl = new URL('/cas/rsa', pageUrl).toString()
  const captchaUrl = new URL('/cas/code', pageUrl).toString()

  const cap = await httpRequest(jar, captchaUrl, {
    headers: { Referer: pageUrl, Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' },
    timeoutMs: 20000,
  })
  const buf = Buffer.from(await cap.res.arrayBuffer())
  const mime = sniffImage(buf)
  if (!mime) throw new Error('验证码接口没有返回图片')
  if (buf.length > 48000) throw new Error('验证码图片太大')

  return {
    jar,
    pageUrl,
    actionUrl,
    rsaUrl,
    captchaUrl,
    lt,
    execution,
    captchaDataUrl: 'data:' + mime + ';base64,' + buf.toString('base64'),
          fetchedAt: Date.now(),
  }
}

function toPem (base64Key) {
  const body = String(base64Key).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
  if (/BEGIN/.test(String(base64Key))) return base64Key
  return '-----BEGIN PUBLIC KEY-----\n' + body.match(/.{1,64}/g).join('\n') + '\n-----END PUBLIC KEY-----'
}

function uaJson () {
  return JSON.stringify({
    ua: UA,
    browser: { name: 'Chrome', version: '126.0.0.0', major: '126' },
    engine: { name: 'Blink', version: '126.0.0.0' },
    os: { name: 'Android', version: '14' },
    device: { vendor: 'HONOR', model: 'ALN-AL00', type: 'mobile' },
    cpu: {},
  })
}

/** 返回的 HTML 是否是企业微信二次验证页（与普通登录页的隐藏 phoneCode 字段区分）。 */
export function pageNeedsPhoneCode (html) {
  return /id\s*=\s*["']phoneCode["']/i.test(String(html || ''))
}

/** 用学号、密码、验证码完成 CAS 登录，并验证 smartcourse 会话确实可用。 */
export async function submitCasLogin (ctx, username, password, captcha, phoneCode = '') {
  const jar = ctx.jar
  const rsa = await httpRequest(jar, ctx.rsaUrl, {
    method: 'POST',
    headers: { 'X-Requested-With': 'XMLHttpRequest', Referer: ctx.pageUrl, Origin: new URL(ctx.pageUrl).origin, Accept: 'application/json, text/javascript, */*; q=0.01' },
    timeoutMs: 20000,
  })
  const rsaText = await rsa.res.text()
  let publicKey = ''
  try { publicKey = JSON.parse(rsaText).publicKey || '' } catch {}
  if (!publicKey) throw new Error('登录接口没返回公钥')
  let pem
  try { pem = toPem(publicKey) } catch { throw new Error('公钥格式异常') }
  const encrypt = (s) => crypto.publicEncrypt({ key: pem, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(s, 'utf8')).toString('base64')

  const body = new URLSearchParams({
    ua: uaJson(),
    visitorId: getVisitorId(),
    rsa: '',
    ul: encrypt(String(username).trim()),
    pl: encrypt(String(password).trim()),
    code: captcha || '',
    phoneCode: phoneCode || '',
    lt: ctx.lt,
    execution: ctx.execution || 'e1s1',
    _eventId: 'submit',
    not_exit_number: '',
    service_id: '',
  })

  const r = await httpRequest(jar, ctx.actionUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      Referer: ctx.pageUrl,
      Origin: new URL(ctx.pageUrl).origin,
    },
    body: body.toString(),
    timeoutMs: 30000,
  })
  const text = await r.res.text()
  const finalUrl = r.url
  const msg = errorBoxText(text)
  if (pageNeedsPhoneCode(text)) return { ok: false, need2fa: true, message: msg || '' }
  if (msg) return { ok: false, message: '登录失败：' + msg }
  const hasLoginForm = /id=["']un["']|name=["']un["']/.test(text)
  if (!hasLoginForm && /二次认证|短信验证码|手机验证码|动态码/.test(text)) {
    return { ok: false, message: '需要二次验证，但没找到验证码输入框；请重新登录或改用 Cookie 登录' }
  }

  let finalHost = ''
  try { finalHost = new URL(finalUrl).hostname } catch {}
  if (finalHost === 'pass.hust.edu.cn' || /\/cas\/login/i.test(finalUrl)) {
    return { ok: false, message: '登录失败：学号、密码或验证码不对，请重试' }
  }

  try {
    await validateSession(jar)
    return { ok: true }
  } catch (e) {
    if (e instanceof NeedLoginError) return { ok: false, message: '登录未完成：可能需要二次验证，或课程平台会话没建立' }
    return { ok: false, message: e && e.message ? e.message : '登录校验失败' }
  }
}

async function apiRequest (jar, apiPath, { method = 'GET', params = null, body = null, timeoutMs = 25000 } = {}) {
  const u = new URL(apiPath, SMART)
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) u.searchParams.set(k, String(v))
    }
  }
  const { res, url: finalUrl } = await httpRequest(jar, u.toString(), {
    method,
    headers: {
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: REFERER,
      ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' } : {}),
    },
    body: body === null ? undefined : body,
    timeoutMs,
  })
  const text = await res.text()
  const trimmed = text.trim()
  if (!res.ok) throw new Error('接口 HTTP ' + res.status)
  if (/请先登录|未登录|登录超时/.test(trimmed) && trimmed.length < 500 && !trimmed.startsWith('{')) {
    throw new NeedLoginError('登录已过期，请重新登录')
  }
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    // 被跳到登录页或别的 HTML 页面
    if (/pass\.hust\.edu\.cn|\/cas\/login|\/passport/.test(finalUrl)) throw new NeedLoginError('登录已过期，请重新登录')
    throw new Error('接口返回异常：' + trimmed.replace(/\s+/g, ' ').slice(0, 60))
  }
  try {
    return JSON.parse(trimmed)
  } catch {
    throw new Error('接口返回的不是 JSON')
  }
}

/** 会话是否有效：能取到学期列表就算有效。 */
export async function validateSession (jar) {
  const data = await apiRequest(jar, API.semesters)
  if (!data || typeof data !== 'object') throw new Error('会话校验失败')
  return data
}

/** 列出本学期所有待评课堂。 */
export async function listPending (jar) {
  const sem = await apiRequest(jar, API.semesters)
  const semesters = Array.isArray(sem.data) ? sem.data : []
  const current = semesters.find((s) => Number(s.iscurrent) === 1) || {}
  const semesterId = current.id !== undefined ? current.id : -1
  const res = await apiRequest(jar, API.list, {
    params: {
      evaluateObjType: '',
      semesterId,
      title: '',
      sort: 2,
      pageIndex: 1,
      pageSize: 100,
    },
  })
  const forms = Array.isArray(res && res.data && res.data.list) ? res.data.list : []
  const pendingForms = forms.filter((f) => Number(f.hasFinished) !== 1 && Number(f.questionnaireStatus) !== 1 && Number(f.isStopSend) !== 1)
  const out = []
  for (const f of pendingForms) {
    const d = await apiRequest(jar, API.detail, {
      params: { questionnaireId: f.questionnaireId, pageIndex: 1, pageSize: 500, kw: '' },
    })
    const classes = Array.isArray(d && d.data && d.data.list) ? d.data.list : []
    const pending = classes.filter((r) => Number(r.submitStatus) !== 2)
    out.push({
      title: f.title || String(f.questionnaireId),
      form: f,
      total: classes.length,
      pending,
    })
  }
  const semesterName = current.name || current.title || current.semesterName || ''
  return { semesterId, semesterName, forms: out }
}

export function rowName (row) {
  const obj = row && row.alreadyObject
  return (obj && (obj.alreadyName || obj.name)) || (row && (row.alreadyName || row.alreadyObjectId)) || '课堂'
}

function cookieValue (jar, names) {
  for (const n of names) {
    const v = jar.value(n, 'smartcourse.hust.edu.cn')
    if (v) return v
  }
  return ''
}

/** 提交单个课堂的问卷；返回 { ok, score?, reason?, needText? }。 */
export async function submitOne (jar, form, row, { fillText = false } = {}) {
  const fid = cookieValue(jar, ['website_fid', 'spaceFid', 'fid']) || form.fid || ''
  const qinfo = new URL(API.qinfo, SMART)
  const params = {
    fid,
    uId: '',
    alreadyId: row.alreadyObjectId,
    grantId: row.grantId,
    questionnaireId: form.questionnaireId,
    type: 1,
    classificationId: '',
    isNewPage: 'true',
    source: 14,
  }
  for (const [k, v] of Object.entries(params)) {
    qinfo.searchParams.set(k, v === undefined || v === null ? '' : String(v))
  }
  const { res } = await httpRequest(jar, qinfo.toString(), {
    headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', Referer: REFERER },
  })
  const html = await res.text()
  if (!res.ok) return { ok: false, reason: '问卷页打不开（HTTP ' + res.status + '）' }
  if (/请先登录/.test(html) && html.length < 1000) throw new NeedLoginError('登录已过期，请重新登录')
  const { elements, classes } = parseFirstForm(html)
  if (!elements.length) return { ok: false, reason: '问卷页里没找到表单，可能页面结构变了' }

  const { unsupported, score } = answer(elements, classes, { fillText })
  if (unsupported.length) return { ok: false, reason: '不支持的题型：' + unsupported.join('、') }

  let body = serialize(elements)
  if (!body.includes('saveType=')) body += '&saveType=2'
  body += '&checkScore=' + encodeURIComponent(String(score))
  const data = await apiRequest(jar, API.save, { method: 'POST', body })
  if (Number(data && data.status) === 1) return { ok: true, score }
  const msg = String((data && data.msg) || '')
  const needText = NEED_TEXT_HINTS.some((h) => msg.includes(h))
  const status = data && data.status !== undefined ? data.status : '?'
  return { ok: false, reason: '提交被拒：' + (msg || ('status=' + status)), needText }
}
