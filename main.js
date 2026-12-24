const { app, BrowserWindow, ipcMain, session, screen } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const API = 'http://127.0.0.1:19090';
const PORT_BASE = 20000;
let controlWin = null;
let core = null;
let pool = [];            // {name, kind, port, latency, state: free/used}
let proxiesBlock = '';
let winCount = 0;
let refreshTimer = null;

function corePath() {
  const p = app.isPackaged
    ? path.join(process.resourcesPath, 'mihomo.exe')
    : path.join(__dirname, 'mihomo.exe');
  return p;
}
function configPath() {
  return path.join(app.getPath('userData'), 'config.yaml');
}
function send(channel, msg) {
  if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send(channel, msg);
}
function fetchText(url, hops) {
  hops = hops || 0;
  return new Promise((resolve, reject) => {
    if (hops > 5) return reject(new Error('订阅链接跳转次数太多'));
    let u;
    try { u = new URL(url); } catch { return reject(new Error('订阅链接格式不对')); }
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.get(u, { headers: { 'User-Agent': 'clash.meta' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return fetchText(new URL(res.headers.location, u).href, hops + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('订阅拉取失败, 服务器返回 ' + res.statusCode)); }
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve(data));
    });
    req.setTimeout(15000, () => req.destroy(new Error('拉取超时15秒')));
    req.on('error', reject);
  });
}
function delayOf(item) {
  return new Promise((resolve) => {
    const url = `${API}/proxies/${encodeURIComponent(item.name)}/delay?url=${encodeURIComponent('http://www.gstatic.com/generate_204')}&timeout=8000`;
    const req = http.get(url, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try { resolve(JSON.parse(data).delay || null); } catch { resolve(null); }
      });
    });
    req.setTimeout(9000, () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

let privBlock = '';
let displayName = {};  // 内部安全名 AIR-001 -> 机场原名
async function initPool(source) {
  try {
    // 机场单独版: 只拉私有机场订阅, 永不拉聚合池
    if (core) { try { core.kill(); } catch {} core = null; }
    if (globalOn) { globalOn = false; send('global-state', false); }
    pool = []; routeOverrides = {}; manualAssign = {}; procAssign.clear(); knownProcs = new Set();
    privBlock = ''; displayName = {};
    {
    // 本地私有订阅(只存本机, 不公开): 合并进池子
    try {
      const extraFile = path.join(app.getPath('userData'), 'extra-subs.json');
      const extras = JSON.parse(fs.readFileSync(extraFile, 'utf8'));
      for (const url of extras) {
        try {
          send('status', '拉取机场订阅中...');
          const t2 = await fetchText(url);
          const yaml = require('js-yaml');
          const doc = yaml.load(t2);
          const list = (doc && doc.proxies) || [];
          if (list.length) {
            const base = Object.keys(displayName).length;
            list.forEach((n, i) => {
              const safe = 'AIR-' + String(base + i + 1).padStart(3, '0');
              displayName[safe] = '机场-' + n.name;
              n.name = safe;
            });
            privBlock += list.map((n) => '- ' + JSON.stringify(n)).join('\n') + '\n';
            send('status', `已合并私有订阅 ${list.length} 个节点`);
          } else send('status', '私有订阅没解析到节点, 链接格式不对');
        } catch (e) { send('status', '私有订阅拉取失败: ' + e.message); }
      }
    } catch {} }
    proxiesBlock = privBlock;
    if (!proxiesBlock) throw new Error('没拉到机场节点, 检查订阅链接');
    const names = [...proxiesBlock.matchAll(/^- name:\s*(.+)$/gm)].map((x) => x[1].trim()).concat([...proxiesBlock.matchAll(/^- \{[^}]*?\"?name\"?:\s*\"?([^,\"}]+)/gm)].map((x) => x[1].trim()));
    pool = names.map((n, i) => ({
      name: n, kind: '机房', region: ((displayName[n]||n).match(/香港|台湾|日本|新加坡|美国|韩国|英国|德国|法国|加拿大|澳大利亚|印度|泰国|越南|马来西亚|菲律宾|印尼|荷兰|俄罗斯|巴西|土耳其|阿联酋|HK|TW|JP|SG|US|KR/)||[])[0] || '其他', label: displayName[n] || n,
      port: PORT_BASE + i, latency: null, state: 'free',
    }));
    const res = pool.filter((p) => p.kind === '家宽').length;
    send('pool', `家宽 ${res} / 机房 ${pool.length - res}`);
    // 内核配置: 池子每个节点一个本地端口
    const cfg = 'mixed-port: 7890\nallow-lan: false\nmode: rule\nlog-level: warning\nipv6: false\n' +
      'external-controller: 127.0.0.1:19090\nproxies:\n' + proxiesBlock +
      'proxy-groups:\n  - name: PROXY\n    type: select\n    proxies: [DIRECT]\nrules:\n  - MATCH,DIRECT\n';
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), cfg);
    core = spawn(corePath(), ['-d', path.dirname(configPath()), '-f', configPath()],
                 { windowsHide: true });
    await new Promise((r) => setTimeout(r, 2000));
    send('status', `拉取完成: 共 ${pool.length} 个IP。点「开始测速」手动测延迟`);
  } catch (e) {
    send('status', '出错: ' + e.message);
  }
}

async function testPool() {
  try {
    const total = pool.length;
    let done = 0;
    const queue = [...pool];
    async function worker() {
      while (queue.length) {
        const item = queue.shift();
        item.latency = await delayOf(item);
        done += 1;
        send('status', `延迟测试中: 已测 ${done}/${total}, 还剩 ${total - done} 个IP没测试`);
      }
    }
    await Promise.all(Array.from({ length: 30 }, worker));
    const alive = pool.filter((p) => p.latency && p.kind !== '未知');
    alive.sort((a, b) => a.latency - b.latency);
    pool = alive.concat(pool.filter((p) => !p.latency));
    send('status', `延迟测试完成: ${total} 个IP里 ${alive.length} 个能用。` + (globalOn ? '全局保持开启, 热重载新池子' : '点「开启全局模式」手动开启'));
    if (globalOn) { writeGlobalCfg(); reloadCore(); }
    sendPoolTable();
    send('pool', `可用 ${alive.length} 个 (家宽 ${alive.filter(p=>p.kind==='家宽').length} / 机房 ${alive.filter(p=>p.kind==='机房').length})`);
  } catch (e) {
    send('status', '出错: ' + e.message);
  }
}

function sendPoolTable() {
  const rows = pool.filter((p) => p.latency).map((p) => {
    let owner = '';
    for (const [k, v] of procAssign) if (v === p) owner = k;
    for (const k in manualAssign) if (manualAssign[k] === p) owner = k;
    return { name: p.name, delay: p.latency, owner, route: owner ? (routeOverrides[owner] === 'DIRECT' ? '国内直连' : '全局分配') : '' };
  });
  send('pool-table', rows);
}
let lastRegion = '';
function pickFromPool(mode) {
  let free = pool.filter((p) => p.state === 'free' && p.latency && !p.name.includes('openvpn'));
  if (mode === '只用家宽') free = free.filter((p) => p.kind === '家宽');
  else if (mode === '只用机房') free = free.filter((p) => p.kind === '机房');
  else if (mode !== '全部') free = free.filter((p) => p.kind !== '未知');
  if (mode === '家宽优先' || !mode) {
    const res = free.filter((p) => p.kind === '家宽');
    if (res.length) free = res;
  }
  // 地区轮换: 优先选与上次不同地区的节点, 避免窗口IP集中
  let item = free.find((p) => p.region !== lastRegion) || free[0] || null;
  if (item) { item.state = 'used'; lastRegion = item.region; }
  return item;
}

async function openWindow(mode) {
  const item = pickFromPool(mode || '家宽优先');
  if (!item) {
    send('status', '池子里没有能用的空闲IP了');
    return;
  }
  winCount += 1;
  const no = winCount;
  const partition = `persist:win${no}-${item.port}`;
  await session.fromPartition(partition).setProxy({
    proxyRules: `socks5://127.0.0.1:${item.port}`,
  });
  const win = new BrowserWindow({
    width: 1100, height: 800,
    title: `窗口${no} - ${item.name}`,
    webPreferences: { nodeIntegration: true, contextIsolation: false, webviewTag: true },
  });
  win.loadFile('window.html', { query: { partition, node: item.name } });
  win.on('closed', () => {
    item.state = 'free';   // 窗口关了, IP回滚池子
    send('window-closed', { no });
    send('status', `窗口${no} 已关闭, IP(${item.label || item.name})已释放回池子`);
  });
  send('window-opened', { no, node: item.name, kind: item.kind, delay: item.latency });
  const free = pool.filter((p) => p.state === 'free' && p.latency).length;
  send('status', `窗口${no} 已打开, IP=${item.name} 延迟${item.latency}ms; 池子还剩 ${free} 个可用`);
}

let globalOn = false;
let routeOverrides = {};
let manualAssign = {};  // exe -> item
function pickWindow() {
  send('status', '拖到目标窗口上松开鼠标...');
  const { exec: exec2 } = require('child_process');
  const waitPs = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public class M { [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int k); }
"@
while (([M]::GetAsyncKeyState(1) -band 0x8000) -ne 0) { Start-Sleep -Milliseconds 50 }
Write-Output "released"
`;
  const waitFile = path.join(app.getPath('userData'), 'wait-release.ps1');
  fs.writeFileSync(waitFile, waitPs);
  exec2(`powershell -NoProfile -ExecutionPolicy Bypass -File "${waitFile}"`,
    { windowsHide: true }, () => doPick());
}
function doPick() {
  const pt = screen.getCursorScreenPoint();
  const ps = `
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text;
public class W {
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint f);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public struct POINT { public int X; public int Y; }
}
"@
$p = New-Object W+POINT; $p.X = ${pt.x}; $p.Y = ${pt.y}
$h = [W]::GetAncestor([W]::WindowFromPoint($p), 2)
$pid2 = 0; [W]::GetWindowThreadProcessId($h, [ref]$pid2) | Out-Null
$sb = New-Object System.Text.StringBuilder 512
[W]::GetWindowText($h, $sb, 512) | Out-Null
$proc = Get-Process -Id $pid2 -ErrorAction SilentlyContinue
Write-Output ($proc.ProcessName + ".exe|" + $pid2 + "|" + $sb.ToString())
`;
  const { exec } = require('child_process');
  const pickFile = path.join(app.getPath('userData'), 'pick-window.ps1');
  fs.writeFileSync(pickFile, ps);
  exec(`powershell -NoProfile -ExecutionPolicy Bypass -File "${pickFile}"`,
    { windowsHide: true }, (err, stdout, stderr) => {
      if (err) send('status', '抓窗口出错: ' + String(stderr || err.message).slice(0, 150));
      const out = (stdout || '').trim().split('\n').pop() || '';
      const [exe, pid, title] = out.split('|');
      if (!exe || exe === '.exe') { send('status', '没抓到窗口, 把鼠标移到目标窗口上再松开'); return; }
      if (exe.toLowerCase() === path.basename(process.execPath).toLowerCase()) { send('status', '拖到的是本软件自己, 没分配。按住按钮拖到目标软件窗口上再松开'); return; }
      if (manualAssign[exe] || procAssign.has(exe)) { send('status', exe + ' 已经分配过了, 先在表格里断开再重新拖'); return; }
      const item = pickFromPool('家宽优先');
      if (!item) { send('status', '池子里没有能用的空闲IP'); return; }
      manualAssign[exe] = item;
      routeOverrides[exe] = item.name;
      if (!globalOn) toggleGlobal('家宽优先', '全局分配');
      send('window-opened', { no: exe, node: item.label || item.name, kind: item.kind, delay: item.latency });
      send('status', `已抓到窗口「${title || exe}」(${exe}), 分配IP: ${item.label || item.name}`);
      if (globalOn) { writeGlobalCfg(); reloadCore(); }
    });
}
function disconnect(name) {
  const item = manualAssign[name] || procAssign.get(name);
  if (item) item.state = 'free';
  delete manualAssign[name];
  procAssign.delete(name);
  delete routeOverrides[name];
  send('window-closed', { no: name });
  send('status', name + ' 已手动断开, IP释放回池子');
  if (globalOn) { writeGlobalCfg(); reloadCore(); }
}  // 进程名 -> 'DIRECT' 或节点名
function setRoute(name, route) {
  const exe = name.endsWith('.exe') ? name : null;
  if (!exe) { send('status', '窗口类行不能单独设路由, 软件进程行可以'); return; }
  if (route === '国内直连') routeOverrides[exe] = 'DIRECT';
  else {
    const item = manualAssign[exe] || procAssign.get(exe);
    if (item) routeOverrides[exe] = item.name; else delete routeOverrides[exe];
  }
  send('status', `${exe} 已设为${route}, 重载配置中...`);
  if (globalOn) { writeGlobalCfg(); reloadCore(); }
}
let currentRoute = '全局分配';
function find360() {
  const fs2 = require('fs');
  const candidates = [
    'C:\\Program Files (x86)\\360\\360se6\\Application\\360se.exe',
    'C:\\Program Files\\360\\360se6\\Application\\360se.exe',
    'C:\\Program Files (x86)\\360\\360Chrome\\Chrome\\Application\\360chrome.exe',
    'C:\\Program Files\\360\\360Chrome\\Chrome\\Application\\360chrome.exe',
    process.env.LOCALAPPDATA + '\\360Chrome\\Chrome\\Application\\360chrome.exe',
    process.env.LOCALAPPDATA + '\\360se6\\Application\\360se.exe',
  ];
  return candidates.find((c) => fs2.existsSync(c)) || null;
}
function findChrome() {
  const fs2 = require('fs');
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe',
  ];
  return candidates.find((c) => fs2.existsSync(c)) || null;
}
let extWindows = [];  // {label, profile, item}
function watchExtWindows() {
  const { exec } = require('child_process');
  setInterval(() => {
    if (!extWindows.length) return;
    exec('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine"',
      { windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
        if (err) return;
        extWindows = extWindows.filter((w) => {
          if (stdout.includes(w.profile)) return true;
          w.item.state = 'free';
          send('window-closed', { no: w.label });
          send('status', `${w.label} 已关闭, IP(${w.item.label || w.item.name})释放回池子`);
          return false;
        });
      });
  }, 4000);
}
function openChrome(mode) {
  if (!globalOn) { send('status', '先添加订阅并测速, 全局开启后才能开谷歌窗口(每窗口端口在全局配置里)'); return; }
  const exe = findChrome();
  if (!exe) { send('status', '没找到谷歌浏览器, 请确认已安装'); return; }
  const item = pickFromPool(mode || '家宽优先');
  if (!item) { send('status', '池子里没有能用的空闲IP, 等延迟测试完成'); return; }
  winCount += 1;
  const no = winCount;
  const profile = path.join(app.getPath('userData'), 'chrome-profiles', 'win' + no + '-' + item.port);
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(exe, [
    '--user-data-dir=' + profile,
    '--proxy-server=socks5://127.0.0.1:' + item.port,
    '--no-first-run', '--no-default-browser-check', 'https://ip138.com',
  ], { detached: true, windowsHide: false });
  child.unref();
  extWindows.push({ label: '谷歌窗口' + no, profile, item });
  send('window-opened', { no: '谷歌窗口' + no, node: item.label || item.name, kind: item.kind, delay: item.latency });
  send('status', `谷歌窗口${no} 已打开, 分配IP: ${item.label || item.name}`);
}
function open360(mode) {
  const exe = find360();
  if (!exe) { send('status', '没找到360浏览器, 请确认已安装'); return; }
  const item = pickFromPool(mode || '家宽优先');
  if (!item) { send('status', '池子里没有能用的空闲IP, 等延迟测试完成'); return; }
  winCount += 1;
  const no = winCount;
  const profile = path.join(app.getPath('userData'), '360-profiles', 'win' + no + '-' + item.port);
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(exe, [
    '--user-data-dir=' + profile,
    '--proxy-server=socks5://127.0.0.1:' + item.port,
    '--no-first-run', 'https://ip138.com',
  ], { detached: true, windowsHide: false });
  child.unref();
  extWindows.push({ label: '360窗口' + no, profile, item });
  send('window-opened', { no: '360窗口' + no, node: item.name, kind: item.kind, delay: item.latency });
  send('status', `360窗口${no} 已打开, 分配IP: ${item.label || item.name}`);
}
let knownProcs = new Set();
let procAssign = new Map();  // exe名 -> pool item
function startProcessWatcher() {
  const { exec } = require('child_process');
  setInterval(() => {
    exec('tasklist /fo csv /nh', { windowsHide: true }, (err, stdout) => {
      if (err || !globalOn) return;
      const names = new Set();
      for (const line of stdout.split('\n')) {
        const m = line.match(/^"([^"]+\.exe)"/i);
        if (m) names.add(m[1]);
      }
      if (knownProcs.size === 0) {
        knownProcs = names;
        for (const name of names) {
          if (/^(chrome|360chrome|360se|msedge|firefox|BitBrowser|MuMu|QQ|WeChat|Telegram)\.exe$/i.test(name) && !procAssign.has(name)) {
            const item = pickFromPool('家宽优先');
            if (item) { procAssign.set(name, item); applyProcRule(name, item);
              send('window-opened', { no: name, node: item.label || item.name, kind: item.kind, delay: item.latency });
              send('status', `已打开软件 ${name} 分配IP: ${item.label || item.name}`); }
          }
        }
        return;
      }
      const selfExe = path.basename(process.execPath).toLowerCase();
      for (const name of names) {
        if (name.toLowerCase() === selfExe) continue;
        if (/^(dllhost|svchost|conhost|RuntimeBroker|ApplicationFrameHost|SearchHost|StartMenuExperienceHost|SystemSettings|explorer|csrss|winlogon|dwm|fontdrvhost|sihost|taskhostw|ctfmon|smartscreen|SecurityHealthService|MsMpEng|WmiPrvSE|spoolsv|SearchIndexer|audiodg|lsass|services|wininit|Registry|Memory Compression)\.exe$/i.test(name)) continue;
        const group = name.replace(/(NxDevice|NxSVC|Helper|Service|Update|Tray|Launcher|Render|GPU|Utility|Broker|Host|Agent|Daemon|Worker|Child|Sub|Main|Core|Engine|Plugin|Extension|Monitor|Guard|Watch|Daemon)\.exe$/i, '');
        if (!knownProcs.has(name) && ![...procAssign.keys()].some((k) => k.startsWith(group))) {
          const item = pickFromPool('家宽优先');
          if (item) {
            procAssign.set(name, item);
            applyProcRule(name, item);
            send('window-opened', { no: name, node: item.label || item.name, kind: item.kind, delay: item.latency });
            send('status', `新软件 ${name} 已分配IP: ${item.label || item.name}`);
          }
        }
      }
      for (const [name, item] of [...procAssign]) {
        if (!names.has(name)) {
          item.state = 'free';
          procAssign.delete(name);
          delete manualAssign[name];
          delete routeOverrides[name]; writeGlobalCfg(); reloadCore();
          send('window-closed', { no: name });
          send('status', `${name} 已关闭, IP(${item.label || item.name})释放回池子`);
        }
      }
      knownProcs = names;
    });
  }, 3000);
}

let globalMode = '家宽优先';
function writeGlobalCfg(mode) {
  globalMode = mode || globalMode;
  const alive = pool.filter((p) => p.latency && p.kind !== '未知');
  const res = alive.filter((p) => p.kind === '家宽');
  const dc = alive.filter((p) => p.kind === '机房');
  let chosen;
  if (globalMode === '只用家宽') chosen = res;
  else if (globalMode === '只用机房') chosen = dc;
  else if (globalMode === '全部') chosen = alive;
  else chosen = res.length ? res : dc;
  if (!chosen.length && alive.length) { chosen = alive; send('status', '所选类型没有可用节点(机场节点全按机房算), 已改用全部可用节点'); }
  const group = 'proxy-groups:\n  - name: POOL\n    type: load-balance\n    strategy: round-robin\n' +
    '    url: http://www.gstatic.com/generate_204\n    interval: 60\n    proxies:\n' +
    chosen.map((p) => `      - "${p.name}"`).join('\n') + '\n';
  const cfg = 'mixed-port: 7890\nallow-lan: false\nmode: rule\nlog-level: warning\nipv6: false\n' +
    'external-controller: 127.0.0.1:19090\n' +
    'tun:\n  enable: true\n  stack: mixed\n  auto-route: true\n  auto-detect-interface: true\n  dns-hijack: [any:53]\n' +
    'dns:\n  enable: true\n  enhanced-mode: fake-ip\n  fake-ip-range: 198.18.0.1/16\n  nameserver: [223.5.5.5, 8.8.8.8]\n' +
    'listeners:\n' + alive.map((p) =>
      `  - name: in-${p.port}\n    type: mixed\n    port: ${p.port}\n    listen: 127.0.0.1\n    proxy: "${p.name}"`).join('\n') + '\n' +
    'proxies:\n' + proxiesBlock + group +
    'rules:\n' +
    Object.entries(routeOverrides).map(([exe, target]) => '  - ' + JSON.stringify(`PROCESS-NAME,${exe},${target}`) + '\n').join('') +
    (currentRoute === '国内直连' ? '  - GEOIP,CN,DIRECT\n  - MATCH,POOL\n' : '  - MATCH,POOL\n');
  fs.writeFileSync(configPath(), cfg);
  return chosen;
}
function reloadCore() {
  const data = JSON.stringify({ path: configPath() });
  const req = http.request({ host: '127.0.0.1', port: 19090, path: '/configs?force=true', method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let d = ''; res.on('data', (c) => d += c);
      res.on('end', () => { if (res.statusCode >= 300) send('status', '配置热重载失败(' + res.statusCode + '): ' + d.slice(0, 160)); });
    });
  req.on('error', (e) => send('status', '配置热重载失败, 内核没响应: ' + e.message));
  req.end(data);
}
function applyProcRule(name, item) {
  routeOverrides[name] = item.name;
  writeGlobalCfg();
  reloadCore();
}
function toggleGlobal(mode, route) {
  if (route) currentRoute = route;
  const alive = pool.filter((p) => p.latency && p.kind !== '未知');
  if (!alive.length) { send('status', '等延迟测试完成再开全局模式'); return; }
  if (!globalOn) {
    const chosen = writeGlobalCfg(mode);
    if (!isAdmin()) { send('status', '全局模式没生效: 不是管理员运行。关掉软件, 右键图标选「以管理员身份运行」'); return; }
    if (core) core.kill();
    core = spawn(corePath(), ['-d', path.dirname(configPath()), '-f', configPath()], { windowsHide: true });
    core.stderr.on('data', (d) => { const t = d.toString().trim(); if (/error|fail|tun/i.test(t)) send('status', '内核报错: ' + t.slice(0, 200)); });
    core.on('exit', (code) => { if (globalOn) { globalOn = false; send('global-state', false); send('status', '内核已退出 code=' + code + ', 全局没生效'); } });
    globalOn = true;
    knownProcs = new Set();  // 重新识别已打开的软件
    send('global-state', true);
    send('status', `全局模式已开启(${route || '全局分配'}): 游戏/软件新连接自动轮换分配 ${chosen.length} 个IP(需管理员运行)`);
    setTimeout(() => {
      require('https').get('https://api.ipify.org', (res) => {
        let d = ''; res.on('data', (c) => d += c);
        res.on('end', () => send('status', '全局出口IP检测: ' + d.trim() + ' (是国外IP说明全局生效, 是本机IP说明没生效, 检查管理员运行)'));
      }).on('error', () => {});
    }, 3000);
  } else {
    if (core) core.kill();
    globalOn = false;
    send('global-state', false);
    send('status', '全局模式已关闭, 网络恢复正常。窗口模式需重启软件重新测延迟');
  }
}

function isAdmin() {
  try {
    require('child_process').execSync('net session', { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

app.whenReady().then(() => {
  controlWin = new BrowserWindow({
    width: 780, height: 560, title: '单机单IP',
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  controlWin.loadFile('index.html');
  controlWin.webContents.once('did-finish-load', () => {
    if (!isAdmin()) {
      send('pool', '警告: 没用管理员身份运行, 全局分配不会生效! 关掉软件右键以管理员身份运行');
      send('status', '警告: 没用管理员身份运行, 全局分配不会生效! 关掉软件, 右键以管理员身份运行');
    }
    send('status', '粘贴机场订阅链接, 点添加私有订阅拉取');
    startProcessWatcher();
    watchExtWindows();
    setInterval(sendPoolTable, 3000);
    try { const ex = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'),'extra-subs.json'),'utf8')); if (ex[0]) send('saved-sub', ex[ex.length-1]); } catch {}
  });
  ipcMain.on('open-window', (e, mode) => openWindow(mode));
  ipcMain.on('global-mode', (e, mode, route) => toggleGlobal(mode, route));
  ipcMain.on('open-360', (e, mode) => open360(mode));
  ipcMain.on('open-chrome', (e, mode) => openChrome(mode));
  ipcMain.on('set-route', (e, name, route) => setRoute(name, route));
  ipcMain.on('pick-window', () => pickWindow());
  ipcMain.on('refresh-pool', () => { send('status', '重新拉取IP池...'); initPool('priv'); });
  ipcMain.on('test-pool', () => { send('status', '开始测速...'); testPool(); });
  let refreshTimer = null;
  ipcMain.on('set-interval', (e, minutes) => {
    if (refreshTimer) clearInterval(refreshTimer);
    const m = parseInt(minutes, 10);
    if (m > 0) {
      refreshTimer = setInterval(async () => { send('status', '定时重新拉取测试...'); await initPool('priv'); testPool(); }, m * 60000);
      send('status', `已设置每 ${m} 分钟自动重新拉取测试`);
    } else send('status', '已取消定时重新拉取');
  });
  ipcMain.on('add-sub', (e, url) => {
    const extraFile = path.join(app.getPath('userData'), 'extra-subs.json');
    let extras = [];
    try { extras = JSON.parse(fs.readFileSync(extraFile, 'utf8')); } catch {}
    if (url && !extras.includes(url)) extras.push(url);
    fs.writeFileSync(extraFile, JSON.stringify(extras));
    send('status', '私有订阅已保存到本机, 拉取机场IP中...');
    initPool('priv');
  });
  ipcMain.on('disconnect', (e, name) => disconnect(name));
  ipcMain.on('assign-node', (e, nodeName, owner) => {
    const item = pool.find((p) => p.name === nodeName);
    if (!item || !owner) return;
    for (const [k, v] of [...procAssign]) if (v === item && k !== owner) { procAssign.delete(k); delete routeOverrides[k]; }
    for (const k in manualAssign) if (manualAssign[k] === item && k !== owner) { delete manualAssign[k]; delete routeOverrides[k]; }
    const old = procAssign.get(owner) || manualAssign[owner];
    if (old && old !== item) old.state = 'free';
    item.state = 'used';
    procAssign.set(owner, item); manualAssign[owner] = item;
    routeOverrides[owner] = item.name;
    if (globalOn) { writeGlobalCfg(); reloadCore(); }
    send('status', `${owner} 已手动改为IP: ${item.name}` + (globalOn ? '' : ' (全局未开, 开启后生效)'));
    sendPoolTable();
  });
  ipcMain.on('set-owner-route', (e, owner, route) => {
    if (!owner) return;
    if (route === '国内直连') routeOverrides[owner] = 'DIRECT';
    else { const it = procAssign.get(owner) || manualAssign[owner]; if (it) routeOverrides[owner] = it.name; }
    if (globalOn) { writeGlobalCfg(); reloadCore(); }
    send('status', `${owner} 路由已设为${route}`);
    sendPoolTable();
  });
});
app.on('window-all-closed', () => {
  if (core) core.kill();
  app.quit();
});
