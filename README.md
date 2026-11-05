# dsh-super-relay-ops

`dsh-super-relay` 的构建 / 部署 / 监控流水线。零运行时依赖，只要 Node。

它解决的是「装完之后出问题怎么办」这一段：装之前先探环境，装的时候动 manifest 要可回滚，装完要能自检，跑起来要能看指标。

```
node bin/ops.mjs preflight   # 环境体检，只读
node bin/ops.mjs plan        # 打印将要做的事，不动文件
node bin/ops.mjs install     # 执行
node bin/ops.mjs verify      # 装完自检
node bin/ops.mjs monitor     # 读日志出指标
node bin/ops.mjs doctor      # 逐项诊断，每条带修法
node bin/ops.mjs rollback    # 列备份点 / 回滚
node bin/ops.mjs uninstall   # 卸掉
```

退出码：`0` 全通过，`1` 有 warn，`2` 有 blocker。适合挂 CI。

---

## 为什么需要单独一个包

`dsh-super-relay` 的 `install.mjs` 只做「装」这一件事，并且假定环境是干净的。实际情况里三种历史包袱同时存在：

- `dsh-workbuddy-connect` 必须留在 `dependencies` 里（它的 129KB Web 客户端靠模块名挂载），但不能留在 `dsh.profile.bundles` 里（会让 loader 二次执行它的 patch，provider 双注册）。
- `dsh-wb400-guard` 的 fetch 指纹中性化已经并进 super-relay，留着就是两层包装器串联。
- `dsh-workbuddy-cn-fix` 只做 `@` → `(at)`，早被 guard 覆盖。

三个包的处理方式各不相同，一刀切「全卸掉」会把 UI 弄丢。`lib/deploy.mjs` 里的 `LEGACY_POLICY` 就是这张表。

## manifest 手术的三个硬约束

1. **不能有 BOM**。中文用户名机器上用 `ConvertTo-Json | Set-Content` 会把 UTF-8 按 GBK 解一次再编码，顺手加 BOM，DSH 热重载直接报 `SyntaxError: Unexpected token 'ï»¿'`，整个 profile 起不来。
2. **非 ASCII 依赖值必须逐字不变**。`link:C:/Users/罗雨/...` 这类值改一个字节就断。
3. **写前备份，写后回读校验**。备份名 `package.json.bak-<ISO时间戳>`，回读比对上面两条。

`lib/manifest.mjs` 全程走 Node `fs`：读 bytes → utf8 → 手动剥 BOM → 改对象 → `JSON.stringify` → 写 → 回读校验。任何一步不过就抛错，宁可安装失败也不写坏 profile。

## Windows junction 的坑

`profile/node_modules/<name>` 是指向 `profile/vendor/<name>` 的 junction。删除 junction 必须用 `fs.unlinkSync`。`rmSync(recursive: true)` 在 Windows 上会顺着链接穿进目标目录，把源码删掉。

## 监控

读两份日志：guard 的改写日志（`~/.dsh/logs/dsh-super-relay.jsonl`）和宿主日志里与 relay 相关的行。`monitor` 输出命中次数、命中 URL 的 origin+pathname、最近一次安装以来的增量，以及按规则分组的统计。

URL 只留 origin + pathname，查询串可能带 token，不落盘。

## 测试

```
node --test test/
```

三组：manifest 手术（含中文路径、BOM、坏 JSON）、deploy 计划与回滚、monitor 指标计算。

## License

MIT
