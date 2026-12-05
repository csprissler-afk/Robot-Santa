param(
  [string]$Output = "public/test-failsafe.mp4"
)

$ErrorActionPreference = "Stop"
$ffmpeg = (Get-Command ffmpeg -ErrorAction Stop).Source
$font = "C\:/Windows/Fonts/georgia.ttf"
$outputPath = [System.IO.Path]::GetFullPath($Output)
$outputDirectory = Split-Path -Parent $outputPath
New-Item -ItemType Directory -Force -Path $outputDirectory | Out-Null

$filters = @(
  "drawbox=x=0:y=535:w=1280:h=185:color=0xe6f2ee:t=fill",
  "drawbox=x=310:y=490:w=660:h=48:color=0x923f38:t=fill",
  "drawbox=x=350:y=538:w=580:h=14:color=0xcda65c:t=fill",
  "drawbox=x='550+25*sin(t*2)':y=330:w=180:h=160:color=0xa9413a:t=fill",
  "drawbox=x='632+25*sin(t*2)':y=330:w=18:h=160:color=0xf5d78f:t=fill",
  "drawbox=x='550+25*sin(t*2)':y=395:w=180:h=18:color=0xf5d78f:t=fill",
  "drawbox=x='610+25*sin(t*2)':y=305:w=60:h=26:color=0xf5d78f:t=fill",
  "drawbox=x='520+25*sin(t*2)':y=312:w=40:h=18:color=0xf5d78f:t=fill",
  "drawbox=x='705+25*sin(t*2)':y=312:w=40:h=18:color=0xf5d78f:t=fill",
  "drawbox=x=0:y=0:w=1280:h=160:color=0x071c1b@0.9:t=fill",
  "drawtext=fontfile='$font':text='TEST FAILSAFE VIDEO':fontcolor=0xffe7ad:fontsize=52:x=(w-text_w)/2:y=30",
  "drawtext=fontfile='$font':text='Temporary generic scene - not personalized':fontcolor=white:fontsize=28:x=(w-text_w)/2:y=100",
  "drawtext=fontfile='$font':text='A wrapped workshop surprise':fontcolor=0x38544d:fontsize=30:x=(w-text_w)/2:y=615"
) -join ","

& $ffmpeg -hide_banner -loglevel error -f lavfi -i "color=c=#173b36:s=1280x720:r=25:d=5" `
  -vf $filters -an -c:v libx264 -pix_fmt yuv420p -movflags +faststart -y $outputPath
if ($LASTEXITCODE -ne 0) { throw "ffmpeg could not create the test failsafe video" }
Write-Output "Created $outputPath"
