export const SESSION_ID = "bench-session-open";
export const TURNS = 240;
export const LARGE_TURNS = 5_000;

const components = [
  "catalog", "workspace", "search", "timeline", "preferences", "notes",
  "notifications", "attachments", "editor", "imports", "sync", "history",
];

interface Ticket {
  readonly ref: string;
  readonly component: string;
  readonly file: string;
  readonly test: string;
  readonly limit: number;
  readonly page: number;
}

function ticket(index: number): Ticket {
  const component = components[Math.floor(index / 6) % components.length]!;
  return {
    ref: `DEV-${1300 + Math.floor(index / 6)}`,
    component,
    file: `src/${component}/repository.ts`,
    test: `tests/${component}/repository.test.ts`,
    limit: [20, 30, 50, 75, 100][Math.floor(index / 6) % 5]!,
    page: 2 + (Math.floor(index / 6) % 7),
  };
}

export function userTurnText(index: number): string {
  const { ref, component, file, test, limit, page } = ticket(index);
  switch (index % 6) {
    case 0:
      return [
        `${ref} · ${component} 的列表有时会在加载下一页时重复显示同一条记录。先帮我看一下 \`${file}\`。`,
        `我用每页 ${limit} 条复现了。第 ${page} 页的最后两条在同一秒写入，下一页打开后其中一条又出现了。`,
      ].join("\n");
    case 1:
      return `[${ref}] Is the cursor tied to the timestamp alone? Can you show the smallest query change and keep the sort order?`;
    case 2:
      return `[${ref}] 可以改。请在 \`${test}\` 加一个同一时间戳跨页的用例，验证顺序和去重两个条件。`;
    case 3:
      return `[${ref}] 旧客户端还有只带时间戳的 cursor。这个版本能继续打开旧链接吗？`;
    case 4:
      return `[${ref}] Run the focused repository checks, including an empty last page. I have other working tree changes, so please keep the patch scoped to ${component}.`;
    default:
      return `[${ref}] 好，最后给我一段简短说明。我把兼容旧游标的细节补到发布记录里。`;
  }
}

export function assistantTurnText(index = 0): string {
  const { ref, component, file, test, limit, page } = ticket(index);
  switch (index % 6) {
    case 0:
      return [
        `我看了 \`${file}\`。第 ${page} 页的 cursor 保存了 \`createdAt\`，而行排序还会用 \`id\` 作为第二排序键。当两个记录的时间相同，两条记录在分页边界上无法区分。`,
        "",
        `复现步骤适用于 ${component} 列表：`,
        `1. 准备至少 ${page * limit + 1} 条记录，并让第 ${page * limit} 条和下一条的时间相同。`,
        `2. 每页请求 ${limit} 条，从第 ${page} 页的最后一条生成 cursor。`,
        "3. 用 cursor 请求下一页，检查前后两页的 ID 有没有交集。",
        "",
        `[${ref}] 现象与排序条件不一致吻合。下一步是让 cursor 带上比较需要的两个字段。`,
      ].join("\n");
    case 1:
      return [
        `Yes. \`${file}\` already orders the list by both values. The query should use the same pair at the page boundary:`,
        "",
        "\`\`\`sql",
        "SELECT id, name, created_at",
        `FROM ${component}`,
        "WHERE workspace_id = ?",
        "  AND (created_at < ? OR (created_at = ? AND id < ?))",
        "ORDER BY created_at DESC, id DESC",
        `LIMIT ${limit};`,
        "\`\`\`",
        "",
        `[${ref}] This preserves the order on each page and skips exactly the boundary row. The existing workspace filter still applies before the limit.`,
      ].join("\n");
    case 2:
      return [
        `已在 \`${test}\` 添加跨页用例。用两个不同 ID 共用一个时间戳，再让分页刚好在两条记录之间截断。`,
        "",
        "\`\`\`ts",
        `const first = await repository.list({ limit: ${limit} });`,
        `const second = await repository.list({ limit: ${limit}, before: first.next });`,
        "const ids = [...first.items, ...second.items].map((item) => item.id);",
        "expect(ids).toEqual(expectedIds);",
        "expect(new Set(ids).size).toBe(ids.length);",
        "\`\`\`",
        "",
        `[${ref}] 第一个断言会捕获乱序和漏项，第二个能直接指出重复记录。`,
      ].join("\n");
    case 3:
      return `[${ref}] 可以。读取 cursor 时接受旧的时间戳，沿用旧的时间边界。新请求会返回同时带时间和 ID 的 cursor；从下一次翻页开始就能区分相同时间的记录。`;
    case 4:
      return [
        `The focused checks for ${component} passed.`,
        "",
        "\`\`\`text",
        `PASS ${test}`,
        "  ✓ continues across rows with identical timestamps",
        "  ✓ accepts a timestamp-only cursor from an older link",
        "  ✓ returns an empty list and no cursor after the last record",
        "\`\`\`",
        "",
        `[${ref}] The patch touches the repository and its focused tests. The existing workspace filters and list limits are unchanged.`,
      ].join("\n");
    default:
      return `[${ref}] ${component} 列表现在按时间和 ID 恢复分页，修复了同一时刻写入的记录在翻页时重复或漏掉的问题。旧链接仍可打开。`;
  }
}

export function assistantStreamChunks(index = 0): string[] {
  const text = assistantTurnText(index);
  const chunks: string[] = [];
  for (let offset = 0; offset < text.length;) {
    const size = 14 + ((index + offset * 7) % 21);
    chunks.push(text.slice(offset, offset + size));
    offset += size;
  }
  return chunks;
}
