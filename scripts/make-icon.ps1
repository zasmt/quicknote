# 生成应用图标源图 assets/app-icon.png(1024×1024):蓝色圆角方块 + 白色"记"字。
# 之后用  npm run tauri icon assets/app-icon.png  生成各尺寸(会写入 src-tauri/icons)。
# 想换图标:直接用你自己的 1024×1024 PNG 替换 assets/app-icon.png 再跑上面那条命令即可。
param([string]$Out = (Join-Path $PSScriptRoot "..\assets\app-icon.png"))

Add-Type -AssemblyName System.Drawing

$size = 1024
$bmp = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$g.Clear([System.Drawing.Color]::Transparent)

# 圆角方块(四周留一点边,符合 Windows 图标的视觉大小)
$m = 64; $r = 200; $d = $r * 2; $s = $size - 2 * $m
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$path.AddArc($m, $m, $d, $d, 180, 90)
$path.AddArc($m + $s - $d, $m, $d, $d, 270, 90)
$path.AddArc($m + $s - $d, $m + $s - $d, $d, $d, 0, 90)
$path.AddArc($m, $m + $s - $d, $d, $d, 90, 90)
$path.CloseFigure()
$brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush ([System.Drawing.Point]::new(0, $m)), ([System.Drawing.Point]::new(0, $m + $s)), ([System.Drawing.Color]::FromArgb(255, 86, 140, 245)), ([System.Drawing.Color]::FromArgb(255, 47, 111, 237))
$g.FillPath($brush, $path)

# 白色"记"字,水平垂直居中
$font = New-Object System.Drawing.Font "Microsoft YaHei UI", 560, ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
$fmt = New-Object System.Drawing.StringFormat
$fmt.Alignment = [System.Drawing.StringAlignment]::Center
$fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
$rect = New-Object System.Drawing.RectangleF 0, 20, $size, $size
$g.DrawString([string][char]0x8BB0, $font, [System.Drawing.Brushes]::White, $rect, $fmt)

New-Item -ItemType Directory -Force -Path (Split-Path $Out) | Out-Null
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
"已生成 $((Resolve-Path $Out).Path)"
