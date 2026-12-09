#!/usr/bin/env python3
"""根文档 AGENTS.md 的机器可校验规范。

覆盖三件事：
1. 结构：行数上限、唯一 H1 且位于首行、恰好四个 H2 且顺序固定、没有 H3 及更深标题；
2. 链接：根文档与 ``docs/**/*.md`` 中的 Markdown 相对链接都必须指向真实存在的文件；
3. 路由：``docs/agent-guides/*.md`` 每一篇都必须从根文档的 ``Context Routing``
   章节挂载，每个指南至少一个 H1，且 ``docs/architecture.md`` 从根文档被链接。

用法（仓库根执行，Python 3.12，仅标准库）::

    python tests/test_agents_docs.py -v
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
AGENTS_PATH = REPO_ROOT / "AGENTS.md"
DOCS_DIR = REPO_ROOT / "docs"
GUIDES_DIR = DOCS_DIR / "agent-guides"
ARCHITECTURE_PATH = DOCS_DIR / "architecture.md"
HISTORICAL_DOC_PATH = REPO_ROOT / "架构设计-共享目录文件变化监控组件.md"

MAX_LINES = 200
EXPECTED_H2 = [
    "Overview",
    "Essential Commands",
    "Global Guardrails",
    "Context Routing",
]
ROUTING_HEADING = "Context Routing"

# 行首最多 3 个空格，然后 ``` 或 ~~~ 开围栏（围栏数量 >= 3，闭合用同字符）。
FENCE_RE = re.compile(r"^\s{0,3}(`{3,}|~{3,})")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.*?)\s*$")
# [text](target) / ![alt](target)；target 内不允许括号（本仓库链接均满足）。
LINK_RE = re.compile(r"(!?)\[([^\]]*)\]\(([^()]*)\)")
SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.\-]*:")
WINDOWS_ABS_RE = re.compile(r"^[A-Za-z]:[\\/]")


# --------------------------------------------------------------------------- #
# 读取与解析工具
# --------------------------------------------------------------------------- #
def read_text(path: Path) -> str:
    """按 UTF-8 读取文本；文件缺失时抛 AssertionError 便于测试直接报错。"""
    if not path.is_file():
        raise AssertionError(f"文件不存在：{path}")
    return path.read_text(encoding="utf-8")


def unfenced_lines(text: str):
    """逐行产出 (行号, 行内容)，跳过代码围栏内部的行（围栏标记行本身也跳过）。"""
    in_fence = False
    for lineno, line in enumerate(text.splitlines(), start=1):
        if FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if not in_fence:
            yield lineno, line


def parse_headings(text: str):
    """返回 [(级别, 标题文本, 行号)]，忽略围栏内的 ``#``。"""
    headings = []
    for lineno, line in unfenced_lines(text):
        match = HEADING_RE.match(line)
        if match:
            headings.append((len(match.group(1)), match.group(2).strip(), lineno))
    return headings


def collect_links(text: str):
    """产出 (行号, 原始链接目标)；跳过图片链接与空目标。"""
    for lineno, line in unfenced_lines(text):
        for match in LINK_RE.finditer(line):
            if match.group(1) == "!":  # 图片链接
                continue
            raw = match.group(3)
            if raw.strip():
                yield lineno, raw


def resolve_relative_link(source: Path, raw: str):
    """把链接目标解析为绝对路径。

    返回 ``(resolved_path, error)``：``(path, None)`` 表示需要校验存在的相对链接；
    ``(None, None)`` 表示按规范跳过的链接（外部 URL、纯锚点等）；
    ``(None, message)`` 表示非法目标（绝对路径、盘符路径、格式错误）。
    """
    target = raw.strip()
    if target.startswith("<"):
        close = target.find(">")
        if close < 0:
            return None, f"链接目标缺少闭合 '>'：{raw!r}"
        target = target[1:close].strip()
    else:
        parts = target.split()
        target = parts[0] if parts else ""
    if not target:
        return None, f"空链接目标：{raw!r}"
    if target.startswith("#"):  # 纯锚点
        return None, None
    if WINDOWS_ABS_RE.match(target):
        return None, f"禁止使用盘符/绝对路径链接：{raw!r}"
    if target.startswith(("\\\\", "//")):
        return None, f"禁止使用 UNC/根绝对路径链接：{raw!r}"
    if target.startswith("/"):
        return None, f"禁止使用绝对路径链接：{raw!r}"
    if SCHEME_RE.match(target):  # http:// https:// mailto: 等外部链接
        return None, None
    target = target.split("#", 1)[0]  # 去掉锚点
    if not target:
        return None, None
    return (source.parent / target).resolve(), None


