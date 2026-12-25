const { app, BrowserWindow, ipcMain, session, screen, shell } = require('electron');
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
  const cands = app.isPackaged
    ? [path.join(process.resourcesPath, 'mihomo.exe'),
       path.join(path.dirname(process.execPath), 'resources', 'mihomo.exe'),
       path.join(path.dirname(process.execPath), 'mihomo.exe')]
    : [path.join(__dirname, 'mihomo.exe')];
  for (const p of cands) { try { if (fs.existsSync(p)) return p; } catch {} }
  return cands[0];
}
function spawnCore() {
  const p = corePath();
  if (!fs.existsSync(p)) throw new Error('内核 mihomo.exe 不在: ' + p + ' (可能被杀毒软件删了, 请把整个 AirportIP 文件夹加白名单后重新解压)');
  const c = spawn(p, ['-d', path.dirname(configPath()), '-f', configPath()], { windowsHide: true });
  c.on('error', (e) => { send('status', '内核启动失败: ' + e.message); if (globalOn) { globalOn = false; send('global-state', false); } });
  return c;
}
function configPath() {
  return path.join(app.getPath('userData'), 'config.yaml');
}
const statusLog = [];
function send(channel, msg) {
  if (channel === 'status') {
    statusLog.push(new Date().toISOString() + ' ' + String(msg).replace(/https?:\/\/\S+/g, '[链接已剔除]'));
    if (statusLog.length > 500) statusLog.shift();
  }
  if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send(channel, msg);
}
function focusControl() {
  if (controlWin && !controlWin.isDestroyed()) {
    if (controlWin.isMinimized()) controlWin.restore();
    controlWin.show(); controlWin.focus();
  }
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
    mumuAssign.clear();
    for (const w of extWindows) { w.item = null; w.route = '国内直连'; }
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
    core = spawnCore();
    await new Promise((r) => setTimeout(r, 2000));
    send('status', `拉取完成: 共 ${pool.length} 个IP。点「开始测速」手动测延迟`);
    return { ok: true, message: `拉取完成: 共 ${pool.length} 个IP` };
  } catch (e) {
    send('status', '出错: ' + e.message);
    return { ok: false, message: '拉取失败: ' + e.message };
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
    send('status', `延迟测试完成: ${total} 个IP里 ${alive.length} 个能用。` + (globalOn ? '分配保持开启, 热重载新池子' : '点「启动分配」手动开启'));
    if (globalOn) { writeGlobalCfg(); reloadCore(); }
    sendPoolTable();
    send('pool', `可用 ${alive.length} 个 (家宽 ${alive.filter(p=>p.kind==='家宽').length} / 机房 ${alive.filter(p=>p.kind==='机房').length})`);
    return { ok: alive.length > 0, message: `测速完成: ${total} 个IP里 ${alive.length} 个能用` };
  } catch (e) {
    send('status', '出错: ' + e.message);
    return { ok: false, message: '测速失败: ' + e.message };
  }
}

