import { expect, test } from "nsh/test";
import { parseReleaseNotes } from "./releaseNotes";

test("extracts GitHub Full Changelog line into compareUrl without leaving raw markdown", () => {
  const parsed = parseReleaseNotes(
    "**Full Changelog**: https://github.com/SliverKeigo/docklet-app/compare/v0.1.2...v0.2.0",
  );
  expect(parsed.blocks).toEqual([]);
  expect(parsed.compareUrl).toBe("https://github.com/SliverKeigo/docklet-app/compare/v0.1.2...v0.2.0");
  expect(parsed.compareRange).toBe("v0.1.2 → v0.2.0");
});

test("parses headings, bullets, inline markdown, PR links, and trailing Full Changelog", () => {
  const md = [
    "## What's Changed",
    "- **SQL 绑定参数**：支持 `:id` / `$1` / `?` 自动弹窗填值 by @SliverKeigo in https://github.com/SliverKeigo/docklet-app/pull/18",
    "* 新增 [docklet-ext-explain](https://github.com/SliverKeigo/docklet-ext-explain) 执行计划可视化扩展",
    "### 问题修复",
    "1. 修复 `CreateTableDialog` 输入丢焦点问题",
    "",
    "**Full Changelog**: https://github.com/SliverKeigo/docklet-app/compare/v0.2.0...v0.3.0",
  ].join("\n");

  const parsed = parseReleaseNotes(md);
  expect(parsed.blocks).toEqual([
    { kind: "heading", text: "What's Changed" },
    { kind: "bullet", text: "SQL 绑定参数：支持 :id / $1 / ? 自动弹窗填值 (#18)" },
    { kind: "bullet", text: "新增 docklet-ext-explain 执行计划可视化扩展" },
    { kind: "heading", text: "问题修复" },
    { kind: "bullet", text: "修复 CreateTableDialog 输入丢焦点问题" },
  ]);
  expect(parsed.compareUrl).toBe("https://github.com/SliverKeigo/docklet-app/compare/v0.2.0...v0.3.0");
  expect(parsed.compareRange).toBe("v0.2.0 → v0.3.0");
});

test("drops orphan What's Changed heading and keeps plain single-line summaries", () => {
  expect(parseReleaseNotes("## What's Changed\n**Full Changelog**: https://github.com/a/b/compare/v1...v2").blocks).toEqual([]);
  expect(parseReleaseNotes("新增自动排版 ER 图与表结构对比")).toEqual({
    blocks: [{ kind: "paragraph", text: "新增自动排版 ER 图与表结构对比" }],
    compareUrl: null,
    compareRange: null,
  });
});
