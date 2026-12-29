// 华科评教：在 dsh-go 手机 App 里登录智慧华中大，一键完成本学期全部学生评教。
// 登录态只保存 Cookie（~/.dsh/dsh-go/hust-pj/session.json，0600），不保存密码。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CookieJar,
  NeedLoginError,
  fetchLoginCaptcha,
  submitCasLogin,
  validateSession,
  listPending,
  submitOne,
  rowName,
} from './hust.js'

export const name = 'local-hust-pj'
const PLUGIN_VERSION = '0.1.3'

const DIR = path.join(os.homedir(), '.dsh', 'dsh-go', 'hust-pj')
const SESSION = path.join(DIR, 'session.json')
const LOG = path.join(DIR, 'run.log')

let initialized = false
let sessionJar = null
let loginCtx = null
let captchaPromise = null
let passwordTimer = null
let pending2fa = null
const drafts = { username: '', password: '', captchaCode: '', phoneCode: '', cookieText: '' }

const state = {
  loggedIn: false,
  loginOpen: true,
  loginBusy: false,
  captchaBusy: false,
  jobBusy: false,
  cancel: false,
  phase: 'idle',
  tip: '登录智慧华中大后，点「检查待评」。',
  tipTone: 'info',
  caption: '',
  pendingList: [],
  resultList: [{ title: '还没查询', subtitle: '登录后点「检查待评」', icon: 'info', tone: 'muted' }],
  summary: [{ label: '提示', value: '先登录，再检查待评课堂', tone: 'muted' }],
  captcha: '',
  username: '',
  password: '',
  captchaCode: '',
  phoneCode: '',
  cookieText: '',
  need2fa: false,
}

function ensureDir () {
  try { fs.mkdirSync(DIR, { recursive: true, mode: 0o700 }) } catch {}
}

function logLine (msg) {
  try {
    ensureDir()
    try {
      if (fs.statSync(LOG).size > 512 * 1024) fs.renameSync(LOG, LOG + '.1')
    } catch {}
    fs.appendFileSync(LOG, new Date().toISOString() + ' ' + msg + '\n')
  } catch {}
}

function friendly (e) {
  let m = e && e.message ? e.message : String(e || '')
  m = m.replace(/\s+/g, ' ').trim()
  if (m.length > 80) m = m.slice(0, 80) + '…'
  return m || '未知错误'
}

function sleep (ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    if (typeof t.unref === 'function') t.unref()
  })
}

function saveSession (jar) {
  ensureDir()
  const tmp = SESSION + '.tmp'
  const data = JSON.stringify({ savedAt: Date.now(), cookies: jar.toJSON() })
  fs.writeFileSync(tmp, data, { mode: 0o600 })
  fs.renameSync(tmp, SESSION)
  try { fs.chmodSync(SESSION, 0o600) } catch {}
}

function clearSession () {
  try { fs.rmSync(SESSION, { force: true }) } catch {}
}

function rememberPassword (p) {
  state.password = p
  if (passwordTimer) clearTimeout(passwordTimer)
  passwordTimer = null
  if (p) {
    passwordTimer = setTimeout(() => { state.password = ''; drafts.password = '' }, 10 * 60 * 1000)
    if (typeof passwordTimer.unref === 'function') passwordTimer.unref()
  }
}

function forgetPassword () {
  if (passwordTimer) clearTimeout(passwordTimer)
  passwordTimer = null
  state.password = ''
  drafts.password = ''
}

function finishLogin (jar) {
  sessionJar = jar
  try {
    saveSession(jar)
  } catch (e) {
    logLine('save session error: ' + friendly(e).slice(0, 60))
  }
  state.loggedIn = true
  state.loginOpen = false
  state.loginBusy = false
  state.phase = 'idle'
  state.need2fa = false
  state.phoneCode = ''
  state.tip = '登录成功。点「检查待评」看本学期哪些课还没评。'
  state.tipTone = 'good'
  state.resultList = [{ title: '登录成功', subtitle: '点「检查待评」开始', icon: 'done', tone: 'good' }]
  state.summary = [{ label: '提示', value: '先检查待评，再决定提交', tone: 'muted' }]
  forgetPassword()
  state.captcha = ''
  state.captchaCode = ''
  drafts.captchaCode = ''
  drafts.phoneCode = ''
  pending2fa = null
  loginCtx = null
  logLine('login ok')
}

