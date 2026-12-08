'use strict';

// Private admin console. One page, hash-routed views, no framework: every
// element is created with createElement/textContent so API data never reaches
// innerHTML. The CSP forbids inline scripts and styles, so all wiring lives here.

// ---- 基础 -----------------------------------------------------------------
const $ = id => document.getElementById(id);
const PAGE = 20;
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });
const time = value => value == null ? '—' : timeFormat.format(value);
const signed = value => Number(value) > 0 ? `+${value}` : String(value);
const yuan = fen => Number.isFinite(fen) ? `¥${(fen / 100).toFixed(2)}` : '—';
const userEmail = user => user?.email ?? user?.account ?? '—';
const reasons = { manual_credit:'人工加点', manual_debit:'人工扣点', correction:'纠错', support:'客服处理', promotion:'活动赠送' };
const statuses = { queued:'排队', running:'进行中', succeeded:'成功', failed:'失败', cancelled:'取消', skipped:'跳过' };
const orderStatuses = {
  pending: { label:'待支付', className:'pill pill-pending' },
  credited: { label:'已到账', className:'pill pill-ok' },
};
const VIEWS = { overview:{ title:'概览' }, users:{ title:'用户' }, orders:{ title:'订单' }, review:{ title:'待核对' }, models:{ title:'模型配置' } };

const viewVersion = new Map();
const loaded = new Set();
let selected = null, selectedTask = null, busy = false, pending = null, creating = false;
let newUserId = null, authorized = false;
// 处理待核对任务时，新契约定的是 succeeded/failed，历史服务端只认 charged/refunded。
// 先按新契约发；若被判 400（参数被拒，没有任何写操作），自动换另一套取值重试一次。
// 调账同理：历史服务端要求带 request_id 做幂等，新契约只列了 user_id/delta/reason。

// ---- 通用小工具 -----------------------------------------------------------
function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}
function button(text, action, className) {
  const node = make('button', className);
  node.type = 'button';
  node.textContent = text;
  node.addEventListener('click', action);
  return node;
}
function notice(text, error = false) {
  const element = $('notice');
  element.textContent = text;
  element.classList.toggle('error', !!error);
}
function bump(id) {
  const version = (viewVersion.get(id) || 0) + 1;
  viewVersion.set(id, version);
  return version;
}
function rowsOf(result) {
  return Array.isArray(result?.items) ? result.items : [];
}

async function api(path, options) {
  const response = await fetch(path, {
    credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(15000), ...options,
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const message = result?.error
      || (response.status === 401 ? '请返回账号中心登录后再试。'
        : response.status === 403 ? '当前账号没有管理权限。'
          : `请求失败（HTTP ${response.status}）`);
    throw Object.assign(new Error(message), { status: response.status });
  }
  if (!result || typeof result !== 'object') throw new Error('响应格式无效');
  return result;
}
async function grab(path, params) {
  try { return { ok: true, data: await api(`${path}?${new URLSearchParams(params)}`) }; }
  catch (error) { return { ok: false, error }; }
}

// ---- 表格与分页 -----------------------------------------------------------
// A row is either a plain value array or { className, cells }.
function table(target, labels, rows) {
  if (!rows.length) { target.textContent = '暂无记录'; return; }
  const scroll = make('div', 'table-scroll');
  const element = document.createElement('table');
  const header = element.createTHead().insertRow();
  for (const label of labels) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    cell.textContent = label;
    header.append(cell);
  }
  const body = element.createTBody();
  for (const entry of rows) {
    const cells = Array.isArray(entry) ? entry : entry.cells;
    const row = body.insertRow();
    if (entry && !Array.isArray(entry) && entry.className) row.className = entry.className;
    for (const value of cells) {
      const cell = row.insertCell();
      if (value instanceof Node) cell.append(value);
      else cell.textContent = value ?? '—';
    }
  }
  scroll.append(element);
  target.replaceChildren(scroll);
}
// `total` is optional in the contract and `next_offset` is not guaranteed
// either, so fall back to "did this page come back full?".
function pageInfo(result, offset) {
  const items = rowsOf(result);
  const limit = Number(result?.limit) || PAGE;
  const total = result?.total;
  let next;
  if (result?.next_offset !== undefined) next = result.next_offset;
  else if (Number.isFinite(total)) next = offset + limit < total ? offset + limit : null;
  else next = items.length >= limit ? offset + limit : null;
  return { items, limit, next };
}
function renderPager(pager, offset, next, reload) {
  const previous = button('上一页', () => reload(Math.max(0, offset - PAGE)), 'btn');
  previous.disabled = offset <= 0;
  const label = make('span', 'page-label', `第 ${1 + Math.floor(offset / PAGE)} 页`);
  const following = button('下一页', () => reload(next), 'btn');
  following.disabled = next == null;
  pager.replaceChildren(previous, label, following);
}
async function loadPage(id, path, params, offset, labels, render, reload) {
  const target = $(id), pager = $(`${id}-pages`);
  const version = bump(id);
  target.textContent = '正在读取…';
  pager.replaceChildren();
  try {
    const query = new URLSearchParams({ ...params, limit: PAGE, offset: String(offset) });
    const result = await api(`${path}?${query}`);
    if (viewVersion.get(id) !== version) return;
    const { items, next } = pageInfo(result, offset);
    table(target, labels, items.map(render));
    renderPager(pager, offset, next, reload);
  } catch (error) {
    if (viewVersion.get(id) !== version) return;
    target.textContent = error.message;
    pager.replaceChildren(button('重试读取', () => reload(offset), 'btn'));
    notice(error.message, true);
  }
}

