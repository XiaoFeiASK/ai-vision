const get = id => document.getElementById(id);
const chinese = /^zh\b/i.test(navigator.language);
document.documentElement.lang = chinese ? 'zh-Hans' : 'en';
const english = {
  grantPlaceholder: 'Paste the copied JSON',
  unavailable: 'Could not check this profile.',
  invalidGrant: 'Copy the Desktop authorization again from Agent Market, or import its JSON file.',
  rejectedGrant: 'This authorization is no longer valid for this space. Generate a new Desktop authorization in Agent Market, then copy and paste it here.',
  updateServer: 'Ask your administrator to update Ant AI Vision for Desktop authorization, then retry.',
  fixDestinations: 'Ask your administrator to configure HTTPS for the settings below, or use a loopback address for a local installation. Retry this authorization before it expires.',
  fileTooLarge: 'The authorization file is too large. Use the JSON from Agent Market.',
  fileFailed: 'Could not read this file. Try importing it again or paste the authorization instead.',
  exchangeWith: 'The authorization will be sent to',
  reviewTitle: 'Confirm where traces go',
  reviewGuide: 'Check that this is the space and endpoint you expect before enabling collection.',
  connectedTitle: 'Ant AI Vision is connected',
  connectedGuide: 'This destination is shared by enabled MiniMax clients using this profile.',
  privacy: 'Privacy',
  full: 'Full',
  privateNote: 'Privacy mode sends tool and model activity, timings, and reported token usage. Prompts, replies, and tool content are hidden.',
  fullNote: 'Full mode sends prompts, replies, and tool content along with activity, timings, and reported token usage.',
  observing: 'Observer active',
  stopped: 'Observer off',
  permission: 'Check session.read',
  paused: 'Observer stopped',
  unknown: 'Observer status unavailable',
  recheck: 'Checking the desktop observer again shortly.',
  activeHelp: 'Keep this Mini App running to receive live desktop Stop events.',
  offHelp: 'Start the observer to receive live Stop events. If you connected through the CLI, do this each time you open the Mini App.',
  retryHelp: 'Check that this Mini App has session.read permission, then restart the observer.',
  endedHelp: 'Restart the observer to receive live desktop Stop events again.',
  restart: 'Restart desktop observer',
  start: 'Start desktop observer',
  discarded: 'Authorization discarded. Generate a new Desktop authorization in Agent Market.',
  requestFailed: 'Could not complete this action. Try again.',
  launcherRequired: 'Desktop observation requires an Agent Market installation authorization for this profile.',
};
const simplified = {
  title: '接入 Ant AI Vision', intro: '在你的 Ant AI Vision 空间查看 MiniMax Code 的模型调用、工具执行和 Token 用量。',
  authorize: '获取授权', review: '核对目的地', connect: '完成接入',
  loading: '正在检查当前配置…', retry: '重试',
  grantTitle: '粘贴安装授权',
  sourceTitle: '授权 JSON 从哪里获取？', marketPath: 'Ant AI Vision 的 Agent 市场 › MiniMax Code › 桌面客户端',
  grantGuide: '在该页点击「生成安装授权」，再点「复制安装授权」，回到这里粘贴。',
  grantLabel: '授权 JSON', grantPlaceholder: '粘贴复制的授权 JSON', importFile: '导入 JSON 文件',
  unavailable: '无法检查当前配置。',
  invalidGrant: '请从 Agent 市场重新复制桌面授权，或导入对应的 JSON 文件。',
  rejectedGrant: '这份授权无法用于当前空间。请在 Agent 市场重新生成桌面安装授权，复制后粘贴到这里。',
  updateServer: '请管理员更新 Ant AI Vision 以支持桌面授权，然后重试。',
  fixDestinations: '请管理员为以下配置项设置 HTTPS 地址。本机部署也可使用回环地址。请在授权过期前重试。',
  fileTooLarge: '授权文件过大，请使用 Agent 市场提供的 JSON。',
  fileFailed: '无法读取该文件。请重新导入，或直接粘贴授权信息。',
  launcherTitle: '仅托管启动器已接入',
  launcherReason: '此配置使用 SpaceKey。通过安装器显示的启动命令运行任务，即可采集轨迹。',
  launcherUpgrade: '要采集原生终端和桌面会话，请打开 Ant AI Vision Agent 市场 › MiniMax Code › 终端。对同一配置目录运行安装命令，然后重新打开 Mini App。',
  launcherRequired: '桌面观测需要为此配置目录获取 Agent 市场的安装授权。',
  exchangeWith: '授权信息将发送到',
  reviewTitle: '确认 Trace 上报位置', reviewGuide: '开启采集前，请核对空间和上报端点。',
  vision: 'Ant AI Vision', space: '空间 ID', endpoint: '上报端点', mode: '采集模式',
  activate: '开启采集', cancel: '丢弃授权',
  connectedTitle: '已连接 Ant AI Vision', connectedGuide: '使用同一配置目录且已启用插件的 MiniMax 客户端共用此上报位置。',
  privacy: '隐私模式', full: '完整模式',
  privateNote: '隐私模式采集工具和模型活动、耗时和已上报的 Token 用量，隐藏提示词、回复和工具内容。',
  fullNote: '完整模式采集活动、耗时和已上报的 Token 用量，也会上报提示词、回复和工具内容。',
  observing: '正在观测', stopped: '观测未开启', permission: '需检查权限', paused: '观测已停止',
  unknown: '无法确认观测状态', recheck: '稍后会自动重新检查桌面观测状态。',
  activeHelp: '保持 Mini App 运行即可收到桌面端实时停止事件。',
  offHelp: '开启桌面观测即可收到实时停止事件。通过 CLI 接入的用户，每次打开 Mini App 都需要手动开启。',
  retryHelp: '请检查 Mini App 的 session.read 权限，然后重启桌面观测。',
  endedHelp: '请重启桌面观测，以重新接收实时停止事件。',
  nextTitle: '查看第一条 Trace', nextGuide: '请 MiniMax Code 读取一个项目文件，再到 Ant AI Vision 的 MiniMax Code → Agent 轨迹，查看这次工具调用和模型的 Token 用量。',
  start: '开启桌面观测', restart: '重启桌面观测', manage: '管理共享连接', disconnect: '移除连接',
  removeGuide: '移除此连接会停止同一 MiniMax 配置中的客户端采集。',
  discarded: '已丢弃授权。请在 Agent 市场生成新的桌面授权。',
  requestFailed: '操作未完成，请重试。',
};
const copy = chinese ? simplified : english;
for (const element of document.querySelectorAll('[data-copy]')) {
  element.textContent = copy[element.dataset.copy] ?? element.textContent;
}
get('grant').placeholder = copy.grantPlaceholder;
if (chinese) document.title = simplified.title;

