// Recovery flow inspired by shallFun4Learning's PR #18:
// https://github.com/DSDS-CMHL/EasyAntigravity/pull/18
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);

function normalizeWinPath(value) {
  return String(value).replace(/^\\\\\?\\/, '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function isMainTargetExecutable(executable, target) {
  if (!executable || !target?.appExe) return false;
  return normalizeWinPath(executable) === normalizeWinPath(target.appExe);
}

function matchesExecutable(executable, target, platform = process.platform) {
  if (!executable || !target?.appExe) return false;
  if (platform === 'win32') {
    if (isMainTargetExecutable(executable, target)) return true;
    const exe = normalizeWinPath(executable);
    const rawDir = target.appDir || path.win32.dirname(target.appExe);
    const resourcesPrefix = normalizeWinPath(rawDir) + '\\resources\\';
    const baseName = exe.slice(exe.lastIndexOf('\\') + 1);
    return exe.startsWith(resourcesPrefix) && /^language_server(?:_windows_[a-z0-9]+)?\.exe$/.test(baseName);
  }
  return executable === target.appExe || (target.appDir?.endsWith('.app')
    && executable.startsWith(target.appDir + '/Contents/'));
}

const verifiedOwnerCache = new Set();

async function runWindows(script, execute = run) {
  const helpers = fs.readFileSync(path.join(__dirname, 'windows-process.ps1'), 'utf8');
  const command = `$ErrorActionPreference='Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
${helpers}
${script}`;
  return execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
}

async function stopLimitedProcess(row) {
  if (!Number.isSafeInteger(row.pid) || row.pid <= 0 || !/^\d+$/.test(row.created)) throw new Error('无法验证进程身份');
  const executable = row.executable.replace(/'/g, "''");
  await runWindows(`Get-LimitedImage ${row.pid} @{ created='${row.created}'; executable='${executable}' }`);
}

async function listTargetProcesses(target, { execute = run, platform = process.platform } = {}) {
  if (platform === 'win32') {
    const literal = target.appExe.replace(/'/g, "''");
    const rawDir = (target.appDir || path.win32.dirname(target.appExe)).replace(/[\\/]+$/, '');
    const resLiteral = (rawDir + '\\resources\\').replace(/\//g, '\\').replace(/'/g, "''");
    const exeName = path.win32.basename(target.appExe);
    const wmiFilter = /^[A-Za-z0-9._ -]+$/.test(exeName)
      ? ` -Filter "Name='${exeName}' OR Name='language_server.exe' OR Name='language_server_windows_x64.exe' OR Name='language_server_windows_arm64.exe' OR Name='language_server_windows_arm.exe'"`
      : '';
    const cachedLiteral = [...verifiedOwnerCache].slice(-96).map(k => `'${k.replace(/'/g, "''")}'`).join(',');
    const script = `
$known = [System.Collections.Generic.HashSet[string]]::new([string[]]@(${cachedLiteral}))
$appExe = '${literal}'
$resDir = '${resLiteral}'
$rows = @(Get-CimInstance Win32_Process${wmiFilter} | ForEach-Object {
    $exe = $_.ExecutablePath
    $limited = -not $exe
    if ($limited) {
        if ($_.Name -ne [IO.Path]::GetFileName($appExe) -and $_.Name -notmatch '^language_server(_windows_[a-z0-9]+)?\\.exe$') { return }
        $image = Get-LimitedImage $_.ProcessId
        if (-not $image) { return }
        $exe = $image.executable
        $created = $image.created
    } else {
        if (-not $_.CreationDate) { return }
        $created = [string]$_.CreationDate.ToFileTimeUtc()
    }
    if ($exe -ne $appExe -and -not ($exe.StartsWith($resDir, [StringComparison]::OrdinalIgnoreCase) -and $_.Name -match '^language_server(_windows_[a-z0-9]+)?\\.exe$')) { return }
    $key = "$($_.ProcessId)|$created"
    if (-not $known.Contains($key) -and -not (Test-CurrentOwner $_)) { return }
    [PSCustomObject]@{pid=$_.ProcessId; executable=$exe; created=$created; limited=$limited}
})
ConvertTo-Json -InputObject $rows -Compress`;
    const { stdout } = await runWindows(script, execute);
    const verified = JSON.parse(stdout.trim().replace(/^\uFEFF/, '') || '[]').filter(row => row.pid !== process.pid && row.created && matchesExecutable(row.executable, target, platform));
    if (verifiedOwnerCache.size > 512) verifiedOwnerCache.clear();
    for (const row of verified) {
      if (row.pid && row.created) verifiedOwnerCache.add(`${row.pid}|${row.created}`);
    }
    return verified;
  }
  if (platform !== 'darwin') throw new Error('当前平台暂不支持进程清理');
  const { stdout } = await execute('ps', ['-ww', '-axo', 'pid=,uid=,lstart=,comm='], { timeout: 4000, maxBuffer: 4 * 1024 * 1024 });
  return stdout.split(/\r?\n/).flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+((?:\S+\s+){4}\S+)\s+(.+)$/);
    if (!match || Number(match[2]) !== process.getuid() || Number(match[1]) === process.pid) return [];
    return matchesExecutable(match[4], target, platform) ? [{ pid: Number(match[1]), created: match[3], executable: match[4] }] : [];
  });
}

async function stopTarget(target, { list = listTargetProcesses, kill = process.kill, stopLimited = stopLimitedProcess, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), timeoutMs = 4000, cancelled = () => false } = {}) {
  // Only signal processes whose executable, owner and creation time were verified.
  const initial = await list(target);
  if (!initial.length) return { ok: true, initialPids: [], remainingPids: [] };
  const seenPids = new Set(initial.map(row => row.pid));
  const signalledTerm = new Set();
  const orderRows = rows => [...rows].sort((a, b) => {
    const aMain = isMainTargetExecutable(a.executable, target);
    const bMain = isMainTargetExecutable(b.executable, target);
    if (aMain !== bMain) return aMain ? -1 : 1;
    return String(a.created || '').localeCompare(String(b.created || ''));
  });
  const signalRows = async (rows, signal) => {
    if (!rows.length) return;
    const current = await list(target);
    for (const row of orderRows(rows)) {
      if (cancelled()) throw new Error('清理已取消');
      const verified = current.find(now => now.pid === row.pid && now.created === row.created);
      if (!verified) continue;
      if (signal === 'SIGTERM') signalledTerm.add(`${row.pid}:${row.created}`);
      seenPids.add(row.pid);
      if (verified.limited) {
        await stopLimited(verified);
        continue;
      }
      try { kill(row.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  };
  await signalRows(initial, 'SIGTERM');
  const deadline = Date.now() + timeoutMs;
  let remaining = await list(target);
  while (remaining.length && Date.now() < deadline) {
    if (cancelled()) throw new Error('清理已取消');
    const fresh = remaining.filter(row => !signalledTerm.has(`${row.pid}:${row.created}`));
    if (fresh.length) await signalRows(fresh, 'SIGTERM');
    else await sleep(150);
    remaining = await list(target);
  }
  if (remaining.length) {
    await signalRows(remaining, 'SIGKILL');
    await sleep(250);
    remaining = await list(target);
  }
  return { ok: !remaining.length, initialPids: [...seenPids], remainingPids: remaining.map(row => row.pid) };
}

function canonicalTarget(target) {
  // Resolve junctions/symlinks (e.g. Scoop's current directory) before matching.
  const appExe = fs.realpathSync.native(target.appExe);
  return { ...target, appExe, appDir: target.appDir?.endsWith('.app') ? fs.realpathSync.native(target.appDir) : path.dirname(appExe) };
}

module.exports = { matchesExecutable, listTargetProcesses, stopTarget, canonicalTarget };