// ---- 路由 -----------------------------------------------------------------
function viewFromHash() {
  const match = /^#\/([a-z]+)$/.exec(location.hash);
  return match && VIEWS[match[1]] ? match[1] : 'overview';
}
const loaders = {
  overview: () => loadOverview(),
  users: () => loadUsers(0),
  orders: () => loadOrders(0),
  review: () => loadReview(),
  models: () => loadModelConfig(),
};
function route(force) {
  const view = viewFromHash();
  for (const name of Object.keys(VIEWS)) $(`view-${name}`).hidden = name !== view;
  for (const link of $('side-nav').querySelectorAll('[data-view]')) {
    if (link.dataset.view === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('crumb').textContent = `管理后台 / ${VIEWS[view].title}`;
  $('page-title').textContent = VIEWS[view].title;
  document.title = `${VIEWS[view].title} · 管理后台 · 搜推图文`;
  if (!authorized) return;
  if (force || !loaded.has(view)) { loaded.add(view); loaders[view](); }
}
function deny(message) {
  authorized = false;
  $('views').hidden = true;
  $('gate').hidden = false;
  $('gate-text').textContent = message;
  $('who').textContent = '';
  notice(message, true);
}

// ---- 概览 -----------------------------------------------------------------
function metricCard(label, value, hint) {
  const card = make('article', 'metric');
  card.append(make('span', 'metric-label', label), make('strong', 'metric-value', value), make('span', 'metric-hint', hint));
  return card;
}
async function loadOverview() {
  $('metrics').textContent = '正在读取…';
  $('recent-orders').textContent = '正在读取…';
  $('recent-users').textContent = '正在读取…';
  const version = bump('overview');
  const [users, review, orders] = await Promise.all([
    grab('/api/admin/users', { limit: 100, offset: 0 }),
    grab('/api/admin/generation', { state: 'review', limit: 100 }),
    grab('/api/admin/orders', { limit: 100, offset: 0 }),
  ]);
  if (viewVersion.get('overview') !== version) return;
  const failure = [users, review, orders].find(result => !result.ok);
  if (failure) notice(failure.error.message, true);

  // 用户数
  let userValue = '—', userHint = '读取失败（/api/admin/users）';
  if (users.ok) {
    const items = rowsOf(users.data);
    const limit = Number(users.data.limit) || 100;
    if (Number.isFinite(users.data.total)) {
      userValue = String(users.data.total); userHint = '账号总数';
    } else if (items.length < limit) {
      userValue = String(items.length); userHint = '账号总数（接口无 total，按首页全量统计）';
    } else {
      userValue = `${items.length}+`; userHint = '接口未返回 total，只统计了首页 100 条';
    }
  }

  // 待核对任务数
  let reviewValue = '—', reviewHint = '读取失败（/api/admin/generation?state=review）';
  if (review.ok) {
    const count = Array.isArray(review.data) ? review.data.length : 0;
    reviewValue = count >= 100 ? '100+' : String(count);
    reviewHint = count ? '点数仍在预扣，等待人工确认' : '没有待核对任务';
  }

  // 今日订单数
  const orderItems = orders.ok ? rowsOf(orders.data) : [];
  const orderLimit = orders.ok ? (Number(orders.data.limit) || 100) : 100;
  let todayValue = '—', todayHint = '读取失败（/api/admin/orders）';
  if (orders.ok) {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const startTime = start.getTime();
    const count = orderItems.filter(order => Number(order.created) >= startTime).length;
    const pageFull = orderItems.length >= orderLimit;
    const oldestIsToday = orderItems.length > 0 && Number(orderItems[orderItems.length - 1].created) >= startTime;
    todayValue = pageFull && oldestIsToday ? `${count}+` : String(count);
    todayHint = pageFull && oldestIsToday ? '只统计了首页 100 条订单' : '按自然日统计下单时间';
  }

  // 已到账点数合计
  let creditedValue = '—';
  let creditedHint = '需要服务端汇总接口（如 /api/admin/stats 的已到账点数合计），分页订单接口算不出全量';
  if (orders.ok) {
    const total = orders.data.total;
    const complete = Number.isFinite(total) ? total <= orderItems.length : orderItems.length < orderLimit;
    if (complete) {
      const sum = orderItems.filter(order => order.status === 'credited')
        .reduce((total, order) => total + (Number(order.points) || 0), 0);
      creditedValue = String(sum);
      creditedHint = '全部已到账订单的点数合计';
    }
  }

  $('metrics').replaceChildren(
    metricCard('用户数', userValue, userHint),
    metricCard('待核对任务数', reviewValue, reviewHint),
    metricCard('今日订单数', todayValue, todayHint),
    metricCard('已到账点数合计', creditedValue, creditedHint),
  );

  if (orders.ok) {
    table($('recent-orders'), ['时间', '邮箱', '套餐', '金额', '状态'], orderItems.slice(0, 5).map(order => [
      time(order.created), order.email ?? '—', order.pack ?? '—', yuan(Number(order.amount_fen)),
      orderStatusPill(order.status),
    ]));
  } else {
    $('recent-orders').textContent = orders.error.message;
  }

  if (users.ok) {
    table($('recent-users'), ['邮箱', '角色', '余额（点）'], rowsOf(users.data).slice(0, 5).map(user => [
      userEmail(user), user.is_admin ? '管理员' : '用户', String(user.balance_points ?? '—'),
    ]));
  } else {
    $('recent-users').textContent = users.error.message;
  }
}

// ---- 用户 -----------------------------------------------------------------
function loadUsers(offset = 0) {
  return loadPage('users', '/api/admin/users', {}, offset, ['邮箱', '用户编号', '角色', '余额（点）', '店铺', '操作'], user => {
    const control = button('查看', () => showUser(user, control), 'btn small');
    control.setAttribute('aria-pressed', String(selected?.id === user.id));
    control.setAttribute('aria-label', `查看 ${userEmail(user)}`);
    const email = make('span', 'cell-main', userEmail(user));
    const isNew = newUserId && user.id === newUserId;
    if (isNew) email.append(make('span', 'pill pill-new', '新建'));
    // 店铺是插件上次回报的，仅供参考，不参与任何权限判断。
    const shop = user.shop_id ? String(user.shop_nick || '') + (user.shop_nick ? ' · ' : '') + user.shop_id : '—';
    const cells = [email, user.id, user.is_admin ? '管理员' : '用户', String(user.balance_points ?? '—'), shop, control];
    return { className: isNew ? 'is-new' : '', cells };
  }, loadUsers);
}
function refreshUsers() {
  if (loaded.has('users')) loadUsers(0);
}
function showUser(user, control) {
  if (busy || pending) { notice('请先完成当前调账，再切换用户。', true); return; }
  selected = user;
  selectedTask = null;
  $('adjust').reset();
  $('event-detail').hidden = true;
  $('user-detail').hidden = false;
  $('selected-user').textContent = `${userEmail(user)} · ${user.id} · 余额 ${user.balance_points ?? '—'} 点`
    + (user.shop_id ? ` · 店铺 ${user.shop_nick || ''}${user.shop_nick ? ' ' : ''}${user.shop_id}` : '');
  for (const element of $('users').querySelectorAll('button[aria-pressed]')) {
    element.setAttribute('aria-pressed', String(element === control));
  }
  bump('events');
  $('events').replaceChildren();
  $('events-pages').replaceChildren();
  loadAdjustments(0);
  loadTasks(0);
}
function loadAdjustments(offset = 0) {
  if (!selected) return;
  return loadPage('adjustments', '/api/admin/adjustments', { user_id: selected.id }, offset,
    ['时间', '变动', '调账后余额', '原因', '操作员编号', '请求编号'],
    adjustment => [time(adjustment.created), signed(adjustment.delta), String(adjustment.balance_points ?? '—'),
      reasons[adjustment.reason] ?? adjustment.reason, adjustment.actor_user_id, adjustment.request_id],
    loadAdjustments);
}
function loadTasks(offset = 0) {
  if (!selected) return;
  return loadPage('tasks', '/api/admin/tasks', { user_id: selected.id }, offset,
    ['任务编号', '类型', '状态', '阶段', '事件数', '更新时间', '详情'], task => {
      const control = button('查看事件', () => {
        selectedTask = task.task_id;
        $('event-detail').hidden = false;
        $('event-title').textContent = `任务事件 · ${selectedTask}`;
        loadEvents(0);
      }, 'btn small');
      control.setAttribute('aria-label', `查看任务 ${task.task_id} 的事件`);
      return [task.task_id, task.kind, statuses[task.status] ?? task.status, task.stage,
        String(task.event_count ?? '—'), time(task.updated), control];
    }, loadTasks);
}
function loadEvents(offset = 0) {
  if (!selected || !selectedTask) return;
  return loadPage('events', `/api/admin/tasks/${encodeURIComponent(selectedTask)}/events`, { user_id: selected.id }, offset,
    ['序号', '事件编号', '状态', '阶段', '错误分类', '用时（毫秒）', '接收时间'], event => [
      String(event.seq ?? '—'), event.event_id, statuses[event.status] ?? event.status, event.stage,
      event.error_code, event.duration_ms == null ? '—' : String(event.duration_ms), time(event.created),
    ], loadEvents);
}
function setAdjustState() {
  $('submit-adjust').disabled = busy;
  $('delta').disabled = $('reason').disabled = busy || !!pending;
  $('submit-adjust').textContent = pending && !busy ? '重试同一笔调账' : '确认并调账';
}
// The server requires request_id (it makes the call idempotent) and a reason from
// its whitelist, so the payload is sent exactly once and exactly as built.
function postAdjustment(payload) {
  return api('/api/admin/adjustments', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
}

// ---- 订单 -----------------------------------------------------------------
function orderStatusPill(status) {
  const known = orderStatuses[status];
  return make('span', known?.className ?? 'pill', known?.label ?? (status || '—'));
}
function orderFilters() {
  const q = ($('order-q')?.value ?? '').trim();
  const status = $('order-status')?.value ?? '';
  return { ...(q ? { q } : {}), ...(status ? { status } : {}) };
}
function loadOrders(offset = 0) {
  const params = orderFilters();
  return loadPage('orders', '/api/admin/orders', params, offset,
    ['时间', '邮箱', '套餐', '金额', '点数', '状态', '支付方式', '商户单号', '操作'], order => [
      time(order.created), order.email ?? '—', order.pack ?? '—', yuan(Number(order.amount_fen)),
      String(order.points ?? '—'), orderStatusPill(order.status), order.pay_type ?? '—',
      order.request_id ?? '—',
      order.status === 'pending' ? button('补单', () => settleOrder(order, offset), 'btn') : '—',
    ], loadOrders);
}
// 补单只在「网关已扣款、通知没到」时用：点数按订单原文记入，服务端幂等。
async function settleOrder(order, offset) {
  const money = yuan(Number(order.amount_fen));
  const who = order.email ?? '该用户';
  if (!window.confirm(`确认把 ${who} 的这笔订单（${money} / ${order.points} 点）标记为已到账？\n\n`
    + `请先核对支付宝账单：金额与时间要对得上。确认后点数按订单原文记入，只加一次。`)) return;
  try {
    const result = await api('/api/admin/orders/settle', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: order.id }),
    });
    notice(result?.duplicate
      ? '这笔订单之前已结清，没有重复加点。'
      : `已补单：+${order.points} 点已记入 ${who} 的余额。`);
  } catch (error) {
    notice(error.message, true);
  }
  loadOrders(offset);
}