let authorization;
let busy = false;
let revision = 0;
let entryRevision = 0;
let phase = 'startup';
let checkingObserver = false;

function notice(message, error = true, source = 'action') {
  get('notice').textContent = message;
  get('notice').dataset.error = String(error);
  get('notice').dataset.source = source;
  get('notice').hidden = !message;
}

function setControls() {
  get('exchange').disabled = busy || !authorization;
  for (const id of ['grant', 'grant-file', 'activate', 'cancel', 'disconnect', 'observe', 'retry']) {
    get(id).disabled = busy;
  }
}

function clearEntry() {
  authorization = undefined;
  get('grant').value = '';
  get('file-name').textContent = '';
  get('grant-preview').hidden = true;
}

function renderObserver(state) {
  const active = state === 'observing';
  const off = state === 'off';
  const unknown = state === 'unknown';
  const observer = get('observer');
  observer.dataset.active = String(active);
  let label = copy.paused;
  let help = copy.endedHelp;
  if (active) [label, help] = [copy.observing, copy.activeHelp];
  else if (off) [label, help] = [copy.stopped, copy.offHelp];
  else if (unknown) [label, help] = [copy.unknown, copy.recheck];
  else if (state.startsWith('unavailable')) [label, help] = [copy.permission, copy.retryHelp];
  if (observer.textContent !== label) observer.textContent = label;
  if (get('observer-help').textContent !== help) get('observer-help').textContent = help;
  get('observe').hidden = active || unknown;
  get('observe').textContent = off ? copy.start : copy.restart;
}

function render(data, focus = false) {
  const config = data.pending || data.binding;
  const launcherOnly = !data.pending && data.binding?.launcher_only === true;
  const next = launcherOnly ? 'launcher-only' : data.pending ? 'review' : data.binding ? 'connect' : 'authorize';
  const changed = next !== phase;
  phase = next;
  get('startup').hidden = true;
  get('steps').hidden = launcherOnly;
  get('launcher-only').hidden = !launcherOnly;
  get('new').hidden = Boolean(config);
  get('config').hidden = !config || launcherOnly;
  if (launcherOnly) {
    if (changed && focus) get('launcher-title').focus();
    return;
  }
  for (const step of get('steps').children) {
    if (step.id === 'step-' + phase) step.setAttribute('aria-current', 'step');
    else step.removeAttribute('aria-current');
  }
  if (config) {
    const pending = Boolean(data.pending);
    const full = config.collection_mode === 'full';
    get('config-title').textContent = pending ? copy.reviewTitle : copy.connectedTitle;
    get('config-guide').textContent = pending ? copy.reviewGuide : copy.connectedGuide;
    for (const [id, key] of [['base', 'base_url'], ['space', 'space_id'], ['endpoint', 'endpoint']]) {
      get(id).textContent = config[key];
    }
    get('mode').textContent = full ? copy.full : copy.privacy;
    get('privacy-note').textContent = full ? copy.fullNote : copy.privateNote;
    get('observer').hidden = pending;
    if (!pending) renderObserver(data.observer);
    get('review-actions').hidden = !pending;
    get('next').hidden = pending;
    get('manage').hidden = pending || !config.desktop;
    if (changed) get('manage').open = false;
  }
  if (changed && focus) get(config ? 'config-title' : 'grant-title').focus();
  setControls();
}