function initState () {
  if (initialized) return
  initialized = true
  try {
    const raw = JSON.parse(fs.readFileSync(SESSION, 'utf8'))
    if (raw && Array.isArray(raw.cookies) && raw.cookies.length) {
      sessionJar = new CookieJar(raw.cookies)
      state.loggedIn = true
      state.loginOpen = false
      state.tip = '已保存登录态。点「检查待评」查看本学期未完成的课堂。'
      state.tipTone = 'info'
      state.resultList = [{ title: '已保存登录态', subtitle: '点「检查待评」开始', icon: 'info', tone: 'muted' }]
      return
    }
  } catch {}
  sessionJar = null
  state.loggedIn = false
  state.loginOpen = true
}

function snapshot () {
  let stateText
  let tone
  let caption
  if (state.loginBusy) {
    stateText = '正在登录'; tone = 'info'; caption = '智慧华中大'
  } else if (state.jobBusy && state.phase === 'submitting') {
    stateText = '正在提交'; tone = 'info'; caption = state.caption || ''
  } else if (state.jobBusy && state.phase === 'checking') {
    stateText = '正在查询'; tone = 'info'; caption = ''
  } else if (state.captchaBusy) {
    stateText = '获取验证码'; tone = 'info'; caption = ''
  } else if (state.need2fa) {
    stateText = '二次验证'; tone = 'warn'; caption = '企业微信验证码'
  } else if (state.loggedIn) {
    stateText = '已登录'; tone = 'good'; caption = '登录态已保存'
  } else {
    stateText = '未登录'; tone = 'info'; caption = '登录后一键评教'
  }
  return {
    state: stateText,
    tone,
    caption,
    tip: state.tip,
    tipTone: state.tipTone,
    pendingList: state.resultList,
    summary: state.summary,
    loginOpen: state.loginOpen,
    captcha: state.captcha,
    username: state.username,
    password: state.password,
    captchaCode: state.captchaCode,
    phoneCode: state.phoneCode,
    cookieText: state.cookieText,
    need2fa: state.need2fa,
    busy: state.jobBusy || state.loginBusy || state.captchaBusy,
  }
}

function startCaptcha () {
  if (captchaPromise) return captchaPromise
  state.captchaBusy = true
  state.captcha = ''
  state.tip = '正在获取验证码…'
  state.tipTone = 'info'
  captchaPromise = (async () => {
    try {
      const c = await fetchLoginCaptcha()
      loginCtx = c
      state.captcha = c.captchaDataUrl
      state.tip = '填写学号、密码和验证码后点「登录」；看不清就点刷新。'
      state.tipTone = 'info'
      state.captchaCode = ''
    } catch (e) {
      loginCtx = null
      state.captcha = ''
      state.tip = '获取验证码失败：' + friendly(e)
      state.tipTone = 'bad'
      logLine('captcha error: ' + friendly(e).slice(0, 80))
    } finally {
      state.captchaBusy = false
      captchaPromise = null
    }
  })()
  return captchaPromise
}

function handleTaskError (e) {
  if (e instanceof NeedLoginError || (e && e.name === 'NeedLoginError')) {
    sessionJar = null
    clearSession()
    pending2fa = null
    state.loggedIn = false
    state.loginOpen = true
    state.need2fa = false
    state.phoneCode = ''
    state.tip = '登录已过期，请重新登录。'
    state.tipTone = 'warn'
    loginCtx = null
    state.captcha = ''
    forgetPassword()
    if (!state.captchaBusy) startCaptcha()
    logLine('session expired')
    return
  }
  state.tip = '出错了：' + friendly(e)
  state.tipTone = 'bad'
  logLine('error: ' + friendly(e).slice(0, 80))
}

function flattenFormValues (values) {
  const out = {}
  for (const [key, value] of Object.entries(values || {})) {
    out[key] = value
    const short = key.split('.').pop()
    if (short && out[short] === undefined) out[short] = value
  }
  return out
}

