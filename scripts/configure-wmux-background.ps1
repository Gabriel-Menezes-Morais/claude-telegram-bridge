# Keep wmux's renderer responsive to remote CLI requests while Chrome is in front.
# Existing sessions are unaffected; these flags apply on the next shortcut launch.
$wmuxPath = [IO.Path]::GetFullPath((Join-Path $env:USERPROFILE 'wmux\app\wmux.exe'))
if (-not (Test-Path -LiteralPath $wmuxPath)) { throw "wmux nao encontrado: $wmuxPath" }
$shortcutPaths = @(
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'wmux.lnk'),
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\wmux.lnk')
)
$backupPath = Join-Path $env:USERPROFILE ('.claude\hooks\backups\wmux-background-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
$shortcutShell = New-Object -ComObject WScript.Shell
$index = 0
foreach ($shortcutPath in $shortcutPaths) {
    if (-not (Test-Path -LiteralPath $shortcutPath)) { continue }
    $shortcut = $shortcutShell.CreateShortcut($shortcutPath)
    if ([IO.Path]::GetFullPath($shortcut.TargetPath) -ne $wmuxPath) { continue }
    $arguments = $shortcut.Arguments
    foreach ($flag in @('--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows')) {
        if (-not $arguments.Contains($flag)) { $arguments = ($arguments + ' ' + $flag).Trim() }
    }
    if ($arguments -eq $shortcut.Arguments) { continue }
    New-Item -ItemType Directory -Path $backupPath -Force | Out-Null
    Copy-Item -LiteralPath $shortcutPath -Destination (Join-Path $backupPath ("wmux-$index.lnk"))
    $index++
    $shortcut.Arguments = $arguments
    $shortcut.Save()
    Write-Output "Atualizado: $shortcutPath"
}
if ($index) { Write-Output "Backup: $backupPath" }
