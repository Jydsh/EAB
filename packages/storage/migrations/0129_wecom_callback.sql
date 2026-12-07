-- 0129_wecom_callback.sql
-- 影响表：channel_configs 加 encoding_aes_key_ref
-- 原因：企业微信应用回调是加密模式，Token 用于签名（已有 callback_token 字段），
--       EncodingAESKey 用于 AES-CBC 解密，与 AppSecret / 通讯录 Secret 不是一回事，
--       必须单独存一份，不能挤在 secret_ref 里。密钥本身仍进 secrets 仓库，库里只留引用。
ALTER TABLE channel_configs ADD COLUMN encoding_aes_key_ref TEXT;