function readValues (event) {
  const v = event && event.value
  if (!v || typeof v !== 'object') return {}
  // dsh-go 表单提交：{ values: { 'data.username': '…', 'data.password': '…' } }
  if (v.values && typeof v.values === 'object') return flattenFormValues(v.values)
  // 兼容旧的/单值形式：{ value: { … } }
  if (v.value && typeof v.value === 'object' && !('username' in v) && !('cookieText' in v) && !('confirmed' in v)) {
    return readValues({ value: v.value })
  }
  return flattenFormValues(v)
}

/** 某个字段的提交值；提交里没有这个键时才回退到 onChange 记下的草稿。 */
function pickFormValue (event, key) {
  const raw = event && event.value
  const full = 'data.' + key
  const has = (obj, k) => obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, k)
  let bag = null
  if (raw && typeof raw === 'object') {
    if (raw.values && typeof raw.values === 'object') bag = raw.values
    else if (raw.value && typeof raw.value === 'object') bag = raw.value
    else bag = raw
  }
  if (bag) {
    if (has(bag, full)) return bag[full] == null ? '' : String(bag[full])
    if (has(bag, key)) return bag[key] == null ? '' : String(bag[key])
  }
  return drafts[key] || ''
}

function doField (event) {
  const v = event && event.value
  if (!v || typeof v !== 'object') return undefined
  const bind = typeof v.bind === 'string' ? v.bind : ''
  const short = bind.split('.').pop()
  if (short && Object.prototype.hasOwnProperty.call(drafts, short) && Object.prototype.hasOwnProperty.call(v, 'value')) {
    drafts[short] = v.value == null ? '' : String(v.value)
  }
  return undefined
}

function doLogin (event) {
  initState()
  const v = readValues(event)
  const username = pickFormValue(event, 'username').trim()
  const password = pickFormValue(event, 'password')
  const code = pickFormValue(event, 'captchaCode').trim()
  state.username = username
  state.captchaCode = ''

  if (!username || !password || !code) {
    logLine('login form incomplete: user=' + (username ? '1' : '0') + ' pass=' + (password ? '1' : '0') + ' code=' + (code ? '1' : '0') + ' draft=' + [drafts.username, drafts.password, drafts.captchaCode].map((x) => x ? '1' : '0').join('') + ' keys=' + Object.keys(v).join(','))
  }
  if (!username || !password) {
    state.tip = '学号和密码都要填。'
    state.tipTone = 'warn'
    return { toast: '学号和密码都要填', refresh: true }
  }
  if (!code) {
    state.tip = '还要填图片里的验证码。'
    state.tipTone = 'warn'
    return { toast: '还要填验证码', refresh: true }
  }
  if (state.loginBusy) return { toast: '正在登录，稍等' }
  if (!loginCtx || !state.captcha) {
    state.tip = '还没拿到验证码，正在换一张，稍后再点登录。'
    state.tipTone = 'warn'
    if (!state.captchaBusy) startCaptcha()
    return { toast: '正在获取新验证码', refresh: true }
  }
  if (loginCtx.fetchedAt && Date.now() - loginCtx.fetchedAt > 6 * 60 * 1000) {
    state.tip = '验证码放太久了，已经换了一张，请重新输入。'
    state.tipTone = 'warn'
    loginCtx = null
    state.captcha = ''
    if (!state.captchaBusy) startCaptcha()
    return { toast: '验证码已过期，已刷新', refresh: true }
  }

  state.loginBusy = true
  state.phase = 'logging-in'
  state.tip = '正在登录智慧华中大…'
  state.tipTone = 'info'
  rememberPassword(password)
  const ctx = loginCtx

  ;(async () => {
    let ok = false
    let need2fa = false
    let errMsg = ''
    try {
      const r = await submitCasLogin(ctx, username, password, code)
      if (r.ok) ok = true
      else if (r.need2fa) need2fa = true
      else errMsg = r.message || '登录失败'
    } catch (e) {
      errMsg = '登录出错：' + friendly(e)
    }

    if (ok) {
      finishLogin(ctx.jar)
      return
    }

    if (need2fa) {
      pending2fa = { ctx, username, password, captcha: code }
      state.loginBusy = false
      state.phase = 'idle'
      state.need2fa = true
      state.phoneCode = ''
      state.captchaCode = ''
      state.tip = '需要企业微信二次验证：验证码已发到你的企业微信。填入下方「企业微信验证码」后点「提交验证码」。'
      state.tipTone = 'warn'
      rememberPassword(password)
      logLine('login need 2fa')
      return
    }

    state.loginBusy = false
    state.phase = 'idle'
    state.tip = errMsg
    state.tipTone = 'bad'
    state.captcha = ''
    state.captchaCode = ''
    loginCtx = null
    rememberPassword(password)
    logLine('login failed: ' + errMsg.slice(0, 60))
    await startCaptcha()
    if (state.captcha) {
      state.tip = errMsg + '（已换新验证码）'
      state.tipTone = 'bad'
    }
  })()

  return { toast: '正在登录…', refresh: true }
}

