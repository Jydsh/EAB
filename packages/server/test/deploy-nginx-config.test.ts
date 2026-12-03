/**
 * 部署网关静态回归：没有 Docker 的环境也能检查多节点关键配置是否被改坏。
 *
 * 关注的不是 nginx 全量语义，而是 P6 多 API 节点的四个硬要求：
 * 1. 镜像版本 >= 1.27.3，开源版才支持 upstream `resolve`；
 * 2. 上游使用共享内存 zone + resolve + 被动健康检查；
 * 3. 连接失败能切到下一个节点，且连接超时足够短；
 * 4. SSE 关闭代理缓冲、读超时足够长。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const repoRoot = join(__dirname, '..', '..', '..')
const nginxConf = readFileSync(join(repoRoot, 'deploy', 'nginx.conf'), 'utf8')
const nginxServerConf = readFileSync(join(repoRoot, 'deploy', 'nginx-server.conf'), 'utf8')
const nginxServerSiteConf = readFileSync(join(repoRoot, 'deploy', 'nginx-server-site.conf'), 'utf8')
const compose = readFileSync(join(repoRoot, 'docker-compose.yml'), 'utf8')
const dockerfile = readFileSync(join(repoRoot, 'Dockerfile'), 'utf8')
const bootstrap = readFileSync(join(repoRoot, 'deploy', 'server-bootstrap.ps1'), 'utf8')
const deployCmd = readFileSync(join(repoRoot, 'deploy', 'deploy.cmd'), 'utf8')

function upstreamBlock(name: string): string {
  const match = nginxConf.match(new RegExp(`upstream\\s+${name}\\s*\\{[\\s\\S]*?\\n\\s*\\}`))
  if (!match) throw new Error(`没有找到 upstream ${name}`)
  return match[0]
}

describe('deploy/nginx.conf 多节点网关', () => {
  it('镜像版本不低于支持 upstream resolve 的 1.27.3', () => {
    const match = compose.match(/image:\s*nginx:(\d+)\.(\d+)\.(\d+)-alpine/)
    expect(match, 'docker-compose.yml 必须固定 nginx 版本').toBeTruthy()
    const version = [Number(match![1]), Number(match![2]), Number(match![3])] as const
    const atLeast =
      version[0] > 1 ||
      (version[0] === 1 && version[1] > 27) ||
      (version[0] === 1 && version[1] === 27 && version[2] >= 3)
    expect(atLeast, `nginx ${version.join('.')} 不支持 upstream resolve`).toBe(true)
  })

  it('api 与 admin 上游都启用 zone、DNS resolve 与被动健康检查', () => {
    for (const name of ['eab_api', 'eab_admin']) {
      const block = upstreamBlock(name)
      expect(block).toContain(`zone ${name} 64k`)
      expect(block).toMatch(/server api:(8787|8788) resolve max_fails=2 fail_timeout=5s/)
    }
  })

  it('失败切换只重试未提交的安全错误，并限制连接超时', () => {
    expect(nginxConf.match(/proxy_next_upstream error http_502 http_503 http_504/g)).toHaveLength(2)
    expect(nginxConf.match(/proxy_next_upstream_tries 2/g)).toHaveLength(2)
    expect(nginxConf.match(/proxy_connect_timeout 3s/g)).toHaveLength(2)
  })

  it('SSE 关闭缓冲并保留长读超时', () => {
    expect(nginxConf.match(/proxy_buffering off/g)).toHaveLength(2)
    expect(nginxConf.match(/proxy_read_timeout 3600s/g)).toHaveLength(2)
  })

  it('容器 healthcheck 用存活探针，不用会因 distributed 未收口而 503 的 /readyz', () => {
    expect(compose.match(/fetch\('http:\/\/127\.0\.0\.1:8787\/healthz'\)/g)).toHaveLength(2)
    expect(compose).not.toContain("/readyz'")
  })
})

describe('原生 nginx 与 Docker 同机部署配置', () => {
  it('原生 nginx 指向 Docker 映射的 127.0.0.1 端口，而不是 Docker 服务名', () => {
    expect(nginxServerConf).toContain('server 127.0.0.1:8787')
    expect(nginxServerConf).toContain('server 127.0.0.1:8788')
    expect(nginxServerConf).not.toMatch(/server\s+api:(8787|8788)/)
    expect(nginxServerSiteConf).toContain('server 127.0.0.1:8787')
    expect(nginxServerSiteConf).not.toMatch(/server\s+api:(8787|8788)/)
  })

  it('片段只含 upstream/server，可直接被已有 nginx 的 http include', () => {
    expect(nginxServerSiteConf).not.toMatch(/^\s*(events|http)\s*\{/m)
    expect(nginxServerSiteConf).toContain('upstream eab_docker_api')
    expect(nginxServerSiteConf).toContain('server {')
  })

  it('Docker 宿主机映射支持绑定内网 IP，避免控制台直接暴露公网', () => {
    expect(compose).toContain('${EAB_PUBLIC_BIND:-127.0.0.1}:${EAB_PUBLIC_PORT:-8787}:80')
    expect(compose).toContain('${EAB_PUBLIC_BIND:-127.0.0.1}:${EAB_PUBLIC_ADMIN_PORT:-8788}:81')
  })

  it('镜像包含运行源码，且 healthcheck 用 /healthz', () => {
    expect(dockerfile).toContain('COPY --chown=eab:eab packages ./packages')
    expect(dockerfile).toContain('COPY --chown=eab:eab package.json pnpm-workspace.yaml')
    expect(dockerfile).not.toContain('/readyz')
  })

  it('SSE、WebSocket 与真实来源头在两层代理都保留', () => {
    for (const conf of [nginxServerConf, nginxServerSiteConf]) {
      expect(conf.match(/proxy_buffering off/g)).toHaveLength(2)
      expect(conf.match(/proxy_read_timeout 3600s/g)).toHaveLength(2)
      expect(conf).toContain('proxy_set_header Upgrade $http_upgrade')
      expect(conf).toContain('proxy_set_header X-Forwarded-Proto $scheme')
      expect(conf).toContain('proxy_set_header X-Forwarded-Host $host')
    }
    expect(nginxServerConf).toContain('proxy_set_header Connection $connection_upgrade')
    // 站点片段避免和已有 nginx 的 map 重名，直接透传原始 Connection。
    expect(nginxServerSiteConf).toContain('proxy_set_header Connection $http_connection')
    expect(nginxServerSiteConf).not.toMatch(/^\s*map\s+\$http_upgrade/m)
  })
})

describe('服务器一键切换脚本', () => {
  it('可双击入口调用 bootstrap，并以管理员权限自提权', () => {
    expect(deployCmd).toContain('server-bootstrap.ps1')
    expect(bootstrap).toContain('BuiltInRole]::Administrator')
    expect(bootstrap).toContain('-Verb RunAs')
  })

  it('切换前备份 PG、停旧端口并改用容器内可解析的 PG 主机', () => {
    expect(bootstrap).toContain('pg_dump')
    expect(bootstrap).toContain('Get-NetTCPConnection')
    expect(bootstrap).toContain('Stop-Process')
    expect(bootstrap).toContain('host.docker.internal:5432')
  })

  it('强制 distributed/PG 队列配置，并起多副本', () => {
    for (const name of [
      'EAB_RUNTIME_PROFILE',
      'EAB_MULTI_INSTANCE',
      'EAB_RELATIONAL_STORE',
      'EAB_CHAT_WRITE',
    ]) {
      expect(bootstrap).toContain(`'${name}'`)
    }
    expect(bootstrap).toContain('--scale "api=$ApiReplicas"')
    expect(bootstrap).not.toContain('/readyz')
  })
})
