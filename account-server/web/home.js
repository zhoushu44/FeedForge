// The homepage renders prices from the server so a package change never needs a
// new build of this page; the static markup is only a fallback for a cold start.
const fmt = fen => (fen / 100).toFixed(2);
const rules = { image: { points: 5 }, video: { points: 10 } };
// A 搜推图文 set is quoted in 9 images, so the pack copy is in sets rather than
// in loose images: that is the unit people actually buy.
const IMAGES_PER_SUITE = 9;

async function loadConfig() {
  try {
    const response = await fetch('/api/billing/config', { cache: 'no-store', credentials: 'same-origin' });
    if (!response.ok) return null;
    return await response.json();
  } catch { return null; }
}

function applyRules(priceRules) {
  if (!priceRules) return;
  for (const kind of ['image', 'video']) {
    const rule = priceRules[kind];
    if (!rule) continue;
    if (Number.isInteger(rule.points)) rules[kind].points = rule.points;
    for (const node of document.querySelectorAll(`[data-price="${kind}"]`)) node.textContent = String(rules[kind].points);
    for (const node of document.querySelectorAll(`[data-yuan="${kind}"]`)) node.textContent = rule.yuan;
  }
}

function describePack(pack, items) {
  if (!Number.isInteger(pack.points)) return;
  const perSuite = IMAGES_PER_SUITE * rules.image.points;
  const suites = perSuite > 0 ? Math.floor(pack.points / perSuite) : 0;
  if (items[1]) {
    items[1].textContent = suites >= 1
      ? `约 ${suites} 套搜推图文（每套 ${IMAGES_PER_SUITE} 张）`
      : `一套需 ${perSuite} 点，不够一套`;
  }
  if (items[2]) {
    const seconds = rules.video.points > 0 ? Math.floor(pack.points / rules.video.points) : 0;
    items[2].textContent = `或约 ${seconds} 秒视频`;
  }
}

function applyPacks(packs) {
  if (!Array.isArray(packs) || !packs.length) return;
  for (const pack of packs) {
    const card = document.querySelector(`.price[data-pack="${pack.id}"]`);
    if (!card) continue;
    const price = card.querySelector('.price-num span');
    const points = card.querySelector('.price-list strong');
    if (price) price.textContent = typeof pack.amount_fen === 'number' ? fmt(pack.amount_fen) : pack.price;
    if (points) points.textContent = String(pack.points);
    describePack(pack, card.querySelectorAll('.price-list li'));
  }
}

// 注册礼：只有服务端确实在发（点数 > 0）才显示。「7 天 × 每天 10 套」这句只在
// 赠送点数正好等于该活动折算值时才说，否则运营调过点数后页面会自相矛盾。
function applyGift(config) {
  const box = document.getElementById('signup-gift');
  if (!box) return;
  const points = Number(config.signup_bonus_points) || 0;
  if (!(points > 0)) return;
  const sets = Number.isInteger(config.signup_bonus_sets) ? config.signup_bonus_sets : 0;
  const days = Number(config.signup_bonus_days) || 0;
  const perDay = Number(config.signup_bonus_sets_per_day) || 0;
  const campaign = days > 0 && perDay > 0 && sets === days * perDay;
  const pointsNode = box.querySelector('[data-gift="points"]');
  if (pointsNode) pointsNode.textContent = String(points);
  const explain = box.querySelector('[data-gift="explain"]');
  if (explain) explain.textContent = sets > 0
    ? `约 ${sets} 套搜推图文${campaign ? `（${days} 天 × 每天 ${perDay} 套）` : ''}，直接进余额，不用领、不过期，和买的点数一样用。`
    : '直接进余额，不用领、不过期，和买的点数一样用。';
  box.classList.remove('gone');
}

async function markSignedIn() {
  try {
    const response = await fetch('/api/me', { cache: 'no-store', credentials: 'same-origin' });
    if (!response.ok) return;
    const link = document.getElementById('nav-login');
    if (link) { link.textContent = '控制台'; link.href = '/console'; link.className = 'btn btn-primary'; }
    const download = document.querySelector('.nav-actions .btn:not(#nav-login)');
    if (download) download.className = 'btn';
  } catch {}
}

(async function main() {
  // 插件里的「去充值」打开的是 /#recharge，而充值界面在 /console：
  // 落在首页的人不会被丢在什么都没有的锚点上。
  if (location.hash === '#recharge') {
    location.replace('/console#recharge');
    return;
  }
  const year = document.getElementById('year');
  if (year) year.textContent = String(new Date().getFullYear());
  const config = await loadConfig();
  if (config) {
    applyRules(config.price_rules);
    applyPacks(config.packs);
    applyGift(config);
    const version = document.getElementById('version');
    if (version) version.textContent = config.version || '—';
  }
  await markSignedIn();
})();