function doRefreshCaptcha () {
  if (state.loginBusy) return { toast: '正在登录，先等一下' }
  if (state.captchaBusy) return { toast: '验证码正在刷新' }
  pending2fa = null
  state.need2fa = false
  state.phoneCode = ''
  drafts.phoneCode = ''
  loginCtx = null
  startCaptcha()
  return { toast: '正在刷新验证码', refresh: true }
}

function doSubmitPhoneCode (event) {
  initState()
  const code = pickFormValue(event, 'phoneCode').replace(/\s+/g, '').trim()
  state.phoneCode = code
  if (!pending2fa || !state.need2fa) {
    state.tip = '现在没有等待处理的二次验证；先点「刷新验证码」重新登录。'
    state.tipTone = 'warn'
    return { toast: '没有待处理的二次验证', refresh: true }
  }
  if (!code) {
    state.tip = '请输入企业微信收到的验证码。'
    state.tipTone = 'warn'
    return { toast: '请输入验证码', refresh: true }
  }
  if (state.loginBusy) return { toast: '正在校验，稍等' }
  state.loginBusy = true
  state.phase = 'verifying-2fa'
  state.tip = '正在校验企业微信验证码…'
  state.tipTone = 'info'
  const p = pending2fa

  ;(async () => {
    let r
    try {
      r = await submitCasLogin(p.ctx, p.username, p.password, p.captcha, code)
    } catch (e) {
      r = { ok: false, message: '二次验证出错：' + friendly(e) }
    }
    if (r.ok) {
      finishLogin(p.ctx.jar)
      return
    }
    if (r.need2fa) {
      state.loginBusy = false
      state.phase = 'idle'
      state.need2fa = true
      state.phoneCode = ''
      state.captchaCode = ''
      drafts.phoneCode = ''
      state.tip = '企业微信验证码不对或已失效：再输入一次；收不到就点「重新开始登录」重新发码。'
      state.tipTone = 'bad'
      logLine('2fa rejected')
      return
    }
    state.loginBusy = false
    state.phase = 'idle'
    state.need2fa = false
    state.phoneCode = ''
    state.captchaCode = ''
    drafts.phoneCode = ''
    pending2fa = null
    const errMsg = r.message || '二次验证失败，请重新登录。'
    state.tip = errMsg
    state.tipTone = 'bad'
    loginCtx = null
    rememberPassword(p.password)
    logLine('2fa failed: ' + String(r.message || 'unknown').slice(0, 60))
    startCaptcha().then(() => {
      if (state.captcha && !state.need2fa) {
        state.tip = errMsg + '（已换新图形验证码，请重新登录）'
        state.tipTone = 'bad'
      }
    })
  })()

  return { toast: '正在校验验证码…', refresh: true }
}

