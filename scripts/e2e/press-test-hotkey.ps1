# 发送端到端测试专用的全局热键 Ctrl+Alt+Shift+F9。
#
# 组合键写死在这里,脚本不接受任何参数:这样即使应用没注册成功,按键落到别的程序上也基本无害
# (几乎没有软件占用这个组合),并且这个脚本不可能被拿来往别的窗口里"打字"。
Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);' -Name Kb -Namespace QnTest

$VK_SHIFT = 0x10; $VK_CONTROL = 0x11; $VK_MENU = 0x12; $VK_F9 = 0x78
$UP = 2

foreach ($vk in @($VK_CONTROL, $VK_MENU, $VK_SHIFT, $VK_F9)) { [QnTest.Kb]::keybd_event($vk, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 15 }
foreach ($vk in @($VK_F9, $VK_SHIFT, $VK_MENU, $VK_CONTROL)) { [QnTest.Kb]::keybd_event($vk, 0, $UP, [UIntPtr]::Zero); Start-Sleep -Milliseconds 15 }
