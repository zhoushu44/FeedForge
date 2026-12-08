// One place for money. Points are the unit of account, yuan is what people pay:
// 1 点 = ¥0.01, so a ¥0.05 image is 5 点 and a ¥0.10/second video is 10 点/秒.

export const POINTS_PER_YUAN = 100;

// How each capability is measured. Video is billed by the second of output,
// images by the picture, chat by the call.
export const unitLabels = Object.freeze({ chat: '次', image: '张', video: '秒' });

// The intended retail price of each capability, used when an operator has not
// configured a provider yet and used by the public pages to advertise pricing.
export const defaultUnitPoints = Object.freeze({ chat: 1, image: 5, video: 10 });

// Video jobs on the wire may omit the length; bill and request the same default.
export const defaultVideoSeconds = 5;

// 一套搜推图文 = 9 张 3:4 图 + 标题 + 正文。文案按次单独计费（chat 1 点/次），
// 这里沿用首页那句「一套 9 张就是 9 × 单张点数」的口径，只按图折算。
export const imagesPerSet = 9;
export const pointsPerSet = imagesPerSet * defaultUnitPoints.image;

// 新用户注册礼：7 天 × 每天 10 套，一次性折成点数直接进余额 —— 不按天发放、
// 不订阅、不过期。改活动只改这两个数，余额、点数明细和页面文案都跟着变。
export const signupGift = Object.freeze({ days: 7, setsPerDay: 10 });
export const signupGiftSets = signupGift.days * signupGift.setsPerDay;
export const signupGiftPoints = signupGiftSets * pointsPerSet;

export function toYuan(points) {
  return Number((Number(points) / POINTS_PER_YUAN).toFixed(2));
}

export function unitPoints(kind, configured) {
  return Number.isInteger(configured) ? configured : defaultUnitPoints[kind];
}

// How much a whole job costs, in points.
export function chargeFor(kind, unit, input) {
  if (kind === 'video') return unit * (input.duration_seconds ?? defaultVideoSeconds);
  return unit;
}
