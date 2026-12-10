// 解析 velorealm:// 深度链接（纯函数，不依赖 DOM），与 desktop/electron/helpers.js 白名单对齐。
// 支持：
//   velorealm://route/<id>
//   velorealm://training[/plan|library|athlete]
//   velorealm://workout/<id>
//   velorealm://open?route=<id>&workout=<id>&tab=<plan|library|athlete|history>

const TRAINING_TABS = new Set(['plan', 'library', 'athlete']);
const OPEN_TABS = new Set(['plan', 'library', 'athlete', 'history']);

function safeDecode(raw) {
  try {
    return decodeURIComponent(String(raw || ''));
  } catch {
    return '';
  }
}

function cleanParam(v) {
  const s = String(v || '').trim();
  return s && s.length <= 128 ? s : null;
}

export function parseDeepLink(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== 'velorealm:') return null;
  const host = u.hostname.toLowerCase();
  const seg = cleanParam(safeDecode(u.pathname.replace(/^\/+/, '').replace(/\/+$/, '')));

  if (host === 'route') {
    if (!seg) return null;
    return { kind: 'route', routeId: seg, workoutId: null, tab: null };
  }
  if (host === 'training') {
    const tab = seg && TRAINING_TABS.has(seg.toLowerCase()) ? seg.toLowerCase() : 'plan';
    return { kind: 'training', routeId: null, workoutId: null, tab };
  }
  if (host === 'workout') {
    if (!seg) return null;
    return { kind: 'workout', routeId: null, workoutId: seg, tab: null };
  }
  if (host === 'open') {
    const routeId = cleanParam(u.searchParams.get('route'));
    const workoutId = cleanParam(u.searchParams.get('workout'));
    const rawTab = cleanParam(u.searchParams.get('tab'))?.toLowerCase() || null;
    const tab = rawTab && OPEN_TABS.has(rawTab) ? rawTab : null;
    if (!routeId && !workoutId && !tab) return { kind: 'open', routeId: null, workoutId: null, tab: null };
    return { kind: 'open', routeId, workoutId, tab };
  }
  return null;
}