def render_problems(problems):
    """把失败项渲染成一条可读的多行消息。"""
    if not problems:
        return ""
    return "\n  - " + "\n  - ".join(problems)


# --------------------------------------------------------------------------- #
# 结构
# --------------------------------------------------------------------------- #
class AgentsDocStructureTest(unittest.TestCase):
    """AGENTS.md 的标题结构与行数约束。"""

    @classmethod
    def setUpClass(cls):
        cls.text = read_text(AGENTS_PATH)
        cls.lines = cls.text.splitlines()
        cls.headings = parse_headings(cls.text)

    def test_agents_md_exists_and_is_utf8(self):
        self.assertTrue(AGENTS_PATH.is_file(), f"缺少根文档：{AGENTS_PATH}")
        self.assertGreater(len(self.text), 0, "AGENTS.md 为空文件")

    def test_line_count_within_limit(self):
        count = len(self.lines)
        self.assertLessEqual(
            count,
            MAX_LINES,
            f"AGENTS.md 共 {count} 行，超过上限 {MAX_LINES} 行",
        )

    def test_exactly_one_h1_and_it_is_first_line(self):
        h1 = [(title, lineno) for level, title, lineno in self.headings if level == 1]
        self.assertEqual(
            len(h1), 1, f"AGENTS.md 必须恰好有一个 H1，实际 {len(h1)} 个：{h1}"
        )
        first_line = self.lines[0].strip() if self.lines else ""
        self.assertRegex(
            first_line,
            r"^#\s+\S",
            f"AGENTS.md 第 1 行必须是唯一的 H1，实际为：{first_line!r}",
        )
        self.assertEqual(h1[0][1], 1, f"H1 出现在第 {h1[0][1]} 行，必须在第 1 行")

    def test_h2_exact_sections_in_order(self):
        h2 = [title for level, title, _ in self.headings if level == 2]
        self.assertEqual(
            h2,
            EXPECTED_H2,
            "H2 章节必须恰好是且顺序为 "
            f"{EXPECTED_H2}，实际为 {h2}",
        )

    def test_no_h3_or_deeper_headings(self):
        deep = [
            (level, title, lineno)
            for level, title, lineno in self.headings
            if level >= 3
        ]
        self.assertEqual(
            deep,
            [],
            "AGENTS.md 不允许 H3 及更深标题，实际发现："
            + str([(f"H{l}", t, f"第 {n} 行") for l, t, n in deep]),
        )


# --------------------------------------------------------------------------- #
# 链接完整性
# --------------------------------------------------------------------------- #
def check_links_in_file(path: Path):
    """校验单个 Markdown 文件内的相对链接，返回问题列表。"""
    problems = []
    text = read_text(path)
    for lineno, raw in collect_links(text):
        resolved, error = resolve_relative_link(path, raw)
        if error is not None:
            problems.append(f"{path}:{lineno} → {error}")
            continue
        if resolved is None:
            continue
        if not resolved.exists():
            problems.append(
                f"{path}:{lineno} → 链接目标不存在：{raw!r}（解析为 {resolved}）"
            )
    return problems


class LinkIntegrityTest(unittest.TestCase):
    """根文档与 docs 下 Markdown 的相对链接必须有效。"""

    def test_root_doc_relative_links_resolve(self):
        problems = check_links_in_file(AGENTS_PATH)
        self.assertEqual(len(problems), 0, "AGENTS.md 存在无效链接：" + render_problems(problems))

    def test_docs_markdown_relative_links_resolve(self):
        docs_files = sorted(DOCS_DIR.rglob("*.md"))
        self.assertTrue(docs_files, f"未在 {DOCS_DIR} 找到任何 Markdown 文件")
        problems = []
        for path in docs_files:
            problems.extend(check_links_in_file(path))
        self.assertEqual(
            len(problems), 0, "docs/ 存在无效链接：" + render_problems(problems)
        )


