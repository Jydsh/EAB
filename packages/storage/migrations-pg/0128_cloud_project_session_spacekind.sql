-- 0128：云项目也算「会话归某个项目」，space_kind 必须是 local。
-- 0127 早期版本把云项目会话的 space_kind 改成了 cloud，这里改回来（space_id 仍指向云项目）。
UPDATE eab_chat_sessions
   SET space_kind = 'local'
 WHERE space_kind = 'cloud'
   AND space_id IS NOT NULL
   AND space_id IN (SELECT id FROM user_local_spaces WHERE origin = 'cloud');
