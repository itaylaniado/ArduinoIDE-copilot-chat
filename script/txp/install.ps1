# TXP Copilot installer for Arduino IDE 2.x (Windows PowerShell 5.1 or newer).
#   irm https://txpclass.com/copilot/install.ps1 | iex
#
# See install.sh for why the old version has to be moved away. Keep this file ASCII, and never use `exit`:
# with `iex` that would close the student's PowerShell window.

function Install-TxpCopilot {
	$ErrorActionPreference = 'Stop'
	$ProgressPreference = 'SilentlyContinue' # The progress bar makes downloads very slow in PowerShell 5.1
	[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

	$url = if ($env:TXP_COPILOT_URL) { $env:TXP_COPILOT_URL } else { 'https://txpclass.com/copilot' }
	$ide = Join-Path $env:USERPROFILE '.arduinoIDE'
	$plugins = Join-Path $ide 'plugins'
	$backup = Join-Path $ide 'txp-copilot-backup'
	$file = 'txp-copilot.vsix'
	$download = Join-Path $ide 'txp-copilot.download'

	if (Get-Process -Name 'Arduino IDE' -ErrorAction SilentlyContinue) {
		throw 'Arduino IDE is open. Close it, then run this command again.'
	}
	New-Item -ItemType Directory -Force -Path $plugins, (Join-Path $ide 'deployedPlugins') | Out-Null

	try {
		Write-Host 'Downloading TXP Copilot...'
		$sumFile = "$download.sha256"
		try {
			Invoke-WebRequest -UseBasicParsing -Uri "$url/$file" -OutFile $download
			Invoke-WebRequest -UseBasicParsing -Uri "$url/$file.sha256" -OutFile $sumFile
		} catch {
			throw 'The download failed. Check your internet connection and try again.'
		}
		$expected = ((Get-Content -Path $sumFile -TotalCount 1) -split ' ')[0]
		if ((Get-FileHash -Algorithm SHA256 -Path $download).Hash -ne $expected) {
			throw 'The download is incomplete, or an update is being published right now. Try again in 10 minutes.'
		}

		# Only now touch the old version. Keep one backup of it.
		$replaced = $false
		foreach ($dir in 'plugins', 'deployedPlugins') {
			$old = Get-ChildItem -Path (Join-Path $ide $dir) -Force | Where-Object { $_.Name -match '^(txp-copilot|copilot-chat-|github\.copilot-chat-)' }
			foreach ($item in $old) {
				if (-not $replaced) {
					if (Test-Path $backup) { Remove-Item -Recurse -Force $backup }
					$replaced = $true
				}
				$target = Join-Path $backup $dir
				New-Item -ItemType Directory -Force -Path $target | Out-Null
				Move-Item -LiteralPath $item.FullName -Destination $target
			}
		}
		Move-Item -LiteralPath $download -Destination (Join-Path $plugins $file)
	} finally {
		Remove-Item -Force -ErrorAction SilentlyContinue $download, "$download.sha256"
	}

	Write-Host ''
	Write-Host 'TXP Copilot is installed. Open Arduino IDE; the first start takes a little longer.' -ForegroundColor Green
	if ($replaced) { Write-Host "The previous version was moved to $backup" }
}

try {
	Install-TxpCopilot
} catch {
	Write-Host ''
	Write-Host "TXP Copilot was not installed: $($_.Exception.Message)" -ForegroundColor Red
}
