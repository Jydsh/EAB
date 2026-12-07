-- 0131_work_task_change_diff.sql
-- 改动台账补「变更视图」所需的三类信息：
-- 1. diff_json：局部编辑的行级差异（只有 project.edit 有，整段写入拿不到原文）；
-- 2. size_after：写后大小，界面上能显示「新建 · 1.2 KB」而不只是路径；
-- 3. before_hash / after_hash：写前写后的内容指纹，用来判断「这条改动还撤得干净吗」。
--    桌面端目前只回 undoId，不回报哈希，所以先建列留空；等桌面端下一版补齐后直接写入。
--
-- 全部带默认值，老行不需要回填，也不改撤回语义。

ALTER TABLE work_task_changes ADD COLUMN size_after INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_task_changes ADD COLUMN diff_json TEXT NOT NULL DEFAULT '';
ALTER TABLE work_task_changes ADD COLUMN before_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE work_task_changes ADD COLUMN after_hash TEXT NOT NULL DEFAULT '';
