// 支付网关同步跳回的落地页：只读 URL 上的商户单号，不查订单、不改状态。
// 来自 URL 的内容一律用 textContent 写入，永远不会被当成 HTML 解析。
const CONTACT_EMAIL = '913812273@qq.com';
const REDIRECT_SECONDS = 3;
const CONSOLE_URL = '/console#recharge';

const $ = id => document.getElementById(id);
let countdownTimer = 0;
let remaining = REDIRECT_SECONDS;

// 商户单号来自查询串：去掉控制字符并截断，避免超长内容撑坏版面。
function readReference() {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('out_trade_no') || params.get('order_id') || '';
  const cleaned = String(raw).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned.slice(0, 64);
}

function showReference(reference) {
  const tradeNo = $('trade-no');
  if (tradeNo) tradeNo.textContent = reference ? `商户单号：${reference}` : '商户单号：未获取到';

  const help = $('help');
  if (!help) return;
  help.textContent = reference
    ? `如果长时间未到账，请联系 ${CONTACT_EMAIL} 并提供商户单号：${reference}`
    : `如果长时间未到账，请联系 ${CONTACT_EMAIL} 并说明充值的套餐与时间`;
}

function tick() {
  remaining -= 1;
  const label = $('countdown');
  if (remaining > 0) {
    if (label) label.textContent = `${remaining} 秒`;
    countdownTimer = window.setTimeout(tick, 1000);
    return;
  }
  if (label) label.textContent = '正在跳转…';
  countdownTimer = 0;
  window.location.replace(CONSOLE_URL);
}

function startCountdown() {
  const hint = $('redirect-hint');
  if (hint) hint.textContent = `${REDIRECT_SECONDS} 秒后自动返回控制台充值区；如果没有跳转，可以点下面的按钮。`;
  countdownTimer = window.setTimeout(tick, 1000);
}

const year = $('year');
if (year) year.textContent = String(new Date().getFullYear());

showReference(readReference());
startCountdown();

window.addEventListener('pagehide', () => {
  if (countdownTimer) window.clearTimeout(countdownTimer);
  countdownTimer = 0;
});
