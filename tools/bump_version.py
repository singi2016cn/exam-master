#!/usr/bin/env python3
"""版本号维护脚本（可选辅助工具，系统运行不依赖 Python）。

同步维护两处版本号：
  - engine.js 中的 window.APP_VERSION = 'x.y.z'
  - index.html 中右下角版本徽标 #app-version

用法：
  python3 tools/bump_version.py --check            # 校验两处版本一致
  python3 tools/bump_version.py --dry-run          # 预览递增结果
  python3 tools/bump_version.py                    # 仅修改文件（patch +1）
  python3 tools/bump_version.py --level minor      # minor +1
  python3 tools/bump_version.py --commit --push    # 修改后自动提交并推送
"""
from __future__ import annotations

import argparse
import re
import subprocess
import sys
import time
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
ENGINE = BASE / "engine.js"
INDEX = BASE / "index.html"

ENGINE_RE = re.compile(r"(window\.APP_VERSION\s*=\s*')(\d+\.\d+\.\d+)(')")
INDEX_RE = re.compile(r'(id="app-version"[^>]*>\s*v)(\d+\.\d+\.\d+)')
SEMVER_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")


def read_versions() -> tuple[str, str]:
    engine_text = ENGINE.read_text(encoding="utf-8")
    index_text = INDEX.read_text(encoding="utf-8")
    m1 = ENGINE_RE.search(engine_text)
    m2 = INDEX_RE.search(index_text)
    if not m1:
        sys.exit("未在 engine.js 找到 window.APP_VERSION")
    if not m2:
        sys.exit("未在 index.html 找到 #app-version 版本徽标")
    return m1.group(2), m2.group(2)


def write_version(old: str, new: str) -> None:
    for path, pattern, repl in (
        (ENGINE, ENGINE_RE, lambda m: m.group(1) + new + m.group(3)),
        (INDEX, INDEX_RE, lambda m: m.group(1) + new),
    ):
        text = path.read_text(encoding="utf-8")
        updated, n = pattern.subn(repl, text, count=1)
        if n != 1:
            sys.exit(f"更新失败：{path.name} 中未匹配到旧版本 {old}")
        path.write_text(updated, encoding="utf-8")


def bump(version: str, level: str) -> str:
    m = SEMVER_RE.match(version)
    if not m:
        sys.exit(f"非法版本号：{version}")
    major, minor, patch = map(int, m.groups())
    if level == "major":
        return f"{major + 1}.0.0"
    if level == "minor":
        return f"{major}.{minor + 1}.0"
    return f"{major}.{minor}.{patch + 1}"


def git(*args: str) -> None:
    subprocess.run(["git", "-C", str(BASE), *args], check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="考试精通版本号维护工具")
    parser.add_argument("--level", choices=["patch", "minor", "major"], default="patch",
                        help="递增级别（默认 patch）")
    parser.add_argument("--set", dest="exact", help="直接指定版本号 x.y.z")
    parser.add_argument("--check", action="store_true", help="仅校验两处版本一致")
    parser.add_argument("--dry-run", action="store_true", help="只预览，不写入文件")
    parser.add_argument("--commit", action="store_true", help="修改后自动 git commit")
    parser.add_argument("--push", action="store_true", help="提交后自动推送 main（隐含 --commit）")
    args = parser.parse_args()

    engine_ver, index_ver = read_versions()
    if args.check:
        if engine_ver != index_ver:
            sys.exit(f"版本号不一致：engine.js={engine_ver}，index.html={index_ver}")
        print(f"版本号一致：v{engine_ver}")
        return

    if args.exact:
        if not SEMVER_RE.match(args.exact):
            sys.exit("--set 需要 x.y.z 格式")
        new_ver = args.exact
        if new_ver == engine_ver and new_ver == index_ver:
            print(f"版本号未变化：v{new_ver}")
            return
    else:
        # 以两处中的较大/较新者（通常 engine.js）为基准递增
        base_ver = engine_ver or index_ver
        new_ver = bump(base_ver, args.level)
        if engine_ver != index_ver:
            print(f"提示：两处版本原本不一致（engine={engine_ver}, index={index_ver}），将以 engine.js 为基准同步")

    if args.dry_run:
        print(f"{engine_ver} -> {new_ver}（预览，未写入）")
        return

    write_version(engine_ver, new_ver)
    print(f"版本号已更新：v{engine_ver} -> v{new_ver}")

    if args.push:
        args.commit = True
    if not args.commit:
        return

    msg = f"chore: 自动递增版本号至 v{new_ver} [skip version]"
    git("add", "engine.js", "index.html")
    status = subprocess.run(
        ["git", "-C", str(BASE), "diff", "--cached", "--quiet",
         "--", "engine.js", "index.html"],
        check=False,
    )
    if status.returncode == 0:
        print("版本文件无变化，跳过提交")
        return
    git("commit", "-m", msg, "--", "engine.js", "index.html")
    print(f"已提交：{msg}")

    if args.push:
        last_err: Exception | None = None
        for attempt in range(1, 4):
            try:
                git("pull", "--rebase", "--autostash", "origin", "main")
                git("push", "origin", "HEAD:main")
                print("已推送到 origin/main")
                return
            except subprocess.CalledProcessError as exc:  # 并发推送时重试
                last_err = exc
                print(f"推送失败（第 {attempt} 次），稍后重试…", file=sys.stderr)
                time.sleep(2)
        sys.exit(f"推送失败：{last_err}")


if __name__ == "__main__":
    main()