let ownerPid = {};  // ownerKey -> pid
let ownerTitle = {};  // ownerKey -> 窗口标题
let mumuAssign = new Map();  // 实例序号 -> {item, pid, adbPort, route}
function ownerOf(p) {
  for (const w of extWindows) if (w.item === p) return { key: w.key, label: w.label, pid: '', route: w.route || '分配IP' };
  for (const [idx, v] of mumuAssign) if (v.item === p) return { key: 'MuMu#' + idx, label: 'MuMu实例' + idx, pid: v.pid || '', route: v.route || '分配IP' };
  for (const [k, v] of procAssign) if (v === p) return { key: k, label: ownerTitle[k] ? ownerTitle[k] + ' (' + k + ')' : k, pid: ownerPid[k] || '', route: routeOverrides[k] === 'DIRECT' ? '国内直连' : '分配IP' };
  for (const k in manualAssign) if (manualAssign[k] === p) return { key: k, label: ownerTitle[k] ? ownerTitle[k] + ' (' + k + ')' : k, pid: ownerPid[k] || '', route: routeOverrides[k] === 'DIRECT' ? '国内直连' : '分配IP' };
  return null;
}
function sendPoolTable() {
  const rows = pool.filter((p) => p.latency).map((p) => {
    const o = ownerOf(p);
    return { name: p.name, delay: p.latency, owner: o ? o.label : '', ownerKey: o ? o.key : '', pid: o ? o.pid : '', route: o ? o.route : '' };
  });
  rows.sort((a, b) => (b.owner ? 1 : 0) - (a.owner ? 1 : 0) || a.delay - b.delay);
  const owners = [];
  for (const w of extWindows) owners.push({ key: w.key, label: w.label, pid: '' });
  for (const [idx, v] of mumuAssign) owners.push({ key: 'MuMu#' + idx, label: 'MuMu实例' + idx, pid: v.pid || '' });
  for (const k of new Set([...procAssign.keys(), ...Object.keys(manualAssign)])) owners.push({ key: k, label: ownerTitle[k] ? ownerTitle[k] + ' (' + k + ')' : k, pid: ownerPid[k] || '' });
  send('pool-table', { rows, owners });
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
  // 随机分配: 不按延迟顺序拿, 要低延迟的在表格里手动切换
  let item = free.length ? free[Math.floor(Math.random() * free.length)] : null;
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
// ---- MuMu 每实例一个IP: 句柄/PID识别实例, ADB把代理写进实例内部 ----
let adbPathCache = null;
function findAdb(cb) {
  if (adbPathCache) return cb(adbPathCache);
  const { exec } = require('child_process');
  const ps = "Get-Process MuMuNxDevice -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path";
  exec(`powershell -NoProfile -Command "${ps}"`, { windowsHide: true }, (err, stdout) => {
    const procPath = (stdout || '').trim().split('\n').pop().trim();
    const candidates = [];
    if (procPath) {
      const dir = path.dirname(procPath);
      candidates.push(path.join(dir, 'adb.exe'), path.join(dir, '..', 'shell', 'adb.exe'), path.join(dir, '..', 'adb.exe'));
    }
    candidates.push(
      'C:\\Program Files\\Netease\\MuMuPlayer-12.0\\shell\\adb.exe',
      'C:\\Program Files\\Netease\\MuMuPlayerGlobal-12.0\\shell\\adb.exe',
      'D:\\Program Files\\Netease\\MuMuPlayer-12.0\\shell\\adb.exe');
    adbPathCache = candidates.find((c) => fs.existsSync(c)) || null;
    cb(adbPathCache);
  });
}
function adbCmd(args, cb) {
  findAdb((adb) => {
    if (!adb) return cb(new Error('没找到MuMu自带的adb.exe'));
    require('child_process').execFile(adb, args, { windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => cb(err, (stdout || '') + (stderr || '')));
  });
}
function setMuMuProxy(idx, item, cb) {
  const entry = mumuAssign.get(idx);
  const adbPort = entry ? entry.adbPort : 16384 + idx * 32;
  const value = item ? `10.0.2.2:${item.port}` : ':0';
  adbCmd(['connect', '127.0.0.1:' + adbPort], () => {
    adbCmd(['-s', '127.0.0.1:' + adbPort, 'shell', 'settings', 'put', 'global', 'http_proxy', value], (err, out) => {
      if (err) { send('status', `MuMu实例${idx} 代理写入失败: ` + String(out || err.message).slice(0, 120)); if (cb) cb(false); return; }
      adbCmd(['-s', '127.0.0.1:' + adbPort, 'shell', 'settings', 'get', 'global', 'http_proxy'], (e2, out2) => {
        const got = (out2 || '').trim().split('\n').pop().trim();
        send('status', item ? `MuMu实例${idx} 已分配IP: ${item.name} (实例内代理 ${got})` : `MuMu实例${idx} 代理已清除`);
        if (cb) cb(got === value);
      });
    });
  });
}
function assignMuMu(idx, pid, item) {
  const old = mumuAssign.get(idx);
  if (old && old.item && old.item !== item) old.item.state = 'free';
  item.state = 'used';
  mumuAssign.set(idx, { item, pid: pid || (old && old.pid) || '', adbPort: 16384 + idx * 32, route: '分配IP' });
  setMuMuProxy(idx, item);
  sendPoolTable();
}
let mumuScanning = false;
function scanMuMu() {
  if (!globalOn || mumuScanning) return;
  if (!pool.some((p) => p.latency && p.state === 'free')) return;
  mumuScanning = true;
  const { exec } = require('child_process');
  const ps = "Get-Process MuMuNxDevice -ErrorAction SilentlyContinue | Sort-Object StartTime | ForEach-Object { $_.Id }";
  exec(`powershell -NoProfile -Command "${ps}"`, { windowsHide: true }, (err, stdout) => {
    const pids = (stdout || '').trim().split('\n').map((s) => s.trim()).filter(Boolean);
    if (!pids.length) { mumuScanning = false; return; }
    // 逐个探测ADB端口, 哪个端口通就是哪个实例在运行
    let idx = 0; let verified = 0;
    const probe = () => {
      if (idx > 7) { mumuScanning = false; sendPoolTable(); return; }
      const cur = idx; idx += 1;
      const port = 16384 + cur * 32;
      adbCmd(['connect', '127.0.0.1:' + port], (e, out) => {
        const ok = /connected to/i.test(out || '') && !/cannot|failed|refused/i.test(out || '');
        if (!ok) { probe(); return; }
        adbCmd(['-s', '127.0.0.1:' + port, 'shell', 'echo', 'ok'], (e2, out2) => {
          if (/ok/.test(out2 || '')) {
            const pid = pids[verified] || '';
            verified += 1;
            if (!mumuAssign.has(cur)) {
              const item = pickFromPool('全部');
              if (item) assignMuMu(cur, pid, item);
            } else if (pid) mumuAssign.get(cur).pid = pid;
          }
          probe();
        });
      });
    };
    probe();
  });
}
function pickWindow() {
  send('status', '点选模式: 现在去点一下目标窗口...');
  const { exec: exec2 } = require('child_process');
  const waitPs = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public class M { [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int k); }
"@
while (([M]::GetAsyncKeyState(1) -band 0x8000) -ne 0) { Start-Sleep -Milliseconds 50 }
while (([M]::GetAsyncKeyState(1) -band 0x8000) -eq 0) { Start-Sleep -Milliseconds 50 }
while (([M]::GetAsyncKeyState(1) -band 0x8000) -ne 0) { Start-Sleep -Milliseconds 50 }
Write-Output "clicked"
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
$h0 = [W]::WindowFromPoint($p)
$h = [W]::GetAncestor($h0, 2)
$pid2 = 0; [W]::GetWindowThreadProcessId($h0, [ref]$pid2) | Out-Null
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
      if (!exe || exe === '.exe') { send('status', '没抓到窗口, 再点一次按钮然后点目标窗口'); return; }
      if (exe.toLowerCase() === path.basename(process.execPath).toLowerCase()) { send('status', '点到的是本软件自己, 没分配。点按钮后去点目标软件窗口'); return; }
      const item = pickFromPool('全部');
      if (!item) { send('status', '池子里没有能用的空闲IP, 先测速'); return; }
      if (!globalOn) { item.state = 'free'; send('status', '先点「启动分配」, 再点选窗口'); return; }
      if (/MuMu/i.test(exe)) {
        // 句柄拿到PID, 对上是哪个MuMu实例; 对不上就分给还没分配的实例
        let idx = -1;
        const tm = (title || '').match(/(\d+)\s*$/); if (tm) idx = parseInt(tm[1], 10);
        if (idx < 0 || idx > 7) { idx = -1; for (const [i, v] of mumuAssign) if (String(v.pid) === String(pid)) idx = i; }
        if (idx < 0) { for (let i = 0; i < 8; i++) if (!mumuAssign.has(i)) { idx = i; break; } }
        if (idx < 0) { item.state = 'free'; send('status', 'MuMu实例都已分配, 在表格里手动切换或断开'); return; }
        assignMuMu(idx, pid, item);
        send('status', `已抓到MuMu窗口「${title || exe}」进程ID ${pid}, 分配给实例${idx}: ${item.name}`);
        return;
      }
      const oldItem = manualAssign[exe] || procAssign.get(exe);
      if (oldItem && oldItem !== item) oldItem.state = 'free';
      manualAssign[exe] = item;
      procAssign.set(exe, item);
      ownerPid[exe] = pid;
      if (title) ownerTitle[exe] = title;
      routeOverrides[exe] = item.name;
      send('window-opened', { no: exe, node: item.label || item.name, kind: item.kind, delay: item.latency });
      send('status', `已抓到窗口「${title || exe}」(${exe} 进程ID ${pid}), 分配IP: ${item.label || item.name}`);
      if (globalOn) { writeGlobalCfg(); reloadCore(); }
      sendPoolTable();
    });
}
function disconnect(name) {
  if (name.startsWith('Win#')) {
    const w = extWindows.find((x) => x.key === name);
    if (w) {
      if (w.item) w.item.state = 'free';
      w.item = null; w.route = '国内直连';
      const done = () => send('status', `${w.label} 已断开, IP释放回池子, 窗口改为国内直连`);
      if (globalOn) { writeGlobalCfg(); reloadCore().then(async (ok) => { if (ok) await closeConnections((m) => m.inboundName === 'in-win' + w.slot || Number(m.inboundPort) === w.port); done(); }); }
      else done();
    }
    sendPoolTable();
    return;
  }
  if (name.startsWith('MuMu#')) {
    const idx = parseInt(name.slice(5), 10);
    const entry = mumuAssign.get(idx);
    if (entry && entry.item) entry.item.state = 'free';
    mumuAssign.delete(idx);
    setMuMuProxy(idx, null);
    send('status', `MuMu实例${idx} 已断开, IP释放回池子, 实例内代理已清除`);
    sendPoolTable();
    return;
  }
  const item = manualAssign[name] || procAssign.get(name);
  if (item) item.state = 'free';
  delete manualAssign[name];
  procAssign.delete(name);
  delete routeOverrides[name];
  delete ownerPid[name];
  send('window-closed', { no: name });
  if (globalOn) {
    writeGlobalCfg();
    reloadCore().then(async (ok) => {
      if (ok) await closeConnections((m) => String(m.process || '').toLowerCase() === name.toLowerCase());
      send('status', name + ' 已手动断开, IP释放回池子' + (ok ? ', 已有连接已断开' : ' (热重载失败, 旧连接可能还在)'));
    });
  } else send('status', name + ' 已手动断开, IP释放回池子');
  sendPoolTable();
}  // 进程名 -> 'DIRECT' 或节点名
function setRoute(name, route) {
  if (name.startsWith('Win#') || name.startsWith('MuMu#')) { setOwnerRoute(name, route); return; }
  const exe = name.endsWith('.exe') ? name : null;
  if (!exe) { send('status', '窗口类行不能单独设路由, 软件进程行可以'); return; }
  if (route === '国内直连') routeOverrides[exe] = 'DIRECT';
  else {
    const item = manualAssign[exe] || procAssign.get(exe);
    if (item) routeOverrides[exe] = item.name; else delete routeOverrides[exe];
  }
  if (!globalOn) { send('status', `${exe} 已设为${route} (分配未启动, 启动后生效)`); return; }
  send('status', `${exe} 已设为${route}, 重载配置中...`);
  writeGlobalCfg();
  reloadCore().then(async (ok) => {
    if (ok) await closeConnections((m) => String(m.process || '').toLowerCase() === exe.toLowerCase());
    send('status', ok ? `${exe} 路由已生效: ${route}, 已有连接已断开, 刷新页面走新路由` : `${exe} 路由热重载失败, 没生效, 看上一条报错`);
    sendPoolTable();
  });
}
let currentRoute = '分配IP';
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
let extWindows = [];  // 独立窗口 {key:'Win#槽位', slot, label, profile, port, item, route}
function watchExtWindows() {
  const { exec } = require('child_process');
  setInterval(() => {
    if (!extWindows.length) return;
    exec('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine"',
      { windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
        if (err) return;
        let changed = false;
        extWindows = extWindows.filter((w) => {
          if (stdout.includes(w.profile)) return true;
          if (w.item) w.item.state = 'free';
          changed = true;
          send('window-closed', { no: w.label });
          send('status', `${w.label} 已关闭, IP释放回池子, 槽位${w.slot}回收(登录态保留)`);
          return false;
        });
        if (changed) { if (globalOn) { writeGlobalCfg(); reloadCore(); } sendPoolTable(); }
      });
  }, 4000);
}
const WIN_PORT_BASE = 31000;
async function openIndependentWindow() {
  if (!globalOn) {
    focusControl();
    send('status', '分配还没启动, 独立窗口没开。先拉取节点、测速、点「启动分配」, 再双击桌面快捷方式');
    return { ok: false, message: '分配还没启动, 独立窗口没开' };
  }
  const exe = findChrome();
  if (!exe) { focusControl(); send('status', '没找到谷歌浏览器, 请确认已安装'); return { ok: false, message: '没找到谷歌浏览器' }; }
  const item = pickFromPool('全部');
  if (!item) { focusControl(); send('status', '池子里没有能用的空闲IP, 先测速或关掉几个窗口'); return { ok: false, message: '池子里没有能用的空闲IP' }; }
  let slot = 1;
  while (extWindows.some((w) => w.slot === slot)) slot += 1;
  const profile = path.join(app.getPath('userData'), 'chrome-profiles', 'slot' + slot);
  fs.mkdirSync(profile, { recursive: true });
  const w = { key: 'Win#' + slot, slot, label: '独立窗口' + slot, profile, port: WIN_PORT_BASE + slot, item, route: '分配IP' };
  extWindows.push(w);  // 先占槽位, 防连点双击抢同一个槽
  writeGlobalCfg();
  const ok = await reloadCore();
  if (!ok) {
    extWindows = extWindows.filter((x) => x !== w);
    item.state = 'free';
    focusControl();
    send('status', '独立窗口没开: 内核热重载失败, 端口没绑上, 看上一条报错');
    sendPoolTable();
    return { ok: false, message: '独立窗口没开: 内核热重载失败' };
  }
  const child = spawn(exe, [
    '--user-data-dir=' + profile,
    '--proxy-server=socks5://127.0.0.1:' + w.port,
    '--no-first-run', '--no-default-browser-check', 'https://ip138.com',
  ], { detached: true, windowsHide: false });
  child.unref();
  send('window-opened', { no: w.label, node: item.label || item.name, kind: item.kind, delay: item.latency });
  send('status', `${w.label} 已打开, 分配IP: ${item.name} (专属端口 ${w.port}, 窗口内标签共用)`);
  sendPoolTable();
  return { ok: true, message: `${w.label} 已打开, 节点 ${item.name}, 端口 ${w.port}` };
}
function exePath() {
  return process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
}
function createShortcut() {
  return new Promise((resolve) => {
  const { execFile } = require('child_process');
  const desktop = app.getPath('desktop');
  const lnk = path.join(desktop, '独立窗口.lnk');
  const target = exePath();
  const chrome = findChrome();
  const icon = chrome || target;
  const esc = (t) => String(t).replace(/'/g, "''");
  const ps = [
    "$s = (New-Object -ComObject WScript.Shell).CreateShortcut('" + esc(lnk) + "')",
    "$s.TargetPath = '" + esc(target) + "'",
    "$s.Arguments = '--open-window'",
    "$s.WorkingDirectory = '" + esc(path.dirname(target)) + "'",
    "$s.IconLocation = '" + esc(icon) + ",0'",
    "$s.Description = '双击打开一个独立IP的Chrome窗口'",
    "$s.Save()",
    // 置管理员运行标志, 让快捷方式和已提权的AirportIP同权限, 单实例转发才通
    "$b = [IO.File]::ReadAllBytes('" + esc(lnk) + "'); $b[0x15] = $b[0x15] -bor 0x20; [IO.File]::WriteAllBytes('" + esc(lnk) + "', $b)",
    "Write-Output 'ok'",
  ].join('; ');
  execFile('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true }, (err, stdout, stderr) => {
    if (err || !/ok/.test(stdout || '')) {
      const msg = '桌面快捷方式生成失败: ' + String(stderr || (err && err.message) || stdout).slice(0, 160);
      send('status', msg);
      resolve({ ok: false, message: msg });
      return;
    }
    send('status', '桌面快捷方式「独立窗口」已生成。启动分配后双击它, 每双击一次开一个不同IP的Chrome窗口');
    resolve({ ok: true, message: '桌面快捷方式「独立窗口」已生成' });
  });
  });
}
function exportLog() {
  const lines = [];
  lines.push('AirportIP v10.2 自检日志 ' + new Date().toLocaleString('zh-CN'));
  lines.push('分配状态: ' + (globalOn ? '已启动' : '未启动') + '  管理员: ' + (isAdmin() ? '是' : '否'));
  lines.push('池子: 共 ' + pool.length + ' 个, 可用 ' + pool.filter((p) => p.latency).length + ' 个, 已占用 ' + pool.filter((p) => p.state === 'used').length + ' 个');
  lines.push('');
  lines.push('== 分配表 ==');
  for (const w of extWindows) lines.push(`${w.label} 端口${w.port} 节点=${w.item ? w.item.name : '无'} 路由=${w.route}`);
  for (const [idx, v] of mumuAssign) lines.push(`MuMu实例${idx} PID=${v.pid || ''} 节点=${v.item ? v.item.name : '无'} 路由=${v.route || '分配IP'}`);
  for (const [k, v] of procAssign) lines.push(`${ownerTitle[k] || ''} (${k}) PID=${ownerPid[k] || ''} 节点=${v.name} 路由=${routeOverrides[k] === 'DIRECT' ? '国内直连' : '分配IP'}`);
  lines.push('');
  lines.push('== 内核配置摘要(不含节点凭据) ==');
  try {
    const cfg = fs.readFileSync(configPath(), 'utf8');
    let section = '';
    for (const line of cfg.split('\n')) {
      if (/^[a-z-]+:/.test(line)) section = line.split(':')[0];
      if (['listeners', 'rules', 'tun', 'dns'].includes(section)) lines.push(line);
      else if (/^(mixed-port|allow-lan|mode|external-controller|ipv6):/.test(line)) lines.push(line);
    }
  } catch { lines.push('(还没生成配置)'); }
  lines.push('');
  lines.push('== 状态日志 ==');
  lines.push(...statusLog);
  const text = lines.join('\r\n').replace(/https?:\/\/\S+/g, '[链接已剔除]');
  const file = path.join(app.getPath('desktop'), 'AirportIP自检日志.txt');
  try {
    fs.writeFileSync(file, '\ufeff' + text, 'utf8');
    send('status', '自检日志已导出到桌面: AirportIP自检日志.txt (不含订阅链接和节点凭据)');
    shell.showItemInFolder(file);
    return { ok: true, message: '自检日志已导出到桌面' };
  } catch (e) { send('status', '导出日志失败: ' + e.message); return { ok: false, message: '导出日志失败: ' + e.message }; }
}
let knownProcs = new Set();
let procAssign = new Map();  // exe名 -> pool item
function startProcessWatcher() {
  const { exec } = require('child_process');
  setInterval(() => {
    if (!globalOn) return;
    const ps = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { $_.ProcessName + '.exe|' + $_.Id + '|' + $_.MainWindowTitle }";
    exec(`powershell -NoProfile -Command "${ps}"`, { windowsHide: true }, (err, stdout) => {
      if (err || !globalOn) return;
      const wins = [];
      for (const line of (stdout || '').split('\n')) {
        const parts = line.trim().split('|');
        if (parts.length >= 3 && parts[0].endsWith('.exe')) wins.push({ name: parts[0], pid: parts[1], title: parts.slice(2).join('|') });
      }
      const names = new Set(wins.map((w) => w.name));
      scanMuMu();
      const selfExe = path.basename(process.execPath).toLowerCase();
      for (const w of wins) {
        if (w.name.toLowerCase() === selfExe) continue;
        if (/MuMu/i.test(w.name)) continue;
        if (/(webview|zip|powershell|conhost|dllhost|svchost|RuntimeBroker|ApplicationFrameHost|SearchHost|TextInputHost|SystemSettings|explorer|smartscreen|SecurityHealth|MsMpEng|ctfmon|sihost|taskhostw|overlay|nvcontainer)/i.test(w.name)) continue;
        ownerTitle[w.name] = w.title.slice(0, 30);
        if (!procAssign.has(w.name)) {
          const item = pickFromPool('全部');
          if (item) {
            procAssign.set(w.name, item);
            ownerPid[w.name] = w.pid;
            applyProcRule(w.name, item);
            send('status', `窗口「${w.title}」(${w.name} 进程ID ${w.pid}) 随机分配IP: ${item.name}`);
            sendPoolTable();
          }
        } else if (!ownerPid[w.name]) ownerPid[w.name] = w.pid;
      }
      for (const [name, item] of [...procAssign]) {
        if (!names.has(name)) {
          item.state = 'free';
          procAssign.delete(name);
          delete manualAssign[name];
          delete routeOverrides[name]; delete ownerPid[name]; delete ownerTitle[name];
          writeGlobalCfg(); reloadCore();
          send('status', `${name} 已关闭, IP(${item.name})释放回池子`);
          sendPoolTable();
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
      `  - name: in-${p.port}\n    type: mixed\n    port: ${p.port}\n    listen: 127.0.0.1\n    proxy: "${p.name}"`).join('\n') +
    (extWindows.length ? '\n' + extWindows.map((w) =>
      `  - name: in-win${w.slot}\n    type: mixed\n    port: ${w.port}\n    listen: 127.0.0.1\n    proxy: "${w.route === '国内直连' || !w.item ? 'DIRECT' : w.item.name}"`).join('\n') : '') + '\n' +
    'proxies:\n' + proxiesBlock + group +
    'rules:\n' +
    Object.entries(routeOverrides).map(([exe, target]) => '  - ' + JSON.stringify(`PROCESS-NAME,${exe},${target}`) + '\n').join('') +
    '  - MATCH,DIRECT\n';
  fs.writeFileSync(configPath(), cfg);
  return chosen;
}
function reloadCore() {
  return new Promise((resolve) => {
    const data = JSON.stringify({ path: configPath() });
    const req = http.request({ host: '127.0.0.1', port: 19090, path: '/configs?force=true', method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
        let d = ''; res.on('data', (c) => d += c);
        res.on('end', () => {
          if (res.statusCode >= 300) { send('status', '配置热重载失败(' + res.statusCode + '): ' + d.slice(0, 160)); resolve(false); }
          else resolve(true);
        });
      });
    req.setTimeout(8000, () => { req.destroy(); send('status', '配置热重载超时, 内核没响应'); resolve(false); });
    req.on('error', (e) => { send('status', '配置热重载失败, 内核没响应: ' + e.message); resolve(false); });
    req.end(data);
  });
}
function closeConnections(filterFn) {
  return new Promise((resolve) => {
    const req = http.get(API + '/connections', (res) => {
      let d = ''; res.on('data', (c) => d += c);
      res.on('end', async () => {
        let list = [];
        try { list = JSON.parse(d).connections || []; } catch {}
        const targets = list.filter((c) => { try { return filterFn(c.metadata || {}); } catch { return false; } });
        await Promise.all(targets.map((c) => new Promise((r) => {
          const del = http.request({ host: '127.0.0.1', port: 19090, path: '/connections/' + encodeURIComponent(c.id), method: 'DELETE' },
            (res2) => { res2.resume(); res2.on('end', r); });
          del.on('error', r);
          del.end();
        })));
        resolve(targets.length);
      });
    });
    req.setTimeout(5000, () => { req.destroy(); resolve(0); });
    req.on('error', () => resolve(0));
  });
}
function applyProcRule(name, item) {
  routeOverrides[name] = item.name;
  writeGlobalCfg();
  reloadCore();
}
let failoverTimer = null;
function startFailover() {
  if (failoverTimer) return;
  failoverTimer = setInterval(async () => {
    if (!globalOn) return;
    const assigned = [];
    for (const [k, v] of procAssign) {
      if (routeOverrides[k] === 'DIRECT') continue;  // 国内直连的行不碰, 不覆盖用户设置
      assigned.push({ key: k, item: v });
    }
    for (const [idx, v] of mumuAssign) {
      if (v.route === '国内直连') continue;
      assigned.push({ key: 'MuMu#' + idx, item: v.item, idx });
    }
    for (const w of extWindows) {
      if (w.route === '国内直连' || !w.item) continue;
      assigned.push({ key: w.key, item: w.item, win: w });
    }
    for (const a of assigned) {
      if (!a.item) continue;
      const d = await delayOf(a.item);
      if (d) { a.item.latency = d; continue; }
      const next = pickFromPool('全部');
      if (!next) { send('status', a.key + ' 的IP失效了, 池子里没有空闲IP可换'); continue; }
      a.item.latency = null; a.item.state = 'free';
      if (a.win) {
        a.win.item = next;  // 专属端口不变, 只换监听绑定的节点, 窗口不用重开
        writeGlobalCfg();
        const ok = await reloadCore();
        if (ok) await closeConnections((m) => m.inboundName === 'in-win' + a.win.slot || Number(m.inboundPort) === a.win.port);
        send('status', `${a.win.label} 的IP失效, 已无感换成 ${next.name}` + (ok ? '' : ' (热重载失败, 可能没生效)'));
      } else if (a.key.startsWith('MuMu#')) {
        assignMuMu(a.idx, (mumuAssign.get(a.idx) || {}).pid, next);
        send('status', `${a.key} 的IP失效, 已无感换成 ${next.name}`);
      } else {
        procAssign.set(a.key, next); manualAssign[a.key] = next; routeOverrides[a.key] = next.name;
        writeGlobalCfg();
        const ok = await reloadCore();
        if (ok) await closeConnections((m) => String(m.process || '').toLowerCase() === a.key.toLowerCase());
        send('status', `${a.key} 的IP失效, 已无感换成 ${next.name}` + (ok ? '' : ' (热重载失败, 可能没生效)'));
      }
      sendPoolTable();
    }
  }, 30000);
}
function startGlobal(mode) {
  if (globalOn) { send('status', '分配已经在运行, 不用重复启动'); return { ok: true, message: '分配已经在运行' }; }
  const alive = pool.filter((p) => p.latency && p.kind !== '未知');
  if (!alive.length) { send('status', '等延迟测试完成再启动分配'); return { ok: false, message: '没有可用节点, 先拉取并测速' }; }
  writeGlobalCfg(mode || '全部');
  if (!isAdmin()) { send('status', '分配没生效: 不是管理员运行。关掉软件, 右键图标选「以管理员身份运行」'); return { ok: false, message: '不是管理员运行, 分配没生效' }; }
  if (core) core.kill();
  core = spawnCore();
  core.stderr.on('data', (d) => { const t = d.toString().trim(); if (/error|fail|tun/i.test(t)) send('status', '内核报错: ' + t.slice(0, 200)); });
  core.on('exit', (code) => { if (globalOn) { globalOn = false; send('global-state', false); send('status', '内核已退出 code=' + code + ', 分配没生效'); } });
  globalOn = true;
  knownProcs = new Set();  // 重新识别已打开的软件
  send('global-state', true);
  send('status', `分配已启动: 打开窗口随机分配IP, 没分配的软件直连不动`); startFailover();
  return { ok: true, message: '分配已启动' };
}
function stopGlobal() {
  if (!globalOn) { send('status', '分配本来就没启动'); return { ok: true, message: '分配本来就没启动' }; }
  if (core) core.kill();
  globalOn = false;
  send('global-state', false);
  send('status', '分配已停止。普通软件恢复直连; 独立窗口走专属代理端口, 停分配期间会断网(不回落本地IP), 重新启动分配后恢复');
  return { ok: true, message: '分配已停止' };
}
function toggleGlobal(mode, route) {
  if (route) currentRoute = route;
  return globalOn ? stopGlobal() : startGlobal(mode);
}

function setOwnerRoute(owner, route) {
  if (!owner) return;
  if (owner.startsWith('Win#')) {
    const w = extWindows.find((x) => x.key === owner);
    if (!w) return;
    w.route = route;
    if (!globalOn) { send('status', `${w.label} 路由已设为${route} (分配未启动, 启动后生效)`); sendPoolTable(); return; }
    writeGlobalCfg();
    reloadCore().then(async (ok) => {
      if (ok) await closeConnections((m) => m.inboundName === 'in-win' + w.slot || Number(m.inboundPort) === w.port);
      send('status', ok ? `${w.label} 路由已生效: ${route}, 已有连接已断开, 刷新页面走新路由` : `${w.label} 路由热重载失败, 没生效`);
      sendPoolTable();
    });
    return;
  }
  if (owner.startsWith('MuMu#')) {
    const idx = parseInt(owner.slice(5), 10);
    const entry = mumuAssign.get(idx);
    if (entry) { entry.route = route; setMuMuProxy(idx, route === '国内直连' ? null : entry.item); }
    send('status', `MuMu实例${idx} 路由已设为${route}`);
    sendPoolTable();
    return;
  }
  if (route === '国内直连') routeOverrides[owner] = 'DIRECT';
  else { const it = procAssign.get(owner) || manualAssign[owner]; if (it) routeOverrides[owner] = it.name; }
  if (!globalOn) { send('status', `${owner} 路由已设为${route} (分配未启动, 启动后生效)`); sendPoolTable(); return; }
  writeGlobalCfg();
  reloadCore().then(async (ok) => {
    if (ok) await closeConnections((m) => String(m.process || '').toLowerCase() === owner.toLowerCase());
    send('status', ok ? `${owner} 路由已生效: ${route}, 已有连接已断开, 刷新页面走新路由` : `${owner} 路由热重载失败, 没生效`);
    sendPoolTable();
  });
}
function isAdmin() {
  try {
    require('child_process').execSync('net session', { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

// ---- 命令行自动化接口: Muse/快捷方式下令, 不用点界面 ----
// 参数按出现顺序串行执行, 后一步等前一步完成; 每步结果写桌面 AirportIP-status.json
// 无参数打开什么都不自动做(用户手动规则不变), 带参数是明确下令才执行
const CLI_ACTIONS = ['--fetch', '--test', '--start', '--stop', '--make-shortcut', '--open-window', '--export-log', '--status'];
const CLI_TIMEOUT = { '--fetch': 90000, '--test': 240000, '--start': 20000, '--stop': 20000, '--make-shortcut': 30000, '--open-window': 30000, '--export-log': 20000, '--status': 10000 };
let cliLastRun = null;
function parseCliActions(argv) {
  return (argv || []).filter((a) => CLI_ACTIONS.includes(a));
}
function scrubText(t) {
  return String(t == null ? '' : t).replace(/https?:\/\/\S+/g, '[链接已剔除]');
}
function statusSnapshot() {
  const assigned = [];
  for (const w of extWindows) assigned.push({ key: w.key, label: w.label, pid: '', node: w.item ? w.item.name : '', route: w.route || '分配IP', port: w.port });
  for (const [idx, v] of mumuAssign) assigned.push({ key: 'MuMu#' + idx, label: 'MuMu实例' + idx, pid: v.pid || '', node: v.item ? v.item.name : '', route: v.route || '分配IP' });
  for (const [k, v] of procAssign) assigned.push({ key: k, label: ownerTitle[k] || k, pid: ownerPid[k] || '', node: v.name, route: routeOverrides[k] === 'DIRECT' ? '国内直连' : '分配IP' });
  return {
    version: 'AirportIP v10.2',
    updatedAt: new Date().toISOString(),
    globalOn,
    admin: isAdmin(),
    poolTotal: pool.length,
    aliveCount: pool.filter((p) => p.latency).length,
    usedCount: pool.filter((p) => p.state === 'used').length,
    assigned,
    extWindows: extWindows.map((w) => ({ key: w.key, label: w.label, slot: w.slot, port: w.port, node: w.item ? w.item.name : '', route: w.route || '分配IP' })),
    cli: cliLastRun,
    recentStatus: statusLog.slice(-50).map(scrubText),
  };
}
function writeStatusFile() {
  const file = path.join(app.getPath('desktop'), 'AirportIP-status.json');
  try {
    fs.writeFileSync(file, JSON.stringify(statusSnapshot(), null, 2), 'utf8');
    return { ok: true, message: '状态已写入桌面 AirportIP-status.json' };
  } catch (e) {
    return { ok: false, message: '写状态文件失败: ' + e.message };
  }
}
async function runOneCliAction(action) {
  if (action === '--fetch') {
    let extras = [];
    try { extras = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'extra-subs.json'), 'utf8')); } catch {}
    if (!extras.length) return { ok: false, message: '没有已保存的订阅链接, 先在界面粘贴链接点一次「添加私有订阅」' };
    send('status', '命令行下令: 拉取机场订阅中...');
    return initPool('priv');
  }
  if (action === '--test') {
    if (!pool.length) return { ok: false, message: '池子是空的, 先 --fetch 拉取节点' };
    send('status', '命令行下令: 开始测速...');
    return testPool();
  }
  if (action === '--start') return startGlobal('全部');
  if (action === '--stop') return stopGlobal();
  if (action === '--make-shortcut') return createShortcut();
  if (action === '--open-window') return openIndependentWindow();
  if (action === '--export-log') return exportLog();
  if (action === '--status') return writeStatusFile();
  return { ok: false, message: '未知参数 ' + action };
}
let cliChain = Promise.resolve();
function runCliActions(actions, source) {
  if (!actions.length) return Promise.resolve();
  cliChain = cliChain.then(async () => {
    const run = { source, startedAt: new Date().toISOString(), actions: actions.slice(), results: [] };
    cliLastRun = run;
    send('status', '命令行下令执行: ' + actions.join(' '));
    let aborted = false;
    for (const action of actions) {
      if (aborted) {
        run.results.push({ action, ok: false, skipped: true, message: '前一步失败, 本步跳过' });
        continue;
      }
      const t0 = Date.now();
      let result;
      try {
        result = await Promise.race([
          Promise.resolve().then(() => runOneCliAction(action)),
          new Promise((resolve) => setTimeout(() => resolve({ ok: false, timeout: true, message: action + ' 执行超时(' + Math.round(CLI_TIMEOUT[action] / 1000) + '秒), 后续步骤跳过' }), CLI_TIMEOUT[action])),
        ]);
      } catch (e) {
        result = { ok: false, message: action + ' 执行出错: ' + e.message };
      }
      result = result || { ok: false, message: action + ' 没有返回结果' };
      run.results.push({ action, ok: !!result.ok, timeout: !!result.timeout, message: scrubText(result.message || ''), ms: Date.now() - t0 });
      send('status', '命令行 ' + action + (result.ok ? ' 成功: ' : ' 失败: ') + scrubText(result.message || ''));
      if (!result.ok) aborted = true;
      writeStatusFile();  // 每步结果都落盘, Muse 读 status json 就知道进度
    }
    run.finishedAt = new Date().toISOString();
    run.ok = run.results.every((r) => r.ok);
    writeStatusFile();
    sendPoolTable();
  }).catch((e) => send('status', '命令行执行出错: ' + e.message));
  return cliChain;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (e, argv) => {
    const actions = parseCliActions(argv);
    if (actions.length) runCliActions(actions, 'second-instance');
    else focusControl();
  });
}
app.whenReady().then(() => {
  if (!gotLock) return;
  controlWin = new BrowserWindow({
    width: 780, height: 560, title: 'AirportIP v10.2',
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  controlWin.loadFile('index.html');
  controlWin.webContents.once('did-finish-load', () => {
    if (!isAdmin()) {
      send('pool', '警告: 没用管理员身份运行, 窗口分配不会生效! 关掉软件右键以管理员身份运行');
      send('status', '警告: 没用管理员身份运行, 窗口分配不会生效! 关掉软件, 右键以管理员身份运行');
    }
    const coldActions = parseCliActions(process.argv);
    send('status', coldActions.length
      ? '命令行下令: ' + coldActions.join(' ')
      : '粘贴机场订阅链接, 点添加私有订阅拉取');
    startProcessWatcher();
    watchExtWindows();
    setInterval(sendPoolTable, 3000);
    try { const ex = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'),'extra-subs.json'),'utf8')); if (ex[0]) send('saved-sub', ex[ex.length-1]); } catch {}
    if (coldActions.length) runCliActions(coldActions, 'cold-start');
  });
  ipcMain.on('open-window', (e, mode) => openWindow(mode));
  ipcMain.on('global-mode', (e, mode, route) => toggleGlobal(mode, route));
  ipcMain.on('open-chrome', () => openIndependentWindow());
  ipcMain.on('create-shortcut', () => createShortcut());
  ipcMain.on('export-log', () => exportLog());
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
    for (const [idx, v] of [...mumuAssign]) if (v.item === item && 'MuMu#' + idx !== owner) { mumuAssign.delete(idx); setMuMuProxy(idx, null); }
    for (const w of extWindows) if (w.item === item && w.key !== owner) { w.item = null; w.route = '国内直连'; }
    if (owner.startsWith('Win#')) {
      const w = extWindows.find((x) => x.key === owner);
      if (!w) return;
      if (w.item && w.item !== item) w.item.state = 'free';
      item.state = 'used';
      w.item = item; w.route = '分配IP';
      if (globalOn) {
        writeGlobalCfg();
        reloadCore().then(async (ok) => {
          if (ok) await closeConnections((m) => m.inboundName === 'in-win' + w.slot || Number(m.inboundPort) === w.port);
          send('status', ok ? `${w.label} 已手动改为IP: ${item.name}, 已有连接已断开` : `${w.label} 换IP热重载失败, 没生效`);
          sendPoolTable();
        });
      } else { send('status', `${w.label} 已手动改为IP: ${item.name} (分配未启动, 启动后生效)`); sendPoolTable(); }
      return;
    }
    if (owner.startsWith('MuMu#')) {
      const idx = parseInt(owner.slice(5), 10);
      assignMuMu(idx, (mumuAssign.get(idx) || {}).pid, item);
      send('status', `MuMu实例${idx} 已手动改为IP: ${item.name}`);
      sendPoolTable();
      return;
    }
    const old = procAssign.get(owner) || manualAssign[owner];
    if (old && old !== item) old.state = 'free';
    item.state = 'used';
    procAssign.set(owner, item); manualAssign[owner] = item;
    routeOverrides[owner] = item.name;
    if (globalOn) {
      writeGlobalCfg();
      reloadCore().then(async (ok) => {
        if (ok) await closeConnections((m) => String(m.process || '').toLowerCase() === owner.toLowerCase());
        send('status', ok ? `${owner} 已手动改为IP: ${item.name}, 已有连接已断开` : `${owner} 换IP热重载失败, 没生效`);
        sendPoolTable();
      });
    } else { send('status', `${owner} 已手动改为IP: ${item.name} (分配未启动, 启动后生效)`); sendPoolTable(); }
  });
  ipcMain.on('set-owner-route', (e, owner, route) => setOwnerRoute(owner, route));
});
app.on('window-all-closed', () => {
  if (core) core.kill();
  app.quit();
});
