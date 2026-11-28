$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
  if (-not (Test-Path -LiteralPath 'node_modules/electron-builder/cli.js')) {
    & npm.cmd ci
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
  }
  $runtime = Join-Path $PSScriptRoot 'node_modules/electron/dist'
  if (-not (Test-Path -LiteralPath (Join-Path $runtime 'electron.exe'))) {
    throw 'Electron runtime is missing. Run npm ci with downloads enabled.'
  }

  $env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
  & node node_modules/electron-builder/cli.js --win nsis --x64 --publish never "--config.electronDist=$runtime"
  if ($LASTEXITCODE -ne 0) { throw 'Packaging failed' }

  & node scripts/verify-package.cjs
  if ($LASTEXITCODE -ne 0) { throw 'Package verification failed' }

  # 构建后校验 EXE 产品资源与 package.json 一致
  # PowerShell 5.1 的 ConvertFrom-Json 对深层 package.json 会抛 ArgumentException，改用 node 读版本
  $pkgVersion = (& node -p "require('./package.json').version").Trim()
  # EXE 资源是纯数字版本，0.2.0-beta.2 比对 0.2.0
  $pkgNumeric = ($pkgVersion -split '-')[0]
  $exe = Join-Path (Split-Path $PSScriptRoot -Parent) 'dist/win-unpacked/CourseStudyUtility.exe'
  if (-not (Test-Path -LiteralPath $exe)) { throw "Built executable not found: $exe" }
  $vi = (Get-Item -LiteralPath $exe).VersionInfo
  Write-Host ("EXE resources: ProductName='{0}' ProductVersion='{1}' FileVersion='{2}'" -f $vi.ProductName, $vi.ProductVersion, $vi.FileVersion)
  if ($vi.ProductVersion -ne $pkgNumeric) { throw "ProductVersion mismatch: '$($vi.ProductVersion)' vs '$pkgVersion'" }
  if ([string]::IsNullOrWhiteSpace($vi.ProductName) -or $vi.ProductName -eq 'Electron') { throw 'Invalid EXE product name' }
  Write-Host 'EXE resource check: PASS'
} finally {
  Pop-Location
}