# --------------------------------------------------------------------------- #
# 路由覆盖率
# --------------------------------------------------------------------------- #
def root_doc_text() -> str:
    return read_text(AGENTS_PATH)


def routing_section_links():
    """返回 Context Routing 章节内 [(行号, 原始目标)]。"""
    lines = root_doc_text().splitlines()
    start = None
    for index, line in enumerate(lines):
        if HEADING_RE.match(line) and HEADING_RE.match(line).group(2).strip() == ROUTING_HEADING:
            start = index
            break
    if start is None:
        return []
    end = len(lines)
    for index in range(start + 1, len(lines)):
        match = HEADING_RE.match(lines[index])
        if match and len(match.group(1)) == 2:
            end = index
            break
    section = "\n".join(lines[start:end])
    offset = start  # 段落首行在文件中的行号 = 索引 + 1
    return [(lineno + offset, raw) for lineno, raw in collect_links(section)]


def resolved_link_paths(links):
    """把 [(行号, 原始目标)] 解析为 (路径集合, 问题列表)。"""
    paths, problems = set(), []
    for lineno, raw in links:
        resolved, error = resolve_relative_link(AGENTS_PATH, raw)
        if error is not None:
            problems.append(f"AGENTS.md:{lineno} → {error}")
        elif resolved is not None:
            paths.add(resolved)
    return paths, problems


class ContextRoutingCoverageTest(unittest.TestCase):
    """所有指南都必须从 Context Routing 挂载，架构文档必须从根文档可达。"""

    def test_guides_exist(self):
        guides = sorted(GUIDES_DIR.glob("*.md"))
        self.assertTrue(
            guides,
            f"未找到任何指南：{GUIDES_DIR}/*.md（docs/agent-guides/ 不能为空）",
        )

    def test_every_guide_linked_from_context_routing(self):
        guides = sorted(GUIDES_DIR.glob("*.md"))
        self.assertTrue(guides, f"未找到任何指南：{GUIDES_DIR}/*.md")
        paths, problems = resolved_link_paths(routing_section_links())
        self.assertEqual(
            len(problems), 0, "Context Routing 存在非法链接：" + render_problems(problems)
        )
        missing = [g for g in guides if g.resolve() not in paths]
        self.assertEqual(
            len(missing),
            0,
            "以下指南未从 AGENTS.md 的 Context Routing 章节链接到："
            + render_problems([str(p.relative_to(REPO_ROOT)) for p in missing]),
        )

    def test_every_guide_has_h1(self):
        guides = sorted(GUIDES_DIR.glob("*.md"))
        self.assertTrue(guides, f"未找到任何指南：{GUIDES_DIR}/*.md")
        problems = []
        for guide in guides:
            headings = parse_headings(read_text(guide))
            h1 = [title for level, title, _ in headings if level == 1]
            if not h1:
                problems.append(f"{guide} 缺少 H1 标题")
        self.assertEqual(
            len(problems), 0, "指南标题不合规：" + render_problems(problems)
        )

    def test_architecture_doc_linked_from_root(self):
        paths, problems = resolved_link_paths(list(collect_links(root_doc_text())))
        self.assertEqual(
            len(problems), 0, "AGENTS.md 存在非法链接：" + render_problems(problems)
        )
        self.assertIn(
            ARCHITECTURE_PATH.resolve(),
            paths,
            f"AGENTS.md 必须链接架构基准文档：{ARCHITECTURE_PATH.relative_to(REPO_ROOT)}",
        )

    def test_historical_doc_linked_from_routing(self):
        paths, problems = resolved_link_paths(routing_section_links())
        self.assertEqual(
            len(problems), 0, "Context Routing 存在非法链接：" + render_problems(problems)
        )
        self.assertIn(
            HISTORICAL_DOC_PATH.resolve(),
            paths,
            f"Context Routing 必须挂载历史方案文档（仅作对照）："
            f"{HISTORICAL_DOC_PATH.relative_to(REPO_ROOT)}",
        )


if __name__ == "__main__":
    unittest.main()
