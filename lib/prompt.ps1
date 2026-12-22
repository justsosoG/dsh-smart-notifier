# dsh-smart-notifier Windows permission guidance dialog (ASCII only).
#
# Usage:
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
#     -File prompt.ps1 -Payload <payload.json> [-Result <result.txt>]
#
# Payload (UTF-8 JSON):
#   { "title": "...", "message": "...", "settingsUrl": "ms-settings:notifications" }

param(
  [Parameter(Mandatory = $true)][string]$Payload,
  [string]$Result = ''
)

$ErrorActionPreference = 'Stop'

function Write-Result([string]$text) {
  if ([string]::IsNullOrEmpty($Result)) { return }
  try { Set-Content -LiteralPath $Result -Value $text -Encoding UTF8 -ErrorAction Stop } catch { }
}

try {
  $data = Get-Content -LiteralPath $Payload -Raw -Encoding UTF8 | ConvertFrom-Json
  Add-Type -AssemblyName System.Windows.Forms
  $title = [string]$data.title
  $message = [string]$data.message
  $buttons = [System.Windows.Forms.MessageBoxButtons]::YesNo
  $icon = [System.Windows.Forms.MessageBoxIcon]::Information
  $answer = [System.Windows.Forms.MessageBox]::Show($message, $title, $buttons, $icon)
  if ($answer -eq [System.Windows.Forms.DialogResult]::Yes) {
    if ($data.settingsUrl) {
      try { Start-Process ([string]$data.settingsUrl) } catch { }
    }
    Write-Result 'accepted'
    exit 0
  }
  Write-Result 'dismissed'
  exit 0
} catch {
  Write-Result ('error: ' + $_.Exception.Message)
  exit 1
}