function doRestartLogin () {
  if (state.loginBusy) return { toast: '正在校验，先等一下' }
  pending2fa = null
  state.need2fa = false
  state.phoneCode = ''
  state.captchaCode = ''
  state.phase = 'idle'
  state.loginOpen = true
  state.tip = '已重新开始登录：输入新的图形验证码后点「登录」，会重新发送企业微信验证码。'
  state.tipTone = 'info'
  drafts.phoneCode = ''
  drafts.captchaCode = ''
  loginCtx = null
  if (!state.captchaBusy) {
    startCaptcha().then(() => {
      if (state.captcha && !state.need2fa) {
        state.tip = '已重新开始登录：输入新的图形验证码后点「登录」，会重新发送企业微信验证码。'
        state.tipTone = 'info'
      }
    })
  }
  return { toast: '已重新开始登录', refresh: true }
}

function doCheck () {
  initState()
  if (!sessionJar) {
    state.tip = '还没有登录，先在下面登录。'
    state.tipTone = 'warn'
    state.loginOpen = true
    if (!loginCtx && !state.captchaBusy && !state.captcha) startCaptcha()
    return { toast: '请先登录', refresh: true }
  }
  if (state.jobBusy) return { toast: '有任务在跑，先等它结束' }
  state.jobBusy = true
  state.cancel = false
  state.phase = 'checking'
  state.tip = '正在查询待评课堂…'
  state.tipTone = 'info'

  ;(async () => {
    try {
      const plan = await listPending(sessionJar)
      const total = plan.forms.reduce((n, f) => n + f.pending.length, 0)
      state.resultList = plan.forms.length
        ? plan.forms.map((f) => ({
            title: f.title,
            subtitle: '待评 ' + f.pending.length + ' / 共 ' + f.total + ' 个课堂',
            trailing: f.pending.length ? '待评' : '已完成',
            icon: 'school',
            tone: f.pending.length ? 'info' : 'good',
          }))
        : [{ title: '没有待评的课堂', subtitle: '本学期评教已完成', icon: 'done', tone: 'good' }]
      state.summary = [
        { label: '学期', value: plan.semesterName || String(plan.semesterId) },
        { label: '待评课堂', value: String(total), tone: total ? 'warn' : 'good' },
      ]
      state.tip = total
        ? ('共 ' + total + ' 个课堂待评。确认无误后点下面的「确认提交全部」。')
        : '没有需要评的课堂。'
      state.tipTone = total ? 'info' : 'good'
      state.loggedIn = true
      logLine('check ok: ' + plan.forms.length + ' form(s), ' + total + ' class(es)')
    } catch (e) {
      handleTaskError(e)
    } finally {
      state.jobBusy = false
      state.phase = 'idle'
    }
  })()

  return { toast: '开始查询', refresh: true }
}

