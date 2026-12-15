// intervals.icu 直传的界面：连接设置弹窗（保存 / 验证 / 移除 API Key）与完赛页、记录详情里的上传按钮。
// 网络与凭据逻辑在 intervals.js；这里只管交互。依赖由 main.js 注入，与 training-ui.js 同一做法。
import { t } from './i18n.js';
import {
  INTERVALS_SETTINGS_URL, loadIntervalsCreds, saveIntervalsCreds, clearIntervalsCreds,
  normalizeAthleteId, uploadToIntervals, verifyIntervalsKey, intervalsActivityUrl,
} from './intervals.js';

export function initIntervals(ctx) {
  const { toast, log, formDialog, setLoading, escapeHtml: esc, buildFit, saveRecordPatch } = ctx;
  let busy = false;

  /** 连接设置。返回可用的凭据；取消、移除或 Key 被拒绝时返回 null */
  async function configure() {
    const saved = loadIntervalsCreds();
    const res = await formDialog({
      title: t`连接 intervals.icu`,
      iconName: 'upload',
      okText: t`验证并保存`,
      extraButtons: saved ? [{ value: 'remove', label: t`移除已保存的 Key` }] : [],
      bodyHtml: `
        <p class="hint" style="margin:0">${t`用个人 API Key 把骑行的 FIT 直接传到你的 intervals.icu 账号。Key 在 intervals.icu 的 Settings → Developer Settings 里生成。`} <a href="${INTERVALS_SETTINGS_URL}" target="_blank" rel="noopener">${t`打开设置页`}</a></p>
        <label class="f-row"><span>API Key</span><input id="icuKeyIn" class="text-input" type="password" autocomplete="off" spellcheck="false" maxlength="128" placeholder="${saved ? t`已保存；留空则沿用` : ''}"></label>
        <label class="f-row"><span>${t`运动员 ID（可留空）`}</span><input id="icuAthleteIn" class="text-input" autocomplete="off" spellcheck="false" maxlength="14" placeholder="i12345" value="${esc(saved && saved.athleteId !== '0' ? saved.athleteId : '')}"></label>
        <p class="hint" style="margin:0">${t`Key 只保存在这台电脑上，只发往 intervals.icu，不会写进数据备份。`}</p>`,
      onOpen: (d) => d.querySelector('#icuKeyIn')?.focus(),
      onSubmit: (d, action) => {
        if (action === 'remove') return { remove: true };
        const apiKey = d.querySelector('#icuKeyIn')?.value.trim() || saved?.apiKey || '';
        try {
          if (!apiKey) throw new Error(t`请填写 intervals.icu 的 API Key`);
          return { apiKey, athleteId: normalizeAthleteId(d.querySelector('#icuAthleteIn')?.value) };
        } catch (e) { toast(e.message, 'warn', 4500); return false; }
      },
    });
    if (!res) return null;
    if (res.remove) {
      clearIntervalsCreds();
      toast(t`已移除保存的 intervals.icu API Key`);
      return null;
    }
    setLoading('icu', t`正在验证 intervals.icu API Key…`);
    const check = await verifyIntervalsKey(res);
    setLoading('icu', null);
    if (!check.ok && check.code === 'auth') {
      toast(check.error, 'err', 6000);
      log('err', `intervals.icu：${check.error}`);
      return null;
    }
    try {
      const creds = saveIntervalsCreds(res);
      if (check.ok) toast(check.name ? t`已连接 intervals.icu（${check.name}）` : t`已连接 intervals.icu`, 'ok', 4000);
      else toast(t`已保存 Key，但暂时无法验证：${check.error}`, 'warn', 6000);
      return creds;
    } catch (e) {
      toast(e.message, 'err', 5000);
      return null;
    }
  }

  /** 把“上传”按钮换成“在 intervals.icu 查看” */
  function showOpenButton(btn, url) {
    if (!btn?.isConnected || !url) return;
    btn.dataset.act = 'icu-open';
    btn.dataset.url = url;
    btn.title = t`在 intervals.icu 中查看本次活动`;
    const label = btn.querySelector('.icu-lbl');
    if (label) label.textContent = t`在 intervals.icu 查看`;
  }

  /** 上传一条骑行记录；btn 为触发按钮 */
  async function upload(rec, btn) {
    if (!rec || busy) return;
    let creds = loadIntervalsCreds();
    if (!creds) creds = await configure();
    if (!creds) return;
    busy = true;
    if (btn) btn.disabled = true;
    setLoading('icu', t`正在上传到 intervals.icu…`);
    try {
      const { bytes, filename } = buildFit(rec);
      const res = await uploadToIntervals({
        ...creds, bytes, filename,
        name: rec.title || rec.routeName,
        description: rec.note || '',
        externalId: rec.id,
      });
      if (res.ok) {
        if (res.activityId) {
          rec.intervalsActivityId = res.activityId;
          saveRecordPatch(rec, { intervalsActivityId: res.activityId });
          showOpenButton(btn, res.url);
        }
        toast(res.status === 'created' ? t`已上传到 intervals.icu` : t`intervals.icu 上已有这次骑行（按文件去重，未重复创建）`, 'ok', 5000);
        log('info', res.activityId ? t`intervals.icu 上传完成：${filename}（activity=${res.activityId}）` : t`intervals.icu 上传完成：${filename}`);
      } else {
        toast(res.error, res.code === 'timeout' ? 'warn' : 'err', 6500);
        log('err', `intervals.icu：${res.error}`);
        if (res.code === 'auth') { setLoading('icu', null); await configure(); }
      }
    } catch (e) {
      toast(t`上传到 intervals.icu 失败：${e.message}`, 'err', 5500);
      log('err', t`上传到 intervals.icu 失败：${e.message}`);
    } finally {
      busy = false;
      setLoading('icu', null);
      if (btn?.isConnected) btn.disabled = false;
    }
  }

  /** 完赛页 / 记录详情里的按钮 HTML；已上传过的记录直接给“查看”入口 */
  function buttonHtml(rec) {
    const url = intervalsActivityUrl(rec?.intervalsActivityId);
    return url
      ? `<button class="btn" data-act="icu-open" data-url="${esc(url)}" title="${t`在 intervals.icu 中查看本次活动`}"><span data-icon="external-link"></span><span class="icu-lbl">${t`在 intervals.icu 查看`}</span></button>`
      : `<button class="btn" data-act="icu-upload" title="${t`用你的 API Key 把这次骑行的 FIT 直接上传到 intervals.icu`}"><span data-icon="upload"></span><span class="icu-lbl">${t`上传到 intervals.icu`}</span></button>`;
  }

  const open = (url) => {
    if (typeof url === 'string' && url.startsWith('https://intervals.icu/')) window.open(url, '_blank', 'noopener');
  };

  return { configure, upload, buttonHtml, open };
}
