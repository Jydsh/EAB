-- 分享访问统计：只记次数和最后一次打开时间，不记来源 IP、不记 UA。
-- 收链接的人没有账号，「谁看过」无从谈起，能给主人的就是「有没有人真打开过」。
ALTER TABLE eab_chat_shares ADD COLUMN views bigint NOT NULL DEFAULT 0;
ALTER TABLE eab_chat_shares ADD COLUMN last_viewed_at bigint;