function doSubmit (event) {
  const v = readValues(event)
  const confirmed = v.confirmed === true || v.confirmed === 'true' || (event && event.value === true)
  if (!confirmed) return { toast: '已取消', refresh: true }
  initState()
  if (!sessionJar) {
    state.tip = '还没有登录，先在下面登录。'
    state.tipTone = 'warn'
    state.loginOpen = true
    if (!loginCtx && !state.captchaBusy && !state.captcha) startCaptcha()
    return { toast: '请先登录', refresh: true }
  }
  if (state.jobBusy) return { toast: '有任务在跑，先等它结束' }

  state.jobBusy = true
  state.cancel = false
  state.phase = 'submitting'
  state.tip = '正在准备提交…'
  state.tipTone = 'info'

  ;(async () => {
    let done = 0
    let failed = 0
    let total = 0
    try {
      const plan = await listPending(sessionJar)
      const tasks = []
      for (const f of plan.forms) for (const row of f.pending) tasks.push({ form: f.form, row })
      total = tasks.length
      if (!total) {
        state.tip = '没有待评的课堂。'
        state.tipTone = 'good'
        state.summary = [{ label: '待评课堂', value: '0', tone: 'good' }]
        state.resultList = [{ title: '没有待评的课堂', subtitle: '本学期评教已完成', icon: 'done', tone: 'good' }]
        return
      }
      const failures = []
      state.summary = [
        { label: '进度', value: '0 / ' + total, tone: 'info' },
        { label: '成功', value: '0', tone: 'muted' },
        { label: '失败', value: '0', tone: 'muted' },
      ]
      let idx = 0
      for (const task of tasks) {
        if (state.cancel) break
        idx += 1
        const cls = rowName(task.row)
        state.caption = (idx - 1) + ' / ' + total
        state.tip = '正在提交：' + cls + '（' + idx + ' / ' + total + '）'
        state.tipTone = 'info'
        try {
          let r = await submitOne(sessionJar, task.form, task.row, { fillText: false })
          if (!r.ok && r.needText) r = await submitOne(sessionJar, task.form, task.row, { fillText: true })
          if (r.ok) done += 1
          else {
            failed += 1
            failures.push({ title: cls, subtitle: r.reason || '提交失败', icon: 'error', tone: 'bad' })
          }
        } catch (e) {
          if (e && e.name === 'NeedLoginError') throw e
          failed += 1
          failures.push({ title: cls, subtitle: friendly(e), icon: 'error', tone: 'bad' })
        }
        state.summary = [
          { label: '进度', value: idx + ' / ' + total, tone: 'info' },
          { label: '成功', value: String(done), tone: done ? 'good' : 'muted' },
          { label: '失败', value: String(failed), tone: failed ? 'bad' : 'muted' },
        ]
        await sleep(450)
      }
      state.resultList = failures.length
        ? failures
        : [{ title: '已全部提交', subtitle: '成功 ' + done + ' 个课堂', icon: 'done', tone: 'good' }]
      if (state.cancel && idx < total) {
        state.tip = '已停止：成功 ' + done + '，失败 ' + failed + '。可以再点「确认提交全部」继续剩下的。'
        state.tipTone = 'warn'
      } else if (failed) {
        state.tip = '提交完成：成功 ' + done + '，失败 ' + failed + '。失败项见列表，可手动完成后重新检查。'
        state.tipTone = 'warn'
      } else {
        state.tip = '全部完成：成功提交 ' + done + ' 个课堂。'
        state.tipTone = 'good'
      }
      logLine('submit done: ok=' + done + ' fail=' + failed + ' total=' + total)
    } catch (e) {
      if (e && e.name === 'NeedLoginError') {
        handleTaskError(e)
        state.tip = '登录已过期，提交中断：成功 ' + done + '，失败 ' + failed + '。重新登录后再试。'
        state.tipTone = 'warn'
      } else {
        state.tip = '提交中断：' + friendly(e)
        state.tipTone = 'bad'
        logLine('submit error: ' + friendly(e).slice(0, 80))
      }
    } finally {
      state.jobBusy = false
      state.phase = 'idle'
      state.caption = ''
    }
  })()

  return { toast: '开始提交', refresh: true }
}

function doCancel () {
  if (!state.jobBusy) return { toast: '现在没有在跑的任务' }
  state.cancel = true
  return { toast: '正在停止，当前这项完成后就停' }
}

function doLogout () {
  sessionJar = null
  clearSession()
  pending2fa = null
  state.loggedIn = false
  state.loginOpen = true
  state.need2fa = false
  state.phoneCode = ''
  state.captcha = ''
  state.captchaCode = ''
  state.cookieText = ''
  state.tip = '已退出登录。'
  state.tipTone = 'info'
  state.resultList = [{ title: '已退出登录', subtitle: '重新登录后可再次评教', icon: 'info', tone: 'muted' }]
  state.summary = [{ label: '提示', value: '先登录，再检查待评课堂', tone: 'muted' }]
  forgetPassword()
  drafts.username = ''
  drafts.captchaCode = ''
  drafts.phoneCode = ''
  drafts.cookieText = ''
  loginCtx = null
  if (!state.captchaBusy) startCaptcha()
  logLine('logout')
  return { toast: '已退出登录', refresh: true }
}

