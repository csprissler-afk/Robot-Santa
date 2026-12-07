param(
  [Parameter(Mandatory=$true)]
  [ValidateSet('voice','video','image','conversation','payments','email','moderation','turnstile','admin','access','cloudflare')]
  [string]$Service
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$targetFile = Join-Path $projectRoot '.dev.vars'
$settings = @{
  voice = @('ELEVENLABS_API_KEY')
  video = @('RUNWAY_API_KEY')
  image = @('IMAGE_API_KEY','IMAGE_BASE_URL','IMAGE_MODEL')
  conversation = @('AI_API_KEY','AI_BASE_URL','AI_MODEL')
  payments = @('STRIPE_SECRET_KEY','STRIPE_WEBHOOK_SECRET')
  email = @('RESEND_API_KEY','RESEND_WEBHOOK_SECRET','EMAIL_FROM')
  moderation = @('SIGHTENGINE_API_USER','SIGHTENGINE_API_SECRET','MODERATION_URL','MODERATION_API_KEY')
  turnstile = @('TURNSTILE_SITE_KEY','TURNSTILE_SECRET_KEY')
  admin = @('ADMIN_TOKEN','MEDIA_SIGNING_SECRET')
  access = @('CF_ACCESS_CLIENT_ID','CF_ACCESS_CLIENT_SECRET')
  cloudflare = @('CLOUDFLARE_API_TOKEN')
}
$lines = if (Test-Path -LiteralPath $targetFile) { @(Get-Content -LiteralPath $targetFile) } else { @() }
foreach ($setting in $settings[$Service]) {
  $isSecret = $setting -match '(KEY|SECRET|TOKEN)$'
  if ($isSecret) {
    $secureValue = Read-Host "$setting (hidden; Enter keeps existing value)" -AsSecureString
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureValue)
    try { $value = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer); $secureValue.Dispose() }
  } else { $value = Read-Host "$setting (Enter keeps existing value)" }
  if ([string]::IsNullOrWhiteSpace($value)) { continue }
  if ($value -match '[\r\n"]') { throw 'Use a single-line value without double quotes.' }
  if ($setting -eq 'STRIPE_SECRET_KEY' -and $value -notmatch '^(sk|rk)_test_') { throw 'Use a Stripe sandbox/test key for this setup.' }
  $lines = @($lines | Where-Object { $_ -notmatch ('^\s*' + [regex]::Escape($setting) + '\s*=') })
  $lines += ($setting + '="' + $value + '"')
  $value = $null
}
[IO.File]::WriteAllLines($targetFile, $lines, [Text.UTF8Encoding]::new($false))
Write-Output "Saved $Service configuration in ignored .dev.vars. Values were not printed. Restart the provider studio after changing keys."
