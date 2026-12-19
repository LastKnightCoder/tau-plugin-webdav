# 开发说明

当前依赖、平台边界与验证步骤见 [兼容性说明](COMPATIBILITY.md)。

## 自动发布

本仓库的.github/workflows/release.yml与公开模板一致。同步更新package.json和manifest.json版本并提交后，推送对应版本tag即可自动安装依赖、运行测试（若定义）、构建并将ZIP上传到GitHub Release，无需手动上传或配置额外Token。

```sh
version=$(node -p "require('./manifest.json').version")
git tag "v$version"
git push origin HEAD
git push origin "v$version"
```

tag也可不带v前缀，版本必须与两个文件一致；预发布版本自动标记为Pre-release。Actions失败可重跑，已有Release会更新同名ZIP。已发布版本不要移动tag，代码修复应提高版本再发布。仓库需启用Actions并允许contents:write。Git远程统一使用SSH；正式版通过 GitHub OIDC 提交到已绑定的插件中心，不更新客户端固定产物。

基于公开 Tau 模板，使用 SDK 0.78.0、Node.js 22及以上和pnpm 11.9.0。不依赖宿主源码或本地SDK快照。

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm build
```

产物为dist/tau.sync-webdav-<版本>.zip。src/index.tsx在activate中注册同步配置组件和同步提供方；src/sync.ts通过webdav 5.10.0官方浏览器构建实现协议，main.js为唯一执行入口。

网络使用SDK公开getPatcher扩展绑定context.fetch。SDK完整打包进本插件，其patcher不与宿主或其他插件共享；停用回收绑定，不修改globalThis.fetch。构建保留模板external约定，不包含Node运行时入口。

普通上传允许覆盖，条件创建使用 `If-None-Match: *`，条件冲突 412 返回 false。同一会话复用已确认和正在准备的目录，并发建目录后核实对象类型。写入返回 404 或 409 时，只有确认缺少父目录才补建并按原条件重试一次。目录检查返回 429、503 时停止上传。HTTP 错误通过 `REPLICA_HTTP_<状态码>` 交给宿主处理，429、503 保留 SDK 的 `Invalid response` 描述以避免旧宿主快速重试，可附加 `: Retry-After=<秒数>`。未确认写入由宿主核验。列举递归遍历目录，只对 404 或逐级确认上级目录缺失的 409 返回空结果，认证和服务错误继续抛出。同步引擎、快照、冲突及资源调度由宿主负责。

测试使用官方浏览器构建和本机隔离HTTP服务，覆盖认证、二进制、中文/空格路径、MKCOL、PROPFIND、递归、普通覆盖和条件创建竞争。真实Electron生命周期验收在宿主sync-storage脚本中执行，不将Node客户端测试冒充渲染进程验收。
