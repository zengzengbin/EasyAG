const { spawn } = require('node:child_process');
const fs = require('node:fs');

const quote = value => "'" + String(value).replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&") + "'";

// 打开 Windows 文件选择窗口，返回所选路径；取消或出错返回 null。
function browseFile({ save = false, title, filter, fileName = '', spawnProcess = spawn }) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise(resolve => {
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms',
      `$d = New-Object System.Windows.Forms.${save ? 'SaveFileDialog' : 'OpenFileDialog'}`,
      `$d.Title = ${quote(title)}`,
      `$d.Filter = ${quote(filter)}`,
      ...(fileName ? [`$d.FileName = ${quote(fileName)}`] : []),
      '$d.RestoreDirectory = $true',
      // 置顶的空白属主窗口，保证文件窗口不会躲在面板后面。
      '$o = New-Object System.Windows.Forms.Form',
      '$o.TopMost = $true',
      'if ($d.ShowDialog($o) -eq [System.Windows.Forms.DialogResult]::OK) {',
      '  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '  [Console]::WriteLine($d.FileName)',
      '}'
    ].join('; ');

    const child = spawnProcess('powershell.exe', ['-NoProfile', '-Command', psScript], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });

    let output = '';
    child.stdout.setEncoding?.('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('close', () => {
      const selected = output.replace(/^\uFEFF/, '').trim();
      resolve(selected && (save || fs.existsSync(selected)) ? selected : null);
    });
    child.on('error', () => resolve(null));
  });
}

function browseExecutable({ title = '选择 Antigravity 可执行文件 (.exe)' } = {}) {
  return browseFile({ title, filter: '可执行文件 (*.exe)|*.exe|所有文件 (*.*)|*.*' });
}

function browseAccountFile({ mode, email, spawnProcess } = {}) {
  const save = mode === 'save';
  const prefix = String(email || 'account').split('@')[0].replace(/[^\w.-]/g, '_').slice(0, 64);
  return browseFile({
    save,
    title: save ? '导出账号到…' : '选择要导入的账号文件',
    filter: 'EasyAG 账号文件 (*.json)|*.json',
    fileName: save ? `easyag-${prefix}.json` : '',
    spawnProcess
  });
}

function createHost({ native, testMode, events }) {
  function send(command) {
    if (!native || testMode) return;
    process.stdout.write(JSON.stringify(command) + '\n');
  }
  function open(file, { text = false } = {}) {
    if (testMode) return;
    const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
    const args = process.platform === 'darwin' && text ? ['-t', file] : [file];
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', error => events.log('SYSTEM', '打开失败: ' + error.message, 'tag-warn'));
    child.unref();
  }
  return {
    open,
    browseExecutable: testMode ? async () => null : browseExecutable,
    browseAccountFile: testMode ? async () => null : browseAccountFile,
    hide: () => send({ cmd: 'hide_easyag' }),
    show: () => send({ cmd: 'popup' }),
    setTheme: value => send({ cmd: 'theme', value }),
    // 托盘“切换账号”子菜单的内容，以及从托盘操作失败时给用户看的提示框。
    trayAccounts: items => send({ cmd: 'tray_accounts', items }),
    notice: (title, text) => send({ cmd: 'notice', title, text }),
    dispose() {}
  };
}

module.exports = { createHost, browseExecutable, browseAccountFile };
