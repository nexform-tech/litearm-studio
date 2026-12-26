"""同构主从遥操（issue #294）—— 在 Studio daemon 里受管子进程运行参考实现。

参考实现来自 `litearm-teleop-isomorphic`（`liteteleop`）的 core 模块，随包 vendored 在
`ref/`；它自带的臂 / 夹爪 SDK 副本分别在 `ref/_vendor/litearm/` 与 `litegrip/`，只由
`worker.py` 启动的**子进程**加载 —— 不污染 daemon 主进程正在用的 SDK 副本。
来源与 re-vendor 步骤见 `VENDORED.md`。
"""
