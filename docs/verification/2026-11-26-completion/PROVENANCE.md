# 归因历史证据核对

| 证据 | 运行时间 | 数据库与规模 | 备注 |
| --- | --- | --- | --- |
| D:/MyMuse-work/reports/attribution.json | 2026-11-25T13:25:18.250Z | PostgreSQL，recorded 8,000，covered 8,000，concurrency 50 | 原始 host 字段为 DESKTOP-HUMKNQ0，elapsedMs 11936 |
| [11 月归档](../2026-11-25/attribution.json) | 2026-11-25T13:25:18.25Z | PostgreSQL，recorded 8,000，covered 8,000，concurrency 50 | host 归档时替换为 Windows 11。时间文本尾零省略，实际时刻一致；其余测量字段匹配 |
| .data/benchmarks/attribution.json | 文件记录 2026-10-30 09:34:35 | embedded-test-database，PGlite，inserted 8,000，concurrency 50 | host 为 win32，elapsedMs 2869.12。早期单独一次运行 |

归档说明已经记载主机名匿名化。原值上表显式披露。现有报告保留原有字节内容。两套数据库结果不能作为同一次压测的复制件。