function doSaveCookie (event) {
  let raw = pickFormValue(event, 'cookieText').trim()
  raw = raw.replace(/^cookie:\s*/i, '').replace(/\r?\n/g, ' ').trim()
  if (!raw) {
    state.tip = '请先粘贴 Cookie。'
    state.tipTone = 'warn'
    return { toast: '请先粘贴 Cookie', refresh: true }
  }
  if (state.jobBusy) return { toast: '有任务在跑，先等它结束' }
  state.cookieText = raw
  state.tip = '正在验证 Cookie…'
  state.tipTone = 'info'

  ;(async () => {
    const jar = CookieJar.fromHeader(raw, 'smartcourse.hust.edu.cn')
    if (!jar.cookies.length) {
      state.tip = '这段文字不像 Cookie（应形如 a=1; b=2）。'
      state.tipTone = 'bad'
      return
    }
    try {
      await validateSession(jar)
      sessionJar = jar
      saveSession(jar)
      state.loggedIn = true
      state.loginOpen = false
      state.cookieText = ''
      state.captcha = ''
      state.captchaCode = ''
      state.phoneCode = ''
      state.need2fa = false
      pending2fa = null
      forgetPassword()
      drafts.cookieText = ''
      drafts.phoneCode = ''
      state.tip = 'Cookie 登录成功。点「检查待评」。'
      state.tipTone = 'good'
      state.resultList = [{ title: 'Cookie 登录成功', subtitle: '点「检查待评」开始', icon: 'done', tone: 'good' }]
      loginCtx = null
      logLine('cookie login ok')
    } catch (e) {
      state.tip = (e && e.name === 'NeedLoginError')
        ? 'Cookie 已过期或没有评教权限，请重新获取。'
        : 'Cookie 验证失败：' + friendly(e)
      state.tipTone = 'bad'
      state.cookieText = raw
    }
  })()

  return { toast: '正在验证 Cookie…', refresh: true }
}

