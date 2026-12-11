/**
 * 自包含纯 JS 口令派生（PBKDF2-HMAC-SHA256），不依赖浏览器 WebCrypto。
 *
 * 背景：HTTP 局域网/域名/IPv6 属于非安全上下文，浏览器禁用 `crypto.subtle`，
 * 原有 RSA+AES 信封加密做不了。这里用纯 JS 把原始密码派生为客户端材料 C：
 *
 *   C = PBKDF2-HMAC-SHA256(password, "eab-client-v1:v1", 50000, 32)
 *
 * 报文里只出现 C，原始密码不出浏览器；服务端再对 C 二次加盐 scrypt 入库。
 * salt 不混入账号：改密/绑定页拿不到明文登录账号，固定盐即可，抗彩虹表由
 * 服务端专属 scrypt 盐承担。桌面端若 preload 暴露了 Node `pbkdf2`，可走其实现。
 *
 * 暴露全局：window.EabKdf.deriveClientVerifier(password) -> hex(64)
 */
(function (global) {
  'use strict'

  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]

  function rotr(x, n) {
    return (x >>> n) | (x << (32 - n))
  }

  function sha256(bytes) {
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
    var msgLen = bytes.length
    var bitLen = msgLen * 8
    var padded = Math.ceil((msgLen + 9) / 64) * 64
    var buf = new Uint8Array(padded)
    buf.set(bytes)
    buf[msgLen] = 0x80
    var view = new DataView(buf.buffer)
    view.setUint32(padded - 4, bitLen >>> 0)
    view.setUint32(padded - 8, Math.floor(bitLen / 0x100000000))

    for (var offset = 0; offset < padded; offset += 64) {
      var W = new Array(64)
      for (var t = 0; t < 16; t++) W[t] = view.getUint32(offset + t * 4)
      for (t = 16; t < 64; t++) {
        var s0 = rotr(W[t - 15], 7) ^ rotr(W[t - 15], 18) ^ (W[t - 15] >>> 3)
        var s1 = rotr(W[t - 2], 17) ^ rotr(W[t - 2], 19) ^ (W[t - 2] >>> 10)
        W[t] = (W[t - 16] + s0 + W[t - 7] + s1) | 0
      }
      var [a, b, c, d, e, f, g, h] = H
      for (t = 0; t < 64; t++) {
        var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
        var ch = (e & f) ^ (~e & g)
        var temp1 = (h + S1 + ch + K[t] + W[t]) | 0
        var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
        var maj = (a & b) ^ (a & c) ^ (b & c)
        var temp2 = (S0 + maj) | 0
        h = g; g = f; f = e; e = (d + temp1) | 0; d = c; c = b; b = a; a = (temp1 + temp2) | 0
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0
    }
    var out = new Uint8Array(32)
    var ov = new DataView(out.buffer)
    for (var i = 0; i < 8; i++) ov.setUint32(i * 4, H[i])
    return out
  }

  function hmacSha256(key, message) {
    var block = 64
    var keyBytes = key.length > block ? sha256(key) : key
    var ipad = new Uint8Array(block)
    var opad = new Uint8Array(block)
    for (var i = 0; i < block; i++) {
      var k = keyBytes[i] || 0
      ipad[i] = k ^ 0x36
      opad[i] = k ^ 0x5c
    }
    var inner = new Uint8Array(ipad.length + message.length)
    inner.set(ipad, 0); inner.set(message, ipad.length)
    var innerHash = sha256(inner)
    var outer = new Uint8Array(opad.length + innerHash.length)
    outer.set(opad, 0); outer.set(innerHash, opad.length)
    return sha256(outer)
  }

  function pbkdf2Sha256(password, salt, iterations, dkLen) {
    var hashLen = 32
    var blocks = Math.ceil(dkLen / hashLen)
    var dk = new Uint8Array(dkLen)
    var saltLen = salt.length
    var blockInput = new Uint8Array(saltLen + 4)
    blockInput.set(salt, 0)
    for (var block = 1; block <= blocks; block++) {
      blockInput.set([(block >>> 24) & 0xff, (block >>> 16) & 0xff, (block >>> 8) & 0xff, block & 0xff], saltLen)
      var u = hmacSha256(password, blockInput)
      var t = u.slice()
      for (var i = 1; i < iterations; i++) {
        u = hmacSha256(password, u)
        for (var j = 0; j < hashLen; j++) t[j] ^= u[j]
      }
      dk.set(t, (block - 1) * hashLen)
    }
    return dk
  }

  function toHex(bytes) {
    var out = ''
    for (var i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0')
    return out
  }

  function utf8(text) {
    return new TextEncoder().encode(text)
  }

  var ITERATIONS = 50000

  /**
   * 计算客户端派生材料 C。
   * @param {string} password 原始密码（仅留在内存）
   * @returns {string} 64 位 hex
   */
  function deriveClientVerifier(password) {
    var salt = utf8('eab-client-v1:v1')
    var dk = pbkdf2Sha256(utf8(password), salt, ITERATIONS, 32)
    return toHex(dk)
  }

  global.EabKdf = { deriveClientVerifier: deriveClientVerifier }
})(typeof window !== 'undefined' ? window : globalThis)
