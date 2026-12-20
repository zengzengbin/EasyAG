# Some AG children allow limited queries but deny the full access requested by WMI and Node.
function Get-LimitedImage($processId, $expected) {
    if (-not ('EasyAgImage' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class EasyAgImage {
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern IntPtr OpenProcess(uint access, bool inherit, int id);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    public static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll")]
    public static extern bool GetProcessTimes(IntPtr h, out long start, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll")]
    public static extern bool CloseHandle(IntPtr h);
}
'@
    }
    $access = 0x1000 # PROCESS_QUERY_LIMITED_INFORMATION
    if ($expected) { $access = $access -bor 1 } # PROCESS_TERMINATE only for an explicit stop
    $handle = [EasyAgImage]::OpenProcess($access, $false, $processId)
    if ($handle -eq [IntPtr]::Zero) {
        if ($expected -and (Get-Process -Id $processId -ErrorAction SilentlyContinue)) { throw 'Cannot open AG process' }
        return
    }
    try {
        $size = 32768
        $name = [Text.StringBuilder]::new($size)
        $start = $end = $kernel = $user = 0L
        if (-not [EasyAgImage]::QueryFullProcessImageName($handle, 0, $name, [ref]$size) -or
            -not [EasyAgImage]::GetProcessTimes($handle, [ref]$start, [ref]$end, [ref]$kernel, [ref]$user)) { return }
        if ($expected) {
            # Recheck identity and terminate through the same handle, even if the PID is recycled.
            if ($expected.created -ne [string]$start -or $expected.executable -ne $name.ToString()) { return }
            $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$processId"
            if (-not $proc -or -not (Test-CurrentOwner $proc)) { return }
            if (-not [EasyAgImage]::TerminateProcess($handle, 1) -and (Get-Process -Id $processId -ErrorAction SilentlyContinue)) {
                throw 'Cannot stop AG process'
            }
            return
        }
        [PSCustomObject]@{ executable=$name.ToString(); created=[string]$start }
    } finally { [void][EasyAgImage]::CloseHandle($handle) }
}

function Test-CurrentOwner($proc) {
    try { $owner = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction Stop }
    catch {
        if (Get-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue) { throw }
        return $false
    }
    if ($owner.ReturnValue -ne 0) {
        if (Get-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue) { throw 'Cannot verify process owner' }
        return $false
    }
    return $owner.Sid -eq [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
}