function apply (ctx) {
  if (!ctx || typeof ctx.inject !== 'function') return
  ctx.inject(['dshGo'], (ctx) => {
    const t = (zh, enText, useEn) => (useEn ? enText : zh)
    try {
      ctx.dshGo.panel('pj', {
        view: (scope, caps) => {
          const en = String((caps && caps.locale) || '').toLowerCase().startsWith('en')
          return {
            v: 2,
            type: 'stack',
            title: t('华科评教', 'HUST evaluation', en),
            children: [
              { type: 'metric', label: t('状态', 'Status', en), value: { $: 'data.state' }, tone: { $: 'data.tone' }, caption: { $: 'data.caption' } },
              { type: 'callout', text: { $: 'data.tip' }, tone: { $: 'data.tipTone' } },
              { type: 'text', text: t('待评课堂 / 结果', 'Pending classes / result', en) },
              { type: 'list', items: { $: 'data.pendingList' } },
              { type: 'keyValue', items: { $: 'data.summary' } },
              {
                type: 'actions',
                items: [
                  { label: t('检查待评', 'Check', en), action: 'check', icon: 'refresh', style: 'primary' },
                  { label: t('停止', 'Stop', en), action: 'cancel', icon: 'stop' },
                  { label: t('退出登录', 'Log out', en), action: 'logout', icon: 'remove' },
                ],
              },
              {
                type: 'confirm',
                id: 'submitAll',
                confirmLabel: t('确认提交全部', 'Submit all', en),
                cancelLabel: t('先不提交', 'Not now', en),
              },
              { type: 'text', text: t('提交后不能修改；先点「检查待评」核对课堂列表。', 'Submissions cannot be changed.', en), tone: 'muted' },
              {
                type: 'collapsible',
                label: t('登录智慧华中大', 'Sign in to HUST', en),
                expanded: { $: 'data.loginOpen' },
                children: [
                  { type: 'text', text: t('密码只用于这一次登录，不会保存。', 'Password is used once and never saved.', en), tone: 'muted' },
                  { type: 'image', src: { $: 'data.captcha' }, aspect: 1.6, alt: t('验证码', 'Captcha', en) },
                  {
                    type: 'form',
                    children: [
                      { type: 'textField', label: t('学号', 'Student ID', en), bind: 'data.username', placeholder: t('U 开头的学号', 'Student ID', en), onChange: 'field' },
                      { type: 'textField', label: t('密码', 'Password', en), bind: 'data.password', placeholder: t('智慧华中大密码', 'HUST password', en), onChange: 'field' },
                      { type: 'textField', label: t('验证码', 'Captcha', en), bind: 'data.captchaCode', placeholder: t('图片里的字符', 'Type the code', en), maxLength: 16, onChange: 'field' },
                    ],
                    submit: 'login',
                    submitLabel: t('登录', 'Sign in', en),
                  },
                  {
                    type: 'actions',
                    items: [
                      { label: t('刷新验证码', 'New captcha', en), action: 'refreshCaptcha', icon: 'refresh' },
                    ],
                  },
                  {
                    type: 'collapsible',
                    label: t('企业微信二次验证', 'WeCom verification', en),
                    expanded: { $: 'data.need2fa' },
                    children: [
                      { type: 'text', text: t('如果提示需要二次验证，验证码会发到你的企业微信。填入验证码后点提交，不用重填学号和密码。', 'If asked, enter the code sent to your WeCom.', en), tone: 'muted' },
                      {
                        type: 'form',
                        children: [
                          { type: 'textField', label: t('企业微信验证码', 'WeCom code', en), bind: 'data.phoneCode', placeholder: t('企业微信收到的验证码', 'Code from WeCom', en), maxLength: 16, onChange: 'field' },
                        ],
                        submit: 'submitPhoneCode',
                        submitLabel: t('提交验证码', 'Submit code', en),
                      },
                      {
                        type: 'actions',
                        items: [
                          { label: t('重新开始登录', 'Restart sign-in', en), action: 'restartLogin', icon: 'refresh' },
                        ],
                      },
                    ],
                  },
                ],
              },
              {
                type: 'collapsible',
                label: t('用已有 Cookie 登录（备用）', 'Use a browser cookie (fallback)', en),
                expanded: false,
                children: [
                  { type: 'text', text: t('从已登录 smartcourse.hust.edu.cn 的浏览器复制 Cookie 头（形如 a=1; b=2）粘贴到这里。', 'Paste the Cookie header from a logged-in browser.', en), tone: 'muted' },
                  {
                    type: 'form',
                    children: [
                      { type: 'textField', label: t('Cookie', 'Cookie', en), bind: 'data.cookieText', multiline: true, maxLines: 4, placeholder: 'JSESSIONID=…; website_fid=…', onChange: 'field' },
                    ],
                    submit: 'saveCookie',
                    submitLabel: t('保存 Cookie', 'Save cookie', en),
                  },
                ],
              },
              { type: 'text', text: t('自动策略：单选、多选、下拉选分数最高的一档；空白问答填「无」。量表、矩阵、星级、滑块题型会跳过，需要手动完成。', 'Picks the highest option; leaves slider/matrix questions for manual work.', en), tone: 'muted' },
              { type: 'text', text: t('版本 ' + PLUGIN_VERSION, 'Version ' + PLUGIN_VERSION, en), tone: 'muted' },
            ],
          }
        },
        data: (scope, emit) => {
          initState()
          if (!state.loggedIn && !loginCtx && !state.captcha && !state.captchaBusy) startCaptcha()
          let last = ''
          const tick = () => {
            const snap = snapshot()
            const key = JSON.stringify(snap)
            if (key !== last) {
              last = key
              emit(snap)
            }
          }
          tick()
          const timer = setInterval(tick, 700)
          if (typeof timer.unref === 'function') timer.unref()
          return () => clearInterval(timer)
        },
        actions: {
          field: (scope, event) => doField(event),
          login: (scope, event) => doLogin(event),
          refreshCaptcha: () => doRefreshCaptcha(),
          submitPhoneCode: (scope, event) => doSubmitPhoneCode(event),
          restartLogin: () => doRestartLogin(),
          check: () => doCheck(),
          submitAll: (scope, event) => doSubmit(event),
          cancel: () => doCancel(),
          logout: () => doLogout(),
          saveCookie: (scope, event) => doSaveCookie(event),
        },
      })
    } catch (e) {
      try { logLine('panel register error: ' + friendly(e)) } catch {}
      console.warn('[hust-pj] panel 注册失败：' + friendly(e))
    }

    try {
      ctx.dshGo.on('pj-open', () => ({ open: 'panel:pj' }))
    } catch (e) {
      console.warn('[hust-pj] 入口注册失败：' + friendly(e))
    }
  })
}

export { apply }
