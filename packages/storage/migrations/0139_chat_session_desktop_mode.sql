-- 会话级桌面模式：current=用户当前桌面，virtual=EAB 隐藏桌面。
-- 只影响 computer 动作落在哪个桌面，不改变会话的 environment/device 归属。
ALTER TABLE chat_sessions ADD COLUMN desktop_mode TEXT NOT NULL DEFAULT 'current';
