-- 0133：会话模式（Craft / Plan / Ask），跟着会话存。
-- NULL 视为 Craft，旧会话不用回填，读的时候兜底即可。
ALTER TABLE chat_sessions ADD COLUMN mode TEXT;