// ---- 待核对任务 -----------------------------------------------------------
// The review queue only accepts charged/refunded: charging keeps the hold,
// refunding releases it.
function resolveOutcome(id, mode) {
  return api(`/api/admin/generation/${id}/resolve`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ outcome: mode === 'charge' ? 'charged' : 'refunded' }),
  });
}
async function loadReview() {
  const target = $('review-list');
  const version = bump('review-list');
  target.textContent = '正在读取…';
  let rows;
  try {
    rows = await api('/api/admin/generation?state=review&limit=50');
  } catch (error) {
    if (viewVersion.get('review-list') !== version) return;
    target.textContent = error.message;
    const pager = make('div', 'pages');
    pager.append(button('重试读取', () => loadReview(), 'btn'));
    target.append(pager);
    notice(error.message, true);
    return;
  }
  if (viewVersion.get('review-list') !== version) return;
  if (!Array.isArray(rows) || rows.length === 0) { target.textContent = '没有待核对的任务。'; return; }
  const kindNames = { chat: '对话', image: '生图', video: '视频' };
  const element = document.createElement('table');
  const head = element.createTHead().insertRow();
  for (const label of ['时间', '类型', '点数', '任务 ID', '处理']) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    cell.textContent = label;
    head.append(cell);
  }
  const body = element.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    const add = text => { const cell = tr.insertCell(); if (text instanceof Node) cell.append(text); else cell.textContent = text; return cell; };
    add(time(row.created));
    add(kindNames[row.kind] || row.kind);
    add(String(row.points));
    add(row.id);
    const actions = add('');
    for (const [mode, label, done] of [['charge', '确认扣费', '已确认扣费'], ['refund', '退回点数', '已退回点数']]) {
      const control = make('button', 'btn small', label);
      control.type = 'button';
      control.addEventListener('click', async () => {
        control.disabled = true;
        try {
          await resolveOutcome(row.id, mode);
          notice(`任务 ${row.id} ${done}。`);
          loadReview();
          refreshUsers();
        } catch (error) {
          notice(error.message, true);
          control.disabled = false;
        }
      });
      actions.append(control);
    }
  }
  const scroll = make('div', 'table-scroll');
  scroll.append(element);
  target.replaceChildren(scroll);
}

