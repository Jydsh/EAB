-- 0157_market_snapshot.sql
-- 目的：外部市场搜索增加"最近一次成功结果"快照，供外部 registry 限流 / 断网 / 内网部署时兜底读取。
--
-- 设计边界：
-- 1. 只存聚合后的搜索结果（MarketItem 数组 JSON），不含主体安装态；安装态每次读取时由路由按当前主体叠加，
--    因此同一份快照可被全员复用，不会把 A 的已装状态写给 B；
-- 2. 按 (类别, 来源, 关键词) 唯一：cache_key 为归一后的键，kind/source/query 仅作可读与排查用；
-- 3. fetched_at 是那次成功抓取的时间（毫秒），前端据此展示"快照时间"，不据此判定新鲜度；
-- 4. 表内容为可再生的缓存，允许被清理或重建，不参与业务真值判定。
CREATE TABLE IF NOT EXISTS market_snapshots (
  cache_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  query TEXT NOT NULL,
  items_json TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
