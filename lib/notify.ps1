# dsh-smart-notifier Windows toast helper (ASCII only for Windows PowerShell 5.1).
#
# Usage:
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
#     -File notify.ps1 -Markup <toast.xml> -AppId <aumid> [-Result <result.txt>]
#
# The markup is built by the Host plugin (UTF-8 without BOM) and loaded with
# LoadXml. Do not build it with XmlDocument.CreateElement(): elements created
# without a namespace are placed in the NULL namespace, so appending them to
# the namespaced template produces nested <text> nodes that Windows renders
# as a generic notification. LoadXml of complete markup renders correctly.

param(
  [Parameter(Mandatory = $true)][string]$Markup,
  [string]$AppId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe',
  [string]$Result = ''
)

$ErrorActionPreference = 'Stop'

function Write-Result([string]$text) {
  if ([string]::IsNullOrEmpty($Result)) { return }
  try { Set-Content -LiteralPath $Result -Value $text -Encoding UTF8 -ErrorAction Stop } catch { }
}

try {
  $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
  $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
} catch {
  Write-Result ('winrt-unavailable: ' + $_.Exception.Message)
  exit 1
}

try {
  $text = Get-Content -LiteralPath $Markup -Raw -Encoding UTF8
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml($text)
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  $toast.Tag = 'dshsmart' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
  # An explicit AppUserModelID is required: the parameterless overload throws
  # 0x80070490 under Windows PowerShell 5.1.
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($AppId).Show($toast)
  Write-Result 'shown'
  exit 0
} catch {
  Write-Result ('show-failed: ' + $_.Exception.Message)
  exit 1
}