// ---- 模型与积分价格 -------------------------------------------------------
// The API key is write-only: the form starts empty and a blank field keeps the
// stored key. Nothing here can read a key back.
const kindLabels = { chat: '对话', image: '生图', video: '视频' };
const protocolChoices = {
  chat: [['openai-chat', 'OpenAI 兼容对话']],
  image: [['openai-images', 'OpenAI 兼容出图（文生图）'], ['openai-images-edit', 'OpenAI 兼容改图（参考图）'], ['trusted-media-v1', '自建桥接']],
  video: [['trusted-media-v1', '自建桥接']],
};

function modelForm(row) {
  const form = document.createElement('form');
  form.className = 'model-form';
  form.autocomplete = 'off';
  const field = (text, node) => {
    const wrap = document.createElement('label');
    const caption = document.createElement('span');
    caption.textContent = text.trim();
    wrap.append(caption, node);
    return wrap;
  };
  const input = (name, type = 'text', value = '') => {
    const element = document.createElement('input');
    element.name = name;
    element.type = type;
    element.value = value ?? '';
    return element;
  };

  const enabled = document.createElement('input');
  enabled.type = 'checkbox';
  enabled.name = 'enabled';
  enabled.checked = row.enabled;
  enabled.disabled = !row.has_key && !row.enabled;

  const protocol = document.createElement('select');
  protocol.name = 'protocol';
  for (const [value, label] of protocolChoices[row.kind] ?? []) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    if (row.protocol === value) option.selected = true;
    protocol.append(option);
  }

  const keyInput = input('api_key', 'password');
  keyInput.placeholder = row.has_key ? '已保存，留空则不修改' : '粘贴密钥';
  const clearKey = document.createElement('input');
  clearKey.type = 'checkbox';
  clearKey.name = 'clear_key';

  const heading = document.createElement('h3');
  heading.textContent = `${kindLabels[row.kind] ?? row.kind}（${row.kind}）`;
  const state = make('p', row.enabled ? 'muted model-state is-on' : 'muted model-state is-off');
  // Units matter for money: an image is priced per picture, a video per second.
  const per = { chat: '次', image: '张', video: '秒' }[row.kind] ?? '次';
  state.textContent = row.enabled ? `当前已启用，每${per} ${row.points} 点（约 ¥${(row.points / 100).toFixed(2)}）`
    : row.has_key ? '已保存配置但当前未启用' : '尚未配置';

  const save = make('button', 'btn primary', '保存');
  save.type = 'submit';
  // Switches and the submit button share one footer line, so the fields above
  // stay a clean grid.
  const actions = make('div', 'model-actions');
  actions.append(field('启用', enabled), field('清除已保存的密钥', clearKey), save);

  form.append(heading, state,
    field('协议 ', protocol),
    field('接口地址 ', input('url', 'url', row.url)));
  // Image providers expose a separate edit endpoint; leave it blank to reuse
  // the address above.
  if (row.kind === 'image') form.append(field('改图接口地址（可留空） ', input('edit_url', 'url', row.edit_url)));
  form.append(
    field('模型 ID ', input('model', 'text', row.model)),
    field(`每${per}扣点 `, input('points', 'number', row.points)),
    field('超时毫秒 ', input('timeout_ms', 'number', row.timeout_ms)),
    // 输出上限：推理型模型会把额度花在 reasoning 上，留太小就只剩空正文。
    field('输出上限 tokens ', input('max_tokens', 'number', row.max_tokens)),
    field('密钥 ', keyInput),
    actions);

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const payload = {
      enabled: enabled.checked,
      protocol: protocol.value,
      url: form.elements.url.value.trim(),
      model: form.elements.model.value.trim(),
      points: form.elements.points.value === '' ? undefined : Number(form.elements.points.value),
      timeout_ms: form.elements.timeout_ms.value === '' ? undefined : Number(form.elements.timeout_ms.value),
      max_tokens: form.elements.max_tokens.value === '' ? undefined : Number(form.elements.max_tokens.value),
    };
    const typedKey = form.elements.api_key.value.trim();
    if (row.kind === 'image') {
      const editUrl = form.elements.edit_url.value.trim();
      if (editUrl) payload.edit_url = editUrl;
    }
    if (typedKey) payload.api_key = typedKey;
    if (clearKey.checked) payload.clear_key = true;
    // An enabled provider needs a stored key; the server says so too, but
    // failing here avoids a pointless round trip.
    if (payload.enabled && !typedKey && !row.has_key) { notice('启用前请先填写密钥。', true); return; }
    save.disabled = true;
    notice('正在保存…');
    try {
      const rows = await api(`/api/admin/model-config/${row.kind}`,
        { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      notice(`${kindLabels[row.kind] ?? row.kind}配置已保存。`);
      renderModelConfig(rows);
    } catch (error) {
      notice(error.message, true);
      save.disabled = false;
    }
  });
  return form;
}

