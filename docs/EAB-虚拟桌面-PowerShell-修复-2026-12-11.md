# 桌面端“打开虚拟桌面”失败排查与修复（2026-12-11）

## 现象

在 EAB 桌面端对话里要求打开 `EAB-Agent-VD` 虚拟桌面时，工具返回：

```
spawn Unknown system error -1058406399
```

连续 3 次后，Agent 提示“电脑接管通道进入熔断冷却期，所有调用都被拦截”。这时连只读的 `virtualStatus` 也会被拒绝。

## 根因

1. 创建虚拟桌面宿主时，桌面端直接 `spawn('pwsh.exe')`，依赖 PATH 解析。
2. 本机 PATH 中优先命中的是豆包沙箱运行时的 `pwsh.exe` 包装器，其次是 `WindowsApps` 下的 0 字节 `pwsh.exe` AppExecutionAlias；两者都不是可被 EAB 直接创建进程的真实 PowerShell。
3. Windows 返回 `0xC0EA0001`，Node 显示为 `-1058406399`。
4. 该错误被归类为 `transient`，连续 3 次触发 `runtimeBreaker` 60 秒熔断，所以后续所有 `computer` 调用都被拦截。熔断提示是结果，不是根因。

## 修复

- `main.mjs`：`isRealPowerShellPath` 排除 `WindowsApps` 与豆包沙箱包装器，并要求文件大小大于 0；`runComputerHelper` 改用统一的 PowerShell 解析器。
- `virtual-desktop-manager.mjs`：新增 `resolvePowerShell()`，统一解析真实 PowerShell 7 或 Windows PowerShell 5.1，不再裸调 `pwsh.exe`。
- 所有 `.ps1` 改为 UTF-8 with BOM，保证 Windows PowerShell 5.1 能正确读取中文。
- `virtual-desktop-host.ps1`：把 `out IntPtr hbm` 改为 C# 5 兼容写法。
- `computer-control.ps1`：Add-Type 显式引用 `System.Drawing`。
- 版本仍为 `2026.12.10`。

## 验证

- Windows PowerShell 5.1 下创建 `EAB-Agent-VD` 成功：`windowCount=3`、`jobAssigned=true`、记事本进程被拉起。
- 状态查询 `exists=true`、`jobExists=true`、`frameState=ready`。
- 桌面截图成功：`1000×562`。
- 旧宿主清理脚本返回 `{"ok":true,"count":0}`。
- 安装包：`EAB-Setup-2026.12.10-x64.exe`，149,815,265 B，SHA256 `641bc4eb4e9ed261202841b92dca484e3ce510216cfc91eb6e68446150c4932a`，已覆盖安装。
