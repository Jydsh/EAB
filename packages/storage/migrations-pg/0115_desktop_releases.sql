-- Generated from packages/storage/migrations/0115_desktop_releases.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0070_desktop_releases.sql
-- 目的：桌面客户端安装包改为“后台上传、本机分发”，不再依赖服务器启动时从 GitHub 拉取。
--
-- 边界：
-- 1. 安装包是产品级制品，不按公司拆分；同一台 EAB 服务上的所有公司共用一份下载目录。
-- 2. 文件本体落在数据目录 desktop-release/uploads/<id>/ 下，数据库只存相对路径和校验值。
-- 3. 同一 platform + arch + version + channel 视为同一版本槽位；重新上传即覆盖旧包。
-- 4. enabled=0 的包保留文件和历史，但不出现在公开下载页与自动更新清单中。

CREATE TABLE IF NOT EXISTS desktop_releases (
  id           TEXT PRIMARY KEY,
  platform     TEXT NOT NULL,
  arch         TEXT NOT NULL,
  version      TEXT NOT NULL,
  channel      TEXT NOT NULL DEFAULT 'stable',
  file_name    TEXT NOT NULL,
  stored_path  TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size         BIGINT NOT NULL,
  sha256       TEXT NOT NULL,
  notes        TEXT,
  enabled      BIGINT NOT NULL DEFAULT 1,
  created_by   TEXT,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_desktop_releases_slot
  ON desktop_releases (platform, arch, version, channel);

CREATE INDEX IF NOT EXISTS idx_desktop_releases_enabled
  ON desktop_releases (enabled, platform, arch, created_at DESC);