function renderModelConfig(rows) {
  const target = $('model-config');
  if (!Array.isArray(rows)) { target.textContent = '模型配置不可用。'; return; }
  target.replaceChildren(...rows.map(modelForm));
}

async function loadModelConfig() {
  const target = $('model-config');
  target.textContent = '正在读取…';
  try { renderModelConfig(await api('/api/admin/model-config')); }
  catch (error) {
    target.textContent = error.message;
    notice(error.message, true);
  }
}

// ---- 事件绑定 -------------------------------------------------------------
$('side-toggle').addEventListener('click', () => {
  const collapsed = $('side').classList.toggle('is-collapsed');
  $('side-toggle').setAttribute('aria-expanded', String(!collapsed));
  $('side-toggle').querySelector('.side-text').textContent = collapsed ? '展开' : '收起';
  try { localStorage.setItem('admin-side-collapsed', collapsed ? '1' : '0'); } catch { /* 隐私模式忽略 */ }
});

$('reload').addEventListener('click', () => {
  if (!authorized) { boot(); return; }
  const view = viewFromHash();
  loaded.add(view);
  loaders[view]();
  if (!pending && !busy) notice('');
});

$('new-user').addEventListener('submit', async event => {
  event.preventDefault();
  if (creating) return;
  const email = $('new-email').value.trim().toLowerCase();
  const password = $('new-password').value;
  const pointsInput = $('new-points').value;
  const points = pointsInput === '' ? 0 : Number(pointsInput);
  const admin = $('new-admin').checked;
  if (!/^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,}$/.test(email)) { notice('请填写有效邮箱。', true); return; }
  if (typeof password !== 'string' || password.length < 8) { notice('密码至少 8 位。', true); return; }
  if (!Number.isInteger(points) || points < 0 || points > 1_000_000) { notice('初始点数需为 0 到 1000000 的整数。', true); return; }
  creating = true;
  $('new-submit').disabled = true;
  notice('正在创建用户…');
  try {
    const created = await api('/api/admin/users', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, points, admin }),
    });
    newUserId = created?.id ?? null;
    $('new-user').reset();
    $('new-points').value = '100';
    $('new-user-result').textContent = `已创建 ${userEmail(created)}（余额 ${created?.balance_points ?? points} 点）`
      + `${admin ? '，已设为管理员' : ''}；该账号已在下方列表中标为「新建」。`;
    notice(`用户 ${email} 已创建。`);
    loadUsers(0);
  } catch (error) {
    notice(error.message, true);
  } finally {
    creating = false;
    $('new-submit').disabled = false;
  }
});