async function request(path, body) {
  const response = await fetch(path, body === undefined ? {} : { method: 'POST', headers: {
    'content-type': 'application/json', 'x-aivision-miniapp': '1',
  }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) {
    if (data.code === 'launcher_only') throw new Error(copy.launcherRequired);
    if (data.code === 'invalid_installation_grant') throw new Error(copy.rejectedGrant);
    if (data.code === 'desktop_exchange_unavailable') throw new Error(copy.updateServer);
    if (data.code === 'desktop_destinations_unavailable') {
      throw new Error([copy.fixDestinations, ...(data.settings ?? [])].join(' '));
    }
    throw new Error(data.error || copy.requestFailed);
  }
  return data;
}

function preview(source) {
  authorization = undefined;
  const grantPreview = get('grant-preview');
  grantPreview.hidden = true;
  notice('');
  try {
    if (!source.trim()) return;
    const candidate = JSON.parse(source);
    const url = new URL(candidate.base_url);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
    if (!(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) ||
        url.username || url.password || url.search || url.hash ||
        !uuid.test(candidate.space_id) || !uuid.test(candidate.agent_uuid) ||
        typeof candidate.installation_token !== 'string' ||
        !/^aiv-install-[A-Za-z0-9_-]{1,512}$/.test(candidate.installation_token)) {
      throw new Error(copy.invalidGrant);
    }
    authorization = {
      base_url: url.href, agent_uuid: candidate.agent_uuid, space_id: candidate.space_id,
      installation_token: candidate.installation_token,
    };
    grantPreview.textContent = copy.exchangeWith + ' ' + url.origin;
    grantPreview.hidden = false;
  } catch {
    notice(copy.invalidGrant);
  } finally {
    setControls();
  }
}

get('grant').oninput = () => {
  entryRevision += 1;
  get('file-name').textContent = '';
  preview(get('grant').value);
};
get('grant-file').onchange = async () => {
  const input = get('grant-file');
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  const current = ++entryRevision;
  clearEntry();
  setControls();
  if (file.size > 8192) { notice(copy.fileTooLarge); return; }
  try {
    const source = await file.text();
    if (current !== entryRevision) return;
    preview(source);
    if (authorization) get('file-name').textContent = file.name;
  } catch { if (current === entryRevision) notice(copy.fileFailed); }
};

async function act(action) {
  if (busy || (action === 'exchange' && !authorization)) return;
  busy = true;
  revision += 1;
  setControls();
  notice('');
  try {
    const data = await request('/' + action, action === 'exchange' ? authorization : {});
    if (action === 'exchange') clearEntry();
    render(data, true);
    if (action === 'discard') notice(copy.discarded, false);
  } catch (error) {
    notice(error.message);
    // Confirmation can persist the binding before the host rejects observation.
    if (action === 'activate') await refresh(false);
  } finally {
    busy = false;
    setControls();
  }
}

get('grant-form').onsubmit = event => {
  event.preventDefault();
  void act('exchange');
};
get('activate').onclick = () => act('activate');
get('observe').onclick = () => act('observe');
get('cancel').onclick = () => act('discard');
get('disconnect').onclick = () => act('disconnect');

async function refresh(resume) {
  const current = ++revision;
  try {
    const data = await request('/status');
    if (current !== revision) return;
    render(data);
    if (get('notice').dataset.source === 'status') notice('');
    // A desktop-issued binding records the user's explicit consent.
    if (resume && phase === 'connect' && data.binding.desktop && data.observer === 'off') await act('observe');
  } catch (error) {
    if (current !== revision) return;
    if (phase === 'startup') {
      get('startup-title').textContent = copy.unavailable;
      get('retry').hidden = false;
    }
    if (phase === 'connect') renderObserver('unknown');
    notice(error.message, true, 'status');
  }
}

async function refreshObserver() {
  if (phase !== 'connect' || document.hidden || busy || checkingObserver) return;
  const current = revision;
  checkingObserver = true;
  let state = 'unknown';
  try {
    const response = await fetch('/observer', { signal: AbortSignal.timeout(5000) });
    if (response.ok) state = (await response.json()).observer;
  } catch {
    // A lost connection must not leave the previous active indicator on screen.
  } finally {
    checkingObserver = false;
  }
  if (current === revision && phase === 'connect') renderObserver(state);
}

get('retry').onclick = () => refresh(true);
void refresh(true);
window.setInterval(refreshObserver, 3000);
window.addEventListener('focus', () => { if (!busy && phase !== 'startup') void refresh(false); });
