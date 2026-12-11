-- 0127：项目自带来源落地后，修正历史会话的空间归属。
-- 云电脑上挂着的本地项目：文件在别人电脑的磁盘上，云上读不到，解除归属回到云空间。
-- 说明：space_kind=local 仍然代表「这条会话归某个项目」（云项目也算），
-- 项目文件在哪台机器看 user_local_spaces.origin，所以云项目不需要改空间归属。
UPDATE eab_chat_sessions
   SET space_kind = 'cloud',
       space_id = NULL,
       device_id = NULL
 WHERE space_kind = 'local'
   AND environment = 'cloud'
   AND space_id IN (SELECT id FROM user_local_spaces WHERE origin = 'local');