$('adjust').addEventListener('submit', async event => {
  event.preventDefault();
  if (!selected || busy) return;
  if (!pending) {
    const delta = $('delta').valueAsNumber;
    const reason = $('reason').value;
    if (!Number.isInteger(delta) || !delta || Math.abs(delta) > 1_000_000 || !Object.hasOwn(reasons, reason)) {
      notice('请填写非零整数点数和调账原因。', true);
      return;
    }
    if (!window.confirm(`向 ${userEmail(selected)} 调整 ${signed(delta)} 点（${reasons[reason]}）？`)) return;
    pending = { user_id: selected.id, request_id: crypto.randomUUID(), delta, reason };
  }
  busy = true;
  setAdjustState();
  notice('正在提交调账…');
  try {
    const result = await postAdjustment(pending);
    const adjustment = result?.adjustment ?? result;
    if (result?.adjustment && result.adjustment.request_id !== pending.request_id) throw new Error('调账回执无效');
    pending = null;
    $('adjust').reset();
    const balance = adjustment?.balance_points;
    notice(balance == null ? '调账已记录。' : `调账已记录，调账后余额 ${balance} 点。`);
    loadUsers(0);
    loadAdjustments(0);
  } catch (error) {
    if ([400, 404, 409, 413, 415].includes(error.status)) {
      pending = null;
      notice(error.message, true);
    } else {
      notice(`${error.message}。结果尚未确认，请用同一笔请求重试。`, true);
    }
  } finally {
    busy = false;
    setAdjustState();
  }
});

$('order-search').addEventListener('submit', event => { event.preventDefault(); loadOrders(0); });
$('order-status').addEventListener('change', () => loadOrders(0));

window.addEventListener('hashchange', () => route(false));

// ---- 启动 -----------------------------------------------------------------
async function boot() {
  notice('正在验证管理员权限…');
  try {
    const me = await api('/api/me');
    if (me.admin !== true) { deny('需要管理员权限：当前账号不是管理员。'); return; }
    authorized = true;
    selected = null;
    selectedTask = null;
    $('gate').hidden = true;
    $('user-detail').hidden = true;
    $('views').hidden = false;
    $('who').textContent = `${userEmail(me)} · 管理员`;
    notice('');
    if (!/^#\/(overview|users|orders|review|models)$/.test(location.hash)) history.replaceState(null, '', '#/overview');
    route(true);
  } catch (error) {
    deny(error.status === 401 ? '需要管理员权限：请先在账号中心登录。' : `需要管理员权限：${error.message}`);
  }
}

try { if (localStorage.getItem('admin-side-collapsed') === '1') $('side-toggle').click(); } catch { /* 隐私模式忽略 */ }

setAdjustState();
boot();
