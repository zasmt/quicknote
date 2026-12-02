# 输出所有显示器合并后的虚拟屏幕范围(JSON),用来判断窗口有没有跑到屏幕外。只读。
Add-Type -AssemblyName System.Windows.Forms
$v = [System.Windows.Forms.SystemInformation]::VirtualScreen
$primary = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
'{{"x":{0},"y":{1},"width":{2},"height":{3},"monitors":{4},"primary":{{"x":{5},"y":{6},"width":{7},"height":{8}}}}}' -f $v.X, $v.Y, $v.Width, $v.Height, [System.Windows.Forms.Screen]::AllScreens.Count, $primary.X, $primary.Y, $primary.Width, $primary.Height
