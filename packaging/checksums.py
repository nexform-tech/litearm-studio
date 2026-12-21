"""给发布目录写一份 `SHA256SUMS` 聚合校验和文件（Phase 5 的发布附件校验和）。

```bash
python packaging/checksums.py upload
# upload/SHA256SUMS
# <hex>  litearm-studio-0.6.2-linux-amd64
# <hex>  litearm-studio-0.6.2-windows-amd64.exe
```

格式与 `sha256sum` 相同（每行 `<hex>  <文件名>`），安装侧用
`sha256sum -c --ignore-missing SHA256SUMS` 校验下载到本地的那些文件。

⚠ 早先是每个产物一个 `.sha256` 旁文件：matrix 里多个 runner 用 `--clobber` 抢写
同一个 `SHA256SUMS.txt`，后传的覆盖先传的（v0.6.2 实测只剩 Windows 一行）。现在
所有产物先汇总到一个 `publish` job，再在这里一次写出整份文件，不存在并发覆盖。

⚠ 单独成脚本而不是工作流内联 shell: Windows 的默认 shell 是 pwsh, 内联 heredoc
(`python - <<'PY'`) 在那边是语法错误 (实测 CI 被它判失败)。
"""
from __future__ import annotations

import hashlib
import pathlib
import sys

# Windows 控制台是 cp1252 —— 与 build.py 同样的理由, 先切 UTF-8。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
    except Exception:  # noqa: BLE001
        pass

CHECKSUMS_NAME = "SHA256SUMS"


def main() -> int:
    target = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "upload")
    if not target.is_dir():
        print(f"[checksums] 目录不存在: {target}", file=sys.stderr)
        return 1
    lines = []
    for path in sorted(target.iterdir()):
        if not path.is_file() or path.name == CHECKSUMS_NAME:
            continue
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        lines.append(f"{digest}  {path.name}")
        print(f"{digest}  {path.name}")
    if not lines:
        print(f"[checksums] {target} 里没有可校验的产物", file=sys.stderr)
        return 1
    (target / CHECKSUMS_NAME).write_text("\n".join(lines) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
